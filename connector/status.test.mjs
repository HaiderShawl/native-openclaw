import test from "node:test";
import assert from "node:assert/strict";
import { jobStatus, view, whyLost, QUIET_AFTER_MS, titleOf } from "./status.mjs";
const now = 1_000_000_000;
const k = (row, last = now) => jobStatus(row, { now, lastSignalAt: last }).kind;

test("an active run is working, then quiet, never stuck", () => {
  assert.equal(k({ hasActiveRun: true, status: "running" }), "working");
  assert.equal(k({ hasActiveRun: true, status: "running" }, now - QUIET_AFTER_MS), "quiet");
});
test("an active run beats an old ended status", () => assert.equal(k({ hasActiveRun: true, status: "done" }), "working"));
test("each ending is told apart", () => {
  for (const [s, want] of [["done", "done"], ["failed", "failed"], ["timeout", "failed"], ["killed", "stopped"], ["interrupted", "stopped"]])
    assert.equal(k({ hasActiveRun: false, status: s }), want);
});
test("contradictions and gaps are unsure", () => {
  assert.equal(k({ hasActiveRun: false, status: "running" }), "unsure");
  assert.equal(k({ status: "done" }), "unsure");
  assert.equal(k({ hasActiveRun: false, status: "something-new" }), "unsure");
});
test("after losing contact no job claims a live status", () => {
  const rows = new Map([["a", { key: "a", hasActiveRun: true, status: "running" }], ["b", { key: "b", hasActiveRun: false, status: "done" }]]);
  for (const state of ["lost", "unreachable", "openclaw-down", "connecting", "pairing", "blocked"]) {
    const v = view({ link: { state }, rows, signals: new Map(), now });
    assert.ok(v.jobs.every((j) => j.kind === "unsure"), state);
    assert.notEqual(v.link.kind, "live");
  }
});
test("silence is not blamed on OpenClaw too early", () => {
  assert.equal(whyLost({ wasLive: true, tunnelUp: true, noAnswer: true, silentMs: 6000 }), "lost");
  assert.equal(whyLost({ wasLive: false, tunnelUp: true, noAnswer: true, silentMs: 20000 }), "openclaw-down");
  assert.equal(whyLost({ wasLive: false, tunnelUp: true, noAnswer: false, silentMs: 1000 }), "openclaw-down");
  assert.equal(whyLost({ wasLive: true, tunnelUp: false, noAnswer: false, silentMs: 0 }), "unreachable");
});

test("a job started from the app is never named by its ID", () => {
  const key = "agent:main:app-" + "a".repeat(32);
  assert.equal(titleOf({ key, displayName: key }), "New chat"); assert.equal(titleOf({ key, displayName: key, derivedTitle: "Book a table" }), "Book a table"); assert.equal(titleOf({ key: "x", displayName: "Pat id:123" }), "Pat");
});
test("the main chat is named after the agent, and previews and automatic chats are marked", () => {
  const rows = new Map([["agent:main:main", { key: "agent:main:main", displayName: "Pat (@pat)", lastMessagePreview: "Hi\n there", lastAssistantMessage: { text: "Hi", timestamp: 50 } }], ["agent:ops:cron:1", { key: "agent:ops:cron:1", displayName: "Tidy up" }]]);
  const j = (names) => Object.fromEntries(view({ link: { state: "live" }, rows, signals: new Map(), names, now }).jobs.map((x) => [x.key, x]));
  assert.equal(j()["agent:main:main"].title, "OpenClaw"); assert.equal(j(new Map([["main", "Nova"]]))["agent:main:main"].title, "Nova");
  assert.equal(j()["agent:main:main"].preview, "Hi there"); assert.equal(j()["agent:main:main"].replyAt, 50); assert.equal(j()["agent:ops:cron:1"].auto, true); assert.equal(j()["agent:ops:cron:1"].agent.name, "ops");
});

test("a chat carries its agent's emoji when it has one", () => {
  const rows = new Map(["main", "ops"].map((id) => [`agent:${id}:x`, { key: `agent:${id}:x`, displayName: "X" }]));
  const jobs = view({ link: { state: "live" }, rows, signals: new Map(), emojis: new Map([["ops", "🦉"]]), now }).jobs;
  assert.deepEqual(jobs.map((j) => [j.agent.id, j.agent.emoji]).sort(), [["main", null], ["ops", "🦉"]]);
});
test("the mark for a reply stays the same when the clocks drift", () => {
  const row = { key: "agent:main:x", status: "done", hasActiveRun: false, lastAssistantMessage: { timestamp: 5000 } };
  const one = (clockOffset) => view({ link: { state: "live" }, rows: new Map([[row.key, row]]), signals: new Map(), now: 9000, clockOffset }).jobs[0];
  assert.equal(one(10).mark, 5000); assert.equal(one(70).mark, 5000);
  assert.notEqual(one(10).replyAt, one(70).replyAt);
});
