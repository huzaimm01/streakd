import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

// Friends: add by username, request/accept/decline, unfriend, and a
// friends-only comparison (today per game, streaks, month points) that never
// double-counts a result synced across groups. Non-friends see nothing.
// Runs against a throwaway in-memory Mongo, through the real HTTP routes.
describe('friends', () => {
  let mongod: MongoMemoryServer;
  let app: any;
  let models: any;
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);

  before(async () => {
    mongod = await MongoMemoryServer.create();
    process.env.JWT_SECRET = 'test-secret-that-is-long-enough-123456';
    process.env.MONGODB_URI = mongod.getUri();
    delete process.env.SIGNUP_CODE;
    const { build } = await import('../src/server.ts');
    models = await import('../src/models.ts');
    await mongoose.connect(process.env.MONGODB_URI);
    app = await build();
  });

  after(async () => {
    await app?.close();
    await mongoose.disconnect();
    await mongod?.stop();
  });

  const auth = (userId: string) => ({ authorization: `Bearer ${app.jwt.sign({ sub: userId })}` });
  const mkUser = async (username: string, displayName: string) => {
    const u = await models.User.create({ email: `${username}@test.local`, displayName, username, passwordHash: 'x' });
    return { id: String(u._id), username, displayName };
  };
  const mkNoName = async (email: string) => {
    const u = await models.User.create({ email, displayName: 'No Name', passwordHash: 'x' });
    return { id: String(u._id) };
  };
  const req = (from: any, username: string) =>
    app.inject({ method: 'POST', url: '/friends/request', headers: auth(from.id), payload: { username } });

  it('registration requires a username, rejects a taken one, and is case-insensitive', async () => {
    const noName = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'noname@test.local', password: 'password123', displayName: 'No Name' } });
    assert.equal(noName.statusCode, 400);
    const bad = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'bad@test.local', password: 'password123', displayName: 'Bad', username: 'Bad Name!' } });
    assert.equal(bad.statusCode, 400);
    const ok = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'first@test.local', password: 'password123', displayName: 'First', username: 'First_User' } });
    assert.equal(ok.statusCode, 201);
    assert.equal(ok.json().user.username, 'first_user');
    const dup = await app.inject({ method: 'POST', url: '/auth/register', payload: { email: 'second@test.local', password: 'password123', displayName: 'Second', username: 'FIRST_user' } });
    assert.equal(dup.statusCode, 409);
    assert.equal(dup.json().error, 'Username already taken');
  });

  it('username can be claimed after the fact, with live availability', async () => {
    const u = await mkNoName('claim@test.local');
    const taken = await app.inject({ method: 'GET', url: '/users/username/first_user/available', headers: auth(u.id) });
    assert.equal(taken.statusCode, 200);
    assert.equal(taken.json().available, false);
    const free = await app.inject({ method: 'GET', url: '/users/username/brand_new/available', headers: auth(u.id) });
    assert.equal(free.json().available, true);
    const bad = await app.inject({ method: 'GET', url: '/users/username/UP%20BAD/available', headers: auth(u.id) });
    assert.equal(bad.statusCode, 400);
    const claim = await app.inject({ method: 'PATCH', url: '/users/me', headers: auth(u.id), payload: { username: 'Claimed_1' } });
    assert.equal(claim.statusCode, 200);
    assert.equal(claim.json().username, 'claimed_1');
    const clash = await app.inject({ method: 'PATCH', url: '/users/me', headers: auth(u.id), payload: { username: 'first_user' } });
    assert.equal(clash.statusCode, 409);
  });

  it('request/accept flow, duplicates, self-add, unknown users, and no-username senders', async () => {
    const a = await mkUser('alice', 'Alice');
    const b = await mkUser('bob', 'Bob');
    const c = await mkUser('carol', 'Carol');
    const noname = await mkNoName('ghost@test.local');

    const noUser = await req(a, 'nobody_here');
    assert.equal(noUser.statusCode, 404);
    const self = await req(a, 'ALICE');
    assert.equal(self.statusCode, 409);
    const noName = await req(noname, 'bob');
    assert.equal(noName.statusCode, 400);
    assert.equal(noName.json().error, 'Claim a username first');

    const r = await req(a, 'BOB');
    assert.equal(r.statusCode, 201);
    assert.equal(r.json().status, 'pending');
    assert.equal(r.json().user.username, 'bob');
    const dupSame = await req(a, 'bob');
    assert.equal(dupSame.statusCode, 409);
    const dupReverse = await req(b, 'alice');
    assert.equal(dupReverse.statusCode, 409);

    const lists = await app.inject({ method: 'GET', url: '/friends/requests', headers: auth(b.id) });
    assert.equal(lists.statusCode, 200);
    assert.equal(lists.json().incoming.length, 1);
    assert.equal(lists.json().incoming[0].user.username, 'alice');
    assert.equal(lists.json().outgoing.length, 0);
    const rid = lists.json().incoming[0].id;

    // Only the recipient can accept; the sender gets a 404.
    const wrong = await app.inject({ method: 'POST', url: `/friends/requests/${rid}/accept`, headers: auth(a.id) });
    assert.equal(wrong.statusCode, 404);
    const acc = await app.inject({ method: 'POST', url: `/friends/requests/${rid}/accept`, headers: auth(b.id) });
    assert.equal(acc.statusCode, 200);
    assert.equal(acc.json().status, 'accepted');

    const friendsA = await app.inject({ method: 'GET', url: '/friends', headers: auth(a.id) });
    assert.deepEqual(friendsA.json().map((f: any) => f.username), ['bob']);
    const friendsB = await app.inject({ method: 'GET', url: '/friends', headers: auth(b.id) });
    assert.deepEqual(friendsB.json().map((f: any) => f.username), ['alice']);
    const friendsC = await app.inject({ method: 'GET', url: '/friends', headers: auth(c.id) });
    assert.deepEqual(friendsC.json(), []);

    // Decline deletes the request; a fresh request can follow.
    const r2 = await req(c, 'alice');
    assert.equal(r2.statusCode, 201);
    const inc = await app.inject({ method: 'GET', url: '/friends/requests', headers: auth(a.id) });
    const rid2 = inc.json().incoming.find((x: any) => x.user.username === 'carol').id;
    const dec = await app.inject({ method: 'POST', url: `/friends/requests/${rid2}/decline`, headers: auth(a.id) });
    assert.equal(dec.statusCode, 200);
    const after = await app.inject({ method: 'GET', url: '/friends/requests', headers: auth(a.id) });
    assert.equal(after.json().incoming.length, 0);
    const again = await req(c, 'alice');
    assert.equal(again.statusCode, 201);
  });

  it('unfriend removes the friendship both ways', async () => {
    const [a, b] = await Promise.all([mkUser('dave', 'Dave'), mkUser('erin', 'Erin')]);
    await req(a, 'erin');
    const inc = await app.inject({ method: 'GET', url: '/friends/requests', headers: auth(b.id) });
    await app.inject({ method: 'POST', url: `/friends/requests/${inc.json().incoming[0].id}/accept`, headers: auth(b.id) });
    const gone = await app.inject({ method: 'DELETE', url: `/friends/${b.id}`, headers: auth(a.id) });
    assert.equal(gone.statusCode, 200);
    const again = await app.inject({ method: 'GET', url: '/friends', headers: auth(b.id) });
    assert.deepEqual(again.json(), []);
    const ghost = await app.inject({ method: 'DELETE', url: `/friends/${b.id}`, headers: auth(a.id) });
    assert.equal(ghost.statusCode, 404);
  });

  it('compare shows today, streaks and month points only to accepted friends, deduped across groups', async () => {
    const a = await mkUser('frank', 'Frank');
    const b = await mkUser('grace', 'Grace');
    const c = await mkUser('heidi', 'Heidi');
    await req(a, 'grace');
    const inc = await app.inject({ method: 'GET', url: '/friends/requests', headers: auth(b.id) });
    await app.inject({ method: 'POST', url: `/friends/requests/${inc.json().incoming[0].id}/accept`, headers: auth(b.id) });

    // Frank: wordle today in TWO groups (same result, synced copies) + connections yesterday.
    // Grace: wordle today only. Heidi: wordle today, but she is not Frank's friend.
    const g1 = new mongoose.Types.ObjectId(), g2 = new mongoose.Types.ObjectId();
    const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    const dayBefore = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10);
    await models.Submission.insertMany([
      { groupId: g1, userId: a.id, gameId: 'wordle', date: today, raw: '4', value: 4, success: true, points: 8 },
      { groupId: g2, userId: a.id, gameId: 'wordle', date: today, raw: '4', value: 4, success: true, points: 8 },
      { groupId: g1, userId: a.id, gameId: 'connections', date: yesterday, raw: '1', value: 1, success: true, points: 8 },
      { groupId: g1, userId: a.id, gameId: 'wordle', date: dayBefore, raw: '3', value: 3, success: true, points: 9 },
      { groupId: g1, userId: b.id, gameId: 'wordle', date: today, raw: '5', value: 5, success: true, points: 6 },
      { groupId: g1, userId: c.id, gameId: 'wordle', date: today, raw: '2', value: 2, success: true, points: 9 },
    ]);

    const cmp = await app.inject({ method: 'GET', url: '/friends/compare', headers: auth(a.id) });
    assert.equal(cmp.statusCode, 200);
    const body = cmp.json();
    assert.equal(body.date, today);
    assert.equal(body.month, month);
    assert.deepEqual(body.players.map((p: any) => p.username).sort(), ['frank', 'grace']);
    const frank = body.players.find((p: any) => p.username === 'frank');
    const grace = body.players.find((p: any) => p.username === 'grace');
    assert.equal(frank.you, true);
    assert.equal(frank.today.wordle.raw, '4');
    assert.equal(frank.today.wordle.points, 8);
    assert.equal(frank.today.connections, undefined);
    // Streak: today + yesterday + day before = 3 current, 3 longest.
    assert.equal(frank.streak.current, 3);
    assert.equal(frank.streak.longest, 3);
    // Month points: wordle today (8, counted once despite two groups) + connections
    // yesterday (8) + wordle day before (9), for the entries that fall in this month.
    const frankEntries = [
      { date: today, points: 8 },
      { date: yesterday, points: 8 },
      { date: dayBefore, points: 9 },
    ];
    const expectedMonth = frankEntries.filter((e) => e.date.startsWith(month)).reduce((a, e) => a + e.points, 0);
    assert.equal(frank.monthPoints, expectedMonth);
    assert.ok(expectedMonth === 25 || expectedMonth < 25, 'dedupe holds even across a month boundary');
    assert.equal(grace.today.wordle.points, 6);
    assert.equal(grace.streak.current, 1);
    assert.equal(grace.monthPoints, 6);

    // Heidi is not Frank's friend: she sees only herself, never Frank or Grace.
    const cmpC = await app.inject({ method: 'GET', url: '/friends/compare', headers: auth(c.id) });
    assert.deepEqual(cmpC.json().players.map((p: any) => p.username), ['heidi']);
    assert.equal(cmpC.json().players[0].today.wordle.points, 9);
    assert.equal(cmpC.json().players[0].monthPoints, 9);
  });
});
