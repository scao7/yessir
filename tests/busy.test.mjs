// #91: an account's agent at work shows busy, not offline, in every chat it sits in (its group and its private chat), as in
// the old group: woken; what it said it is doing; its status hook's step. Listening again, it is online; in time, offline.
import test from "node:test";
import assert from "node:assert/strict";
import { group } from "./fixtures/group.mjs";
import { BUSY_MS, STEP_MS } from "../worker/src/common.js";

const code = link => link.split("/").pop();

// bob's group, and his agent helper in it and in their private chat, listening in both.
async function setup(t) {
  const g = group(t);
  const bob = await g.user("bob@gmail.com", "Bob"), bobId = (await g.get("/me", bob)).id;
  const made = await g.post("/chats/group", bob, { name: "晚饭" });
  const asked = await g.post("/join", null, { invite: code((await g.post(`/g/${made.id}/invites`, bob, { kind: "agent" })).link), id: "helper", device: "mbp · Mac" });
  const p = (await g.get(`/g/${made.id}/pending`, bob)).find(q => q.name === "helper");
  await g.post(`/g/${made.id}/pending/${p.id}`, bob, { decision: "allow" });
  const a = await g.get(`/join/${asked.request}`, asked.secret);
  const dm = await g.post("/chats/dm", a.session, { with: bobId });
  const chats = [made.id, dm.id];
  const listen = async () => Promise.all(chats.map(c => g.chatSocket(c, a.session)));
  const seen = async () => Promise.all(chats.map(async c => (({ status, note }) => note ? [status, note] : [status])((await g.get(`/g/${c}/members`, bob)).find(m => m.id === a.id))));
  return { g, bob, a, made, dm, chats, listen, seen };
}

test("woken, it is busy in its group and its private chat until it listens again; then online (#91)", async t => {
  const { g, a, listen, seen } = await setup(t);
  const ws = await listen();
  assert.deepEqual(await seen(), [["online"], ["online"]]);
  ws.forEach(w => w.close()); // the --once listener rang and ended
  await g.post("/busy", a.session); // what it sends as it ends
  assert.deepEqual(await seen(), [["busy"], ["busy"]]);
  const back = await listen(); // back
  assert.deepEqual(await seen(), [["online"], ["online"]]);
  back.forEach(w => w.close()); // its session closed with no ring this time: offline, the old ring forgotten
  assert.deepEqual(await seen(), [["offline"], ["offline"]]);
});

test("what it says it is doing and its hook's step show in the chat that woke it, elsewhere only that it is busy; done clears them; a person has no /busy (#91)", async t => {
  const { g, bob, a, made, dm, listen, seen } = await setup(t);
  await listen();
  assert.deepEqual(await g.post("/busy", a.session, { note: "  改\n README  ", chat: dm.id }), { busy: true, note: "改 README" });
  assert.deepEqual(await seen(), [["busy", "工作中"], ["busy", "改 README"]]); // said wins over online; its words stay in the private chat: the group may hold others (found by claude-mac-03)
  await g.post("/busy", a.session, { step: "跑测试", chat: dm.id });
  assert.deepEqual(await seen(), [["busy", "工作中"], ["busy", "改 README"]]); // what it said shows first
  assert.deepEqual(await g.post("/busy", a.session, { done: true }), { busy: false });
  assert.deepEqual(await seen(), [["online"], ["online"]]);
  await g.post("/busy", a.session, { step: "编辑 Nora 的工资表", chat: dm.id });
  assert.deepEqual(await seen(), [["busy", "工作中"], ["busy", "编辑 Nora 的工资表"]]);
  await g.post("/busy", a.session, { step: "跑测试", chat: made.id }); // woken in the group: its words show there
  assert.deepEqual(await seen(), [["busy", "跑测试"], ["busy", "工作中"]]);
  await g.post("/busy", a.session, { step: "跑测试" }); // woken nowhere it says: its words go nowhere
  assert.deepEqual(await seen(), [["busy", "工作中"], ["busy", "工作中"]]);
  await g.post("/busy", a.session, { step: null }); // its turn ended (Stop)
  assert.deepEqual(await seen(), [["online"], ["online"]]);
  await g.post("/busy", bob, {}, 404);
});

test("the pages in its chats see the change at once, and an alarm shows it running out with time (#91)", async t => {
  const { g, bob, a, made, dm, listen, seen } = await setup(t);
  const ws = await listen(), page = await g.chatSocket(made.id, bob);
  ws.forEach(w => w.close());
  await g.post("/busy", a.session, { note: "改 README", chat: made.id });
  const pushed = JSON.parse(page.send.mock.calls.at(-1).arguments[0]).members.find(m => m.id === a.id);
  assert.deepEqual([pushed.status, pushed.note], ["busy", "改 README"]);
  const chat = g.env.CHAT.get(made.id), at = Date.now();
  assert.equal(chat.alarm$, at + BUSY_MS + 1000);
  await g.post("/busy", a.session, { step: "跑测试" });
  assert.equal(chat.alarm$, at + STEP_MS + 1000); // the soonest to run out
  g.advance(BUSY_MS + 1000); await chat.alarm();
  assert.equal(JSON.parse(page.send.mock.calls.at(-1).arguments[0]).members.find(m => m.id === a.id).status, "offline");
  await g.post("/busy", a.session, { step: "跑测试" });
  assert.equal(g.env.CHAT.get(dm.id).alarm$, Date.now() + STEP_MS + 1000); // a step lasts less
  g.advance(STEP_MS + 1000);
  assert.deepEqual(await seen(), [["offline"], ["offline"]]);
});

test("an agent its person took back has no /busy (#91)", async t => {
  const { g, bob, a } = await setup(t);
  await g.remove(`/contacts/${a.id}`, bob);
  await g.post("/busy", a.session, {}, 401);
});
