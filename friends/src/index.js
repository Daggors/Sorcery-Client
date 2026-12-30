// Friends and messages for Sorcery Client. Runs on Cloudflare's free plan.
//
// One object, the Hub, holds every open connection and a small database. The game and the launcher talk to it over a WebSocket with short JSON messages.
// Who somebody is gets checked with Mojang, the same way a Minecraft server does it: the player's own computer tells Mojang "I'm joining <code>", and the Hub asks
// Mojang who joined with that code. Nobody's password or sign-in ever comes here.
import { DurableObject } from 'cloudflare:workers';

const DAY = 86400000, KEEP = 30 * DAY, TOKEN = 60 * DAY, CHECK = 14 * DAY;
const MOST = { friends: 200, asks: 50, groups: 30, members: 20, text: 400, page: 40, perChat: 500, sockets: 4, waiting: 5 };
const ID = /^[0-9a-f]{32}$/, NAME = /^\w{1,16}$/, CHAT = /^(d[0-9a-f]{64}|g[0-9a-f]{20})$/;
const ADDRESS = /^[A-Za-z0-9._\-]{1,100}(:\d{1,5})?$/;

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname;
    if (path === '/') return new Response('Sorcery friends is running.\n', { headers: { 'content-type': 'text/plain; charset=utf-8' } });
    if (path !== '/ws') return new Response('Not here\n', { status: 404 });
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('This is for the game\n', { status: 426 });
    if (req.headers.has('origin')) return new Response('Not from a web page\n', { status: 403 });
    return env.HUB.get(env.HUB.idFromName('main')).fetch(req);
  },
};

const hex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
/** Without control characters, Minecraft's color codes and the marks that turn text around. */
const clean = (s, max) => typeof s !== 'string' ? '' : [...s.replace(/§./gu, '').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu, c => c === '\u200d' ? c : ' ').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
/** Numbers are often somebody's home. They are only shared when a player sends an invite. */
const isPublic = a => ADDRESS.test(a) && a.includes('.') && !/^[\d.]+(:\d+)?$/.test(a) && !/\.(local|lan|home|internal)(:\d+)?$/i.test(a);
const direct = (a, b) => 'd' + [a, b].sort().join('');

