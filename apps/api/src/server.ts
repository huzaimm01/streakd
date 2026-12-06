import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes } from 'node:crypto';
import { z, ZodError } from 'zod';
import { GAMES, getGame, score, computeStreaks, dateInTz, addDays, standingsForMonth } from '@streakd/core';
import { cfg } from './config.ts';
import { sendMail } from './mail.ts';
import { User, RefreshToken, PasswordReset, Group, Membership, Invitation, Submission, Championship, Friendship } from './models.ts';

type Role = 'owner' | 'admin' | 'member';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const uid = (req: FastifyRequest) => (req.user as { sub: string }).sub;
class HttpError extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }
const fail = (s: number, m: string): never => { throw new HttpError(s, m); };
const strictLimit = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

// Usernames: 3-20 chars, lowercase letters, numbers, underscore. Input is
// lowercased before the check, so "Alex_1" and "alex_1" are the same handle.
const usernameSchema = z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,20}$/, 'Username must be 3-20 lowercase letters, numbers or _');

type SyncDoc = { raw: string; value?: number; success: boolean; points: number | null };

/**
 * A result logged in one group also lands in the user's other groups that play
 * the same game, so nobody logs the same Wordle twice. The same calendar date
 * is used everywhere; a group where that date is still in the future is
 * skipped (nothing is ever written for a future date). Custom games are
 * per-group by definition and never sync. Re-saving overwrites, exactly like
 * re-saving inside one group; clearing a result clears it everywhere too.
 */
async function syncSubmissions(userId: string, sourceGroupId: string, date: string, docs: Record<string, SyncDoc>, cleared: string[]) {
  const synced: { groupId: string; name: string; games: string[] }[] = [];
  const skipped: { groupId: string; name: string; reason: string }[] = [];
  if (!Object.keys(docs).length && !cleared.length) return { synced, skipped };
  const mine = await Membership.find({ userId, groupId: { $ne: sourceGroupId } }).lean();
  if (!mine.length) return { synced, skipped };
  const others = await Group.find({ _id: { $in: mine.map((m) => m.groupId) } }).lean();
  for (const g of others) {
    const shared = (gameId: string) => !gameId.startsWith('custom:') && g.games.some((x: any) => x.gameId === gameId && x.active);
    const games = Object.keys(docs).filter(shared);
    const clears = cleared.filter(shared);
    if (!games.length && !clears.length) continue;
    if (date > dateInTz(Date.now(), g.timezone)) { skipped.push({ groupId: String(g._id), name: g.name, reason: 'date is in the future there' }); continue; }
    await Promise.all([
      ...games.map((gameId) => Submission.findOneAndUpdate({ groupId: g._id, userId, gameId, date }, { $set: { ...docs[gameId], scoringVersion: 1 } }, { upsert: true, new: true })),
      ...clears.map((gameId) => Submission.deleteOne({ groupId: g._id, userId, gameId, date })),
    ]);
    synced.push({ groupId: String(g._id), name: g.name, games: [...games, ...clears] });
  }
  return { synced, skipped };
}

