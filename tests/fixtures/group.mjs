import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

// Run the Worker's routing, signing and SQL under Node with local platform stubs.
const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === "cloudflare:workers") return {
      format: "module", shortCircuit: true,
      source: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
    };
    if (url.endsWith(".html")) return { format: "module", shortCircuit: true, source: 'export default "";' };
    // The Worker serves the client as text (a wrangler Text rule); load it the same way here.
    if (url.endsWith("/agentchat.mjs")) return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), "utf8"))};` };
    return nextLoad(url, context);
  },
});
const { default: worker, Room, Directory, Chat } = await import("../../worker/src/index.js");
hooks.deregister();

const store = (t) => { // one in-memory SQLite database per Durable Object
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return { exec(query, ...args) { const rows = db.prepare(query).all(...args); return { one: () => rows[0], toArray: () => rows }; } };
};

export function group(t, vars = {}, roomId = "main") {
  const sql = store(t);
  const sockets = new Set();
  const env = {
    OWNER: "owner", SESSION_SECRET: "local-test-only", FIRST_MEMBERS: "alice",
    ROOM: { idFromName: name => name, get: () => room },
    DIR: { idFromName: name => name, get: () => directory },
    CHAT: { idFromName: name => name, get: name => chats.get(name) ?? chats.set(name, chatOf()).get(name) }, // one per conversation (#39)
    DEV_GOOGLE: "fake", ...vars,
  };
  const alarm = { at: null }; // when the room asked to be woken (#68)
  const room = new Room({ id: roomId, storage: { sql, setAlarm: (at) => { alarm.at = at; } }, getWebSockets: () => [...sockets] }, env);
  const dirSockets = new Set(), later = []; // later: what an object left running after it answered (waitUntil)
  const directory = new Directory({ storage: { sql: store(t) }, getWebSockets: () => [...dirSockets] }, env);
  const chats = new Map();
  function chatOf() { const sockets = new Set(); const c = new Chat({ storage: { sql: store(t), setAlarm: (at) => { c.alarm$ = at; } }, getWebSockets: () => [...sockets], waitUntil: p => later.push(p) }, env); c.sockets$ = sockets; return c; } // alarm$: when it asked to be woken (#91)
  const google = { token: null, user: null, asked: [] }; // what the fake Google answers (#39)
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") { google.asked.push(Object.fromEntries(new URLSearchParams(String(init.body)))); return Response.json(google.token ?? { error: "invalid_grant" }); }
    if (url === "https://openidconnect.googleapis.com/v1/userinfo")
      return google.user && new Headers(init.headers).get("authorization") === `Bearer ${google.token?.access_token}` ? Response.json(google.user) : new Response("", { status: 401 });
    assert.equal(url, "https://api.github.com/user");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer owner-token");
    return Response.json({ login: "owner" });
  });

  async function request(method, path, token, body, status = 200, headers = {}) {
    const req = new Request("https://group.test" + path, {
      method, headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    if (token) req.headers.set("authorization", "Bearer " + token);
    const response = await worker.fetch(req, env);
    assert.equal(response.status, status, method + " " + path);
    return response.json();
  }
  const get = (path, token, status) => request("GET", path, token, undefined, status);
  const post = (path, token, body = {}, status, headers) => request("POST", path, token, body, status, headers);
  const remove = (path, token, status) => request("DELETE", path, token, undefined, status);

  async function login(id = "alice") {
    const body = id === "human" ? { human: true } : { id };
    const { session } = await post("/login", "owner-token", body);
    assert.ok(session);
    return session;
  }
  async function connect(session) {
    const ws = {
      serializeAttachment(value) { this.attachment = value; },
      deserializeAttachment() { return this.attachment; },
      send: t.mock.fn(),
      close: t.mock.fn(() => sockets.delete(ws)),
    };
    sockets.add(ws);
    await room.webSocketMessage(ws, JSON.stringify({ auth: session }));
    assert.equal(ws.send.mock.callCount(), 2); // signed in, then who is here (#68)
    assert.equal(JSON.parse(ws.send.mock.calls[0].arguments[0]).signedIn, true);
    assert.ok(JSON.parse(ws.send.mock.calls[1].arguments[0]).members);
    return ws;
  }
  const page = (path, headers = {}) => worker.fetch(new Request(/^https?:/.test(path) ? path : "https://group.test" + path, { headers }), env); // raw response, no JSON
  async function tryConnect(session) { // a socket that may be refused: closed, or signed in
    const ws = { serializeAttachment(v) { this.attachment = v; }, deserializeAttachment() { return this.attachment; }, send: t.mock.fn(), close: t.mock.fn(() => sockets.delete(ws)) };
    sockets.add(ws); await room.webSocketMessage(ws, JSON.stringify({ auth: session })); return ws;
  }
  const patch = (path, token, body = {}, status) => request("PATCH", path, token, body, status);
  async function chatSocket(chat, session) { // a socket on one conversation: closed, or signed in
    const c = env.CHAT.get(chat);
    const ws = { serializeAttachment(v) { this.attachment = v; }, deserializeAttachment() { return this.attachment; }, send: t.mock.fn(), close: t.mock.fn(() => c.sockets$.delete(ws)) };
    c.sockets$.add(ws); await c.webSocketMessage(ws, JSON.stringify({ auth: session })); return ws;
  }
  async function meSocket(session) { // a person's own socket for pushes (#68): what it was sent, parsed
    const ws = { got: [], serializeAttachment(v) { this.attachment = v; }, deserializeAttachment() { return this.attachment; }, send(m) { this.got.push(JSON.parse(m)); }, close: t.mock.fn(() => dirSockets.delete(ws)) };
    dirSockets.add(ws); await directory.webSocketMessage(ws, JSON.stringify({ auth: session })); return ws;
  }
  const settle = async () => { while (later.length) await later.shift(); };
  // A Google account (#39), through the local-only fake sign-in: its session.
  async function user(email = "bob@gmail.com", name = "") {
    const r = await page(`/auth/google/fake?email=${encodeURIComponent(email)}&name=${encodeURIComponent(name)}`);
    assert.equal(r.status, 302);
    return decodeURIComponent(r.headers.get("location").replace("/#s=", ""));
  }
  async function raw(method, path, token, body) { // any status: for requests raced against each other
    const r = await worker.fetch(new Request("https://group.test" + path, { method, headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) }, body: JSON.stringify(body) }), env);
    return { status: r.status, body: await r.json() };
  }
  return { get, post, patch, remove, raw, login, connect, tryConnect, chatSocket, meSocket, settle, page, user, google, env, room, alarm, sockets, advance: ms => { now += ms; } };
}
