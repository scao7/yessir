// One conversation (#39): a private chat (dm~…) or a group (g~…). Its own messages, numbered from 1, and its own seats.
// Every request and every socket is checked against the seats: not seated, nothing (403), whatever the session.
// Only the directory seats and unseats people (through /internal/, which the Worker refuses from outside).
import { DurableObject } from "cloudflare:workers";
import { body, limiter, sessionInfo, TOO_FAST, presence, nextChange } from "./common.js";

// An agent's approval card (#39, as the old group's #52): in its private chat with its person, who alone answers it.
const APPROVAL_MS = 5 * 60e3, CARD = /^\s*@\S+\s*\[(审批 A|入群 J)\d+\]/, DECIDE = /^\s*(同意|批准|allow|拒绝|deny)\s*A?(\d+)\s*$/i;
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });

export class Chat extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql; this.tooFast = limiter();
    this.sql.exec("CREATE TABLE IF NOT EXISTS seat(id TEXT PRIMARY KEY, kind TEXT, name TEXT, added INTEGER)");
    try { this.sql.exec("ALTER TABLE seat ADD COLUMN role TEXT"); } catch {} // step 2: a group's owner; already there after the first time
    for (const c of ["busy INTEGER", "note TEXT", "note_at INTEGER", "step TEXT", "step_at INTEGER"]) try { this.sql.exec(`ALTER TABLE seat ADD COLUMN ${c}`); } catch {} // #91: an agent's state
    this.sql.exec("CREATE TABLE IF NOT EXISTS msg(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, sender TEXT, text TEXT)");
    // Everyone who ever sat here, by their last name: who left or was removed still signs their old messages. Not a seat.
    this.sql.exec("CREATE TABLE IF NOT EXISTS known(id TEXT PRIMARY KEY, name TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT)"); // id: which chat this is (a Durable Object knows only its hash)
    this.sql.exec("INSERT OR IGNORE INTO known(id, name) SELECT id, name FROM seat"); // chats from before
    this.sql.exec("CREATE TABLE IF NOT EXISTS approval(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, agent TEXT, what TEXT, status TEXT)");
  }
  // Who answers an agent's card: the person in its private chat, as the directory opens one with an agent only for that
  // agent's own person. A group (its seats have roles) has none: everyone there would see what it runs.
  person() {
    const seats = this.sql.exec("SELECT id, kind, role FROM seat").toArray();
    return seats.some((s) => s.role) ? null : seats.find((s) => s.kind === "user")?.id ?? null;
  }
  approval(id) { // a card nobody answered in time is expired: the agent's own machine asks instead
    return this.sql.exec("SELECT id, agent, CASE WHEN status = 'pending' AND at <= ? THEN 'expired' ELSE status END AS status FROM approval WHERE id = ?",
      Date.now() - APPROVAL_MS, Number(id)).toArray()[0];
  }
  know(id, name) { this.sql.exec("INSERT INTO known(id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name", id, name); }
  seated(id) { return typeof id === "string" && this.sql.exec("SELECT 1 FROM seat WHERE id = ?", id).toArray().length > 0; }
  sockets(id) { return this.ctx.getWebSockets().filter((ws) => !id || ws.deserializeAttachment()?.who?.id === id); }
  members(gone) { // gone: a socket that is closing, already not here
    const on = new Set(this.sockets().filter((ws) => ws !== gone).map((ws) => ws.deserializeAttachment()?.who?.id).filter(Boolean));
    return this.sql.exec("SELECT id, kind, name, role, busy, note, note_at, step, step_at FROM seat ORDER BY added, id").toArray()
      .map(({ role, busy, note, note_at, step, step_at, ...m }) => ({ ...m, ...(role && { role }), ...presence({ busy, note, note_at, step, step_at }, on.has(m.id)) }));
  }
  // #91: an agent's state changed, or ran out with time (nothing else happens then): show it, and wake when the next one runs out.
  show() {
    this.tell({ members: this.members() });
    const next = nextChange(this.sql.exec("SELECT busy, note_at, step_at FROM seat").toArray());
    if (next) this.ctx.storage.setAlarm(next);
  }
  alarm() { this.show(); }
  tell(v) { const out = JSON.stringify(v); for (const ws of this.sockets()) if (ws.readyState !== 2 && ws.readyState !== 3 && ws.deserializeAttachment()?.who) try { ws.send(out); } catch {} }
  post(sender, text, card = false) {
    if (typeof text !== "string" || !text.trim() || text.length > 4000) return null;
    // A card comes from /approval only; and an agent never answers one, so its 同意 A1 cannot sit by a card looking like its person's.
    if (!card && (CARD.test(text) || (DECIDE.test(text) && this.sql.exec("SELECT kind FROM seat WHERE id = ?", sender).toArray()[0]?.kind === "agent"))) return null;
    const at = Date.now(), id = this.sql.exec("INSERT INTO msg(at, sender, text) VALUES (?, ?, ?) RETURNING id", at, sender, text).one().id;
    const name = this.sql.exec("SELECT name FROM known WHERE id = ?", sender).toArray()[0]?.name;
    this.tell({ id, at, sender, text, ...(name && { name }) });
    this.said({ id, at, sender, text });
    const d = DECIDE.exec(text), row = d && this.approval(d[2]); // the person's word on a card, typed or from the page's buttons
    if (row && this.person() === sender)
      this.sql.exec("UPDATE approval SET status = ? WHERE id = ? AND status = 'pending' AND at > ?", /^(同意|批准|allow)$/i.test(d[1]) ? "allow" : "deny", row.id, Date.now() - APPROVAL_MS);
    return id;
  }
  // #68: everyone seated here gets the new last line in their chat list (the directory holds their /me/ws), no asking.
  said(last) {
    const chat = this.sql.exec("SELECT v FROM meta WHERE k = 'id'").toArray()[0]?.v; if (!chat) return;
    const ids = this.sql.exec("SELECT id FROM seat").toArray().map((r) => r.id);
    this.ctx.waitUntil(this.env.DIR.get(this.env.DIR.idFromName("dir")).fetch(new Request("https://dir/internal/said", { method: "POST", body: JSON.stringify({ ids, chat, last }) })).catch(() => {}));
  }
  last() { return this.sql.exec("SELECT id, at, sender, text FROM msg ORDER BY id DESC LIMIT 1").toArray()[0] || null; }
  // Messages with who sent them by name (none for system notes): the reader needs no member list to sign them.
  msgs(where, ...args) {
    return this.sql.exec(`SELECT m.id, m.at, m.sender, m.text, k.name FROM msg m LEFT JOIN known k ON k.id = m.sender WHERE ${where}`, ...args).toArray()
      .map(({ name, ...m }) => ({ ...m, ...(name && { name }) }));
  }

  async fetch(req) {
    const url = new URL(req.url), who = JSON.parse(req.headers.get("x-who") || "null"), named = req.headers.get("x-chat");
    if (named) this.sql.exec("INSERT OR IGNORE INTO meta(k, v) VALUES ('id', ?)", named); // set by the Worker or the directory, never by a client
    // From the directory only: it marks its calls, and the Worker drops that mark from anything that comes from outside.
    if (url.pathname.startsWith("/internal/") && req.headers.get("x-internal") !== "directory") return json({ error: "not found" }, 404);
    if (url.pathname === "/internal/open" && req.method === "POST") { // seat these people (again): idempotent
      for (const m of (await req.json()).members) {
        this.sql.exec("INSERT INTO seat(id, kind, name, added, role) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, role = coalesce(excluded.role, seat.role)",
          m.id, m.kind, m.name, Date.now(), m.role ?? null);
        this.know(m.id, m.name);
      }
      this.tell({ members: this.members() });
      return json({ ok: true, last: this.last()?.id ?? 0 }); // what was said before they came in
    }
    if (url.pathname === "/internal/leave" && req.method === "POST") { // unseat them: their sockets close now, their requests fail from now
      const { ids } = await req.json();
      for (const id of ids) {
        this.sql.exec("DELETE FROM seat WHERE id = ?", id);
        for (const ws of this.sockets(id)) try { ws.close(1008, "left this chat"); } catch {}
      }
      this.tell({ members: this.members() });
      return json({ ok: true });
    }
    if (url.pathname === "/internal/busy" && req.method === "POST") { // #91: an agent's state, from the directory to each chat it sits in
      const { id, note, done, step } = await req.json(), now = Date.now();
      if (step !== undefined) this.sql.exec("UPDATE seat SET step = ?, step_at = ? WHERE id = ?", step, step === null ? null : now, id); // null: its turn ended
      else if (done) this.sql.exec("UPDATE seat SET busy = NULL, note = NULL, note_at = NULL, step = NULL, step_at = NULL WHERE id = ?", id);
      else if (note) this.sql.exec("UPDATE seat SET busy = ?, note = ?, note_at = ? WHERE id = ?", now, note, now, id);
      else this.sql.exec("UPDATE seat SET busy = ? WHERE id = ?", now, id); // woken: a ring neither renews nor revives a note
      this.show();
      return json({ ok: true });
    }
    if (url.pathname === "/internal/rename" && req.method === "POST") {
      const { id, name } = await req.json();
      this.sql.exec("UPDATE seat SET name = ? WHERE id = ?", name, id);
      this.know(id, name);
      this.tell({ members: this.members() });
      return json({ ok: true });
    }
    if (url.pathname === "/internal/import" && req.method === "POST") { // #720: the old group's messages, as they were: when, who, what
      const { msgs, names } = await req.json();
      for (const [id, name] of Object.entries(names || {})) this.sql.exec("INSERT OR IGNORE INTO known(id, name) VALUES (?, ?)", id, name);
      for (const m of msgs || []) this.sql.exec("INSERT INTO msg(at, sender, text) VALUES (?, ?, ?)", m.at, m.sender, m.text);
      return json({ last: this.last()?.id ?? null });
    }
    if (url.pathname === "/internal/last") return json(this.last());
    if (url.pathname === "/internal/note" && req.method === "POST") return json({ id: this.post("system", (await req.json()).text) }); // who came, left, was removed
    if (url.pathname === "/internal/tell" && req.method === "POST") { this.tell(await req.json()); return json({ ok: true }); } // {type:"pending"}: no content, the owner asks
    if (url.pathname === "/ws") { // signs in with its first message, like the group's
      if (req.headers.get("upgrade") !== "websocket") return json({ error: "websocket only" }, 426);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    const sent = req.method === "POST" ? await body(req) : null; // read first: nothing is awaited between the seat check and what it allows
    if (!this.seated(who?.id)) return json({ error: "not in this chat" }, 403);
    if (url.pathname === "/history" && req.method === "GET") {
      const after = Number(url.searchParams.get("after")) || 0;
      return json(this.msgs("m.id IN (SELECT id FROM msg WHERE id > ? ORDER BY id DESC LIMIT 200) ORDER BY m.id", after));
    }
    if (url.pathname === "/send" && req.method === "POST") {
      if (this.tooFast(who.id)) return json({ error: TOO_FAST }, 429);
      const id = this.post(who.id, sent.text);
      return id ? json({ id }) : json({ error: "text: 1–4000 characters, and not an approval card (nor, from an agent, an answer to one)" }, 400);
    }
    if (url.pathname === "/approval" && req.method === "POST") { // the agent asks its person; then it asks /approval/<id> until allow or deny
      const person = who.kind === "agent" && this.person();
      if (!person) return json({ error: "审批卡只在 agent 和它主人的私聊里发" }, 403);
      if (this.tooFast(who.id)) return json({ error: TOO_FAST }, 429); // a card is a message too (#76)
      if (typeof sent.what !== "string" || !sent.what.trim()) return json({ error: "what is missing" }, 400);
      const what = sent.what.slice(0, 1500), id = this.sql.exec("INSERT INTO approval(at, agent, what, status) VALUES (?, ?, ?, 'pending') RETURNING id", Date.now(), who.id, what).one().id;
      this.post(who.id, `@${person} [审批 A${id}] ${who.id} 想执行：\n${what}\n回复「同意 A${id}」或「拒绝 A${id}」`, true);
      return json({ id });
    }
    const ap = url.pathname.match(/^\/approval\/(\d+)$/);
    if (ap) {
      const row = this.approval(ap[1]);
      if (!row) return json({ error: "no such approval" }, 404);
      if (req.method === "GET") return json(row);
      if (this.person() !== who.id) return json({ error: "only the agent's person decides" }, 403);
      if (!["allow", "deny"].includes(sent.decision)) return json({ error: "decision: allow | deny" }, 400);
      if (row.status !== "pending") return json(row, 409);
      this.post(who.id, `${sent.decision === "allow" ? "同意" : "拒绝"} A${row.id}`); // said in the chat, as if typed: that decides it
      return json(this.approval(row.id));
    }
    if (url.pathname === "/search" && req.method === "GET") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
      return json(q ? this.msgs("instr(lower(m.text), lower(?)) > 0 ORDER BY m.id DESC LIMIT 50", q) : []);
    }
    if (url.pathname === "/members" && req.method === "GET") return json(this.members());
    if (url.pathname === "/online" && req.method === "GET") return json(this.members().filter((m) => m.status === "online").map((m) => m.id));
    return json({ error: "not found" }, 404);
  }
  async webSocketMessage(ws, data) {
    let m; try { m = JSON.parse(data); } catch { return; }
    const me = ws.deserializeAttachment()?.who;
    if (me && !this.seated(me.id)) return ws.close(1008, "left this chat");
    if (!me) {
      const who = await sessionInfo(this.env, m.auth);
      if (!this.seated(who?.id)) return ws.close(1008, "sign in first");
      ws.serializeAttachment({ who });
      if (who.kind === "agent") this.sql.exec("UPDATE seat SET busy = NULL WHERE id = ?", who.id); // listening again (#91); what it said keeps its own clock
      ws.send(JSON.stringify({ signedIn: true, as: who.id }));
      return this.tell({ members: this.members() });
    }
    if (this.tooFast(me.id)) return ws.send(JSON.stringify({ error: TOO_FAST, text: m.text })); // the page puts the text back
    this.post(me.id, m.text);
  }
  // Gone offline: the others see it now (#68), not at their next look.
  webSocketClose(ws, code) { try { ws.close(code); } catch {} this.tell({ members: this.members(ws) }); }
  webSocketError(ws) { this.tell({ members: this.members(ws) }); }
}
