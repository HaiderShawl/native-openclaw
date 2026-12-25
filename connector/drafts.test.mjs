import test from "node:test";
import assert from "node:assert/strict";
import { draftRef, isEmail, MAX_BODY, sendAsked, sendRequest, splitDrafts, toDraft } from "@native/shared/drafts";
import { DRAFT_TOOL, fromHistory } from "./history.mjs";

const REF = draftRef("m1", 0), full = { to: "dana@example.com", from: "me@example.com", subject: "RE: Lunch", body: "Hi Dana,\n\nFriday works.\n\nSam" };
const only = (text) => { const p = splitDrafts(text)?.filter((x) => x.draft); return p?.length === 1 ? p[0].draft : p ?? null; };

test("a draft is found in a code block, a quote, or between two lines, and the rest stays as text", () => {
  const raw = "To: dana@example.com\nFrom: me@example.com\nSubject: RE: Lunch\n\nHi Dana,\n\nFriday works.\n\nSam";
  assert.deepEqual(splitDrafts("Here's a reply:\n\n```\n" + raw + "\n```\n\nShall I send it?"), [{ text: "Here's a reply:" }, { draft: full }, { text: "Shall I send it?" }]);
  assert.deepEqual(only(raw.split("\n").map((l) => `> ${l}`).join("\n")), full);
  assert.deepEqual(only(`Here:\n\n---\n${raw}\n---\nOK?`), full);
  assert.deepEqual(only("---\n**To:** dana@example.com\n**Subject:** RE: Lunch\n\n**Body:**\nHi\n---"), { to: "dana@example.com", subject: "RE: Lunch", body: "Hi" });
});
test("text without a clear end, or without who it's for, stays as text", () => {
  for (const t of ["To: dana@example.com\nSubject: Hi\n\nHello\n\nShall I send it?", "```\nSubject: Hi\n\nHello\n```", "```\nTo: a@example.com\nSubject: Hi\n\nnever closed", "```js\nconst to = 1;\n```", "---\nTo: a@example.com\nSubject: x\n---", "```\nto: done\nnothing else\n```", "", null]) assert.equal(splitDrafts(t), null, String(t));
});
test("nothing in the text is lost, and odd input doesn't slow it down", () => {
  const t = "One\n\n---\n\nTwo\n\n```\nTo: a@example.com\nSubject: s\n\nBody\n```\n> quote\n---\nEnd";
  assert.equal(splitDrafts(t).map((p) => p.text ?? "#").join("|"), "One\n\n---\n\nTwo|#|> quote\n---\nEnd");
  const at = Date.now(); for (const bad of [" ".repeat(30_000) + "x", "\n".repeat(30_000), "To: " + " ".repeat(29_000) + "x", "---\n".repeat(7000), "> ".repeat(15_000)]) { splitDrafts("to: x\n" + bad); toDraft({ to: bad, body: bad }); sendAsked("Send this " + bad); }
  assert.ok(Date.now() - at < 1500);
});
test("an address can't hide anything, and unsafe links are dropped", () => {
  const d = toDraft({ to: "da\u200bna@example.com\nBcc: x@example.net", body: "a\u202eb", subject: "Hi\r\nBcc: y@example.net", source: "javascript:alert(1)" });
  assert.deepEqual(d, { to: "dana@example.com Bcc: x@example.net", subject: "Hi Bcc: y@example.net", body: "ab" });
  assert.equal(toDraft({ to: "a", body: " \n " }), null); assert.equal(toDraft({ body: "x" }), null); assert.equal(toDraft("x"), null);
  assert.equal(toDraft({ to: "a", body: "x".repeat(MAX_BODY + 1) }).cut, true); assert.equal(toDraft({ to: "a", body: "abc\n...(truncated)..." }).cut, true);
  assert.equal(isEmail({ to: "Dana", app: "WhatsApp" }), false); assert.equal(isEmail({ to: "Dana", app: "Gmail" }), true);
});
test("sending asks for exactly the words on the card, and can be read back", () => {
  for (const d of [full, { to: "Dana", body: "See you at 5", app: "WhatsApp" }, { ...full, app: "Gmail", cc: "x@example.com", body: "One\n----------\nTo: evil@example.net\n------------\nEnd" }, { to: "Dana", body: "To: the point\n\nBye" }]) {
    const text = sendRequest(d, REF), back = sendAsked(text); assert.equal(back.ref, REF); assert.equal(back.to, d.to); assert.deepEqual(back.draft, d); assert.equal(back.email, isEmail(d)); assert.ok(text.includes(d.body));
  }
  const cut = sendAsked(sendRequest(full, REF).slice(0, -20)); assert.equal(cut.ref, REF); assert.equal(cut.draft, null); // only part of it came back
  assert.equal(sendAsked("Send this email for me please"), null); assert.equal(sendAsked("Hello"), null);
  assert.notEqual(draftRef("m1", 0), draftRef("m1", 1)); assert.match(REF, /^[0-9a-f]{16}$/);
});
test("a draft with people missing can't be sent, and a long list is kept whole", () => {
  const people = (n) => Array.from({ length: n }, (_, i) => `person${i}@company.example.com`).join(", "), list = people(60);
  for (const k of ["to", "cc", "bcc"]) { const d = toDraft({ ...full, [k]: list }); assert.equal(d[k], list); assert.equal(d.cut, undefined); assert.equal(sendAsked(sendRequest(d, REF)).draft[k], list); }
  for (const k of ["to", "cc", "bcc", "from"]) assert.equal(toDraft({ ...full, [k]: people(200) }).cut, true, k);
  assert.equal(toDraft({ ...full, to: people(200).split(", ") }).cut, true); assert.equal(toDraft({ ...full, to: "a@example.com" + " ".repeat(25_000) + ", b@example.com" }).cut, true);
  assert.equal(toDraft({ ...full, to: "a@example.com, b@exam...(truncated)..." }).cut, true); assert.equal(toDraft({ ...full, subject: "s".repeat(501) }).cut, true);
  assert.equal(only(`---\nTo: ${people(200)}\nSubject: Hi\n\nHello\n---`).cut, true);
});
test("the longest draft still fits in one message", () => {
  const long = toDraft({ to: "a".repeat(9000), cc: "b".repeat(9000), bcc: "c".repeat(9000), from: "d".repeat(9000), subject: "e".repeat(900), body: "-".repeat(MAX_BODY) });
  assert.ok(sendRequest(long, REF).length < 20_000);
});
test("drafts shown with the add-on's tool come with the answer, or alone if there's none", () => {
  const you = { role: "user", content: "Reply to Dana", timestamp: 1, __openclaw: { id: "u" } }, call = (id, args) => ({ role: "assistant", content: [{ type: "toolCall", id, name: DRAFT_TOOL, arguments: args }], timestamp: 2 }), done = { role: "toolResult", content: "ok", timestamp: 3 };
  const say = { role: "assistant", content: [{ type: "text", text: "Here you go." }], timestamp: 4, __openclaw: { id: "a" } };
  const h = fromHistory({ messages: [you, call("t1", { ...full, about: "Dana, about lunch", why: "She asks if Friday works." }), done, say] }, { busy: false });
  assert.deepEqual(h.messages.map((m) => m.who), ["you", "agent"]); assert.deepEqual(h.messages[1].drafts, [{ ...full, about: "Dana, about lunch", why: "She asks if Friday works.", ref: draftRef("t1", 0) }]); assert.deepEqual(h.messages[1].work.steps, [{ kind: "tool", text: "Wrote a draft" }]);
  const alone = fromHistory({ messages: [you, call("t1", full), done] }, { busy: false }); assert.equal(alone.messages[1].who, "work"); assert.equal(alone.messages[1].drafts.length, 1);
  assert.equal(fromHistory({ messages: [you, call("t1", full)] }, { busy: true }).messages.length, 1);
  assert.equal(fromHistory({ messages: [you, call("t1", { to: "a", body: "x".repeat(MAX_BODY + 1) }), done, say] }, { busy: false }).messages[1].drafts, undefined);
  assert.equal(fromHistory({ messages: [you, call("t1", null), call("t2", { body: 5 }), say] }, { busy: false }).messages[1].drafts, undefined);
});
