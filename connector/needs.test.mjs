import test from "node:test";
import assert from "node:assert/strict";
import { fromApproval, fromQuestion, toCall, outcome } from "./needs.mjs";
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
