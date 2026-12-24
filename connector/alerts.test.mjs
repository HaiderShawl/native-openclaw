// When alerts are sent, what they say, and what they must never say.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatRef } from "@native/shared";
import { createWatch, isToken, sendPush, snip, toPush } from "./alerts.mjs";
const T = 1_800_000_000_000, agent = { id: "main", name: "OpenClaw" };
const job = (o) => ({ key: "agent:main:a", agent, kind: "done", channel: null, auto: false, preview: "hi", mark: T - 9e6, endedAt: T - 9e6, ...o });
const see = (jobs, o = {}) => ({ link: { kind: "live" }, now: T, needs: [], jobs: [].concat(jobs), ...o });
const whats = (l) => l.map((n) => n.what);

test("a new reply alerts once, only when the agent has finished", () => {
  const w = createWatch(); assert.deepEqual(w(see(job())), []); // old replies stay quiet at the start
  assert.deepEqual(w(see(job({ kind: "working", mark: T + 5000 }))), []);
  assert.deepEqual(whats(w(see(job({ mark: T + 9000 })))), ["reply"]);
  assert.deepEqual(w(see(job({ mark: T + 9000 }))), []); assert.deepEqual(w(see(job({ mark: T + 9000 }))), []);
  assert.deepEqual(whats(w(see(job({ mark: T + 60_000 })))), ["reply"]);
});
test("a brand new chat alerts, and clock differences don't matter", () => {
  const off = 3_600_000, w = createWatch(); w(see([]), off);
  assert.deepEqual(whats(w(see(job({ mark: T + off + 4000 }), { now: T + 5000 }), off + 40)), ["reply"]);
  assert.deepEqual(w(see(job({ mark: T + off + 4000 }), { now: T + 9000 }), off - 40), []);
});
test("nothing is claimed while out of contact, and it catches up after", () => {
  const w = createWatch(); w(see(job()));
  assert.deepEqual(w(see(job({ mark: T + 5000, kind: "unsure" }), { link: { kind: "down" } })), []);
  assert.deepEqual(whats(w(see(job({ mark: T + 5000 })))), ["reply"]);
});
test("failures alert once; stopping it yourself doesn't", () => {
  const w = createWatch(); w(see(job()));
  assert.deepEqual(whats(w(see(job({ kind: "failed", endedAt: T + 5000, mark: T + 5000 })))), ["failed"]);
  assert.deepEqual(w(see(job({ kind: "failed", endedAt: T + 5040, mark: T + 5000 }))), []);
  assert.deepEqual(w(see(job({ kind: "stopped", endedAt: T + 20_000, mark: T + 20_000 }))), []);
  assert.deepEqual(w(see(job({ kind: "done", mark: T + 20_000 }))), []);
});
test("Telegram chats alert only when the app asked; quiet replies and scheduled jobs don't", () => {
  const asked = new Set(), w = createWatch(asked), t = { channel: "telegram" }; w(see(job(t)));
  assert.deepEqual(w(see(job({ ...t, mark: T + 5000 }))), []);
  asked.add("agent:main:a"); assert.deepEqual(whats(w(see(job({ ...t, mark: T + 15_000 })))), ["reply"]);
  assert.deepEqual(w(see(job({ ...t, mark: T + 25_000 }))), []);
  assert.deepEqual(w(see(job({ mark: T + 35_000, preview: "HEARTBEAT_OK" }))), []);
  assert.deepEqual(w(see(job({ mark: T + 45_000, auto: true }))), []);
  assert.deepEqual(whats(w(see(job({ kind: "failed", endedAt: T + 55_000, auto: true })))), ["failed"]);
});
test("approvals and questions alert once each, while still open", () => {
  const w = createWatch(), n = (id, type, open = true) => ({ id, type, open, sessionKey: "agent:main:a", expiresAt: T + 60_000 });
  assert.deepEqual(whats(w(see(job({ kind: "needs" }), { needs: [n("1", "approval"), n("2", "question"), n("3", "question", false)] }))), ["approval", "question"]);
  assert.deepEqual(w(see(job({ kind: "needs" }), { needs: [n("1", "approval"), n("2", "question")] })), []);
});
test("with previews on, an alert reads like a chat message", () => {
  const at = { token: "ExpoPushToken[abcdefghij]", salt: "ab".repeat(16), preview: true }, w = createWatch(), said = "**Hello**, see [the list](https://x.example/a) and `run` " + "word ".repeat(60);
  w(see(job({ title: "Trip plan" }))); const [n] = w(see(job({ title: "Trip plan", preview: said, mark: T + 5000 }))), p = toPush(n, at, T);
  assert.equal(p.title, "OpenClaw"); assert.equal(p.subtitle, "Trip plan"); assert.match(p.body, /^Hello, see the list and run word .*word…$/); assert.ok([...p.body].length <= 140);
  const main = toPush({ ...n, chat: "OpenClaw", said: "Done" }, at, T); assert.equal(main.subtitle, undefined); assert.equal(main.body, "Done"); // no name twice
  const pic = toPush({ ...n, said: null }, at, T); assert.equal(pic.title, "OpenClaw replied"); assert.equal(pic.body, "Open to read it."); // a picture has no words
  assert.equal(toPush({ ...n, said: "😀".repeat(200) }, at, T).body, "😀".repeat(139) + "…"); assert.equal(snip("2 * 3 = 6, snake_case # ok"), "2 * 3 = 6, snake_case # ok");
  const [a, q] = createWatch()(see(job({ kind: "needs", title: "Trip plan" }), { needs: [{ id: "1", type: "approval", open: true, sessionKey: "agent:main:a", command: "rm SECRET" }, { id: "2", type: "question", open: true, sessionKey: "agent:main:a", questions: [{ text: "Which city?" }] }] }));
  assert.ok(!JSON.stringify(toPush(a, at, T)).includes("SECRET")); assert.equal(toPush(a, at, T).subtitle, "Trip plan"); assert.equal(toPush(q, at, T).body, "Which city?"); assert.equal(toPush(q, at, T).title, "OpenClaw has a question for you");
  for (const x of [n, a, q]) { const off = JSON.stringify(toPush(x, { ...at, preview: undefined }, T)); assert.doesNotMatch(off, /Trip plan|Hello|city|SECRET|agent:main/); }
});
test("with previews off, an alert never carries the chat's name, ID or words", () => {
  const key = "agent:main:telegram:direct:55512345", p = toPush({ what: "approval", key, agent: "OpenClaw", chat: "5551 plan", said: "5551", until: T + 60_000 }, { token: "ExpoPushToken[abcdefghij]", salt: "ab".repeat(16) }, T);
  assert.deepEqual(Object.keys(p).sort(), ["body", "collapseId", "data", "priority", "sound", "title", "to", "ttl"]);
  assert.equal(p.title, "OpenClaw needs your approval"); assert.equal(p.ttl, 60); assert.ok(!JSON.stringify(p).includes("5551"));
  assert.equal(p.data.r, chatRef("ab".repeat(16), key)); assert.notEqual(p.data.r, chatRef("cd".repeat(16), key)); assert.ok(p.collapseId.length <= 64);
});
test("only real alert addresses are accepted", () => {
  for (const ok of ["ExpoPushToken[abcdefghij_-12]", "ExponentPushToken[abcdefghijklmnopqrstuv]"]) assert.ok(isToken(ok));
  for (const no of [null, 5, "", "https://evil.example", "ExpoPushToken[]", "ExpoPushToken[abcdefghij] x", ["ExpoPushToken[abcdefghij]"]]) assert.ok(!isToken(no));
});
test("sending retries when it can help, and gives up when it can't", async (t) => {
  const real = globalThis.fetch; t.after(() => { globalThis.fetch = real; });
  const play = async (...answers) => { let n = 0; globalThis.fetch = async () => { const a = answers[Math.min(n++, answers.length - 1)]; if (a instanceof Error) throw a; return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200 }); }; return [await sendPush({}, { waits: [1, 1], check: 1 }), n]; };
  const ok = { body: { data: { status: "ok", id: "x" } } }, err = (error) => ({ body: { data: { status: "error", details: { error } } } });
  assert.deepEqual(await play(ok, new Error("receipt later")), ["sent", 2]); assert.deepEqual(await play({ status: 503 }, new Error("down"), ok), ["sent", 4]);
  const slip = (error) => ({ body: { data: { x: { status: "error", details: { error } } } } }); // Expo said yes, Apple said no
  assert.deepEqual(await play(ok, slip("DeveloperError")), ["failed", 2]); assert.deepEqual(await play(ok, slip("DeviceNotRegistered")), ["gone", 2]);
  assert.deepEqual(await play(new Error("down")), ["failed", 3]); assert.deepEqual(await play(err("DeviceNotRegistered")), ["gone", 1]);
  assert.deepEqual(await play(err("MessageTooBig")), ["failed", 1]); assert.deepEqual(await play({ status: 400, body: { errors: [{ code: "PUSH_TOO_MANY_EXPERIENCE_IDS" }] } }), ["failed", 1]);
});
