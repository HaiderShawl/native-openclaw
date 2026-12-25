import test from "node:test";
import assert from "node:assert/strict";
import { fromApproval, fromQuestion, toCall, outcome } from "./needs.mjs";
import { fitNeeds } from "./host.mjs";
import { view } from "./status.mjs";
const q = fromQuestion({ id: "q", sessionKey: "a", questions: [{ questionId: "colour", question: "Which?", options: [{ label: "Red" }, { label: "Blue" }] }], createdAtMs: 1, expiresAtMs: 900 });
const a = fromApproval("exec", { id: "e", request: { command: "ls", sessionKey: "a" }, createdAtMs: 1, expiresAtMs: 900 });

test("only approve once or decline can be sent", () => {
  assert.deepEqual(toCall(a, { decision: "deny" }), ["approval.resolve", { id: "e", kind: "exec", decision: "deny" }]);
  for (const decision of ["allow-always", undefined, "yes"]) assert.throws(() => toCall(a, { decision }));
});
test("answers must match the question", () => {
  assert.deepEqual(toCall(q, { answers: { colour: ["Red"] } })[1].answers, { answers: { colour: ["Red"] } });
  assert.throws(() => toCall(q, { answers: {} }));
  assert.throws(() => toCall(q, { answers: { colour: ["Green"] } }));
  assert.throws(() => toCall(q, { answers: { colour: ["Red", "Blue"] } }));
});
test("a very long question is shown short and answered in OpenClaw, and updates still fit", () => {
  const ask = (x) => fromQuestion({ id: "l", questions: [{ questionId: "k", question: "Which?", options: [{ label: "A" }, { label: "B" }], ...x }], createdAtMs: 1, expiresAtMs: 9 });
  for (const x of [{ question: "x".repeat(600_000) }, { options: [{ label: "x".repeat(600_000) }] }, { options: [{ label: "A", value: "x".repeat(600_000) }] }, { options: Array.from({ length: 5000 }, (_, i) => ({ label: `${i}` })) }]) {
    const n = ask(x); assert.equal(n.elsewhere, true); assert.ok(JSON.stringify(n).length < 60_000); assert.throws(() => toCall(n, { answers: { k: ["A"] } }), /in OpenClaw/); assert.equal(toCall(n, { skip: true })[1].cancel, true);
  }
  const whole = ask({ question: "x".repeat(4000) }); assert.equal(whole.elsewhere, false); assert.equal(whole.questions[0].text.length, 4000);
  const many = fitNeeds({ needs: Array.from({ length: 40 }, (_, i) => ({ ...ask({ question: "漢".repeat(4000) }), id: `${i}` })) }).needs;
  assert.ok(Buffer.byteLength(JSON.stringify(many)) < 160_000); assert.equal(many[0].elsewhere, false); assert.equal(many.at(-1).elsewhere, true); assert.deepEqual(many.at(-1).questions[0].options, []);
});
test("secrets are never asked for here", () => {
  const s = fromQuestion({ id: "s", questions: [{ questionId: "k", question: "Key?", options: [], isSecret: true }], createdAtMs: 1, expiresAtMs: 9 });
  assert.equal(s.elsewhere, true); assert.throws(() => toCall(s, { answers: { k: ["x"] } }));
});
test("a waiting job says so, and expiry or lost contact turns the buttons off", () => {
  const rows = new Map([["a", { key: "a", hasActiveRun: true, status: "running" }]]);
  const at = (now, state = "live") => view({ link: { state }, rows, signals: new Map(), needs: new Map([["q", q]]), now });
  assert.equal(at(500).jobs[0].kind, "needs"); assert.equal(at(500).needs[0].canAnswer, true);
  assert.equal(at(901).needs[0].canAnswer, false); assert.notEqual(at(901).jobs[0].kind, "needs");
  assert.equal(at(500, "lost").jobs[0].kind, "unsure"); assert.equal(at(500, "lost").needs[0].canAnswer, false);
});
test("unknown outcomes are not guessed", () => { assert.equal(outcome(null), "No longer waiting"); assert.equal(outcome({ status: "expired" }), "Expired with no answer"); });
