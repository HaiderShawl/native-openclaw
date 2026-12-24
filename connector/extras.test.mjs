import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { readCron, taskRequest, toCron, whenWords } from "@native/shared/tasks";
import { PART } from "./attached.mjs";
import { fromHistory } from "./history.mjs";
import { checkFiles, createInbox, MAX_SEND } from "./incoming.mjs";
import { found, modelsFor, toModel, toPatch, whyNot } from "./manage.mjs";
import { filesTitle, toSend } from "./outgoing.mjs";
import { view } from "./status.mjs";
import { fromTask, toTask } from "./tasks.mjs";

const hex = () => crypto.randomBytes(16).toString("hex"), pic = (o = {}) => ({ id: hex(), name: "a.png", type: "image/png", size: 10, ...o });

test("files from a phone are checked before anything is accepted", () => {
  assert.deepEqual(checkFiles(undefined), []);
  for (const bad of [{ id: "x" }, { size: 0 }, { size: 1.5 }, { size: -1 }, { type: "image" }, { type: "a/b; rm" }, { size: 7_000_000 }, { type: "video/mp4", size: MAX_SEND + 1 }]) assert.throws(() => checkFiles([pic(bad)]));
  assert.throws(() => checkFiles(Array.from({ length: 11 }, () => pic()))); assert.throws(() => checkFiles("x")); assert.throws(() => checkFiles([null]));
  assert.throws(() => checkFiles([pic({ type: "a/b", size: MAX_SEND - 5 }), pic()]), /too much/);
  assert.equal(checkFiles([pic({ name: "../../etc/pass\nwd" })])[0].name, "passwd.png");
});
test("a file is put back together from its pieces, in any order, and is the same on every try", () => {
  const b = crypto.randomBytes(PART * 2 + 7), f = checkFiles([pic({ type: "application/pdf", name: "r.pdf", size: b.length })]), box = createInbox();
  assert.deepEqual(box.missing(f), { [f[0].id]: [0, 1, 2] });
  const put = (i) => box.put({ id: f[0].id, part: i, data: b.subarray(i * PART, (i + 1) * PART).toString("base64url") });
  put(2); put(0); assert.deepEqual(box.missing(f), { [f[0].id]: [1] }); put(1); assert.equal(box.missing(f), null);
  const a = box.attachments(f); assert.ok(Buffer.from(a[0].content, "base64").equals(b)); assert.equal(a[0].type, "file"); assert.deepEqual(box.attachments(f), a);
  for (const bad of [{ part: 3 }, { part: -1 }, { part: 0, data: "aa" }, { part: 0, data: 5 }, { id: hex() }]) assert.throws(() => box.put({ id: f[0].id, part: 0, data: "", ...bad }));
  box.drop(f); assert.equal(box.size, 0); box.clear();
});
test("waiting files can't fill the computer's memory", () => {
  const box = createInbox({ maxHeld: 1000 }); for (let i = 0; i < 20; i++) box.missing([pic({ size: 300 })]); assert.ok(box.size <= 4); box.missing([pic({ size: 5000 })]); assert.equal(box.size, 1); box.clear();
});
test("a message can be only files, and is named after them", () => {
  const rows = new Map([["agent:main:a", {}]]), m = { id: hex(), key: "agent:main:a", text: "" };
  assert.throws(() => toSend(m, rows)); assert.equal(toSend(m, rows, new Set(), [pic()])[1].message, ""); assert.throws(() => toSend({ ...m, text: "/new" }, rows, new Set(), [pic()]));
  assert.equal(filesTitle([pic()]), "Photo"); assert.equal(filesTitle([pic(), pic()]), "2 photos"); assert.equal(filesTitle([pic({ type: "a/b", name: "x.pdf" })]), "x.pdf");
});
test("the person's own files show in the chat, even with no words", () => {
  const h = fromHistory({ messages: [{ role: "user", content: "", timestamp: 1, idempotencyKey: "k:user", __openclaw: { media: [{ fileName: "p.png", contentType: "image/png", sizeBytes: 9, width: 3, height: 2 }, { fileName: "v.m4a", contentType: "audio/x-m4a" }] } }] }, { busy: false });
  assert.deepEqual(h.messages[0].files, [{ id: "mine-0", name: "p.png", type: "image/png", size: 9, w: 3, h: 2, mine: true }, { id: "mine-1", name: "v.m4a", type: "audio/x-m4a", size: null, mine: true }]); assert.equal(h.messages[0].picture, false); assert.equal(h.messages[0].sendId, "k");
});