/** Something the player should read. */
class No extends Error {}

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql; this.pace = new Map();
    /** Who is connected. Built again when the Hub wakes up. */ this.live = new Map(); for (const w of ctx.getWebSockets()) { const a = w.deserializeAttachment(); if (a?.id) this.put(a.id, w); }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, low TEXT UNIQUE, seen INTEGER NOT NULL, hide INTEGER NOT NULL DEFAULT 0, place INTEGER NOT NULL DEFAULT 1, asks INTEGER NOT NULL DEFAULT 1) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, id TEXT NOT NULL, made INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS friends (a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (a, b)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS asks (a TEXT NOT NULL, b TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (a, b)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS asks_b ON asks (b);
      CREATE TABLE IF NOT EXISTS blocks (a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY (a, b)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS members (chat TEXT NOT NULL, id TEXT NOT NULL, read INTEGER NOT NULL DEFAULT 0, since INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat, id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS members_id ON members (id);
      CREATE TABLE IF NOT EXISTS msgs (n INTEGER PRIMARY KEY AUTOINCREMENT, chat TEXT NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL, addr TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS msgs_chat ON msgs (chat, n);
    `);
    // answered without waking anything up, so a connection that only stays open costs nothing
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }
  all(q, ...v) { return this.sql.exec(q, ...v).toArray(); }
  one(q, ...v) { return this.all(q, ...v)[0]; }

  // ---- connections
  async fetch(req) {
    const ip = req.headers.get('cf-connecting-ip') || '', now = Date.now(); let waiting = 0;
    for (const w of this.ctx.getWebSockets()) { const a = w.deserializeAttachment(); if (a?.id) continue; if (!a || now - a.t > 60000) this.shut(w, 4000, 'Too slow'); else if (a.ip === ip) waiting++; }
    if (waiting >= MOST.waiting) return new Response('Too many\n', { status: 429 });
    const [mine, theirs] = Object.values(new WebSocketPair()), code = hex(20);
    this.ctx.acceptWebSocket(theirs); theirs.serializeAttachment({ code, t: now, ip }); this.send(theirs, { t: 'hi', v: 1, code });
    if (await this.ctx.storage.getAlarm() == null) await this.ctx.storage.setAlarm(now + DAY / 2);
    return new Response(null, { status: 101, webSocket: mine });
  }
  send(w, o) { try { w.send(JSON.stringify(o)); } catch { /* it's closing */ } }
  shut(w, code, why) { try { w.close(code, why); } catch { /* already */ } }
  /** The open connections of a player. */
  of(id) { return [...this.live.get(id) || []].filter(w => w.readyState === 1); }
  put(id, w) { let l = this.live.get(id); if (!l) this.live.set(id, l = new Set()); l.add(w); }
  away(id, w) { const l = this.live.get(id); l?.delete(w); if (l && !l.size) this.live.delete(id); }
  tell(id, o) { for (const w of this.of(id)) this.send(w, o); }

  async webSocketMessage(w, raw) {
    if (typeof raw !== 'string' || raw.length > 4000) return this.shut(w, 4001, 'Too big'); const a = w.deserializeAttachment(); if (!a) return;
    if (!this.allow(a.id || a.code, 'any', 30, 6)) return this.shut(w, 4008, 'Too fast');
    let o; try { o = JSON.parse(raw); } catch { return this.shut(w, 4002, 'Not JSON'); } if (!o || typeof o !== 'object') return;
    try { if (!a.id) return await this.login(w, a, o); const f = Object.hasOwn(DO, o.t) && DO[o.t]; if (!f) throw new No('This version can’t do that'); const r = await f.call(this, a.id, o, w, a); if (o.n !== undefined) this.send(w, { t: 'ok', n: o.n, ...(r || {}) }); }
    catch (e) { if (!(e instanceof No)) console.error(o.t, e); this.send(w, { t: 'no', n: o.n, why: e instanceof No ? e.message : 'Something went wrong. Try again.' }); }
  }
  async webSocketClose(w) { this.left(w); } async webSocketError(w) { this.left(w); }
  left(w) { const a = w.deserializeAttachment(); this.shut(w, 1000, ''); if (!a?.id) return; this.away(a.id, w); if (!this.of(a.id).length) this.sql.exec('UPDATE users SET seen = ? WHERE id = ?', Date.now(), a.id); this.shout(a.id); }
  /** A bucket that fills up again: at most `room` at once and `rate` a second. */
  allow(who, what, room, rate) { const k = what + who, now = Date.now(), b = this.pace.get(k) || { v: room, t: now }; b.v = Math.min(room, b.v + (now - b.t) / 1000 * rate); b.t = now; if (this.pace.size > 5000) this.pace.clear(); this.pace.set(k, b); if (b.v < 1) return false; b.v--; return true; }

  // ---- who are you?
  async login(w, a, o) {
    if (o.t === 'token' && typeof o.token === 'string' && o.token.length < 100) {
      const h = await sha(o.token), t = this.one('SELECT id, made FROM tokens WHERE hash = ?', h), u = t && this.one('SELECT name FROM users WHERE id = ?', t.id);
      if (!u || Date.now() - t.made > CHECK || NAME.test(o.name || '') && o.name !== u.name) return this.send(w, { t: 'again' }); return this.enter(w, a, t.id, o);
    }
    if (o.t !== 'join' || !NAME.test(o.name || '')) return this.shut(w, 4003, 'Sign in first'); if (a.busy) return; a.busy = true; w.serializeAttachment(a); let p = null;
    try { const r = await fetch(`${this.env.MOJANG || 'https://sessionserver.mojang.com'}/session/minecraft/hasJoined?username=${encodeURIComponent(o.name)}&serverId=${a.code}`, { headers: { 'user-agent': 'SorceryFriends/1' }, signal: AbortSignal.timeout(10000) }); if (r.status === 200) p = await r.json(); else if (r.status !== 204) { console.error('Mojang', r.status); return this.send(w, { t: 'out', why: 'Minecraft’s servers are busy', later: true }), this.shut(w, 4010, 'Later'); } }
    catch (e) { console.error('Mojang', e); this.send(w, { t: 'out', why: 'Can’t reach Minecraft’s servers', later: true }); return this.shut(w, 4010, 'Later'); }
    if (!p || !ID.test(p.id || '') || !NAME.test(p.name || '')) { this.send(w, { t: 'out', why: 'Minecraft doesn’t know this sign-in' }); return this.shut(w, 4003, 'Not signed in'); }
    // a name belongs to whoever has it now
    this.sql.exec('UPDATE users SET low = NULL WHERE low = ? AND id <> ?', p.name.toLowerCase(), p.id); this.sql.exec('INSERT INTO users (id, name, low, seen) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET name = excluded.name, low = excluded.low', p.id, p.name, p.name.toLowerCase(), Date.now());
    const token = hex(32); this.sql.exec('INSERT INTO tokens (hash, id, made) VALUES (?, ?, ?)', await sha(token), p.id, Date.now()); this.enter(w, a, p.id, o, token);
  }
  enter(w, a, id, o, token) {
    const old = this.of(id); for (const x of old.slice(0, Math.max(0, old.length - MOST.sockets + 1))) this.shut(x, 4009, 'Opened somewhere else');
    const from = o.from === 'launcher' ? 'launcher' : 'game'; w.serializeAttachment({ id, from, t: a.t, kind: from === 'launcher' ? 'launcher' : 'menu', addr: '' }); this.put(id, w); this.send(w, { t: 'me', ...(token ? { token } : {}), ...this.everything(id) }); this.shout(id);
  }

  // ---- what others see
  /** How somebody is doing. The game counts for more than the launcher. */
  person(id) {
    const u = this.one('SELECT name, seen, hide, place FROM users WHERE id = ?', id); if (!u) return null; const l = this.of(id).map(w => w.deserializeAttachment()), a = l.find(x => x.from === 'game' && x.kind !== 'menu') || l.find(x => x.from === 'game') || l[0];
    if (!a || u.hide) return { id, name: u.name, on: false, seen: u.hide ? 0 : u.seen }; return { id, name: u.name, on: true, kind: u.place ? a.kind : a.from === 'launcher' ? 'launcher' : 'on', addr: u.place ? a.addr : '' };
  }
  /** Tells all friends how somebody is doing. */
  shout(id) { const f = this.all('SELECT b FROM friends WHERE a = ?', id).filter(x => this.of(x.b).length); if (!f.length) return; const p = this.person(id); if (p) for (const x of f) this.tell(x.b, { t: 'friend', p }); }
  tag(id) { const u = this.one('SELECT name FROM users WHERE id = ?', id); return { id, name: u?.name || '?' }; }
  asks(id) { return { in: this.all('SELECT a FROM asks WHERE b = ? ORDER BY at DESC', id).map(x => this.tag(x.a)), out: this.all('SELECT b FROM asks WHERE a = ? ORDER BY at DESC', id).map(x => this.tag(x.b)) }; }
  blocked(id) { return this.all('SELECT b FROM blocks WHERE a = ?', id).map(x => this.tag(x.b)); }
  isFriend(a, b) { return !!this.one('SELECT 1 AS x FROM friends WHERE a = ? AND b = ?', a, b); } isBlocked(a, b) { return !!this.one('SELECT 1 AS x FROM blocks WHERE a = ? AND b = ?', a, b); }
  msg(m) { return { n: m.n, who: m.who, at: m.at, text: m.text, ...(m.addr ? { addr: m.addr } : {}) }; }
  /** May they read and write here? */
  inside(id, chat) { if (!CHAT.test(chat || '')) return false; if (chat[0] === 'g') return !!this.one('SELECT 1 AS x FROM members WHERE chat = ? AND id = ?', chat, id); const a = chat.slice(1, 33), b = chat.slice(33); return a === id ? this.isFriend(id, b) : b === id && this.isFriend(id, a); }
  chat(id, chat) {
    const at = this.one('SELECT read, since FROM members WHERE chat = ? AND id = ?', chat, id), r = at?.read || 0, last = this.one('SELECT * FROM msgs WHERE chat = ? AND n > ? AND who NOT IN (SELECT b FROM blocks WHERE a = ?) ORDER BY n DESC LIMIT 1', chat, at?.since || 0, id), c = { id: chat, unread: this.one('SELECT COUNT(*) AS c FROM (SELECT 1 FROM msgs WHERE chat = ? AND n > ? AND who <> ? AND who NOT IN (SELECT b FROM blocks WHERE a = ?) LIMIT 100)', chat, r, id, id).c, ...(last ? { last: this.msg(last) } : {}) };
    if (chat[0] === 'd') return { ...c, with: chat.slice(1, 33) === id ? chat.slice(33) : chat.slice(1, 33) }; const g = this.one('SELECT name, owner FROM groups WHERE id = ?', chat); return { ...c, name: g.name, owner: g.owner, members: this.all('SELECT id FROM members WHERE chat = ?', chat).map(m => this.tag(m.id)) };
  }
  everything(id) {
    const u = this.one('SELECT name, hide, place, asks FROM users WHERE id = ?', id), f = this.all('SELECT b FROM friends WHERE a = ?', id).map(x => x.b);
    return { id, name: u.name, set: { hide: !!u.hide, place: !!u.place, asks: !!u.asks }, friends: f.map(x => this.person(x)).filter(Boolean), asks: this.asks(id), blocked: this.blocked(id), chats: [...f.map(x => this.chat(id, direct(id, x))).filter(c => c.last), ...this.all("SELECT chat FROM members WHERE id = ? AND chat LIKE 'g%'", id).map(x => this.chat(id, x.chat))] };
  }
  become(a, b) {
    for (const [x, y] of [[a, b], [b, a]]) { if (this.one('SELECT COUNT(*) AS c FROM friends WHERE a = ?', x).c >= MOST.friends) throw new No(x === a ? 'Your friends list is full' : 'Their friends list is full'); }
    this.sql.exec('DELETE FROM asks WHERE a = ? AND b = ? OR a = ? AND b = ?', a, b, b, a); for (const [x, y] of [[a, b], [b, a]]) { this.sql.exec('INSERT OR IGNORE INTO friends (a, b) VALUES (?, ?)', x, y); this.sql.exec('INSERT OR IGNORE INTO members (chat, id) VALUES (?, ?)', direct(a, b), x); } for (const [x, y] of [[a, b], [b, a]]) { this.tell(x, { t: 'friend', p: this.person(y) }); this.tell(x, { t: 'asks', ...this.asks(x) }); const c = this.chat(x, direct(a, b)); if (c.last) this.tell(x, { t: 'chat', c }); }
  }
  apart(a, b) { this.sql.exec('DELETE FROM friends WHERE a = ? AND b = ? OR a = ? AND b = ?', a, b, b, a); this.sql.exec('DELETE FROM asks WHERE a = ? AND b = ? OR a = ? AND b = ?', a, b, b, a); for (const [x, y] of [[a, b], [b, a]]) { this.tell(x, { t: 'gone', id: y }); this.tell(x, { t: 'asks', ...this.asks(x) }); } }
  post(chat, who, text, addr = '') {
    const m = { chat, who, at: Date.now(), text, addr }; m.n = this.one('INSERT INTO msgs (chat, who, at, text, addr) VALUES (?, ?, ?, ?, ?) RETURNING n', chat, who, m.at, text, addr).n; const to = chat[0] === 'd' ? [chat.slice(1, 33), chat.slice(33)] : this.all('SELECT id FROM members WHERE chat = ?', chat).map(x => x.id);
    this.sql.exec('INSERT INTO members (chat, id, read) VALUES (?, ?, ?) ON CONFLICT (chat, id) DO UPDATE SET read = excluded.read', chat, who, m.n); for (const id of to) if (id === who || !this.isBlocked(id, who)) this.tell(id, { t: 'msg', chat, ...(chat[0] === 'd' ? { with: id === to[0] ? to[1] : to[0] } : {}), m: this.msg(m) });
  }
  /** Everybody in a group gets to see how it is now. */ regroup(chat) { for (const m of this.all('SELECT id FROM members WHERE chat = ?', chat)) this.tell(m.id, { t: 'chat', c: this.chat(m.id, chat) }); }
  leave(chat, id) {
    this.sql.exec('DELETE FROM members WHERE chat = ? AND id = ?', chat, id); this.tell(id, { t: 'left', chat }); const rest = this.all('SELECT id FROM members WHERE chat = ?', chat); if (!rest.length) { this.sql.exec('DELETE FROM groups WHERE id = ?', chat); this.sql.exec('DELETE FROM msgs WHERE chat = ?', chat); return; }
    if (this.one('SELECT owner FROM groups WHERE id = ?', chat).owner === id) this.sql.exec('UPDATE groups SET owner = ? WHERE id = ?', rest[0].id, chat); this.regroup(chat);
  }
  /** Twice a day: messages go after 30 days, and long chats keep their newest 500. */
  async alarm() {
    const now = Date.now(); this.sql.exec('DELETE FROM msgs WHERE at < ?', now - KEEP); this.sql.exec('DELETE FROM tokens WHERE made < ?', now - TOKEN); this.sql.exec('DELETE FROM asks WHERE at < ?', now - KEEP);
    for (const c of this.all('SELECT chat, COUNT(*) AS c FROM msgs GROUP BY chat HAVING c > ?', MOST.perChat)) this.sql.exec('DELETE FROM msgs WHERE chat = ? AND n <= (SELECT n FROM msgs WHERE chat = ? ORDER BY n DESC LIMIT 1 OFFSET ?)', c.chat, c.chat, MOST.perChat); this.pace.clear();
    if (this.one('SELECT 1 AS x FROM users LIMIT 1')) await this.ctx.storage.setAlarm(now + DAY / 2);
  }
}
const need = (id, me) => { if (!ID.test(id || '') || id === me) throw new No('Who?'); return id; };

/** What a signed-in player can ask for. */
const DO = {
  /** Asks somebody to be friends, by name. */
  add(me, o) {
    const name = clean(o.name, 16); if (!NAME.test(name)) throw new No('That isn’t a Minecraft name'); if (!this.allow(me, 'add', 15, .02)) throw new No('That’s a lot of requests. Try again later'); const u = this.one('SELECT id, name, asks FROM users WHERE low = ?', name.toLowerCase());
    if (!u) throw new No(`${name} doesn’t use Sorcery friends yet`); if (u.id === me) throw new No('That’s you'); if (this.isFriend(me, u.id)) throw new No(`You’re already friends with ${u.name}`); if (this.isBlocked(me, u.id)) throw new No(`You blocked ${u.name}. Unblock them first`);
    if (this.one('SELECT 1 AS x FROM asks WHERE a = ? AND b = ?', u.id, me)) { this.become(me, u.id); return { friends: true, name: u.name }; } if (this.one('SELECT 1 AS x FROM asks WHERE a = ? AND b = ?', me, u.id)) throw new No(`You already asked ${u.name}`); if (!u.asks) throw new No(`${u.name} doesn’t take friend requests`);
    if (this.one('SELECT COUNT(*) AS c FROM asks WHERE a = ?', me).c >= MOST.asks) throw new No('Too many open requests'); if (this.isBlocked(u.id, me)) return { name: u.name }; this.sql.exec('INSERT INTO asks (a, b, at) VALUES (?, ?, ?)', me, u.id, Date.now()); this.tell(me, { t: 'asks', ...this.asks(me) }); this.tell(u.id, { t: 'asks', ...this.asks(u.id), new: this.tag(me).name }); return { name: u.name };
  },
  yes(me, o) { const id = need(o.id, me); if (!this.one('SELECT 1 AS x FROM asks WHERE a = ? AND b = ?', id, me)) throw new No('That request is gone'); this.become(me, id); },
  no(me, o) { const id = need(o.id, me); this.sql.exec('DELETE FROM asks WHERE a = ? AND b = ? OR a = ? AND b = ?', id, me, me, id); this.tell(me, { t: 'asks', ...this.asks(me) }); this.tell(id, { t: 'asks', ...this.asks(id) }); },
  drop(me, o) { this.apart(me, need(o.id, me)); },
  block(me, o) { const id = need(o.id, me); if (!this.one('SELECT 1 AS x FROM users WHERE id = ?', id)) throw new No('Who?'); this.apart(me, id); this.sql.exec('INSERT OR IGNORE INTO blocks (a, b) VALUES (?, ?)', me, id); this.tell(me, { t: 'blocked', l: this.blocked(me) }); },
  unblock(me, o) { this.sql.exec('DELETE FROM blocks WHERE a = ? AND b = ?', me, need(o.id, me)); this.tell(me, { t: 'blocked', l: this.blocked(me) }); },
  say(me, o) {
    const chat = o.to ? direct(me, need(o.to, me)) : o.chat; if (!this.inside(me, chat)) throw new No(chat?.[0] === 'g' ? 'You’re not in this group' : 'You can only message friends'); const addr = typeof o.addr === 'string' && ADDRESS.test(o.addr) ? o.addr : '', text = clean(o.text, MOST.text) || (addr ? 'Come play with me' : ''); if (!text) throw new No('Write something first');
    if (!this.allow(me, 'say', 8, 1)) throw new No('Slow down a little'); this.post(chat, me, text, addr);
  },
  hist(me, o) { if (!this.inside(me, o.chat)) throw new No('You can’t read this'); const l = this.all('SELECT * FROM msgs WHERE chat = ? AND n > ? AND n < ? AND who NOT IN (SELECT b FROM blocks WHERE a = ?) ORDER BY n DESC LIMIT ?', o.chat, this.one('SELECT since FROM members WHERE chat = ? AND id = ?', o.chat, me)?.since || 0, Number.isSafeInteger(o.before) ? o.before : 2 ** 52, me, MOST.page + 1); return { chat: o.chat, more: l.length > MOST.page, l: l.slice(0, MOST.page).reverse().map(m => this.msg(m)) }; },
  read(me, o) { if (!this.inside(me, o.chat) || !Number.isSafeInteger(o.at)) return; const was = this.one('SELECT read FROM members WHERE chat = ? AND id = ?', o.chat, me)?.read || 0; if (o.at <= was) return; this.sql.exec('INSERT INTO members (chat, id, read) VALUES (?, ?, ?) ON CONFLICT (chat, id) DO UPDATE SET read = excluded.read', o.chat, me, o.at); this.tell(me, { t: 'read', chat: o.chat, at: o.at }); },
  group(me, o) {
    const name = clean(o.name, 32) || 'Group', l = [...new Set(Array.isArray(o.ids) ? o.ids : [])].filter(x => ID.test(x) && x !== me && this.isFriend(me, x)).slice(0, MOST.members - 1); if (!l.length) throw new No('Pick at least one friend'); for (const x of [me, ...l]) if (this.one("SELECT COUNT(*) AS c FROM members WHERE id = ? AND chat LIKE 'g%'", x).c >= MOST.groups) throw new No(x === me ? 'You’re in too many groups' : `${this.tag(x).name} is in too many groups`);
    if (!this.allow(me, 'group', 6, .01)) throw new No('That’s a lot of groups. Try again later'); const chat = 'g' + hex(10); this.sql.exec('INSERT INTO groups (id, name, owner) VALUES (?, ?, ?)', chat, name, me); for (const x of [me, ...l]) this.sql.exec('INSERT INTO members (chat, id) VALUES (?, ?)', chat, x); this.regroup(chat); return { chat };
  },
  invite(me, o) { if (o.chat?.[0] !== 'g' || !this.inside(me, o.chat)) throw new No('You’re not in this group'); const id = need(o.id, me); if (!this.isFriend(me, id)) throw new No('You can only add friends'); if (this.inside(id, o.chat)) throw new No('They’re already in it'); if (this.one('SELECT COUNT(*) AS c FROM members WHERE chat = ?', o.chat).c >= MOST.members) throw new No('This group is full'); if (this.one("SELECT COUNT(*) AS c FROM members WHERE id = ? AND chat LIKE 'g%'", id).c >= MOST.groups) throw new No('They’re in too many groups'); /* they start with an empty page: what was said before wasn't meant for them */ const n = this.one('SELECT MAX(n) AS n FROM msgs WHERE chat = ?', o.chat)?.n || 0; this.sql.exec('INSERT INTO members (chat, id, read, since) VALUES (?, ?, ?, ?)', o.chat, id, n, n); this.regroup(o.chat); },
  kick(me, o) { if (o.chat?.[0] !== 'g' || !this.inside(me, o.chat)) throw new No('You’re not in this group'); if (this.one('SELECT owner FROM groups WHERE id = ?', o.chat).owner !== me) throw new No('Only who made the group can do that'); const id = need(o.id, me); if (this.inside(id, o.chat)) this.leave(o.chat, id); },
  rename(me, o) { if (o.chat?.[0] !== 'g' || !this.inside(me, o.chat)) throw new No('You’re not in this group'); const name = clean(o.name, 32); if (!name) throw new No('Give it a name'); this.sql.exec('UPDATE groups SET name = ? WHERE id = ?', name, o.chat); this.regroup(o.chat); },
  leave(me, o) { if (o.chat?.[0] !== 'g' || !this.inside(me, o.chat)) return; this.leave(o.chat, me); },
  /** Where you are: menu, single, server or launcher. */
  now(me, o, w, a) { const kind = ['menu', 'single', 'server'].includes(o.kind) && a.from === 'game' ? o.kind : a.from === 'launcher' ? 'launcher' : 'menu', addr = kind === 'server' && typeof o.addr === 'string' && isPublic(o.addr) ? o.addr.toLowerCase() : ''; if (kind === a.kind && addr === a.addr) return; w.serializeAttachment({ ...a, kind, addr }); this.shout(me); },
  set(me, o) { for (const k of ['hide', 'place', 'asks']) if (typeof o[k] === 'boolean') this.sql.exec(`UPDATE users SET ${k} = ? WHERE id = ?`, o[k] ? 1 : 0, me); const u = this.one('SELECT hide, place, asks FROM users WHERE id = ?', me); this.tell(me, { t: 'set', set: { hide: !!u.hide, place: !!u.place, asks: !!u.asks } }); this.shout(me); },
  /** Everything about you goes, also what you wrote. */
  erase(me) {
    for (const f of this.all('SELECT b FROM friends WHERE a = ?', me)) { this.apart(me, f.b); this.sql.exec('DELETE FROM msgs WHERE chat = ?', direct(me, f.b)); } for (const a of this.all('SELECT a, b FROM asks WHERE a = ? OR b = ?', me, me)) { const x = a.a === me ? a.b : a.a; this.sql.exec('DELETE FROM asks WHERE a = ? AND b = ?', a.a, a.b); this.tell(x, { t: 'asks', ...this.asks(x) }); }
    for (const g of this.all("SELECT chat FROM members WHERE id = ? AND chat LIKE 'g%'", me)) this.leave(g.chat, me); this.sql.exec('DELETE FROM msgs WHERE who = ?', me); this.sql.exec('DELETE FROM members WHERE id = ?', me); this.sql.exec('DELETE FROM blocks WHERE a = ?', me); this.sql.exec('DELETE FROM tokens WHERE id = ?', me); this.sql.exec('DELETE FROM users WHERE id = ?', me);
    for (const w of this.of(me)) { this.send(w, { t: 'erased' }); this.away(me, w); w.serializeAttachment({ code: hex(20), t: 0, ip: '' }); this.shut(w, 4004, 'Erased'); }
  },
};
