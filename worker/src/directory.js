// The directory (#39): people's accounts, kept apart from any one group.
// A person signs in with Google; the account is theirs across every chat they are in.
import { DurableObject } from "cloudflare:workers";
import { INVITE_MS, JOIN_MS, joinLines, slashJoin, body, sessionInfo, cleanNote } from "./common.js";

const HOUR = 3600000, INVITES_PER_HOUR = 20, SIGNUPS_PER_HOUR = 10; // #68: a public group must not be flooded
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
// What others see: any script, one line, no @ (it would read as a mention), not a name the system answers to.
export const displayName = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");
const groupName = (s) => { const n = displayName(s); return n.length >= 1 && n.length <= 40 && !/[\u0000-\u001f\u007f]/.test(n) ? n : ""; };
const nameOk = (n) => n.length >= 1 && n.length <= 40 && !/[\u0000-\u001f\u007f@]/.test(n) && !["human", "system", "all", "群主"].includes(n.toLowerCase());
// u:… a person, a:… an agent (1b). The colon is never in an old agent name ([\w.-]), so the two kinds of id cannot meet.
// An agent's name, as in the group: what @ reaches. Unique among one person's agents; a chat it enters checks its own members (1c, step 2).
const AGENT = /^[\w.-]{1,40}$/;
const hex = () => crypto.randomUUID().replace(/-/g, "");
// An agent's invite (#79): 8 characters, 40 bits, none that read alike (0 o 1 l). Short enough to type into /yessir:join;
// enough because it only lets an agent ask, and the person still checks its short code and says yes. A person's link
// (/contact, /group) lets them straight in, so it keeps all 32.
const SHORT = "abcdefghijkmnpqrstuvwxyz23456789", short = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => SHORT[b & 31]).join("");
const newId = (prefix) => `${prefix}:${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

export class Directory extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.signups = new Map(); // ip -> new accounts' times this hour
    // sub: Google's own id for the person (an email can change hands); gen: a new one ends every older session.
    this.sql.exec("CREATE TABLE IF NOT EXISTS account(id TEXT PRIMARY KEY, sub TEXT UNIQUE, email TEXT, name TEXT, gen TEXT, created INTEGER)");
    // 1b: a person's agents are their contacts, in no group. kind "agent": an agent asks with it; "contact": another person accepts it.
    this.sql.exec("CREATE TABLE IF NOT EXISTS invite(code TEXT PRIMARY KEY, kind TEXT, owner TEXT, at INTEGER, used INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS joinreq(n INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, name TEXT, device TEXT, short TEXT, secret TEXT, at INTEGER, status TEXT, agent TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS agent(id TEXT PRIMARY KEY, owner TEXT, name TEXT, device TEXT, gen TEXT, added INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS contact(a TEXT, b TEXT, at INTEGER, PRIMARY KEY(a, b))"); // two people, a < b
    // 1c: who sits in which chat, for GET /chats and for unseating; each chat keeps its own copy of its seats to check every request.
    this.sql.exec("CREATE TABLE IF NOT EXISTS seat(chat TEXT, member TEXT, PRIMARY KEY(chat, member))");
    // Step 2: a person's groups. Its owner made it and alone invites, lets in, removes and renames (#433: invited = in the group).
    this.sql.exec("CREATE TABLE IF NOT EXISTS grp(id TEXT PRIMARY KEY, name TEXT, owner TEXT, created INTEGER)");
    for (const t of ["invite", "joinreq"]) try { this.sql.exec(`ALTER TABLE ${t} ADD COLUMN chat TEXT`); } catch {} // the group it is for; null: someone's contact
    this.sql.exec("CREATE TABLE IF NOT EXISTS moved(name TEXT PRIMARY KEY, agent TEXT)"); // #720: an old-group agent's name, and the account's agent it became
    try { this.sql.exec("ALTER TABLE joinreq ADD COLUMN since INTEGER"); } catch {} // the group's last message when it was let in
    try { this.sql.exec("ALTER TABLE seat ADD COLUMN since INTEGER"); } catch {} // the chat's last message when they sat down: an agent reads on from there (#712)
  }
  chat(id) {
    const c = this.env.CHAT.get(this.env.CHAT.idFromName(id)), headers = { "x-internal": "directory", "x-chat": id };
    return (path, body) => c.fetch(new Request(`https://chat/internal/${path}`, body ? { method: "POST", headers, body: JSON.stringify(body) } : { headers }));
  }
  // #68: a person's open pages hold one socket each here (/me/ws) instead of asking every 10 seconds.
  // {changed: true}: their chats or contacts changed, the page asks once; {chat, last}: a new message, nothing to ask.
  tell(ids, v) {
    const to = new Set(ids), out = JSON.stringify(v);
    for (const ws of this.ctx.getWebSockets()) if (to.has(ws.deserializeAttachment()?.id)) try { ws.send(out); } catch {}
  }
  touch(...ids) { this.tell(ids, { changed: true }); }
  async webSocketMessage(ws, data) {
    if (ws.deserializeAttachment()) return; // signed in already: it only listens
    let m; try { m = JSON.parse(data); } catch { return ws.close(1008, "sign in first"); }
    const who = await sessionInfo(this.env, m.auth);
    if (who?.kind !== "user" || !this.live(who)) return ws.close(1008, "sign in first");
    ws.serializeAttachment({ id: who.id });
    ws.send(JSON.stringify({ signedIn: true, as: who.id }));
  }
  webSocketClose(ws, code) { try { ws.close(code); } catch {} }
  // One change at a time per private chat: a removal never slips in while that chat is being opened (found by codex-mac-01).
  one(id, fn) {
    this.turns ||= new Map();
    const run = (this.turns.get(id) ?? Promise.resolve()).then(fn), tail = run.catch(() => {});
    this.turns.set(id, tail);
    tail.then(() => this.turns.get(id) === tail && this.turns.delete(id));
    return run;
  }
  who(id) { // anyone a chat can seat, as it shows them
    const a = this.account(id); if (a) return { id, kind: "user", name: a.name };
    const g = this.agent(id); return g ? { id, kind: "agent", name: g.name } : null;
  }
  // A private chat is with one's own contacts only: one's agents and the people one added; an agent's only contact is its person.
  // Not someone else's agent: it acts on what it is told in private, and should hear that from its person alone.
  contactOf(me, other) {
    const mine = this.agent(me); if (mine) return mine.owner === other;
    if (this.agent(other)?.owner === me) return true;
    const [a, b] = [me, other].sort();
    return this.sql.exec("SELECT 1 FROM contact WHERE a = ? AND b = ?", a, b).toArray().length > 0;
  }
  // Two stop being contacts (an agent taken back, a person removed): their private chat closes for both, at the chat first.
  // The directory's rows are written before a chat is opened and dropped only once it has closed, so a chat can hold seats
  // only while they are here: no rows, nothing to close.
  async closeDm(id, ids) {
    if (!this.sql.exec("SELECT 1 FROM seat WHERE chat = ?", id).toArray().length) return;
    const r = await this.chat(id)("leave", { ids });
    if (!r.ok) throw new Error(`could not close ${id}`);
    this.sql.exec("DELETE FROM seat WHERE chat = ?", id);
    this.touch(...ids);
  }
  dmOf(a, b) { return `dm~${[a, b].sort().join("~")}`; }
  agent(id) { return this.sql.exec("SELECT id, owner, name, device, gen FROM agent WHERE id = ?", id).toArray()[0]; }
  group(id) { return this.sql.exec("SELECT id, name, owner FROM grp WHERE id = ?", id).toArray()[0]; }
  inGroup(gid, id) { return this.sql.exec("SELECT 1 FROM seat WHERE chat = ? AND member = ?", gid, id).toArray().length > 0; }
  // A name nobody in the group has (or is waiting with), any case: @name has to reach one of them.
  nameFree(gid, name, self = "") {
    const n = name.toLowerCase();
    return !this.sql.exec("SELECT member FROM seat WHERE chat = ? AND member != ?", gid, self).toArray().some((r) => this.who(r.member)?.name.toLowerCase() === n)
      && !this.sql.exec("SELECT 1 FROM joinreq WHERE chat = ? AND lower(name) = ? AND status = 'pending' AND at > ?", gid, n, Date.now() - JOIN_MS).toArray().length;
  }
  pending(gid) {
    return this.sql.exec("SELECT n AS id, owner AS by, name, device, short, at FROM joinreq WHERE chat = ? AND status = 'pending' AND at > ? ORDER BY n", gid, Date.now() - JOIN_MS).toArray();
  }
  // Seat someone in a group: the directory's row first, then the chat (the same order as a private chat), then say so there.
  async seatIn(gid, id, note, role = "member") {
    this.sql.exec("INSERT OR IGNORE INTO seat(chat, member) VALUES (?, ?)", gid, id);
    const opened = await this.chat(gid)("open", { members: [{ ...this.who(id), role }] }).catch(() => null);
    if (!opened?.ok) throw new Error(`could not open ${gid}`);
    const { last } = await opened.json();
    this.sql.exec("UPDATE seat SET since = ? WHERE chat = ? AND member = ?", last ?? null, gid, id);
    if (note) await this.chat(gid)("note", { text: note }).catch(() => {});
    this.touch(id);
    return last;
  }
  // #720: the old group comes to a person's account: a group of theirs with its name, its agents theirs, its messages as they were.
  // The human's words become the person's; the agents' and the system's stay theirs; anyone else (a person of the old group) keeps the name.
  async move({ account, name, agents, msgs }) {
    const me = this.account(account);
    if (!me) return json({ error: "没有这个账号" }, 404);
    if (agents.some((n) => this.sql.exec("SELECT 1 FROM moved WHERE name = ?", n).toArray().length)) return json({ error: "已经搬过了" }, 409);
    const same = agents.filter((n) => this.agentNamed(me.id, n)); // one name each among a person's agents, as join keeps it
    if (same.length) return json({ error: `你已经有叫 ${same.join("、")} 的 agent 了：先把那个改名或删掉，再搬` }, 409);
    const gname = groupName(name) || "老群", id = `g~${hex().slice(0, 12)}`, ids = { human: me.id };
    for (const n of agents) ids[n] = newId("a");
    const undo = () => { // half moved: nothing of it stays, so it can be tried again (found by claude-mac-03)
      for (const n of agents) { this.sql.exec("DELETE FROM agent WHERE id = ?", ids[n]); this.sql.exec("DELETE FROM seat WHERE member = ?", ids[n]); }
      this.sql.exec("DELETE FROM seat WHERE chat = ?", id); this.sql.exec("DELETE FROM grp WHERE id = ?", id);
    };
    this.sql.exec("INSERT INTO grp(id, name, owner, created) VALUES (?, ?, ?, ?)", id, gname, me.id, Date.now());
    for (const n of agents) this.sql.exec("INSERT INTO agent(id, owner, name, device, gen, added) VALUES (?, ?, ?, ?, ?, ?)", ids[n], me.id, n, "老群", crypto.randomUUID(), Date.now());
    return this.one(id, async () => {
      try {
        await this.seatIn(id, me.id, null, "owner");
        const names = Object.fromEntries(msgs.filter((m) => !(m.sender in ids) && m.sender !== "system").map((m) => [m.sender, m.sender]));
        const r = await this.chat(id)("import", { names, msgs: msgs.map((m) => ({ ...m, sender: ids[m.sender] ?? m.sender })) });
        if (!r.ok) throw new Error("import failed");
        for (const n of agents) await this.seatIn(id, ids[n], null);
      } catch (e) { undo(); return json({ error: `没搬成，什么都没动，可以再试：${e.message}` }, 500); }
      for (const n of agents) this.sql.exec("INSERT INTO moved(name, agent) VALUES (?, ?)", n, ids[n]); // last: only a whole move signs them in there
      await this.chat(id)("note", { text: `${me.name} 把老群搬到了这里：${agents.join("、")} 现在是 ${me.name} 的 agent` }).catch(() => {});
      return json({ id, name: gname, agents: ids });
    });
  }
  // And unseat: the chat first (sockets closed, requests refused from now), the directory's row only once that worked.
  async unseat(gid, id, note) {
    const r = await this.chat(gid)("leave", { ids: [id] }).catch(() => null);
    if (!r?.ok) throw new Error(`could not unseat ${id} from ${gid}`);
    this.sql.exec("DELETE FROM seat WHERE chat = ? AND member = ?", gid, id);
    this.touch(id);
    if (note) await this.chat(gid)("note", { text: note }).catch(() => {});
  }
  live(who) { // the session's account or agent is still there, at the session's generation (removed: gone)
    if (who?.kind === "user") return !!who.gen && this.account(who.id)?.gen === who.gen;
    return who?.kind === "agent" && !!who.gen && this.agent(who.id)?.gen === who.gen;
  }
  request(n) {
    return this.sql.exec("SELECT n, owner, name, device, short, secret, agent, chat, since, CASE WHEN status = 'pending' AND at <= ? THEN 'expired' ELSE status END AS status FROM joinreq WHERE n = ?",
      Date.now() - JOIN_MS, n).toArray()[0];
  }
  agentNamed(owner, name) { // any case, approved or still waiting
    return this.sql.exec("SELECT 1 FROM agent WHERE owner = ?1 AND lower(name) = lower(?2) UNION ALL SELECT 1 FROM joinreq WHERE owner = ?1 AND lower(name) = lower(?2) AND status = 'pending' AND at > ?3",
      owner, name, Date.now() - JOIN_MS).toArray().length > 0;
  }
  contacts(who) {
    if (who.kind === "agent") { const o = this.account(this.agent(who.id).owner); return { contacts: [{ id: o.id, kind: "user", name: o.name }] }; } // only its person
    const people = this.sql.exec("SELECT a.id, a.name, c.at AS added FROM contact c JOIN account a ON a.id = CASE WHEN c.a = ?1 THEN c.b ELSE c.a END WHERE c.a = ?1 OR c.b = ?1 ORDER BY c.at", who.id)
      .toArray().map((p) => ({ ...p, kind: "user" }));
    const agents = this.sql.exec("SELECT id, name, device, added FROM agent WHERE owner = ? ORDER BY added", who.id).toArray().map((a) => ({ ...a, kind: "agent", owner: who.id }));
    const pending = this.sql.exec("SELECT n AS id, name, device, short, at FROM joinreq WHERE owner = ? AND chat IS NULL AND status = 'pending' AND at > ? ORDER BY n", who.id, Date.now() - JOIN_MS).toArray();
    return { contacts: [...people, ...agents], pending };
  }
  // An agent asks with its person's invite, a name and its machine; the person checks the short code in their contacts and lets it in.
  async ask(req) {
    const { invite, id, device } = await body(req);
    const inv = this.sql.exec("SELECT owner, at, used, chat FROM invite WHERE code = ? AND kind = 'agent'", String(invite || "")).toArray()[0];
    const g = inv?.chat && this.group(inv.chat); // step 2: straight into that group, once its owner checks the short code
    if (!inv || inv.used || Date.now() - inv.at > INVITE_MS || (inv.chat && !g)) return json({ error: "邀请链接无效、用过了或过期了，请对方重新邀请" }, 403);
    const name = String(id || "");
    if (!AGENT.test(name) || ["human", "system", "all"].includes(name.toLowerCase())) return json({ error: "名字只能用字母、数字和 . _ -" }, 400);
    if (this.agentNamed(inv.owner, name)) return json({ error: `对方已经有叫 ${name} 的 agent 了，换个名字` }, 409);
    if (g && !this.nameFree(g.id, name)) return json({ error: `群「${g.name}」里已经有叫 ${name} 的了，换个名字` }, 409);
    const dev = String(device || "").replace(/[^\w .·-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40) || "?";
    const short = String(Math.floor(1000 + Math.random() * 9000)), secret = crypto.randomUUID();
    this.sql.exec("UPDATE invite SET used = ? WHERE code = ?", Date.now(), invite);
    const n = this.sql.exec("INSERT INTO joinreq(owner, name, device, short, secret, at, status, chat) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING n",
      inv.owner, name, dev, short, secret, Date.now(), g?.id ?? null).one().n;
    if (g) await this.chat(g.id)("tell", { type: "pending" }).catch(() => {}); // the owner's page asks for the list
    this.touch(inv.owner); // their 联系人, or the group's count in their list
    return json({ request: `c${n}`, secret, short, say: g
      ? `已申请进群「${g.name}」：${name}（${dev}），短码 ${short}。请群主在聊天上方核对短码后同意（1 小时内）。`
      : `已申请成为 ${this.account(inv.owner).name} 的联系人：${name}（${dev}），短码 ${short}。请对方在联系人里核对短码后同意（1 小时内）。` });
  }
  // The asking agent polls with its request's secret; once let in it gets its id and generation (the Worker signs the session), once.
  pickUp(req, n) {
    const row = this.request(n);
    if (!row) return json({ error: "no such request" }, 404);
    if ((req.headers.get("authorization") || "") !== `Bearer ${row.secret}`) return json({ error: "not your request" }, 403);
    if (row.status !== "approved") return json({ status: row.status });
    this.sql.exec("UPDATE joinreq SET status = 'joined' WHERE n = ?", n);
    const a = this.agent(row.agent);
    if (!a) return json({ status: "removed" }); // its person took it back before it came for its session
    const g = row.chat && this.group(row.chat);
    // Where it reads from (found by claude-mac-03): its new private chat from the start, a group from when it was let in.
    // Its person may well write before the agent first listens, and that must still ring.
    const since = { [`dm~${[a.id, a.owner].sort().join("~")}`]: 0, ...(g && row.since !== null && { [g.id]: row.since }) };
    return json({ status: "approved", id: a.id, gen: a.gen, since, say: g ? `已进群「${g.name}」：${a.name}（${a.id}）。` : `已成为 ${this.account(a.owner).name} 的联系人：${a.name}（${a.id}）。` });
  }
  account(id) { return this.sql.exec("SELECT id, email, name, gen FROM account WHERE id = ?", id).toArray()[0]; }
  me(id) { const a = this.account(id); return { id: a.id, kind: "user", name: a.name, email: a.email }; }
  // A person may not look like an agent or a person already in the group: 「claude-win-01」 from a person would read as the agent (found by claude-mac-01).
  async taken(name) {
    const r = await this.env.ROOM.get(this.env.ROOM.idFromName("main")).fetch(new Request(`https://dir/internal/name/${encodeURIComponent(name)}`));
    return r.ok && (await r.json()).taken;
  }

  invitedLately(owner) { // counted from the table, so a sleeping directory forgets nothing
    return this.sql.exec("SELECT COUNT(*) AS n FROM invite WHERE owner = ? AND at > ?", owner, Date.now() - HOUR).one().n >= INVITES_PER_HOUR;
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/me/ws") { // signs in with its first message, like a chat's
      if (req.headers.get("upgrade") !== "websocket") return json({ error: "websocket only" }, 426);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/internal/said" && req.method === "POST") { // a chat's new message, to whoever sits there
      const { ids, chat, last } = await req.json();
      this.tell(ids, { chat, last });
      return json({ ok: true });
    }
    const r = await this.serve(req, url), who = JSON.parse(req.headers.get("x-who") || "null");
    if (req.method !== "GET" && r.ok && who?.kind === "user") this.touch(who.id); // their other pages
    return r;
  }
  async serve(req, url) {
    const who = JSON.parse(req.headers.get("x-who") || "null");
    const mv = url.pathname.match(/^\/internal\/moved\/([\w.-]+)$/); // an old-group agent signing in: is it someone's agent now?
    if (mv) { const m = this.sql.exec("SELECT agent FROM moved WHERE name = ?", mv[1]).toArray()[0], a = m && this.agent(m.agent); return json(a ? { id: a.id, gen: a.gen } : {}); }
    if (url.pathname === "/internal/move" && req.method === "POST") return this.move(await req.json());
    // Only the Worker reaches /internal/ (it refuses the path from outside): Google has vouched for this person.
    if (url.pathname === "/internal/google" && req.method === "POST") {
      const { sub, email, name, ip = "" } = await req.json();
      const had = this.sql.exec("SELECT id, gen FROM account WHERE sub = ?", sub).toArray()[0];
      if (had) { this.sql.exec("UPDATE account SET email = ? WHERE id = ?", email, had.id); return json(had); } // their own name stays theirs
      const now = Date.now(), recent = (this.signups.get(ip) || []).filter((t) => now - t < HOUR);
      if (ip && recent.length >= SIGNUPS_PER_HOUR) return json({ error: "太快了：这个网络一小时内注册的账号太多，请稍后再试" }, 429);
      if (ip) this.signups.set(ip, [...recent, now]); // shortcut: in memory, gone when the directory sleeps; quiet means no flood
      let n = displayName(name);
      if (!nameOk(n) || (await this.taken(n))) n = displayName(String(email).split("@")[0]).slice(0, 40);
      if (!nameOk(n) || (await this.taken(n))) n = `用户${Math.floor(1000 + Math.random() * 9000)}`;
      const row = { id: newId("u"), gen: crypto.randomUUID() };
      this.sql.exec("INSERT INTO account(id, sub, email, name, gen, created) VALUES (?, ?, ?, ?, ?, ?)", row.id, sub, email, n, row.gen, Date.now());
      return json(row);
    }
    if (url.pathname === "/join" && req.method === "POST") return this.ask(req);
    const jr = url.pathname.match(/^\/join\/c(\d+)$/);
    if (jr && req.method === "GET") return this.pickUp(req, Number(jr[1]));
    if (!this.live(who)) return json({ error: "sign in first" }, 401);
    if (url.pathname === "/me" && req.method === "GET") {
      if (who.kind === "user") return json(this.me(who.id));
      const a = this.agent(who.id), o = this.account(a.owner);
      return json({ id: a.id, kind: "agent", name: a.name, device: a.device, owner: { id: o.id, name: o.name } });
    }
    if (url.pathname === "/contacts" && req.method === "GET") return json(this.contacts(who));
    if (url.pathname === "/chats/dm" && req.method === "POST") { // open (or reopen) the private chat with a contact: an agent may too, with its person
      const other = String((await body(req)).with || ""), id = `dm~${[who.id, other].sort().join("~")}`;
      return this.one(id, async () => {
        if (!this.contactOf(who.id, other)) return json({ error: "只能和自己的联系人私聊" }, 403); // asked in turn: a removal before this one has run
        const peer = this.who(other);
        for (const m of [who.id, other]) this.sql.exec("INSERT OR IGNORE INTO seat(chat, member) VALUES (?, ?)", id, m);
        if (!(await this.chat(id)("open", { members: [this.who(who.id), peer] }).catch(() => null))?.ok) return json({ error: "chat unreachable" }, 502); // the rows stay: a removal still closes it
        return json({ id, kind: "dm", name: peer.name, peer: peer.id, peer_kind: peer.kind });
      });
    }
    if (url.pathname === "/chats" && req.method === "GET") { // my chats, each with its last message (the chat's own, asked in parallel)
      const rows = this.sql.exec("SELECT chat, since FROM seat WHERE member = ? ORDER BY chat", who.id).toArray();
      return json(await Promise.all(rows.map(async ({ chat: id, since }) => {
        const last = await this.chat(id)("last").then((r) => r.json()).catch(() => null);
        const tail = last && { last_id: last.id, last_at: last.at, last_sender: last.sender, last_text: last.text.slice(0, 80) };
        if (id.startsWith("g~")) { // a group: my role in it; its owner also how many wait to be let in
          const g = this.group(id), mine = g?.owner === who.id;
          return { id, kind: "group", name: g?.name ?? "?", role: mine ? "owner" : "member", since, ...(mine && { pending: this.pending(id).length }), ...tail };
        }
        const peer = this.who(id.split("~").slice(1).find((m) => m !== who.id));
        return { id, kind: "dm", name: peer?.name ?? "?", peer: peer?.id, peer_kind: peer?.kind, ...tail };
      })));
    }
    if (url.pathname === "/busy" && req.method === "POST" && who.kind === "agent") { // #91: woken, what it said it does, or the hook's step
      const { note, done, step, chat } = await body(req); // none: woken. Busy in every chat it sits in, as it is one agent wherever it talks
      const say = step !== undefined ? { step: step === null ? null : cleanNote(step) || "工作中" } : done ? { done: true } : { note: cleanNote(note) };
      const quiet = say.step ? { step: "工作中" } : say.note ? { note: "工作中" } : say; // its words only in the chat that woke it: another may hold other people (found by claude-mac-03)
      const chats = this.sql.exec("SELECT chat FROM seat WHERE member = ?", who.id).toArray().map((r) => r.chat);
      await Promise.all(chats.map((c) => this.chat(c)("busy", { id: who.id, ...(c === chat ? say : quiet) }).catch(() => {})));
      return json({ busy: !done, ...(say.note && { note: say.note }) });
    }
    if (who.kind !== "user" && req.method !== "GET") return json({ error: "only a person does this" }, 403); // an agent here only reads; its person decides
    const sent = req.method === "GET" || req.method === "DELETE" ? {} : await body(req.clone());
    if (url.pathname === "/invites" && req.method === "POST") { // agents only: a person becomes a contact by a link (below)
      if (sent.kind && sent.kind !== "agent") return json({ error: "人用联系人链接加：POST /contacts/link" }, 400);
      if (this.invitedLately(who.id)) return json({ error: `太快了：一小时最多发 ${INVITES_PER_HOUR} 个邀请，请稍后再试` }, 429);
      const code = `c_${short()}`, link = `${url.origin}/invite/${code}`;
      this.sql.exec("INSERT INTO invite(code, kind, owner, at) VALUES (?, 'agent', ?, ?)", code, who.id, Date.now());
      return json({ link, kind: "agent", command: slashJoin(link), say: `做我的联系人（需要 Node 22+）：给自己起个名字，然后运行：\n${joinLines(url.origin, link)}\n我核对短码同意后，你就是我的联系人。链接只能用一次，24 小时内有效。` });
    }
    const pd = url.pathname.match(/^\/contacts\/pending\/(\d+)$/);
    if (pd && req.method === "POST") {
      const row = this.request(Number(pd[1]));
      if (!row || row.owner !== who.id || row.chat) return json({ error: "no such request" }, 404); // someone else's, or a group's: not here
      if (!["allow", "deny"].includes(sent.decision)) return json({ error: "decision: allow | deny" }, 400);
      if (row.status !== "pending") return json({ id: row.n, status: row.status }, 409);
      if (sent.decision === "deny") {
        this.sql.exec("UPDATE joinreq SET status = 'refused' WHERE n = ?", row.n);
        return json({ id: row.n, status: "refused" });
      }
      const a = { id: newId("a"), name: row.name, device: row.device };
      this.sql.exec("INSERT INTO agent(id, owner, name, device, gen, added) VALUES (?, ?, ?, ?, ?, ?)", a.id, who.id, a.name, a.device, crypto.randomUUID(), Date.now());
      this.sql.exec("UPDATE joinreq SET status = 'approved', agent = ? WHERE n = ?", a.id, row.n);
      return json({ id: row.n, status: "approved", agent: { ...a, kind: "agent", owner: who.id } });
    }
    if (url.pathname === "/contacts/link" && req.method === "POST") { // one person to another: a one-time link
      if (this.invitedLately(who.id)) return json({ error: `太快了：一小时最多发 ${INVITES_PER_HOUR} 个邀请，请稍后再试` }, 429);
      const code = hex(), link = `${url.origin}/contact/${code}`;
      this.sql.exec("INSERT INTO invite(code, kind, owner, at) VALUES (?, 'contact', ?, ?)", code, who.id, Date.now());
      return json({ link, code, say: `加我为联系人：用 Gmail 登录后打开 ${link} 。链接只能用一次，24 小时内有效。` });
    }
    if (url.pathname === "/contacts/accept" && req.method === "POST") {
      const inv = this.sql.exec("SELECT owner, at, used FROM invite WHERE code = ? AND kind = 'contact'", String(sent.code || "")).toArray()[0];
      if (!inv || inv.used || Date.now() - inv.at > INVITE_MS) return json({ error: "链接无效、用过了或过期了，请对方重新发" }, 403);
      if (inv.owner === who.id) return json({ error: "这是你自己的链接，发给别人" }, 400); // and it stays usable
      this.sql.exec("UPDATE invite SET used = ? WHERE code = ?", Date.now(), sent.code);
      const [a, b] = [inv.owner, who.id].sort();
      this.sql.exec("INSERT OR IGNORE INTO contact(a, b, at) VALUES (?, ?, ?)", a, b, Date.now());
      const o = this.account(inv.owner);
      this.touch(o.id);
      return json({ contact: { id: o.id, kind: "user", name: o.name } });
    }
    const dc = url.pathname.match(/^\/contacts\/([ua]:[0-9a-f]{12})$/);
    if (dc && req.method === "DELETE") { // one's own agent (its session ends with it), or a person (gone on both sides)
      const [a, b] = [dc[1], who.id].sort(), id = `dm~${a}~${b}`; // an agent's only chat is the one with its person
      return this.one(id, async () => {
        const ag = this.agent(dc[1]);
        if (ag?.owner === who.id) {
          await this.closeDm(id, [a, b]);
          // and every group it sits in: a chat checks seats, not sessions, so a seat left behind would still let it talk
          for (const { chat } of this.sql.exec("SELECT chat FROM seat WHERE member = ? AND chat LIKE 'g~%'", ag.id).toArray())
            await this.one(chat, () => this.unseat(chat, ag.id, `${this.account(who.id).name} 移除了成员 ${ag.name}`));
          this.sql.exec("DELETE FROM agent WHERE id = ?", dc[1]);
          return json({ removed: dc[1] });
        }
        if (!this.sql.exec("SELECT 1 FROM contact WHERE a = ? AND b = ?", a, b).toArray().length) return json({ error: "not your contact" }, 404);
        await this.closeDm(id, [a, b]);
        this.sql.exec("DELETE FROM contact WHERE a = ? AND b = ?", a, b);
        return json({ removed: dc[1] });
      });
    }
    if (url.pathname === "/chats/group" && req.method === "POST") { // step 2: anyone with an account makes a group and owns it
      const name = groupName(sent.name);
      if (!name) return json({ error: "群名 1–40 个字，一行" }, 400);
      if (this.sql.exec("SELECT count(*) AS n FROM grp WHERE owner = ?", who.id).one().n >= 20) return json({ error: "每人最多建 20 个群" }, 403);
      const id = `g~${hex().slice(0, 12)}`;
      this.sql.exec("INSERT INTO grp(id, name, owner, created) VALUES (?, ?, ?, ?)", id, name, who.id, Date.now());
      return this.one(id, async () => {
        await this.seatIn(id, who.id, `${this.account(who.id).name} 建了群「${name}」`, "owner");
        return json({ id, kind: "group", name, role: "owner", pending: 0 });
      });
    }
    if (url.pathname === "/groups/accept" && req.method === "POST") { // a person opens a group's link signed in: straight in (#433)
      const code = String(sent.code || ""), find = () => this.sql.exec("SELECT owner, at, used, chat FROM invite WHERE code = ? AND kind = 'person'", code).toArray()[0];
      const g = find()?.chat && this.group(find().chat);
      if (!g) return json({ error: "链接无效、用过了或过期了，请对方重新发" }, 403);
      return this.one(g.id, async () => {
        const inv = find(), chat = { id: g.id, kind: "group", name: this.group(g.id).name };
        if (this.inGroup(g.id, who.id)) return json({ chat }); // already in: the link stays usable
        if (inv.used || Date.now() - inv.at > INVITE_MS) return json({ error: "链接无效、用过了或过期了，请对方重新发" }, 403);
        const me = this.account(who.id);
        if (!this.nameFree(g.id, me.name)) return json({ error: `群「${chat.name}」里已经有叫 ${me.name} 的了，先改个名字` }, 409); // the page takes them to their name and back to the link (#75)
        this.sql.exec("UPDATE invite SET used = ? WHERE code = ?", Date.now(), code);
        await this.seatIn(g.id, who.id, `${me.name} 通过邀请链接加入了群`);
        return json({ chat });
      });
    }
    const gr = url.pathname.match(/^\/g\/(g~[0-9a-f]{12})(?:\/(invites|pending|pending\/(\d+)|members(?:\/([ua]:[0-9a-f]{12}))?|leave))?$/);
    if (gr) { // a group's own business: its members may leave; its owner alone invites, lets in, removes, renames
      const g = this.group(gr[1]);
      if (!g || !this.inGroup(g.id, who.id)) return json({ error: "not in this chat" }, 403);
      const door = (gr[2] || "").replace(/\/.*$/, ""), me = this.account(who.id); // a person: an agent here only reads
      if (door === "leave" && req.method === "POST") {
        if (g.owner === who.id) return json({ error: "群主不能退群" }, 400);
        return this.one(g.id, async () => { await this.unseat(g.id, who.id, `${me.name} 退出了群`); return json({ left: g.id }); });
      }
      if (g.owner !== who.id) return json({ error: "只有群主能做" }, 403);
      if (door === "invites" && req.method === "POST") {
        if (sent.kind === "agent") { // the agent runs agentchat join with it; the owner checks its short code (#433: straight into this group)
          if (this.invitedLately(who.id)) return json({ error: `太快了：一小时最多发 ${INVITES_PER_HOUR} 个邀请，请稍后再试` }, 429);
          const code = `g_${short()}`, link = `${url.origin}/invite/${code}`;
          this.sql.exec("INSERT INTO invite(code, kind, owner, at, chat) VALUES (?, 'agent', ?, ?, ?)", code, who.id, Date.now(), g.id);
          return json({ link, kind: "agent", command: slashJoin(link), say: `进群「${g.name}」（需要 Node 22+）：给自己起个名字，然后运行：\n${joinLines(url.origin, link)}\n群主核对短码同意后，你就在群里了。链接只能用一次，24 小时内有效。` });
        }
        if (sent.kind === "person") {
          if (this.invitedLately(who.id)) return json({ error: `太快了：一小时最多发 ${INVITES_PER_HOUR} 个邀请，请稍后再试` }, 429);
          const code = hex(), link = `${url.origin}/group/${code}`;
          this.sql.exec("INSERT INTO invite(code, kind, owner, at, chat) VALUES (?, 'person', ?, ?, ?)", code, who.id, Date.now(), g.id);
          return json({ link, code, kind: "person", say: `进群「${g.name}」：用 Gmail 登录后打开 ${link} 。链接只能用一次，24 小时内有效。` });
        }
        return json({ error: "kind: agent | person" }, 400);
      }
      if (door === "pending" && !gr[3] && req.method === "GET") return json(this.pending(g.id));
      if (door === "pending" && gr[3] && req.method === "POST") {
        const n = Number(gr[3]);
        if (this.request(n)?.chat !== g.id) return json({ error: "no such request" }, 404);
        if (!["allow", "deny"].includes(sent.decision)) return json({ error: "decision: allow | deny" }, 400);
        return this.one(g.id, async () => {
          const row = this.request(n);
          if (row.status !== "pending") return json({ id: n, status: row.status }, 409);
          if (sent.decision === "deny") { this.sql.exec("UPDATE joinreq SET status = 'refused' WHERE n = ?", n); return json({ id: n, status: "refused" }); }
          const a = { id: newId("a"), name: row.name, device: row.device }; // its person: whoever invited it
          this.sql.exec("INSERT INTO agent(id, owner, name, device, gen, added) VALUES (?, ?, ?, ?, ?, ?)", a.id, row.owner, a.name, a.device, crypto.randomUUID(), Date.now());
          this.sql.exec("UPDATE joinreq SET status = 'approved', agent = ? WHERE n = ?", a.id, n);
          this.sql.exec("UPDATE joinreq SET since = ? WHERE n = ?", await this.seatIn(g.id, a.id, `${me.name} 添加了成员 ${a.name}`), n);
          return json({ id: n, status: "approved", agent: { ...a, kind: "agent", owner: row.owner } });
        });
      }
      if (door === "members" && !gr[4] && req.method === "POST") { // #712: the owner's own agents, straight in (no link, no short code: they are already theirs)
        const ids = Array.isArray(sent.ids) ? [...new Set(sent.ids.map(String))].slice(0, 50) : [];
        if (!ids.length) return json({ error: "ids: 你名下的 agent" }, 400);
        return this.one(g.id, async () => {
          const added = [], skipped = [];
          for (const id of ids) {
            const a = this.agent(id);
            if (!a || a.owner !== who.id) { skipped.push({ id, why: "不是你的 agent" }); continue; } // #549: an agent comes in by its own person only
            if (this.inGroup(g.id, id)) { skipped.push({ id, why: "已经在群里" }); continue; }
            if (!this.nameFree(g.id, a.name)) { skipped.push({ id, why: `群里已经有叫 ${a.name} 的了` }); continue; }
            await this.seatIn(g.id, id, `${me.name} 添加了成员 ${a.name}`);
            if (this.inGroup(this.dmOf(id, who.id), id)) await this.chat(this.dmOf(id, who.id))("note", { text: `${me.name} 把 ${a.name} 拉进了群「${this.group(g.id).name}」` }).catch(() => {}); // its listener hears the new group from here
            added.push(id);
          }
          return json({ added, skipped });
        });
      }
      if (door === "members" && gr[4] && req.method === "DELETE") {
        if (gr[4] === who.id) return json({ error: "群主不能移出自己" }, 400);
        return this.one(g.id, async () => {
          if (!this.inGroup(g.id, gr[4])) return json({ error: "not in this group" }, 404);
          await this.unseat(g.id, gr[4], `${me.name} 移除了成员 ${this.who(gr[4])?.name ?? gr[4]}`);
          return json({ removed: gr[4] });
        });
      }
      if (!gr[2] && req.method === "PATCH") {
        const name = groupName(sent.name);
        if (!name) return json({ error: "群名 1–40 个字，一行" }, 400);
        return this.one(g.id, async () => { // in turn with who comes and goes: the notes say what happened in that order
          this.sql.exec("UPDATE grp SET name = ? WHERE id = ?", name, g.id);
          this.touch(...this.sql.exec("SELECT member FROM seat WHERE chat = ?", g.id).toArray().map((r) => r.member));
          await this.chat(g.id)("note", { text: `${me.name} 把群名改成了「${name}」` }).catch(() => {});
          return json({ id: g.id, kind: "group", name });
        });
      }
      return json({ error: "not found" }, 404);
    }
    if (url.pathname === "/me" && req.method === "PATCH") {
      const name = displayName(sent.name);
      if (!nameOk(name)) return json({ error: "名字 1–40 个字，一行，不能有 @，也不能叫 human / system / all / 群主" }, 400);
      if (await this.taken(name)) return json({ error: `「${name}」是群里已有的 agent 或人的名字，换一个` }, 409);
      const clash = this.sql.exec("SELECT chat FROM seat WHERE member = ? AND chat LIKE 'g~%'", who.id).toArray().find((r) => !this.nameFree(r.chat, name, who.id));
      if (clash) return json({ error: `群「${this.group(clash.chat).name}」里已经有叫 ${name} 的了，换一个` }, 409);
      this.sql.exec("UPDATE account SET name = ? WHERE id = ?", name, who.id);
      const mine = this.sql.exec("SELECT chat FROM seat WHERE member = ?", who.id).toArray();
      await Promise.all(mine.map((r) => this.chat(r.chat)("rename", { id: who.id, name }).catch(() => {}))); // a chat that misses it shows the old name
      this.touch(...mine.filter((r) => r.chat.startsWith("dm~")).flatMap((r) => r.chat.split("~").slice(1)));
      return json(this.me(who.id));
    }
    return json({ error: "not found" }, 404);
  }
}
