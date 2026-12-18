// The page and agentchat decide alike whom a message is for: the page offers its choice boxes to whoever agentchat would ring.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const take = (file, name, args) => { // the one line that defines it, run on its own
  const line = readFileSync(new URL(file, import.meta.url), "utf8").match(new RegExp(`^const ${name} = .*$`, "m"))[0];
  return new Function(...args, `${line}\nreturn ${name};`);
};

test("the page and agentchat agree on whom a message is for", () => {
  const forViewer = take("../worker/src/page.html", "forViewer", ["me"])("alice");
  const forMe = take("../agentchat.mjs", "forMe", [])();
  for (const [text, mine] of [["大家看一下", true], ["@alice 你选", true], ["@all 选一个", true], ["@张三 A 还是 B", false],
    ["@bob 你选", false], ["@alice.x 不是 alice", false], ["回 #3：@alice 好", true]]) {
    assert.equal(forViewer(text), mine, `page: ${text}`);
    assert.equal(forMe(text, "alice"), mine, `agentchat: ${text}`);
  }
});

test("the chat list names a card from the first 80 characters /chats gives (#93)", () => {
  const head = take("../worker/src/page.html", "CARD_HEAD", [])();
  const card = "@u:39da5b7de735 [审批 A12] a:5bd595a65da1 想执行：\nBash：wrangler deploy --env production\n回复「同意 A12」或「拒绝 A12」";
  assert.deepEqual(card.slice(0, 80).match(head).slice(1, 4), ["u:39da5b7de735", "12", "a:5bd595a65da1"]);
  assert.equal("看一下 @u:1 [审批 A1] a:2 想执行".match(head), null); // only a message that starts as a card
});
