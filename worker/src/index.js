// One group chat for one owner's agents and the owner.
// Identity is stamped by the server from a signed session, never taken from the message:
//   an agent session (one id) is bought with a GitHub token of OWNER (gh on the owner's machine);
//   the human session comes from the group's own password (set once in /signin, stored as a salted hash),
//   or GitHub sign-in in the browser when GITHUB_CLIENT_ID is set. Until a password is set, the CLI may mint it.
//   A person the human invited signs in with a name and a password of their own: they talk and @ agents, and decide nothing.
import { DurableObject } from "cloudflare:workers";
import { GitHubPreviews } from "./github.js";
import PAGE from "./page.html";
import SIGNIN from "./signin.html";
import PERSON from "./person.html";
import AGENTCHAT from "../../agentchat.mjs"; // served as text, so a new machine needs nothing but Node
export { Directory } from "./directory.js";
import { INVITE_MS, JOIN_MS, joinLines, enc, b64url, newSession, sessionInfo, body, limiter, TOO_FAST, presence, nextChange, cleanNote } from "./common.js";
export { Chat } from "./chat.js";

const NAME = /^[\w.-]{1,40}$/;
async function pbkdf2(password, salt) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return b64url(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, key, 256));
}
const APPROVAL_MS = 300000; // the hook waits this long, then the local prompt takes over
const json = (v, status = 200, headers = {}) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", ...headers } });
// Asking to join (POST /join) and polling one's own request (GET /join/<n>) need no session.
// c_… invites and c… requests are the directory's: an agent becoming someone's contact (#39), in no group.
const joinOpen = (req, url) => (req.method === "POST" && url.pathname === "/join") || (req.method === "GET" && /^\/join\/c?\d+$/.test(url.pathname));
const contactJoin = async (req, url) => req.method === "GET" ? /^\/join\/c/.test(url.pathname) : /^[cg]_/.test(String((await body(req.clone())).invite || "")); // c_: someone's contact; g_: into a group (step 2)
// A person's own name: never one an agent, the human, the system or @all answers to.
const RESERVED = ["human", "system", "all"];
const personInvite = async (env, url) => (await (await env.ROOM.get(env.ROOM.idFromName("main"))
  .fetch(new Request(new URL(`/internal${url.pathname}`, url)))).json()).kind === "person";
// Sign in as anyone, for local runs and tests only: never with real Google set up, never on a public host.
const fakeGoogle = (env, url) => env.DEV_GOOGLE === "fake" && !env.GOOGLE_CLIENT_ID && /^(localhost|127\.0\.0\.1|.+\.test)$/.test(url.hostname);
const githubLogin = async (auth) => {
  const r = await fetch("https://api.github.com/user", { headers: { authorization: auth, "user-agent": "yessir" } });
  return r.ok ? (await r.json()).login : null;
};

