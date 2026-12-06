import { motion } from 'framer-motion';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Avatar, Btn, ConfirmBtn, Err, Field, Icon, useAction, useToast } from './ui';
import type { CatalogGame, Compare, ComparePlayer, Friend, FriendRequests, User } from './types';

const gameMeta = (cat: CatalogGame[], id: string) => cat.find((x) => x.id === id) ?? { name: id, icon: 'sparkles' };

// ------------------------------------------------------------- claim a username
function ClaimUsername({ user, setUser }: { user: User; setUser: (u: User) => void }) {
  const [name, setName] = useState('');
  const [avail, setAvail] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const { err, busy, run, setErr } = useAction();
  const toast = useToast();
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const check = (v: string) => {
    setName(v); setAvail(null); setErr('');
    if (timer.current) clearTimeout(timer.current);
    const clean = v.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(clean)) return;
    setChecking(true);
    timer.current = window.setTimeout(async () => {
      try { setAvail((await api('GET', `/users/username/${clean}/available`)).available); } catch { setAvail(null); }
      setChecking(false);
    }, 350);
  };
  const valid = /^[a-z0-9_]{3,20}$/.test(name.trim().toLowerCase());
  return <motion.div className="glass empty" initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} transition={{ delay: 0.15 }}>
    <span className="empty-ico"><Icon name="user" size={30} /></span>
    <h2>Claim a username</h2>
    <p className="mute">Friends find you by username, not email. Pick one to unlock friend requests and comparisons.</p>
    <div style={{ width: '100%', maxWidth: 360 }}>
      <Field label="Username"><input className="input" value={name} maxLength={20} placeholder="3-20 lowercase letters, numbers or _" autoComplete="off" onChange={(e) => check(e.target.value)} /></Field>
      {name && valid && !checking && avail === true && <p className="ok">@{name.trim().toLowerCase()} is available</p>}
      {name && valid && !checking && avail === false && <p className="err">That username is taken</p>}
      {name && !valid && <p className="err">3-20 lowercase letters, numbers or _</p>}
      <Err e={err} />
      <Btn variant="primary" className="block" busy={busy} disabled={!valid || avail === false} onClick={() => run(async () => {
        const u = await api('PATCH', '/users/me', { username: name.trim().toLowerCase() });
        setUser(u); toast('Username claimed');
      })}>Claim username</Btn>
    </div>
  </motion.div>;
}