const row = { key: "agent:main:a", sessionId: "s1" }, main = { key: "agent:main:main", sessionId: "s0" }, NOW = 1_000_000_000;
test("each change to a chat sends only that change", () => {
  const one = (v, r = row) => toPatch(v, r, NOW).calls.map((c) => c[1]);
  assert.deepEqual(one({ name: "  Trip \n plans " }), [{ key: row.key, label: "Trip plans" }]); assert.deepEqual(one({ name: null }), [{ key: row.key, label: null }]);
  assert.deepEqual(one({ color: "red" }), [{ key: row.key, color: "red" }]); assert.deepEqual(one({ archived: true }), [{ key: row.key, expectedSessionId: "s1", archived: true }]);
  assert.deepEqual(one({ snoozeMs: 3600_000 }), [{ key: row.key, expectedSessionId: "s1", snoozedUntil: NOW + 3600_000 }]);
  assert.deepEqual(one({ pinned: true }, { ...row, snoozedUntil: NOW + 5 }), [{ key: row.key, expectedSessionId: "s1", snoozedUntil: null }, { key: row.key, pinned: true }]);
  assert.deepEqual(one({ pinned: true }, main), [{ key: main.key, pinned: true }]);
  for (const v of [{}, { name: " " }, { name: "x".repeat(81) }, { color: "mauve" }, { pinned: "yes" }, { snoozeMs: 5 }, { snoozeMs: NaN }, { snoozeMs: 1e15 }, { permissionMode: "full" }]) assert.throws(() => toPatch(v, row, NOW));
  for (const v of [{ name: "x" }, { archived: true }, { snoozeMs: 3600_000 }]) assert.throws(() => toPatch(v, main, NOW));
  assert.match(whyNot(Object.assign(new Error("label already in use: x"), { info: {} })).message, /already has that name/); assert.match(whyNot(Object.assign(new Error("missing scope: operator.admin"), { info: { code: "FORBIDDEN" } })).message, /owner/);
});
test("deleting a chat puts it away first, asks OpenClaw for only that chat, and never the agent's own", () => {
  const gone = ["sessions.delete", { key: row.key, expectedSessionId: "s1", deleteTranscript: true, archivedOnly: true }];
  assert.deepEqual(toPatch({ delete: true }, row, NOW).calls, [["sessions.patch", { key: row.key, expectedSessionId: "s1", archived: true }], gone]);
  assert.deepEqual(toPatch({ delete: true }, { ...row, archived: true }, NOW).calls, [gone]);
  for (const [v, r] of [[{ delete: true }, main], [{ delete: false }, row], [{ delete: "yes" }, row], [{ delete: true, name: "x" }, row], [{ delete: true }, { key: "agent:main:b" }]]) assert.throws(() => toPatch(v, r, NOW));
});
test("the chat list carries pins, colors and snoozes, and a finished snooze is gone", () => {
  const v = (r) => view({ link: { state: "live" }, rows: new Map([[row.key, { ...row, hasActiveRun: false, status: "done", ...r }]]), signals: new Map(), now: NOW, clockOffset: 100 }).jobs[0];
  assert.equal(v({ pinned: true, color: "red" }).pinned, true); assert.equal(v({ snoozedUntil: NOW + 600 }).snoozedUntil, NOW + 500); assert.ok(!("snoozedUntil" in v({ snoozedUntil: NOW - 5 }))); assert.ok(!("pinned" in v({ pinned: false })));
});
test("models: shows the choices, and refuses ones that don't exist", () => {
  const list = { models: [{ id: "a", provider: "p", name: "A", tags: ["default"], thinkingLevels: [{ id: "low" }, { id: "xhigh" }], thinkingDefault: "low" }, { id: "b", provider: "p", name: "B", thinkingLevels: [{ id: "low" }] }, { id: "c", provider: "p", available: false }] };
  const m = modelsFor(list, { model: "a", modelProvider: "p" }); assert.equal(m.models.length, 2); assert.equal(m.model, null); assert.equal(m.usingName, "A"); assert.equal(m.models[0].levels[1].name, "Extra high");
  assert.equal(modelsFor(list, { model: "b", modelProvider: "p", modelOverrideSource: "user", thinkingLevel: "low" }).model, "p/b");
  assert.deepEqual(toModel({ model: "p/b", think: null }, m), { model: "p/b", thinkingLevel: null }); assert.deepEqual(toModel({ think: "xhigh" }, m), { thinkingLevel: "xhigh" });
  for (const v of [{ model: "p/c" }, { model: "p/b", think: "xhigh" }, { think: "wild" }, {}]) assert.throws(() => toModel(v, m));
});
test("search only shows messages from chats the phone can open", () => {
  const r = (k, role, t) => ({ sessionKey: k, messageId: t, role, timestamp: t, snippet: " a\n b " }), f = found({ results: [r("x", "user", 1), r("y", "user", 2), r("x", "assistant", 3), r("x", "toolResult", 4)] }, (k) => (k === "x" ? { title: "X" } : null));
  assert.deepEqual(f.map((x) => [x.id, x.who, x.text, x.title]), [["3", "agent", "a b", "X"], ["1", "you", "a b", "X"]]);
});