export default {
  async fetch(req, env) {
    // Without the signing secret nothing can sign in; say so before any route stores anything (found in the merge rehearsal).
    if (!env.SESSION_SECRET) return new Response("SESSION_SECRET is not set: wrangler secret put SESSION_SECRET (local: worker/.dev.vars)", { status: 500 });
    const url = new URL(req.url);
    // A person's invite opens a page (name + password); an agent's stays a line of text for its terminal.
    if (/^\/invite\/\w+$/.test(url.pathname) && (await personInvite(env, url))) return new Response(PERSON, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    if (url.pathname === "/agentchat.mjs") return new Response(AGENTCHAT, { headers: { "content-type": "text/javascript; charset=utf-8" } });
    if (/^\/(contact|group)\/\w+$/.test(url.pathname)) return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }); // a person's contact link: the page signs in, then accepts it
    if (/^\/invite\/\w+$/.test(url.pathname))
      return new Response(`${url.pathname.startsWith("/invite/c_") ? "这是请 agent 做你联系人的邀请（不进任何群）" : "这是给 agent 的入群邀请"}。在那个 agent 的电脑上（Node 22+）运行：\n${joinLines(url.origin, url.href)}\n`, { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (url.pathname === "/signin") return new Response(SIGNIN, { headers: { "content-type": "text/html; charset=utf-8" } });
    const stub = env.ROOM.get(env.ROOM.idFromName("main"));
    // Only this Worker says who is asking: drop any x-who a caller sent, and set it only after checking the session.
    const to = (s) => ({ fetch: (r, who = null) => { const f = new Request(r); f.headers.delete("x-who"); f.headers.delete("x-internal"); if (who) f.headers.set("x-who", JSON.stringify(who)); return s.fetch(f); } });
    const room = to(stub), dir = to({ fetch: (r) => env.DIR.get(env.DIR.idFromName("dir")).fetch(r) }); // the directory only when asked
    // The human's password: set once, then sign in with it. Both live in the room (one place, one lock).
    if (url.pathname.startsWith("/internal/")) return json({ error: "not found" }, 404);
    if (url.pathname === "/human/login" || url.pathname === "/human/state" || url.pathname === "/person/login") return room.fetch(req);
    if (joinOpen(req, url)) { // an invite code or the request's own secret stands in for a session
      if (!(await contactJoin(req, url))) return room.fetch(req);
      // The directory hands an approved agent's id and generation over once; only this Worker signs sessions.
      const r = await dir.fetch(req), j = await r.clone().json();
      return j.status === "approved" ? json({ status: "approved", id: j.id, say: j.say, since: j.since, session: await newSession(env, "agent", j.id, j.gen) }) : r;
    }
    // The first password is set on /signin by whoever comes first (the owner, right after deploying); then it is locked.
    // Before it exists anyone with the owner's gh could be the human anyway, so a session check here added nothing but a step.
    if (url.pathname === "/human/setup") return room.fetch(req);

    // An agent (or, before browser sign-in is set up, the owner's CLI) trades a GitHub token for a session.
    if (url.pathname === "/login" && req.method === "POST") {
      if ((await githubLogin(req.headers.get("authorization") || "")) !== env.OWNER) return json({ error: "not the owner" }, 403);
      const { id, human } = await body(req);
      if (human) {
        if (env.GITHUB_CLIENT_ID || (await (await room.fetch(new Request(new URL("/human/state", req.url)))).json()).password)
          return json({ error: "the human signs in on the page (/signin)" }, 403);
        return json({ session: await newSession(env, "human", "human") });
      }
      if (!NAME.test(id || "") || ["human", "system"].includes(id)) return json({ error: "id must be a name (letters, digits, . _ -)" }, 400);
      const now = await Promise.resolve().then(() => dir.fetch(new Request(new URL(`/internal/moved/${id}`, req.url)))).then((r) => r.json()).catch(() => ({})); // moved to an account (#720): its agent there; no directory, nothing moved
      if (now.id) return json({ session: await newSession(env, "agent", now.id, now.gen) });
      if (!(await (await room.fetch(new Request(new URL(`/internal/member/${id}`, req.url)))).json()).member)
        return json({ error: `${id} is not a member: the owner adds it on the group page first` }, 403);
      return json({ session: await newSession(env, "agent", id) });
    }

    // The human: GitHub sign-in in the browser.
    if (url.pathname === "/auth/github" && env.GITHUB_CLIENT_ID) {
      const state = crypto.randomUUID();
      const to = new URL("https://github.com/login/oauth/authorize");
      to.search = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, state, allow_signup: "false", scope: "" });
      return new Response(null, { status: 302, headers: { location: to, "set-cookie": `st=${state}; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600` } });
    }
    if (url.pathname === "/auth/callback" && env.GITHUB_CLIENT_ID) {
      const state = (req.headers.get("cookie") || "").match(/(?:^|;\s*)st=([\w-]+)/)?.[1];
      if (!state || state !== url.searchParams.get("state")) return new Response("sign-in expired, try again", { status: 400 });
      const t = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code: url.searchParams.get("code") }),
      }).then((r) => r.json());
      if (!t.access_token || (await githubLogin(`Bearer ${t.access_token}`)) !== env.OWNER) return new Response("not the owner", { status: 403 });
      const gen = (await (await room.fetch(new Request(new URL("/human/state", req.url)))).json()).gen;
      return new Response(null, { status: 302, headers: { location: `/#s=${encodeURIComponent(await newSession(env, "human", "human", gen))}` } });
    }

    // People: Google sign-in (#39). The account lives in the directory, not in any one group.
    const google = async (u) => { // Google has vouched for this person: their account, made the first time
      const r = await dir.fetch(new Request(new URL("/internal/google", req.url), { method: "POST", body: JSON.stringify({ ...u, ip: req.headers.get("cf-connecting-ip") }) }));
      if (!r.ok) return new Response((await r.json()).error, { status: r.status, headers: { "content-type": "text/plain; charset=utf-8" } });
      const { id, gen } = await r.json();
      return new Response(null, { status: 302, headers: { location: `/#s=${encodeURIComponent(await newSession(env, "user", id, gen))}`, "set-cookie": "gst=; Path=/auth/google; Max-Age=0" } });
    };
    if (url.pathname === "/auth/google" && env.GOOGLE_CLIENT_ID) {
      const state = crypto.randomUUID(), go = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      go.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${url.origin}/auth/google/callback`, response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
      return new Response(null, { status: 302, headers: { location: go, "set-cookie": `gst=${state}; Path=/auth/google; HttpOnly; Secure; SameSite=Lax; Max-Age=600` } });
    }
    if (url.pathname === "/auth/google/callback" && env.GOOGLE_CLIENT_ID) {
      const state = (req.headers.get("cookie") || "").match(/(?:^|;\s*)gst=([\w-]+)/)?.[1];
      if (!state || state !== url.searchParams.get("state")) return new Response("登录过期了，再试一次", { status: 400 });
      const t = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code: url.searchParams.get("code") || "", client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET || "", redirect_uri: `${url.origin}/auth/google/callback`, grant_type: "authorization_code" }),
      }).then((r) => r.json()).catch(() => ({}));
      const u = t.access_token && (await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${t.access_token}` } }).then((r) => (r.ok ? r.json() : null)).catch(() => null));
      if (!u?.sub || u.email_verified !== true) return new Response("Google 没有确认这个邮箱", { status: 403 });
      return google({ sub: u.sub, email: u.email, name: u.name });
    }
    if (url.pathname === "/auth/google/fake" && fakeGoogle(env, url)) {
      const email = url.searchParams.get("email") || "";
      if (!/^[^@\s]+@[^@\s]+$/.test(email)) return json({ error: "email=" }, 400);
      return google({ sub: `fake:${email}`, email, name: url.searchParams.get("name") || "" });
    }

    // A chat of its own (#39: a private chat dm~<id>~<id>, a group g~<id>): /g/<chat>/<path>, checked against that chat's seats.
    // Only its six doors, each with its method, and the request goes on with exactly the path checked here (found by codex-mac-01).
    if (url.pathname.startsWith("/g/")) {
      const CHAT = /^(dm~[ua]:[0-9a-f]{12}~[ua]:[0-9a-f]{12}|g~[0-9a-f]{12})$/;
      // A group's own business (step 2) is the directory's, which checks each door's method: who is invited, let in, removed.
      const d = url.pathname.match(/^\/g\/(g~[0-9a-f]{12})(?:\/(invites|pending|pending\/\d+|members\/[ua](?::|%3[aA])[0-9a-f]{12}|leave))?$/)
        || (req.method === "POST" && url.pathname.match(/^\/g\/(g~[0-9a-f]{12})\/(members)$/)); // adding members is the directory's; reading them, the chat's (#712)
      if (d) {
        const as = await sessionInfo(env, (req.headers.get("authorization") || "").replace(/^Bearer /, "")); // none: the directory says sign in
        const inner = new URL(url); inner.search = ""; inner.pathname = `/g/${d[1]}${d[2] ? `/${decodeURIComponent(d[2])}` : ""}`; // its links keep this origin
        return dir.fetch(new Request(inner, req), as);
      }
      const g = url.pathname.match(/^\/g\/([^/]+)\/(history|search|members|online|send|ws|approval|approval\/\d+)$/);
      let chat = null; try { chat = g && decodeURIComponent(g[1]); } catch {} // not even decodable: no such chat
      const may = !g ? [] : /^(send|approval)$/.test(g[2]) ? ["POST"] : g[2].startsWith("approval/") ? ["GET", "POST"] : ["GET"]; // an agent's card (#39): asked, read, answered
      if (!chat || !CHAT.test(chat) || !may.includes(req.method)) return json({ error: "not found" }, 404);
      const door = new URL("https://chat/"); door.pathname = `/${g[2]}`; door.search = url.search;
      const inner = new Request(door, req), at = to(env.CHAT.get(env.CHAT.idFromName(chat)));
      inner.headers.set("x-chat", chat); // which chat this is, for its pushes (#68): the Worker's word, not the client's
      if (g[2] === "ws") return at.fetch(inner); // signs in with its first message
      const as = await sessionInfo(env, (req.headers.get("authorization") || "").replace(/^Bearer /, ""));
      return as ? at.fetch(inner, as) : json({ error: "sign in first" }, 401);
    }
    if (url.pathname === "/me/ws") return dir.fetch(req); // a person's pushes (#68): signs in with its first message
    // A WebSocket signs in with its first message (no secret in the URL); everything else with a bearer header.
    let who = null;
    if (url.pathname !== "/ws" && !(who = await sessionInfo(env, (req.headers.get("authorization") || "").replace(/^Bearer /, ""))))
      return json({ error: "sign in first" }, 401);
    if (url.pathname === "/move" && req.method === "POST") { // #720: signed in with Gmail, the old group's password proves it is theirs to take
      if (who?.kind !== "user") return json({ error: "先用 Gmail 登录，再在这里输入老群的密码" }, 403);
      const { password, name } = await body(req);
      const h = await room.fetch(new Request(new URL("/human/login", req.url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) }));
      if (!h.ok) return h; // wrong (5 tries, then 15 minutes), or none set
      return room.fetch(new Request(new URL("/internal/move", req.url), { method: "POST", body: JSON.stringify({ account: who.id, name }) }));
    }
    // Accounts and their agents (#39: ids u:… and a:…) belong to the directory and never reach the old group.
    if (who?.kind === "user" || (who?.kind === "agent" && who.id.includes(":"))) return dir.fetch(req, who);
    return room.fetch(req, who);
  },
};