// ------------------------------------------------------------- friends view
export function FriendsView({ user, setUser, cat }: { user: User; setUser: (u: User) => void; cat: CatalogGame[] }) {
  const [requests, setRequests] = useState<FriendRequests | null>(null);
  const [friends, setFriends] = useState<Friend[] | null>(null);
  const [compare, setCompare] = useState<Compare | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [addName, setAddName] = useState('');
  const { err, busy, run, setErr } = useAction();
  const toast = useToast();

  const load = useCallback(async () => {
    const [r, f, c] = await Promise.all([api('GET', '/friends/requests'), api('GET', '/friends'), api('GET', '/friends/compare')]);
    setRequests(r); setFriends(f); setCompare(c);
  }, []);
  useEffect(() => { if (user.username) load().catch((e) => setErr(e.message)); }, [user.username, load]);

  if (!user.username) return <ClaimUsername user={user} setUser={setUser} />;

  const me = compare?.players.find((p) => p.you);
  const others = compare?.players.filter((p) => !p.you) ?? [];
  const h2h = sel ? compare?.players.find((p) => p.userId === sel) : null;
  const cell = (e?: { raw: string; points: number }) => (e
    ? <><b>{e.raw}</b><span className="pts">+{e.points} pts</span></>
    : <span className="mute">—</span>);

  return <>
    <h2 className="section">Add a friend</h2>
    <div className="glass add-friend">
      <input className="input" value={addName} maxLength={20} placeholder="Their username" autoComplete="off" aria-label="Friend's username"
        onChange={(e) => setAddName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && addName.trim()) (e.target as HTMLInputElement).blur(); }} />
      <Btn variant="primary" busy={busy} disabled={!addName.trim()} onClick={() => run(async () => {
        await api('POST', '/friends/request', { username: addName });
        setAddName(''); toast('Request sent'); await load();
      })}><Icon name="plus" size={16} />Send request</Btn>
    </div>
    <p className="mute fine">They’ll see the request here. Only accepted friends can see each other’s scores.</p>
    <Err e={err} />

    {requests && (requests.incoming.length > 0 || requests.outgoing.length > 0) && <>
      <h2 className="section">Requests</h2>
      <div className="members">
        {requests.incoming.map((r) => <div key={r.id} className="member"><div className="member-row">
          <Avatar name={r.user.displayName} size={32} /><b>{r.user.displayName}<small className="mute"> @{r.user.username}</small></b>
          <span className="chip">wants to add you</span></div>
          <div className="member-actions">
            <Btn variant="primary" onClick={() => run(async () => { await api('POST', `/friends/requests/${r.id}/accept`); toast('Friend added'); await load(); })}>Accept</Btn>
            <Btn onClick={() => run(async () => { await api('POST', `/friends/requests/${r.id}/decline`); await load(); })}>Decline</Btn>
          </div></div>)}
        {requests.outgoing.map((r) => <div key={r.id} className="member"><div className="member-row">
          <Avatar name={r.user.displayName} size={32} /><b>{r.user.displayName}<small className="mute"> @{r.user.username}</small></b>
          <span className="chip">requested</span></div></div>)}
      </div>
    </>}

    <h2 className="section">Your friends</h2>
    {friends === null && <p className="mute">Loading…</p>}
    {friends && friends.length === 0 && <div className="glass empty small"><Icon name="users" size={28} /><p className="mute">No friends yet.<br />Add someone by username to compare scores without sharing a group.</p></div>}
    {friends && friends.length > 0 && <div className="members">
      {friends.map((f) => <div key={f.userId} className="member" data-open={sel === f.userId || undefined}>
        <button className="member-row" onClick={() => setSel(sel === f.userId ? null : f.userId)}>
          <Avatar name={f.displayName} size={32} /><b>{f.displayName}<small className="mute"> @{f.username}</small></b>
          <span className="chip">{sel === f.userId ? 'Comparing' : 'Compare'}</span><Icon name="next" size={16} className="chev" />
        </button>
        {sel === f.userId && <motion.div className="member-actions" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }}>
          <ConfirmBtn label="Confirm unfriend" onConfirm={() => run(async () => { await api('DELETE', `/friends/${f.userId}`); setSel(null); toast('Unfriended'); await load(); })}>Unfriend</ConfirmBtn>
        </motion.div>}
      </div>)}
    </div>}

    {h2h && me && <HeadToHead me={me} f={h2h} cat={cat} onClose={() => setSel(null)} />}

    <h2 className="section">Today</h2>
    {compare === null && <p className="mute">Loading…</p>}
    {compare && compare.players.length <= 1 && <div className="glass empty small"><Icon name="users" size={28} /><p className="mute">No one to compare with yet.<br />Add a friend above and their scores will show up here.</p></div>}
    {compare && compare.players.length > 1 && <div className="glass cmp-wrap"><table className="cmp">
      <thead><tr><th>Game</th><th>You</th>{others.map((p) => <th key={p.userId}>{p.displayName}</th>)}</tr></thead>
      <tbody>{cat.map((g) => <tr key={g.id}>
        <td><span className="cmp-game"><Icon name={g.icon} size={15} />{g.name}</span></td>
        {compare.players.map((p) => <td key={p.userId}>{cell(p.today[g.id])}</td>)}
      </tr>)}</tbody>
    </table></div>}
  </>;
}

// ------------------------------------------------------------- head-to-head
function HeadToHead({ me, f, cat, onClose }: { me: ComparePlayer; f: ComparePlayer; cat: CatalogGame[]; onClose: () => void }) {
  return <motion.div className="glass h2h" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}>
    <div className="h2h-head"><h3>You vs {f.displayName}</h3><button className="link" onClick={onClose}>Close</button></div>
    <div className="h2h-rows">
      {cat.map((g) => {
        const a = me.today[g.id], b = f.today[g.id];
        return <div className="h2h-row" key={g.id}>
          <span className="cmp-game"><Icon name={g.icon} size={15} />{g.name}</span>
          <span className={a && b && a.points > b.points ? 'win' : ''}>{a ? `${a.raw} · +${a.points}` : '—'}</span>
          <span className={a && b && b.points > a.points ? 'win' : ''}>{b ? `${b.raw} · +${b.points}` : '—'}</span>
        </div>;
      })}
    </div>
    <div className="mini-stats">
      <div><b className="num">{me.streak.current}</b><span>your day streak</span></div>
      <div><b className="num">{f.streak.current}</b><span>{f.displayName}’s day streak</span></div>
      <div><b className="num">{me.monthPoints}</b><span>your points this month</span></div>
      <div><b className="num">{f.monthPoints}</b><span>{f.displayName}’s points this month</span></div>
    </div>
  </motion.div>;
}
