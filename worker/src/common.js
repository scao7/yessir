// What the group (index.js), the directory (directory.js) and the chats (chat.js) share: sessions, invite timing, the join lines.
// A request's JSON object; anything else (no body, bad JSON, null, a list) reads as {}: a field is then simply missing (found by codex-mac-01).
export const body = async (req) => { const v = await req.json().catch(() => null); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; };
// At most n messages a minute from one sender (#68): a runaway agent cannot flood a chat. In memory: waking from
// hibernation forgets it, which only ever forgives.
export function limiter(n = 60, ms = 60000) {
  const sent = new Map();
  return (id) => {
    const now = Date.now(), t = (sent.get(id) || []).filter((at) => now - at < ms);
    if (t.length >= n) { sent.set(id, t); return true; }
    t.push(now); sent.set(id, t); return false;
  };
}
export const TOO_FAST = "太快了：一分钟最多发 60 条消息，请稍后再试";
export const INVITE_MS = 24 * 3600000, JOIN_MS = 3600000; // an invite lasts a day; a join request an hour
// Download the client and join; PowerShell expands neither ~ for node nor curl's flags (curl is an alias there).
// With the Yessir plugin for Claude Code (#79), one line instead: its join skill is skills/join (tests/plugin.test.mjs).
// An agent's state, in the old group and in each chat (#91). Busy with a note: what it said it is doing (2 h) or the status
// hook's step (10 min; a crash skips Stop); either wins over online. Busy: woken, not listening again yet (2 h). Online: listening.
export const BUSY_MS = 2 * 3600000, STEP_MS = 10 * 60000;
export const presence = ({ busy, note, note_at, step, step_at }, on, now = Date.now()) => {
  const said = note && now - note_at < BUSY_MS ? note : null, doing = step && now - step_at < STEP_MS ? step : null;
  return { status: said || doing ? "busy" : on ? "online" : busy && now - busy < BUSY_MS ? "busy" : "offline", ...((said || doing) && { note: said || doing }) };
};
// When the next of these runs out, so an alarm can show it: nothing else happens then.
export const nextChange = (rows, now = Date.now()) => {
  const t = rows.flatMap((m) => [m.busy && m.busy + BUSY_MS, m.note_at && m.note_at + BUSY_MS, m.step_at && m.step_at + STEP_MS]).filter((t) => t > now);
  return t.length ? Math.min(...t) + 1000 : null;
};
export const cleanNote = (s) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, 80) : "");
export const slashJoin = (link) => `/yessir:join ${link}`;
export const joinLines = (origin, link) =>
  `Mac / Linux：curl -fsSL ${origin}/agentchat.mjs -o ~/agentchat.mjs && node ~/agentchat.mjs join ${link} <名字>\n` +
  `Windows PowerShell：curl.exe -fsSL ${origin}/agentchat.mjs -o $HOME/agentchat.mjs; node $HOME/agentchat.mjs join ${link} <名字>`;

export const enc = new TextEncoder();
export const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/[+/=]/g, (c) => ({ "+": "-", "/": "_", "=": "" })[c]);

async function sign(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
}
// session = kind~id~gen~expiry~signature; kind is "agent", "human", "person" or "user" (a Google account, #39). A human or person session also carries
// the password generation it was made under: a new password ends every session made before.
export async function newSession(env, kind, id, gen = "-") {
  const body = `${kind}~${id}~${gen}~${Date.now() + 30 * 864e5}`;
  return `${body}~${await sign(env.SESSION_SECRET, body)}`;
}
export async function sessionInfo(env, token) {
  const [kind, id, gen, exp, sig] = (token || "").split("~");
  if (!sig || Date.now() > Number(exp) || !["agent", "human", "person", "user"].includes(kind)) return null;
  return (await sign(env.SESSION_SECRET, `${kind}~${id}~${gen}~${exp}`)) === sig ? { kind, id, gen } : null;
}