const job = { id: "j1", name: "News", enabled: true, schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" }, payload: { kind: "agentTurn", message: "Hi" }, state: { lastRunAtMs: 5, lastRunStatus: "error", lastError: "boom", nextRunAtMs: 9 } };
test("tasks: each button makes one call, and OpenClaw's own tasks can't be touched", () => {
  const t = fromTask(job); assert.equal(t.last, "failed"); assert.equal(t.error, "boom"); assert.equal(t.text, "Hi"); assert.equal(fromTask({ ...job, declarationKey: "x" }).text, null); assert.equal(fromTask({ ...job, enabled: false }).nextAt, null);
  assert.deepEqual(toTask({ id: "j1", do: "run" }, job), ["cron.run", { id: "j1", mode: "force" }]); assert.deepEqual(toTask({ id: "j1", do: "pause" }, job)[1].patch, { enabled: false }); assert.deepEqual(toTask({ id: "j1", do: "delete" }, job), ["cron.remove", { id: "j1" }]);
  const e = (v) => toTask({ id: "j1", do: "edit", ...v }, job, 1000)[1].patch; assert.deepEqual(e({ text: "Yo" }), { payload: { kind: "agentTurn", message: "Yo" } });
  assert.deepEqual(e({ when: { kind: "at", at: 100_000 } }), { schedule: { kind: "at", at: new Date(100_000).toISOString() }, deleteAfterRun: true }); assert.deepEqual(e({ when: { kind: "cron", expr: "0 9 * * 1-5", tz: "Europe/London" } }).schedule.tz, "Europe/London");
  for (const v of [{}, { name: " " }, { text: "" }, { when: { kind: "at", at: 5 } }, { when: { kind: "every", ms: 1000 } }, { when: { kind: "cron", expr: "0 9 * *" } }, { when: { kind: "cron", expr: "0 9 * * *", tz: "Moon/Base" } }, { when: {} }]) assert.throws(() => e(v));
  assert.throws(() => toTask({ id: "j1", do: "run" }, null)); assert.throws(() => toTask({ id: "j1", do: "delete" }, { ...job, declarationKey: "x" })); assert.throws(() => toTask({ id: "j1", do: "add" }, job));
  assert.throws(() => toTask({ id: "j1", do: "resume" }, { ...job, schedule: { kind: "at", at: "2020-01-01T00:00:00Z" } }), /passed/);
});
test("times are said in plain words", () => {
  for (const p of [{ minute: 5, hour: 9, days: "daily" }, { minute: 0, hour: 0, days: "weekdays" }, { minute: 30, hour: 23, days: 3 }]) assert.deepEqual(readCron(toCron(p)), p);
  assert.equal(readCron("*/5 * * * *"), null); assert.equal(readCron("0 25 * * *"), null);
  assert.match(whenWords({ kind: "cron", expr: "0 9 * * 1-5", tz: "UTC" }, 0, "UTC"), /^Weekdays at 9:00/); assert.match(whenWords({ kind: "cron", expr: "0 9 * * 7", tz: "America/New_York" }, 0, "UTC"), /^Every Sunday at .*\(New York time\)$/);
  { const n = new Date(2026, 11, 24, 19, 0).getTime(), w = { kind: "cron", expr: "0 3 * * *", tz: null }; assert.match(whenWords(w, 0, "UTC", n), /^Every day at 7:00.PM$/); assert.match(whenWords(w, 0, "UTC"), /3:00.AM \(server time\)$/); }
  assert.equal(whenWords({ kind: "every", ms: 7200_000 }), "Every 2 hours"); assert.equal(whenWords({ kind: "every", ms: 86400_000 }), "Every day"); assert.equal(whenWords({ kind: "cron", expr: "*/5 * * * *" }), "On its own schedule");
  assert.match(taskRequest({ name: "News", text: "Tell me", when: { kind: "cron", expr: "0 9 * * *", tz: "UTC" } }), /^News: please set this up as a scheduled task.\n\nWhen: Every day.*\(cron 0 9 \* \* \*, UTC\)\nWhat to do: Tell me/);
});