export async function build() {
  const app = Fastify({ logger: true, trustProxy: cfg.trustProxy });
  await app.register(cors, { origin: cfg.cors, credentials: true });
  await app.register(cookie);
  await app.register(jwt, { secret: cfg.jwtSecret, sign: { expiresIn: cfg.accessTtl } });
  await app.register(rateLimit, { max: 120, timeWindow: '1 minute' });

  // Security headers. This API serves no HTML, so no CSP is needed here;
  // the GitHub Pages frontend cannot set response headers, so any CSP for
  // it is a separate (needs-decision) item.
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid input', details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
    app.log.error(err);
    return reply.code(500).send({ error: 'Internal server error' });
  });

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    try { await req.jwtVerify(); } catch { return reply.code(401).send({ error: 'Unauthorized' }); }
  };
  const A = { onRequest: [auth] };

  /** Every group route goes through this: caller must be a member (and have `min` role). Prevents cross-group access. */
  async function member(req: FastifyRequest, min: Role = 'member') {
    const { groupId } = req.params as { groupId: string };
    if (!/^[a-f\d]{24}$/i.test(groupId)) fail(404, 'Group not found');
    const m = await Membership.findOne({ groupId, userId: uid(req) });
    if (!m) fail(404, 'Group not found'); // 404, not 403: don't reveal that the group exists
    const rank = { member: 0, admin: 1, owner: 2 };
    if (rank[m!.role as Role] < rank[min]) fail(403, 'Insufficient permissions');
    const group = (await Group.findById(groupId))!;
    return { m: m!, group, groupId };
  }

  // Refresh tokens live in two places: the HttpOnly `rt` cookie (browsers that
  // allow cross-site cookies) and, for browsers that block those (e.g. Safari
  // with the site on one domain and the API on another), the response body,
  // which the web app keeps in localStorage and sends back in the request
  // body. Either way the server only ever stores the SHA-256 hash.
  function refreshTokenFrom(req: FastifyRequest): string | undefined {
    const fromBody = (req.body as any)?.refreshToken;
    const fromHeader = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    return [(req.cookies as any).rt as string | undefined, fromHeader, typeof fromBody === 'string' ? fromBody : undefined]
      .find((x): x is string => typeof x === 'string' && x.length > 0);
  }

  async function session(reply: FastifyReply, userId: string) {
    const token = randomBytes(32).toString('hex');
    await RefreshToken.create({ userId, tokenHash: sha(token), expiresAt: new Date(Date.now() + cfg.refreshDays * 864e5) });
    reply.setCookie('rt', token, { httpOnly: true, secure: cfg.secure || cfg.sameSite === 'none', sameSite: cfg.sameSite, path: '/auth', maxAge: cfg.refreshDays * 86400 });
    return { accessToken: app.jwt.sign({ sub: userId }), refreshToken: token };
  }
  const publicUser = (u: any) => ({ id: u._id, email: u.email, displayName: u.displayName, username: u.username ?? null });

  app.get('/health', async () => ({ ok: true }));

  // Public config for the frontend: whether new accounts need an invite code.
  // The code value itself is never exposed. Read at request time, so setting
  // or clearing SIGNUP_CODE takes effect without a restart.
  app.get('/config', async () => ({ signupCodeRequired: Boolean(process.env.SIGNUP_CODE) }));

  // ---------- Auth ----------
  const creds = z.object({ email: z.string().email().max(120), password: z.string().min(8).max(100) });
  app.post('/auth/register', strictLimit, async (req, reply) => {
    const b = creds.extend({ displayName: z.string().trim().min(1).max(40), username: usernameSchema, signupCode: z.string().max(40).optional() }).parse(req.body);
    // Friends-only signup gate: when SIGNUP_CODE is set (hosted instances),
    // registration needs the matching invite code. Unset means open
    // registration, so self-hosters cloning the repo are never locked out.
    // Read at request time, never cached. Login and password reset are untouched.
    const code = process.env.SIGNUP_CODE;
    if (code && b.signupCode !== code) fail(403, 'Invite code required');
    if (await User.exists({ email: b.email.toLowerCase() })) fail(409, 'Email already registered');
    if (await User.exists({ username: b.username })) fail(409, 'Username already taken');
    const u = await User.create({ email: b.email, displayName: b.displayName, username: b.username, passwordHash: await bcrypt.hash(b.password, 12) });
    return reply.code(201).send({ user: publicUser(u), ...(await session(reply, String(u._id))) });
  });
  app.post('/auth/login', strictLimit, async (req, reply) => {
    const b = creds.parse(req.body);
    const u = await User.findOne({ email: b.email.toLowerCase() });
    const ok = u ? await bcrypt.compare(b.password, u.passwordHash) : false;
    if (!u || !ok) fail(401, 'Invalid email or password');
    return { user: publicUser(u), ...(await session(reply, String(u!._id))) };
  });
  app.post('/auth/refresh', strictLimit, async (req, reply) => {
    const t = refreshTokenFrom(req);
    const row = t ? await RefreshToken.findOneAndDelete({ tokenHash: sha(t) }) : null; // rotation: old token is single-use
    if (!row || row.expiresAt < new Date()) fail(401, 'Session expired');
    return session(reply, String(row!.userId));
  });
  app.post('/auth/logout', async (req, reply) => {
    const t = refreshTokenFrom(req);
    if (t) await RefreshToken.deleteOne({ tokenHash: sha(t) });
    reply.clearCookie('rt', { path: '/auth' });
    return { ok: true };
  });
  app.get('/users/me', A, async (req) => publicUser(await User.findById(uid(req)) ?? fail(401, 'Unauthorized')));
  app.patch('/users/me', A, async (req) => {
    const b = z.object({ displayName: z.string().trim().min(1).max(40).optional(), username: usernameSchema.optional() }).parse(req.body);
    const me = uid(req);
    if (b.username !== undefined) {
      // Claiming (or changing) a handle: taken by anyone else is a 409.
      const taken = await User.findOne({ username: b.username }).lean();
      if (taken && String(taken._id) !== me) fail(409, 'Username already taken');
    }
    return publicUser(await User.findByIdAndUpdate(me, b, { new: true }));
  });

  // Live availability check for the username claim form. Usernames are public
  // handles (friends find each other by them), so this reveals nothing that
  // the friends flow doesn't already. Emails are never looked up this way.
  app.get('/users/username/:username/available', A, async (req) => {
    const { username } = req.params as { username: string };
    if (!/^[a-z0-9_]{3,20}$/.test(username.toLowerCase())) fail(400, 'Username must be 3-20 lowercase letters, numbers or _');
    return { available: !(await User.exists({ username: username.toLowerCase() })) };
  });

  app.post('/auth/forgot', strictLimit, async (req) => {
    const { email } = z.object({ email: z.string().email() }).parse(req.body);
    const u = await User.findOne({ email: email.toLowerCase() });
    if (u) {
      const t = randomBytes(32).toString('hex');
      await PasswordReset.create({ userId: u._id, tokenHash: sha(t), expiresAt: new Date(Date.now() + 36e5) });
      await sendMail(u.email, 'Reset your Streak’d password', `Reset your password (link valid for 1 hour):\n${cfg.appUrl}/#/reset?token=${t}`);
    }
    return { ok: true }; // same answer whether or not the email exists
  });
  app.post('/auth/reset', strictLimit, async (req) => {
    const b = z.object({ token: z.string().min(20).max(100), password: z.string().min(8).max(100) }).parse(req.body);
    const row = await PasswordReset.findOneAndDelete({ tokenHash: sha(b.token) }); // single use
    if (!row || row.expiresAt < new Date()) fail(400, 'Reset link is invalid or expired');
    await User.updateOne({ _id: row!.userId }, { passwordHash: await bcrypt.hash(b.password, 12) });
    await RefreshToken.deleteMany({ userId: row!.userId }); // sign out every session
    return { ok: true };
  });

  // ---------- Games ----------
  app.get('/games', A, async () => GAMES.map(({ id, name, icon, description, direction, inputHint, url }) => ({ id, name, icon, description, direction, inputHint, url })));

  // ---------- Friends ----------
  // Friends compare scores without sharing a group. Only accepted friends
  // ever see each other's results; there is no per-user score endpoint, so
  // a stranger cannot look anyone up. Friendships are keyed by userId, so a
  // username change never breaks them.
  const friendShape = (u: any) => ({ userId: String(u._id), displayName: u.displayName, username: u.username ?? null });
  const oidRe = /^[a-f\d]{24}$/i;
  /** Any friendship row between two users, either direction and any status. */
  const between = (a: string, b: string) => Friendship.findOne({ $or: [{ requesterId: a, recipientId: b }, { requesterId: b, recipientId: a }] });
  /** The other side of an accepted friendship row. */
  const otherId = (f: any, me: string) => (String(f.requesterId) === me ? String(f.recipientId) : String(f.requesterId));

  // Sending needs a username of your own: until you claim one, friends
  // cannot find you either, so requests are blocked both ways.
  app.post('/friends/request', { ...A, ...strictLimit }, async (req, reply) => {
    const me = uid(req);
    const { username } = z.object({ username: z.string().trim().min(1).max(20) }).parse(req.body);
    const meDoc = await User.findById(me).lean();
    if (!meDoc?.username) fail(400, 'Claim a username first');
    const target = await User.findOne({ username: username.toLowerCase() }).lean();
    if (!target) fail(404, 'No user with that username');
    if (String(target!._id) === me) fail(409, 'You can’t add yourself');
    if (await between(me, String(target!._id))) fail(409, 'Already friends or request pending');
    const f = await Friendship.create({ requesterId: me, recipientId: target!._id, status: 'pending' });
    return reply.code(201).send({ id: String(f._id), status: f.status, user: friendShape(target) });
  });
  app.get('/friends/requests', A, async (req) => {
    const me = uid(req);
    const [incoming, outgoing] = await Promise.all([
      Friendship.find({ recipientId: me, status: 'pending' }).sort({ createdAt: -1 }).lean(),
      Friendship.find({ requesterId: me, status: 'pending' }).sort({ createdAt: -1 }).lean(),
    ]);
    const ids = [...incoming.map((f) => f.requesterId), ...outgoing.map((f) => f.recipientId)];
    const users = new Map((await User.find({ _id: { $in: ids } }).lean()).map((u) => [String(u._id), u]));
    const shape = (f: any, other: any) => ({ id: String(f._id), status: f.status, createdAt: f.createdAt, user: friendShape(users.get(String(other)) ?? { _id: other, displayName: 'Former member', username: null }) });
    return { incoming: incoming.map((f) => shape(f, f.requesterId)), outgoing: outgoing.map((f) => shape(f, f.recipientId)) };
  });
  app.post('/friends/requests/:id/accept', A, async (req) => {
    const me = uid(req);
    const { id } = req.params as { id: string };
    if (!oidRe.test(id)) fail(404, 'Request not found');
    const f = await Friendship.findOne({ _id: id, recipientId: me, status: 'pending' });
    if (!f) fail(404, 'Request not found');
    f!.status = 'accepted'; await f!.save();
    const other = await User.findById(f!.requesterId).lean();
    return { id: String(f!._id), status: f!.status, user: friendShape(other ?? { _id: f!.requesterId, displayName: 'Former member', username: null }) };
  });
  app.post('/friends/requests/:id/decline', A, async (req) => {
    const me = uid(req);
    const { id } = req.params as { id: string };
    if (!oidRe.test(id)) fail(404, 'Request not found');
    const r = await Friendship.deleteOne({ _id: id, recipientId: me, status: 'pending' });
    if (!r.deletedCount) fail(404, 'Request not found');
    return { ok: true };
  });
  app.get('/friends', A, async (req) => {
    const me = uid(req);
    const rows = await Friendship.find({ status: 'accepted', $or: [{ requesterId: me }, { recipientId: me }] }).lean();
    const users = new Map((await User.find({ _id: { $in: rows.map((f) => otherId(f, me)) } }).lean()).map((u) => [String(u._id), u]));
    return rows.map((f) => friendShape(users.get(otherId(f, me)) ?? { _id: otherId(f, me), displayName: 'Former member', username: null }));
  });
  app.delete('/friends/:userId', A, async (req) => {
    const me = uid(req);
    const { userId } = req.params as { userId: string };
    if (!oidRe.test(userId)) fail(404, 'Friend not found');
    const f = await between(me, userId);
    if (!f || f.status !== 'accepted') fail(404, 'Friend not found');
    await f!.deleteOne(); return { ok: true };
  });

  // ---------- Friends comparison ----------
  // UTC calendar date: friends have no shared group timezone. Each game-day
  // counts once even though the same result is synced across a user's groups,
  // so month points never double-count. Only preset games (points != null);
  // custom games carry no points and are per-group by definition.
  async function compareRow(userId: string, today: string, month: string) {
    const subs = await Submission.find({ userId, points: { $ne: null } }).select('gameId date raw value success points').lean();
    const byGameDay = new Map<string, any>();
    for (const s of subs) { const k = `${s.gameId}|${s.date}`; if (!byGameDay.has(k)) byGameDay.set(k, s); }
    const days = new Set<string>();
    let monthPoints = 0;
    const todayMap: Record<string, { raw: string; value: number | null; success: boolean; points: number }> = {};
    for (const s of byGameDay.values()) {
      days.add(s.date);
      if (s.date.startsWith(month)) monthPoints += s.points ?? 0;
      if (s.date === today) todayMap[s.gameId] = { raw: s.raw, value: s.value ?? null, success: s.success, points: s.points ?? 0 };
    }
    return { today: todayMap, streak: computeStreaks(days, today), monthPoints };
  }
  app.get('/friends/compare', A, async (req) => {
    const me = uid(req);
    const today = new Date().toISOString().slice(0, 10), month = today.slice(0, 7);
    const rows = await Friendship.find({ status: 'accepted', $or: [{ requesterId: me }, { recipientId: me }] }).lean();
    const friendIds = rows.map((f) => otherId(f, me));
    const users = new Map((await User.find({ _id: { $in: [me, ...friendIds] } }).lean()).map((u) => [String(u._id), u]));
    const meDoc = users.get(me)!;
    const players = await Promise.all([me, ...friendIds].map(async (id) => {
      const u = users.get(id) ?? { _id: id, displayName: 'Former member', username: null };
      return { ...friendShape(u), you: id === me, ...(await compareRow(id, today, month)) };
    }));
    return { date: today, month, players };
  });

  // ---------- Groups ----------
  const tz = z.string().refine((s) => { try { dateInTz(0, s); return true; } catch { return false; } }, 'Unknown timezone');
  const hex = z.string().regex(/^#[0-9a-f]{6}$/i);
  app.post('/groups', A, async (req, reply) => {
    const b = z.object({ name: z.string().trim().min(1).max(60), description: z.string().max(300).optional(), timezone: tz.optional(), mainColor: hex.optional(), accentColor: hex.optional() }).parse(req.body);
    const g = await Group.create({ ...b, ownerId: uid(req), games: GAMES.map((x) => ({ gameId: x.id })) });
    await Membership.create({ groupId: g._id, userId: uid(req), role: 'owner' });
    return reply.code(201).send(g);
  });
  app.get('/groups', A, async (req) => {
    const me = uid(req);
    const ms = await Membership.find({ userId: me }).lean();
    const groups = await Group.find({ _id: { $in: ms.map((m) => m.groupId) } }).lean();
    // The home cards show who is in each group and which games you still owe today, so the list carries those with it.
    return Promise.all(groups.map(async (g) => {
      const today = dateInTz(Date.now(), g.timezone);
      const [mems, mine] = await Promise.all([
        Membership.find({ groupId: g._id }).lean(),
        Submission.find({ groupId: g._id, userId: me, date: today }).select('gameId').lean(),
      ]);
      const users = await User.find({ _id: { $in: mems.map((x) => x.userId) } }).select('displayName').lean();
      const done = new Set(mine.map((s) => s.gameId));
      return {
        ...g, role: ms.find((m) => String(m.groupId) === String(g._id))!.role,
        memberNames: mems.slice(0, 5).map((x) => users.find((u) => String(u._id) === String(x.userId))?.displayName ?? '?'),
        memberCount: mems.length,
        pendingToday: g.games.filter((x: any) => x.active).map((x: any) => x.gameId).filter((id: string) => !done.has(id)),
      };
    }));
  });
  app.get('/groups/:groupId', A, async (req) => {
    const { group, m, groupId } = await member(req);
    const ms = await Membership.find({ groupId }).lean();
    const users = await User.find({ _id: { $in: ms.map((x) => x.userId) } }).select('displayName').lean();
    return { ...group.toObject(), role: m.role, members: ms.map((x) => ({ userId: x.userId, role: x.role, displayName: users.find((u) => String(u._id) === String(x.userId))?.displayName })) };
  });
  app.patch('/groups/:groupId', A, async (req) => {
    const { group } = await member(req, 'admin');
    const b = z.object({ name: z.string().trim().min(1).max(60), description: z.string().max(300), timezone: tz, mainColor: hex, accentColor: hex }).partial().parse(req.body);
    Object.assign(group, b); return group.save();
  });
  app.delete('/groups/:groupId', A, async (req) => {
    const { groupId } = await member(req, 'owner');
    await Promise.all([Submission, Membership, Invitation, Championship].map((M: any) => M.deleteMany({ groupId })));
    await Group.deleteOne({ _id: groupId }); return { ok: true };
  });
  app.post('/groups/:groupId/leave', A, async (req) => {
    const { m } = await member(req);
    if (m.role === 'owner') fail(400, 'Transfer ownership before leaving');
    await m.deleteOne(); return { ok: true };
  });

  // ---------- Invitations & membership ----------
  app.post('/groups/:groupId/invites', A, async (req, reply) => {
    const { groupId } = await member(req, 'admin');
    const inv = await Invitation.create({ groupId, code: randomBytes(5).toString('hex'), createdBy: uid(req), expiresAt: new Date(Date.now() + 7 * 864e5) });
    return reply.code(201).send({ code: inv.code, expiresAt: inv.expiresAt });
  });
  app.post('/groups/join', { ...A, ...strictLimit }, async (req) => {
    const { code } = z.object({ code: z.string().min(4).max(40) }).parse(req.body);
    const inv = await Invitation.findOne({ code, revoked: false });
    if (!inv || (inv.expiresAt && inv.expiresAt < new Date())) fail(404, 'Invalid or expired invite');
    await Membership.updateOne({ groupId: inv!.groupId, userId: uid(req) }, { $setOnInsert: { role: 'member' } }, { upsert: true });
    return { groupId: inv!.groupId };
  });
  // Revoke an invite code (admin+). Codes are multi-use until their 7-day
  // expiry, so a leaked link needs a kill switch: without this, `revoked`
  // could never become true and the only remedy was waiting it out.
  app.delete('/groups/:groupId/invites/:code', A, async (req) => {
    const { groupId } = await member(req, 'admin');
    const { code } = req.params as { code: string };
    const r = await Invitation.updateOne({ groupId, code }, { $set: { revoked: true } });
    if (!r.matchedCount) fail(404, 'Invite not found');
    return { ok: true };
  });
  app.delete('/groups/:groupId/members/:userId', A, async (req) => {
    const { m, groupId } = await member(req, 'admin');
    const userId = (req.params as any).userId as string;
    if (!/^[a-f\d]{24}$/i.test(userId)) fail(404, 'Member not found');
    const target = await Membership.findOne({ groupId, userId });
    if (!target) fail(404, 'Member not found');
    if (target!.role === 'owner' || (target!.role === 'admin' && m.role !== 'owner')) fail(403, 'Insufficient permissions');
    await target!.deleteOne(); return { ok: true };
  });
  app.patch('/groups/:groupId/members/:userId', A, async (req) => {
    const { groupId } = await member(req, 'owner');
    const userId = (req.params as any).userId as string;
    if (!/^[a-f\d]{24}$/i.test(userId)) fail(404, 'Member not found');
    const { role } = z.object({ role: z.enum(['admin', 'member']) }).parse(req.body);
    const t = await Membership.findOne({ groupId, userId });
    if (!t || t.role === 'owner') fail(404, 'Member not found');
    t!.role = role; await t!.save(); return { ok: true };
  });
  app.post('/groups/:groupId/transfer', A, async (req) => {
    const { m, group, groupId } = await member(req, 'owner');
    const { userId } = z.object({ userId: z.string().regex(/^[a-f\d]{24}$/i) }).parse(req.body);
    const t = await Membership.findOne({ groupId, userId });
    if (!t) fail(404, 'Member not found');
    t!.role = 'owner'; m.role = 'admin'; group.ownerId = t!.userId as any;
    await Promise.all([t!.save(), m.save(), group.save()]); return { ok: true };
  });

  // ---------- Group games ----------
  const activeCount = (g: any) => g.games.filter((x: any) => x.active).length;
  app.patch('/groups/:groupId/games', A, async (req) => {
    const { group } = await member(req, 'admin');
    const b = z.object({ gameId: z.string(), active: z.boolean() }).parse(req.body);
    const gs = group.games.find((x) => x.gameId === b.gameId) ?? (getGame(b.gameId) ? group.games[group.games.push({ gameId: b.gameId, active: false, custom: false } as any) - 1] : fail(404, 'Unknown game'));
    gs!.active = b.active;
    if (activeCount(group) < 2) fail(400, 'A group needs at least two enabled games');
    return group.save(); // disabling archives the game; submissions are never deleted
  });
  app.post('/groups/:groupId/games/custom', A, async (req, reply) => {
    const { group } = await member(req, 'admin');
    const b = z.object({ name: z.string().trim().min(1).max(40), description: z.string().max(200).default(''), inputHint: z.string().max(80).default('') }).parse(req.body);
    group.customCounter += 1;
    group.games.push({ gameId: `custom:${group.customCounter}`, active: true, custom: true, ...b } as any);
    return reply.code(201).send(await group.save());
  });

  // ---------- Submissions ----------
  function normalize(gameId: string, raw: unknown): unknown {
    if (typeof raw === 'string') {
      const t = raw.trim();
      if (gameId === 'angle') { const p = t.split(/[\s,]+/); return p.length === 2 ? { part1: /^\d+$/.test(p[0]) ? +p[0] : p[0], part2: /^\d+$/.test(p[1]) ? +p[1] : p[1] } : t; }
      return /^\d+$/.test(t) ? Number(t) : t;
    }
    return raw;
  }
  app.put('/groups/:groupId/submissions', A, async (req) => {
    const { group, groupId } = await member(req);
    const b = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), results: z.record(z.union([z.string().max(100), z.number()])) }).parse(req.body);
    const today = dateInTz(Date.now(), group.timezone);       // group timezone decides "today"
    const date = b.date ?? today;
    if (date > today) fail(400, 'Cannot submit for a future date');
    const saved: Record<string, unknown> = {}, errors: Record<string, string> = {};
    const docs: Record<string, SyncDoc> = {}, cleared: string[] = [];
    for (const [gameId, rawIn] of Object.entries(b.results)) {
      const gs = group.games.find((x) => x.gameId === gameId);
      if (!gs || !gs.active) { errors[gameId] = 'Game is not enabled in this group'; continue; }
      const text = String(typeof rawIn === 'string' ? rawIn : rawIn).trim();
      if (!text) { await Submission.deleteOne({ groupId, userId: uid(req), gameId, date }); cleared.push(gameId); continue; } // blank clears a result
      let doc: SyncDoc;
      if (gs.custom) doc = { raw: text, success: true, points: null };
      else {
        const game = getGame(gameId)!, r = game.validate(normalize(gameId, rawIn));
        if (!r.ok) { errors[gameId] = r.error; continue; }
        doc = { raw: text, value: r.value, success: r.success, points: score(game, r.success, r.value) };
      }
      docs[gameId] = doc;
      saved[gameId] = await Submission.findOneAndUpdate({ groupId, userId: uid(req), gameId, date }, { $set: { ...doc, scoringVersion: 1 } }, { upsert: true, new: true }); // unique key => update, never duplicate
    }
    const { synced, skipped } = await syncSubmissions(uid(req), groupId, date, docs, cleared);
    return { date, saved, errors, synced, skipped };
  });
  app.get('/groups/:groupId/submissions', A, async (req) => {
    const { groupId } = await member(req);
    const q = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query);
    const filter: any = { groupId, userId: uid(req), ...(q.date ? { date: q.date } : {}) };
    const [items, total] = await Promise.all([Submission.find(filter).sort({ date: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(), Submission.countDocuments(filter)]);
    return { items, total, page: q.page, limit: q.limit };
  });

  // ---------- Streaks (derived from submissions, never cached) ----------
  app.get('/groups/:groupId/streaks', A, async (req) => {
    const { group, groupId } = await member(req);
    const today = dateInTz(Date.now(), group.timezone);
    const active = new Set(group.games.filter((x) => x.active).map((x) => x.gameId));
    const subs = (await Submission.find({ groupId }).select('userId gameId date').lean()).filter((s) => active.has(s.gameId));
    const me = uid(req), perGame: Record<string, any> = {};
    for (const gameId of active) perGame[gameId] = {
      group: computeStreaks(subs.filter((s) => s.gameId === gameId).map((s) => s.date), today),
      you: computeStreaks(subs.filter((s) => s.gameId === gameId && String(s.userId) === me).map((s) => s.date), today),
    };
    return { today, overall: computeStreaks(subs.map((s) => s.date), today), perGame };
  });

  // ---------- Activity heatmap (last 53 weeks, per day: your results, everyone's results, distinct players) ----------
  app.get('/groups/:groupId/activity', A, async (req) => {
    const { group, groupId } = await member(req);
    const today = dateInTz(Date.now(), group.timezone);
    const since = addDays(today, -371);
    const active = new Set(group.games.filter((x) => x.active).map((x) => x.gameId));
    const rows = (await Submission.find({ groupId, date: { $gte: since } }).select('userId gameId date').lean()).filter((s) => active.has(s.gameId));
    const me = uid(req), days: Record<string, { you: number; group: number; players: number }> = {}, seen: Record<string, Set<string>> = {};
    for (const r of rows) {
      const d = (days[r.date] ??= { you: 0, group: 0, players: 0 }), u = String(r.userId);
      d.group++; if (u === me) d.you++;
      (seen[r.date] ??= new Set()).add(u); d.players = seen[r.date].size;
    }
    return { today, since, members: await Membership.countDocuments({ groupId }), days };
  });

  // ---------- Championships ----------
  const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
  async function standings(groupId: string, m: string) {
    const rows = await Submission.find({ groupId, date: { $regex: `^${m}-` }, points: { $ne: null } }).lean();
    const list = standingsForMonth(rows.map((r) => ({ userId: String(r.userId), gameId: r.gameId, date: r.date, points: r.points as number, submittedAt: new Date((r as any).updatedAt).getTime() })), m);
    const users = await User.find({ _id: { $in: list.map((s) => s.userId) } }).select('displayName').lean();
    return list.map((s) => ({ ...s, displayName: users.find((u) => String(u._id) === s.userId)?.displayName ?? 'Former member' }));
  }
  app.get('/groups/:groupId/championships', A, async (req) => {
    const { groupId } = await member(req);
    return Championship.find({ groupId }).sort({ month: -1 }).lean();
  });
  app.get('/groups/:groupId/championships/:month', A, async (req) => {
    const { group, groupId } = await member(req);
    const m = month.parse((req.params as any).month);
    const current = dateInTz(Date.now(), group.timezone).slice(0, 7);
    if (m >= current) return { month: m, final: false, standings: await standings(groupId, m) };
    // Completed months are archived once, with the scoring version used, and then read back unchanged.
    let arch = await Championship.findOne({ groupId, month: m });
    if (!arch) {
      const st = await standings(groupId, m);
      arch = await Championship.findOneAndUpdate({ groupId, month: m }, { $setOnInsert: { standings: st, championId: st[0]?.userId ?? null, scoringVersion: 1 } }, { upsert: true, new: true });
    }
    return { month: m, final: true, championId: arch!.championId, scoringVersion: arch!.scoringVersion, standings: arch!.standings };
  });

  return app;
}