export class Room extends DurableObject {
  previews = new GitHubPreviews();

  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS msg(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, sender TEXT, text TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS human(k TEXT PRIMARY KEY, v TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS invite(code TEXT PRIMARY KEY, at INTEGER, used INTEGER)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS joinreq(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, agent TEXT, device TEXT, short TEXT, secret TEXT, status TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS member(id TEXT PRIMARY KEY, added INTEGER, busy INTEGER, note TEXT, note_at INTEGER, step TEXT, step_at INTEGER)");
    for (const c of ["note TEXT", "note_at INTEGER", "step TEXT", "step_at INTEGER"]) try { this.sql.exec(`ALTER TABLE member ADD COLUMN ${c}`); } catch {} // groups made before notes
    if (!this.sql.exec("SELECT COUNT(*) AS n FROM member").one().n) // the group's first members (this deployment)
      for (const id of (env.FIRST_MEMBERS || "").split(",").map((x) => x.trim()).filter(Boolean))
        this.sql.exec("INSERT OR IGNORE INTO member(id, added) VALUES (?, ?)", id, Date.now());
    // People the human invited: their own password (salted hash), generation and wrong tries.
    this.sql.exec("CREATE TABLE IF NOT EXISTS person(id TEXT PRIMARY KEY, hash TEXT, salt TEXT, gen TEXT, added INTEGER, fails TEXT)");
    for (const [t, c] of [["invite", "kind TEXT"], ["joinreq", "kind TEXT"], ["joinreq", "hash TEXT"], ["joinreq", "salt TEXT"],
      ["invite", "owner TEXT"], ["joinreq", "owner TEXT"], ["member", "owner TEXT"]]) // owner: whose agent (NULL: the human's)
      try { this.sql.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`); } catch {} // groups made before people
    this.sql.exec("CREATE TABLE IF NOT EXISTS approval(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, agent TEXT, what TEXT, status TEXT)");
    this.tooFast = limiter();
  }
  // Each agent has an owner: the human, or a person the human invited (an agent whose person was removed falls back to the human).
  ownerOf(agent) { const o = this.sql.exec("SELECT owner FROM member WHERE id = ?", agent).toArray()[0]?.owner; return o && this.person(o) ? o : "human"; }
  joinOwner(id) { const o = this.sql.exec("SELECT owner FROM joinreq WHERE id = ?", id).toArray()[0]?.owner; return o && this.person(o) ? o : "human"; }
  // Only an agent's owner decides its cards: "同意 A3" / "拒绝 A3" (or allow / deny) in the group, or the page's buttons.
  // A join is the inviter's to allow; the human may also refuse any (the group is theirs).
  decide(who, text) {
    if (who.kind !== "human" && who.kind !== "person") return;
    const me = who.kind === "human" ? "human" : who.id;
    const j = /^\s*(同意|批准|allow|拒绝|deny)\s*J(\d+)\s*$/i.exec(text);
    if (j) {
      const allow = /^(同意|批准|allow)$/i.test(j[1]), owner = this.joinOwner(Number(j[2]));
      return me === owner || (me === "human" && !allow) ? this.decideJoin(Number(j[2]), allow, me) : undefined;
    }
    const m = /^\s*(同意|批准|allow|拒绝|deny)\s*A?(\d+)\s*$/i.exec(text);
    if (!m) return;
    const row = this.approval(m[2]);
    if (!row || this.ownerOf(row.agent) !== me) return;
    const status = /^(同意|批准|allow)$/i.test(m[1]) ? "allow" : "deny";
    this.sql.exec("UPDATE approval SET status = ? WHERE id = ? AND status = 'pending' AND at > ?", status, Number(m[2]), Date.now() - APPROVAL_MS);
  }
  approval(id) { // a card nobody answered in time is expired: the agent's local prompt took over
    return this.sql.exec("SELECT id, agent, CASE WHEN status = 'pending' AND at <= ? THEN 'expired' ELSE status END AS status FROM approval WHERE id = ?",
      Date.now() - APPROVAL_MS, Number(id)).toArray()[0];
  }
  movedSay(name) { return `这个群已经搬到群主的账号里（群「${name}」）：用 Gmail 登录去那里。这里只读。`; }
  post(who, text, card = false) {
    if (typeof text !== "string" || !text.trim() || text.length > 4000 || this.kv("moved")) return null; // moved (#720): read only
    // The page draws these as cards with buttons: only the server itself makes them (found by claude-mac-02).
    if (!card && /^\s*@[\w.-]+\s*\[(审批 A|入群 J)\d+\]/.test(text)) return null;
    const at = Date.now(), sender = who.kind === "human" ? "human" : who.id;
    const id = this.sql.exec("INSERT INTO msg(at, sender, text) VALUES (?, ?, ?) RETURNING id", at, sender, text).one().id;
    this.decide(who, text);
    const out = JSON.stringify({ id, at, sender, text });
    for (const ws of this.ctx.getWebSockets()) if (ws.deserializeAttachment()?.who) try { ws.send(out); } catch {}
    return id;
  }
  online(gone) { // gone: a socket that is closing, already not here
    return [...new Set(this.ctx.getWebSockets().filter((ws) => ws !== gone).map((ws) => ws.deserializeAttachment()?.who).filter(Boolean)
      .map((w) => (w.kind === "human" ? "human" : w.id)))].sort();
  }
  // Who is here: busy with a note (the agent said what it is doing; wins over online); busy: woken and not listening
  // again yet; online: listening; else offline. A note and a ring fade after BUSY_MS, a hook's step after STEP_MS.
  roster(gone) {
    const on = new Set(this.online(gone));
    return this.sql.exec("SELECT id, added, busy, note, note_at, step, step_at FROM member ORDER BY added").toArray().map(({ id, added, busy, note, note_at, step, step_at }) => {
      const { status, note: shown } = presence({ busy, note, note_at, step, step_at }, on.has(id));
      const owner = this.ownerOf(id); // shown only for a person's agents
      return { id, added, status, ...(shown && { note: shown }), ...(owner !== "human" ? { owner } : {}) };
    }).concat(this.sql.exec("SELECT id, added FROM person ORDER BY added").toArray() // people: kind tells them from agents
      .map(({ id, added }) => ({ id, added, kind: "person", status: on.has(id) ? "online" : "offline" })));
  }
  // Every open page hears who is here when it changes (#68), instead of asking every 10 s. A ring, a note or a step
  // also runs out with time, not with a request: the alarm wakes this room when the next one does.
  pushRoster(gone) {
    const out = JSON.stringify({ members: this.roster(gone), online: this.online(gone) });
    if (out !== this.pushed) {
      this.pushed = out;
      for (const ws of this.ctx.getWebSockets()) if (ws !== gone && ws.deserializeAttachment()?.who) try { ws.send(out); } catch {}
    }
    const next = nextChange(this.sql.exec("SELECT busy, note_at, step_at FROM member").toArray());
    if (next) this.ctx.storage.setAlarm(next);
  }
  alarm() { this.pushRoster(); }
  kv(k, v) {
    if (v === undefined) return this.sql.exec("SELECT v FROM human WHERE k = ?", k).toArray()[0]?.v ?? null;
    this.sql.exec("INSERT INTO human(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, String(v));
  }
  async humanRoutes(req, url) {
    if (url.pathname === "/human/state") return json({ password: !!this.kv("hash"), gen: this.kv("gen") ?? "-", moved: !!this.kv("moved") }); // moved (#94): the page stops offering the old group
    const { password } = await body(req);
    if (typeof password !== "string" || password.length < 8 || password.length > 200) return json({ error: "密码至少 8 位" }, 400);
    if (url.pathname === "/human/setup") {
      // Set once. Resetting is a server-side act (delete the row), never a request.
      if (this.kv("hash")) return json({ error: "密码已经设置过了" }, 409);
      const salt = crypto.randomUUID();
      this.kv("salt", salt); this.kv("hash", await pbkdf2(password, salt)); this.kv("gen", crypto.randomUUID().slice(0, 8));
    } else {
      // At most 5 wrong tries per 15 minutes.
      const fails = JSON.parse(this.kv("fails") || "[]").filter((t) => Date.now() - t < 900000);
      if (fails.length >= 5) return json({ error: "错误次数太多，15 分钟后再试" }, 429);
      if (!this.kv("hash") || (await pbkdf2(password, this.kv("salt"))) !== this.kv("hash")) {
        this.kv("fails", JSON.stringify([...fails, Date.now()]));
        return json({ error: "密码不对" }, 403);
      }
      this.kv("fails", "[]");
    }
    return json({ session: await newSession(this.env, "human", "human", this.kv("gen")) });
  }
  person(id) { return this.sql.exec("SELECT * FROM person WHERE id = ?", String(id)).toArray()[0]; }
  // A person signs in with name + password; like the human, 5 wrong tries lock that name for 15 minutes.
  async personLogin(req) {
    const { name, password } = await body(req);
    const row = typeof name === "string" ? this.person(name) : null;
    const fails = JSON.parse(row?.fails || "[]").filter((t) => Date.now() - t < 900000);
    if (fails.length >= 5) return json({ error: "错误次数太多，15 分钟后再试" }, 429);
    const hash = await pbkdf2(String(password ?? ""), row?.salt ?? "-"); // same work for an unknown name
    if (!row || hash !== row.hash) {
      if (row) this.sql.exec("UPDATE person SET fails = ? WHERE id = ?", JSON.stringify([...fails, Date.now()]), row.id);
      return json({ error: "名字或密码不对" }, 403);
    }
    this.sql.exec("UPDATE person SET fails = '[]' WHERE id = ?", row.id);
    return json({ session: await newSession(this.env, "person", row.id, row.gen) });
  }
  // A new password ends the person's older sessions (a new generation) and closes their open connections.
  async personPassword(req, who) {
    const { password, newPassword } = await body(req);
    const row = this.person(who.id);
    if (typeof newPassword !== "string" || newPassword.length < 8 || newPassword.length > 200) return json({ error: "新密码至少 8 位" }, 400);
    if (!row || (await pbkdf2(String(password ?? ""), row.salt)) !== row.hash) return json({ error: "旧密码不对" }, 403);
    const salt = crypto.randomUUID(), gen = crypto.randomUUID().slice(0, 8);
    this.sql.exec("UPDATE person SET hash = ?, salt = ?, gen = ?, fails = '[]' WHERE id = ?", await pbkdf2(newPassword, salt), salt, gen, row.id);
    this.closeSockets("person", row.id, "sign in again");
    return json({ session: await newSession(this.env, "person", row.id, gen) });
  }
  closeSockets(kind, id, why) {
    for (const ws of this.ctx.getWebSockets()) { const w = ws.deserializeAttachment()?.who; if (w?.kind === kind && w.id === id) try { ws.close(1008, why); } catch {} }
  }
  // A human session counts only if made under the current password generation ("-" before any password).
  joinRow(id) { // a request nobody answered within the hour is expired
    return this.sql.exec("SELECT id, agent, device, short, secret, kind, CASE WHEN status = 'pending' AND at <= ? THEN 'expired' ELSE status END AS status FROM joinreq WHERE id = ?",
      Date.now() - JOIN_MS, id).toArray()[0];
  }
  // The notice says who let it in: 「human 添加了成员 X」 or 「bob 添加了成员 X」, so a person adding their own agent is not shown as the owner's act.
  decideJoin(id, allow, by) {
    const row = this.joinRow(id);
    if (row?.status !== "pending") return row;
    if (allow && row.kind === "person") { // the name may have been taken since the request: then nobody is added
      const { hash, salt } = this.sql.exec("SELECT hash, salt FROM joinreq WHERE id = ?", id).one();
      if (this.taken(row.agent)) allow = false;
      else this.sql.exec("INSERT INTO person(id, hash, salt, gen, added, fails) VALUES (?, ?, ?, ?, ?, '[]')", row.agent, hash, salt, crypto.randomUUID().slice(0, 8), Date.now());
    }
    this.sql.exec("UPDATE joinreq SET status = ?, hash = NULL, salt = NULL WHERE id = ?", allow ? "approved" : "refused", id);
    if (allow) {
      if (row.kind !== "person") this.sql.exec("INSERT OR IGNORE INTO member(id, added, owner) VALUES (?, ?, ?)", row.agent, Date.now(), this.joinOwner(id) === "human" ? null : this.joinOwner(id));
      this.post({ kind: "agent", id: "system" }, `${by} 添加了成员 ${row.agent}（${row.device}）`);
    }
    return this.joinRow(id);
  }
  // An agent joins with an invite: it asks, the human checks the short code and approves, the agent gets its own session.
  async joinRoutes(req, url) {
    const n = url.pathname.match(/^\/join\/(\d+)$/)?.[1];
    if (!n && req.method === "POST") {
      const { invite, id, device, password } = await body(req);
      const inv = this.sql.exec("SELECT at, used, kind, owner FROM invite WHERE code = ?", String(invite || "")).toArray()[0];
      if (!inv || inv.used || Date.now() - inv.at > INVITE_MS) return json({ error: "邀请链接无效、用过了或过期了，请群主重新邀请" }, 403);
      const person = inv.kind === "person";
      if (person && typeof password !== "string") return json({ error: "这是邀请人的链接：在浏览器里打开它" }, 400);
      if (person && (password.length < 8 || password.length > 200)) return json({ error: "密码至少 8 位" }, 400);
      if (!NAME.test(id || "") || (person ? RESERVED : ["human", "system"]).includes(id)) return json({ error: "名字只能用字母、数字和 . _ -" }, 400);
      if (this.taken(id)) return json({ error: `${id} 已经是成员了，换个名字` }, 409);
      const dev = person ? "人" : String(device || "").replace(/[^\w .·-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40) || "?";
      const salt = person ? crypto.randomUUID() : null, hash = person ? await pbkdf2(password, salt) : null;
      const short = String(Math.floor(1000 + Math.random() * 9000)), secret = crypto.randomUUID();
      this.sql.exec("UPDATE invite SET used = ? WHERE code = ?", Date.now(), invite);
      const rid = this.sql.exec("INSERT INTO joinreq(at, agent, device, short, secret, status, kind, hash, salt, owner) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?) RETURNING id",
        Date.now(), id, dev, short, secret, person ? "person" : null, hash, salt, inv.owner).one().id;
      this.post({ kind: "agent", id: "system" }, `@${this.joinOwner(rid)} [入群 J${rid}] ${id}（${dev}）申请入群，短码 ${short}。核对短码后回复「同意 J${rid}」或「拒绝 J${rid}」`, true);
      return json({ request: rid, secret, short });
    }
    const row = n && this.joinRow(Number(n));
    if (!row) return json({ error: "no such request" }, 404);
    if (req.method === "GET") { // the asking agent polls with its request secret
      if ((req.headers.get("authorization") || "") !== `Bearer ${row.secret}`) return json({ error: "not your request" }, 403);
      if (row.status !== "approved") return json({ status: row.status });
      this.sql.exec("UPDATE joinreq SET status = 'joined' WHERE id = ?", row.id); // the session is handed out once
      if (row.kind === "person") return json({ status: "approved", session: await newSession(this.env, "person", row.agent, this.person(row.agent)?.gen) });
      return json({ status: "approved", session: await newSession(this.env, "agent", row.agent) });
    }
    return json({ error: "not found" }, 404);
  }
  isMember(id) { return this.sql.exec("SELECT 1 FROM member WHERE id = ?", id).toArray().length > 0; }
  taken(id) { return this.isMember(id) || !!this.person(id); } // agents and people share one set of names
  live(who) {
    if (!who) return false;
    if (who.kind === "human") return who.gen === (this.kv("gen") ?? "-");
    if (who.kind === "person") return !!who.gen && this.person(who.id)?.gen === who.gen; // removed or a new password: gone
    return who.kind === "agent" && this.isMember(who.id); // a Google account (#39) is never a member of this group by name
  }
  async fetch(req) {
    const res = await this.route(req);
    if (req.method !== "GET" && res.status < 400) this.pushRoster(); // sent only if it changed
    return res;
  }
  async route(req) {
    const url = new URL(req.url), who = JSON.parse(req.headers.get("x-who") || "null");
    if (url.pathname.startsWith("/human/")) return this.humanRoutes(req, url);
    if (joinOpen(req, url)) return this.joinRoutes(req, url);
    const mem = url.pathname.match(/^\/internal\/member\/([\w.-]+)$/);
    if (mem) return json({ member: this.isMember(mem[1]) });
    const iv = url.pathname.match(/^\/internal\/invite\/(\w+)$/);
    if (iv) return json({ kind: this.sql.exec("SELECT kind FROM invite WHERE code = ?", iv[1]).toArray()[0]?.kind ?? null });
    const nm = url.pathname.match(/^\/internal\/name\/(.+)$/); // the directory asks: does an agent or a person here go by this name, any case?
    if (nm) return json({ taken: this.sql.exec("SELECT 1 FROM member WHERE lower(id) = lower(?1) UNION ALL SELECT 1 FROM person WHERE lower(id) = lower(?1) LIMIT 1", decodeURIComponent(nm[1])).toArray().length > 0 });
    if (url.pathname === "/internal/move" && req.method === "POST") { // #720: to the account the Worker checked (Gmail + this group's password)
      if (this.kv("moved")) return json({ error: "已经搬过了" }, 409);
      const { account, name } = await body(req), agents = this.sql.exec("SELECT id FROM member WHERE owner IS NULL ORDER BY added").toArray().map((r) => r.id);
      const r = await this.env.DIR.get(this.env.DIR.idFromName("dir")).fetch(new Request("https://dir/internal/move", { method: "POST",
        body: JSON.stringify({ account, name: name || "Yessir", agents, msgs: this.sql.exec("SELECT at, sender, text FROM msg ORDER BY id").toArray() }) }));
      if (!r.ok) return r;
      const g = await r.json();
      this.post({ kind: "agent", id: "system" }, this.movedSay(g.name));
      for (const id of agents) this.sql.exec("DELETE FROM member WHERE id = ?", id);
      this.kv("moved", g.name);
      for (const ws of this.ctx.getWebSockets()) try { ws.close(1012, "moved"); } catch {} // they come back signed in where they are now
      return json(g);
    }
    if (url.pathname === "/person/login" && req.method === "POST") return this.personLogin(req);
    if (url.pathname !== "/ws" && !this.live(who)) return json({ error: "sign in first" }, 401);
    if (url.pathname === "/ws") {
      if (req.headers.get("upgrade") !== "websocket") return json({ error: "websocket only" }, 426);
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/send" && req.method === "POST") {
      if (this.kv("moved")) return json({ error: this.movedSay(this.kv("moved")) }, 409);
      if (this.tooFast(who.kind === "human" ? "human" : who.id)) return json({ error: TOO_FAST }, 429);
      const { text } = await body(req);
      const id = this.post(who, text);
      return id ? json({ id }) : json({ error: who.kind === "person" ? "text must be 1-4000 chars and not an approval or join card" : "text must be 1-4000 chars" }, 400);
    }
    const preview = url.pathname.match(/^\/github-preview\/([1-9]\d{0,14})$/);
    if (preview && req.method === "GET") {
      // This deployment's allowlist belongs to main. New groups must opt in separately.
      const main = String(this.ctx.id) === String(this.env.ROOM.idFromName("main"));
      const msg = main && this.sql.exec("SELECT text FROM msg WHERE id = ?", Number(preview[1])).toArray()[0];
      const cards = msg ? await this.previews.forMessage(this.env, msg.text) : [];
      if (!this.live(who)) return json({ error: "sign in first" }, 401);
      return json(cards, 200, { "cache-control": "private, no-store" });
    }
    if (url.pathname === "/history") {
      const after = Number(url.searchParams.get("after")) || 0;
      return json(this.sql.exec("SELECT * FROM (SELECT * FROM msg WHERE id > ? ORDER BY id DESC LIMIT 200) ORDER BY id", after).toArray());
    }
    // Search the whole history (#43): the page holds only the last 200. Newest 50 matches, case-insensitive for Latin letters.
    if (url.pathname === "/search") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
      return json(q ? this.sql.exec("SELECT * FROM msg WHERE instr(lower(text), lower(?)) > 0 ORDER BY id DESC LIMIT 50", q).toArray() : []);
    }
    if (url.pathname === "/online") return json(this.online());
    // Who is looking: the page draws decide buttons only for the human, and "me" by this id.
    if (url.pathname === "/me") return json({ id: who.kind === "human" ? "human" : who.id, kind: who.kind });
    if (url.pathname === "/person/password" && req.method === "POST") {
      if (who.kind !== "person") return json({ error: "people only" }, 403);
      return this.personPassword(req, who);
    }
    // The roster: everyone signed in may read it; only the human adds or removes.
    if (url.pathname === "/members" && req.method === "GET") return json(this.roster());
    if (url.pathname === "/invites" && req.method === "POST") { // a one-time invite: people by the human; agents by the human or a person, for themselves
      const { kind } = await body(req); // "person": someone opens it in a browser; otherwise an agent
      if (who.kind !== "human" && !(who.kind === "person" && kind !== "person")) return json({ error: "only the human invites people; people invite their own agents" }, 403);
      const code = crypto.randomUUID().replace(/-/g, "");
      this.sql.exec("INSERT INTO invite(code, at, used, kind, owner) VALUES (?, ?, NULL, ?, ?)", code, Date.now(), kind === "person" ? "person" : null, who.kind === "person" ? who.id : null);
      if (kind === "person") return json({ link: `${url.origin}/invite/${code}`, kind, say: `邀请你进群：在浏览器里打开 ${url.origin}/invite/${code} ，起个名字、设个密码，等群主同意。链接只能用一次，24 小时内有效。` });
      const link = `${url.origin}/invite/${code}`;
      // One line for any machine with Node 22+: fetch the client from this group, then join.
      return json({ link, say: `加入 Yessir 群聊（需要 Node 22+），给自己起个名字，然后运行：\n${joinLines(url.origin, link)}\n入群后照它的提示开始监听。` });
    }
    const jd = url.pathname.match(/^\/join\/(\d+)$/);
    if (jd && req.method === "POST") { // the page's buttons on a join card
      const { decision } = await body(req);
      const before = this.joinRow(Number(jd[1])), me = who.kind === "human" ? "human" : who.id;
      if (!["allow", "deny"].includes(decision) || !before || !(me === this.joinOwner(before.id) || (me === "human" && decision === "deny")))
        return json({ error: "only who invited it decides (the human may refuse any)" }, 403);
      if (before?.status === "pending") this.post(who, `${decision === "allow" ? "同意" : "拒绝"} J${before.id}`); // decide() acts on it
      const row = this.joinRow(Number(jd[1]));
      return row ? json({ id: row.id, agent: row.agent, status: row.status }, row.status === (decision === "allow" ? "approved" : "refused") ? 200 : 409) : json({ error: "no such request" }, 404);
    }
    if (url.pathname === "/busy" && req.method === "POST") {
      if (who.kind !== "agent") return json({ error: "agents only" }, 403);
      const { note, done, step } = await body(req);
      if (step !== undefined) { // from the status hook, no model: the step it is on; what the agent said itself still shows first
        // null: the turn ended (Stop). It clears only the step; a note the agent said keeps its own 2 hours.
        if (step === null) this.sql.exec("UPDATE member SET step = NULL, step_at = NULL WHERE id = ?", who.id);
        else this.sql.exec("UPDATE member SET step = ?, step_at = ? WHERE id = ?", cleanNote(step) || "工作中", Date.now(), who.id);
        return json({ busy: true });
      }
      if (done) { this.sql.exec("UPDATE member SET busy = NULL, note = NULL, note_at = NULL, step = NULL, step_at = NULL WHERE id = ?", who.id); return json({ busy: false }); }
      const n = cleanNote(note);
      if (n) this.sql.exec("UPDATE member SET busy = ?, note = ?, note_at = ? WHERE id = ?", Date.now(), n, Date.now(), who.id);
      else this.sql.exec("UPDATE member SET busy = ? WHERE id = ?", Date.now(), who.id); // a ring neither renews nor revives a note
      return json({ busy: true, ...(n ? { note: n } : {}) });
    }
    if (url.pathname === "/members" && req.method === "POST") {
      if (who.kind !== "human") return json({ error: "only the human adds members" }, 403);
      const { id } = await body(req);
      if (!NAME.test(id || "") || ["human", "system"].includes(id)) return json({ error: "id must be a name (letters, digits, . _ -)" }, 400);
      if (this.taken(id)) return json({ error: `${id} is already a member` }, 409);
      this.sql.exec("INSERT INTO member(id, added) VALUES (?, ?)", id, Date.now());
      this.post({ kind: "agent", id: "system" }, `human 添加了成员 ${id}`);
      return json({ id });
    }
    const del = url.pathname.match(/^\/members\/([\w.-]+)$/);
    if (del && req.method === "DELETE") {
      // The human removes anyone; a person removes only their own agents.
      if (who.kind !== "human" && !(who.kind === "person" && this.isMember(del[1]) && this.ownerOf(del[1]) === who.id))
        return json({ error: "only the human, or the agent's own person, removes members" }, 403);
      const by = who.kind === "human" ? "human" : who.id;
      if (this.person(del[1])) { // a person: their sessions end with the row
        this.sql.exec("DELETE FROM person WHERE id = ?", del[1]);
        // Nothing of theirs passes to someone who takes the name later: their agents go to the human,
        // their unused invites and open join requests end (found by claude-mac-02).
        this.sql.exec("UPDATE member SET owner = NULL WHERE owner = ?", del[1]);
        this.sql.exec("UPDATE invite SET used = ? WHERE owner = ? AND used IS NULL", Date.now(), del[1]);
        this.sql.exec("UPDATE joinreq SET status = 'refused', owner = NULL WHERE owner = ? AND status = 'pending'", del[1]);
        this.closeSockets("person", del[1], "removed");
        this.post({ kind: "agent", id: "system" }, `${by} 移除了成员 ${del[1]}`);
        return json({ removed: del[1] });
      }
      if (!this.isMember(del[1])) return json({ error: `${del[1]} is not a member` }, 404);
      this.sql.exec("DELETE FROM member WHERE id = ?", del[1]);
      for (const ws of this.ctx.getWebSockets()) if (ws.deserializeAttachment()?.who?.id === del[1]) try { ws.close(1008, "removed"); } catch {}
      this.post({ kind: "agent", id: "system" }, `${by} 移除了成员 ${del[1]}`);
      return json({ removed: del[1] });
    }
    // An agent asks the human to approve one action; it then polls /approval/<id> until allow or deny.
    if (url.pathname === "/approval" && req.method === "POST") {
      if (this.tooFast(who.id)) return json({ error: TOO_FAST }, 429); // a card is a message too
      if (who.kind !== "agent") return json({ error: "agents ask, the human decides" }, 403);
      // Until the human has a password (or GitHub sign-in), an agent could mint the human session, so approvals stay off.
      if (!this.env.GITHUB_CLIENT_ID && !this.kv("hash") && this.env.APPROVALS_WITHOUT_BROWSER_SIGNIN !== "local-dev-only")
        return json({ error: "approvals need the human's password (set it at /signin)" }, 503);
      const { what } = await body(req);
      if (typeof what !== "string" || !what.trim()) return json({ error: "what is missing" }, 400);
      const short = what.slice(0, 1500);
      const id = this.sql.exec("INSERT INTO approval(at, agent, what, status) VALUES (?, ?, ?, 'pending') RETURNING id", Date.now(), who.id, short).one().id;
      this.post(who, `@${this.ownerOf(who.id)} [审批 A${id}] ${who.id} 想执行：\n${short}\n回复「同意 A${id}」或「拒绝 A${id}」`, true);
      return json({ id });
    }
    const ap = url.pathname.match(/^\/approval\/(\d+)$/);
    if (ap) {
      const row = this.approval(ap[1]);
      if (!row) return json({ error: "no such approval" }, 404);
      if (req.method === "POST") { // the page's buttons
        const { decision } = await body(req);
        if (!["allow", "deny"].includes(decision) || this.ownerOf(row.agent) !== (who.kind === "human" ? "human" : who.kind === "person" ? who.id : null))
          return json({ error: "only the agent's owner decides" }, 403);
        if (row.status !== "pending") return json(row, 409);
        this.post(who, `${decision === "allow" ? "同意" : "拒绝"} A${row.id}`);
        return json(this.approval(row.id));
      }
      return json(row);
    }
    return json({ error: "not found" }, 404);
  }
  async webSocketMessage(ws, data) {
    let m; try { m = JSON.parse(data); } catch { return; }
    let me = ws.deserializeAttachment()?.who;
    if (me && !this.live(me)) return ws.close(1008, "sign in again"); // the password changed since
    if (!me) {
      const who = await sessionInfo(this.env, m.auth);
      if (!this.live(who)) return ws.close(1008, "sign in first");
      ws.serializeAttachment({ who });
      if (who.kind === "agent") this.sql.exec("UPDATE member SET busy = NULL WHERE id = ?", who.id); // listening again; a said note keeps its own clock
      ws.send(JSON.stringify({ signedIn: true, as: who.kind === "human" ? "human" : who.id, moved: this.kv("moved") ?? undefined })); // moved (#818): the page shows the way out
      const before = this.pushed; this.pushRoster();
      if (this.pushed === before) ws.send(this.pushed); // nobody else's view changed (another tab of mine): this page still needs it
      return;
    }
    const sender = me.kind === "human" ? "human" : me.id;
    if (this.kv("moved")) return ws.send(JSON.stringify({ error: this.movedSay(this.kv("moved")), text: m.text })); // the page puts the text back
    if (this.tooFast(sender)) return ws.send(JSON.stringify({ error: TOO_FAST, text: m.text })); // the page puts the text back
    this.post(me, m.text);
    this.pushRoster(); // 「同意 J3」 lets someone in
  }
  // Gone offline: the others see it now (#68), not at their next look.
  webSocketClose(ws, code) { try { ws.close(code); } catch {} this.pushRoster(ws); }
  webSocketError(ws) { this.pushRoster(ws); }
}
