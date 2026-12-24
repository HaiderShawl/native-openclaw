import test from "node:test";
import assert from "node:assert/strict";
import { sentLine } from "./attached.mjs";
import { fromHistory, stepText } from "./history.mjs";
const you = (text, t, id) => ({ role: "user", content: text, timestamp: t, idempotencyKey: `${id}:user`, __openclaw: { id } });
const say = (text, t, id) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: t, __openclaw: { id, mirrorIdentity: `r:assistant` } });
const note = (text, t) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: t, openclawStreamFallback: {}, __openclaw: { mirrorIdentity: "r:commentary:m" } });
const tool = (name, args, t) => ({ role: "assistant", content: [{ type: "toolCall", name, arguments: args }], timestamp: t });
const run = [you("Find offices", 1000, "a"), note("I'll look.", 2000), tool("web_search", { query: "offices" }, 3000), { role: "toolResult", content: "secret page text", timestamp: 3500 }, note("Checking prices.", 4000)];

test("working notes are folded into the answer, not shown as messages", () => {
  const h = fromHistory({ messages: [...run, say("Here are **three**", 61_000, "b")] }, { busy: false });
  assert.deepEqual(h.messages.map((m) => m.who), ["you", "agent"]);
  assert.deepEqual(h.messages[1].work, { ms: 60_000, steps: [{ kind: "note", text: "I'll look." }, { kind: "tool", text: "Searched for “offices”" }, { kind: "note", text: "Checking prices." }] });
  assert.equal(h.messages[0].sendId, "a"); assert.ok(!JSON.stringify(h).includes("secret page text"));
});
test("while working, only the latest step is shown as what it's doing", () => {
  const h = fromHistory({ messages: run }, { busy: true });
  assert.equal(h.doing, "Checking prices."); assert.deepEqual(h.messages.map((m) => m.who), ["you"]);
});
test("a run that ended without an answer still shows what was done", () => {
  const h = fromHistory({ messages: [...run, you("Hello?", 9000, "c")] }, { busy: false });
  assert.deepEqual(h.messages.map((m) => m.who), ["you", "work", "you"]); assert.equal(h.messages[1].work.steps.length, 3);
});
test("long chats are trimmed from the start, stay small enough to send, and say so", () => {
  const many = Array.from({ length: 60 }, (_, i) => say(`m${i}`, i, `i${i}`));
  const h = fromHistory({ messages: many }, { busy: false }); assert.equal(h.messages.length, 40); assert.equal(h.messages.at(-1).text, "m59"); assert.equal(h.older, true);
  assert.equal(fromHistory({ messages: many }, { busy: false, count: 80 }).older, false);
  const big = fromHistory({ messages: Array.from({ length: 30 }, (_, i) => say("x".repeat(29_000), i, `b${i}`)) }, { busy: false });
  assert.ok(JSON.stringify(big).length < 260_000); assert.ok(big.messages.length >= 1);
});
test("steps are plain words, and wrappers are skipped", () => {
  assert.equal(stepText("web_fetch", { url: "https://www.github.com/a/b/" }), "Read github.com/a/b"); assert.equal(stepText("bash", { command: "/bin/bash -lc 'sleep 40'" }), "Ran sleep 40");
  assert.equal(stepText("exec", { input: "await tools.x()" }), null); assert.equal(stepText("progress_card", {}), null); assert.equal(stepText("web_search", { queryUnavailable: true }), "Searched the web"); assert.equal(stepText("send_email", null), "Used send email");
});
test("silent replies and reply markers are not shown", () => {
  const h = fromHistory({ messages: [say("NO_REPLY", 1, "a"), say("[[reply_to_current]] Hi", 2, "b")] }, { busy: false }); assert.deepEqual(h.messages.map((m) => m.text), ["Hi"]);
});

test("files and pictures come with their message, even with no words", () => {
  const doc = { type: "attachment", attachment: { artifactId: "a_1", label: "../../etc/Trip plan.docx", mimeType: "application/x", sizeBytes: 995, url: "/secret" } }, pic = { type: "image", artifactId: "a_2", alt: "A sunset", mimeType: "image/png", width: 600, height: 400, sizeBytes: 3338 };
  const h = fromHistory({ messages: [you("Make it", 1, "a"), { role: "assistant", timestamp: 2, content: [doc, pic] }, { role: "user", timestamp: 3, content: [{ type: "image", source: {} }] }] }, { busy: false });
  assert.deepEqual(h.messages[1].files, [{ id: "a_1", name: "Trip plan.docx", type: "application/x", size: 995 }, { id: "a_2", name: "A sunset.png", type: "image/png", size: 3338, w: 600, h: 400 }]);
  assert.equal(h.messages[1].picture, false); assert.equal(h.messages[2].picture, true); assert.ok(!JSON.stringify(h).includes("/secret"));
});

test("file paths waiting to be attached are never shown, and the phone is told to look again", () => {
  const h = (m, now) => fromHistory({ messages: [you("Send it", 1000, "a"), { role: "assistant", timestamp: 2000, ...m }] }, { busy: false, now }), raw = { content: "Here you go\nMEDIA:/home/x/a b.png\nMEDIA:/home/x/c.bin" };
  const first = h(raw, 5000); assert.equal(first.messages[1].text, "Here you go"); assert.equal(first.soon, true); assert.equal(h(raw, 500_000).soon, undefined);
  assert.equal(h({ content: "MEDIA:/home/x/a.png" }, 5000).messages.length, 1);
  assert.match(h({ content: "Use this:\n```\nMEDIA:/x.png\n```" }, 5000).messages[1].text, /MEDIA/);
  const done = h({ content: [{ type: "image", artifactId: "p", alt: "noise.png", mimeType: "image/jpeg", width: 5, height: 5, sizeBytes: 9 }, { type: "attachment_error", attachment: { code: "unsupported-format", kind: "document", label: "/x/data.bin" } }] }, 5000);
  assert.deepEqual(done.messages[1].files.map((f) => [f.name, f.failed]), [["noise.jpg", undefined], ["data.bin", "OpenClaw doesn't send this type of file."]]); assert.equal(done.soon, undefined);
});

test("a reply that is only files is described in plain words", () => {
  const pic = { name: "a.png", type: "image/png" }, doc = { name: "Plan.docx", type: "x" }, bad = { name: "x.bin", type: "", failed: "no" };
  assert.deepEqual([[pic], [pic, pic], [doc], [doc, pic], [doc, bad], [bad]].map(sentLine), ["Sent a picture", "Sent 2 pictures", "Sent Plan.docx", "Sent 2 files", "Sent Plan.docx", "Couldn't send x.bin"]);
});
