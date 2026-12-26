// Live words: what a phone sees of a message while the agent is still writing it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { startRelay } from "../relay/local.mjs";
import { createHost } from "./host.mjs";
import { createWords, readable } from "./words.mjs";
import { toSend } from "./outgoing.mjs";
import { Phone, connection, pair } from "@native/shared/phone";
import { Outbox } from "@native/shared/outbox";
const until = async (fn, what, ms = 5000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error("timed out: " + what); await new Promise((r) => setTimeout(r, 15)); } };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const whole = (text) => ({ message: { role: "assistant", content: [{ type: "text", text }] } });

test("follows a message as OpenClaw sends it: whole first, then only what's added, then empty once saved", () => {
  const w = createWords(), d = (p) => w.take("a", { runId: "r1", state: "delta", ...p });
  assert.equal(w.get("a"), null);
  assert.ok(d({ replace: true, ...whole("Hel"), deltaText: "Hel" })); const { id } = w.get("a");
  assert.ok(d({ deltaText: "lo **you" })); assert.deepEqual(w.get("a"), { id, text: "Hello **you" });
  assert.ok(d({ ...whole("Hello **you**!"), deltaText: "**!" })); assert.equal(w.get("a").text, "Hello **you**!"); // some versions always send all of it
  assert.ok(d({ replace: true, deltaText: "", ...whole("") })); assert.equal(w.get("a"), null);
  assert.ok(d({ deltaText: "Next", ...whole("Next") })); assert.notEqual(w.get("a").id, id); // a new message in the same turn
  assert.equal(w.take("a", { runId: "other", state: "final" }), false); assert.ok(w.get("a")); // a steered message ends its own small run
  assert.ok(w.take("a", { runId: "r1", state: "final" })); assert.equal(w.get("a"), null);
  assert.equal(w.take("a", { runId: "r2", state: "delta", deltaText: "tail" }), false); assert.equal(w.get("a"), null); // the beginning is missing
  assert.equal(w.take("a", { runId: "r2", state: "status" }), false);
  d(whole("x")); assert.deepEqual(w.clear(), ["a"]); assert.equal(w.get("a"), null);
});
test("nothing private or meant for OpenClaw shows while it's half written", () => {
  for (const t of ["N", "NO_RE", "NO_REPLY", "HEARTBEAT", "[", "[[reply_to", "[[reply_to_current]", "[[reply_to_current]]", "MEDI", "MEDIA:/home/x/a.pdf"]) assert.equal(readable(t), "", t);
  assert.equal(readable("[[reply_to_current]] Hi there"), "Hi there"); assert.equal(readable("Not now"), "Not now"); assert.equal(readable("[link](https://x.y)"), "[link](https://x.y)");
  assert.equal(readable("Here it is.\nMEDIA"), "Here it is."); assert.equal(readable("Here it is.\nMEDIA:/home/node/secret.pdf"), "Here it is."); assert.equal(readable("I'm in the MEDIA"), "I'm in the MEDIA");
  assert.equal(readable("y".repeat(90_000)).length, 30_000);
});

async function setup(t) {
  const relay = await startRelay({ port: 0 }), url = `ws://127.0.0.1:${relay.port}`, file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nw-")), "host.json"), words = createWords();
  const view = () => ({ link: { kind: "live", label: "Connected" }, jobs: [], needs: [], now: Date.now() });
  const host = createHost({ relay: url, file, actions: {}, getView: view, getWords: (k) => words.get(k) }), phones = [];
  t.after(async () => { phones.forEach((p) => p.stop()); host.stop(); await relay.stop(); }); await until(() => host.relayUp, "host up");
  const join = async () => { const p = new Phone(await pair(host.invite().code, "Test")).start(); phones.push(p); await until(() => connection(p.state, Date.now()).kind === "live", "live"); return p; };
  return { host, relay, words, join, write(key, p) { if (words.take(key, { runId: "r", state: "delta", ...p })) host.words(key); } };
}
test("words go only to the phone that has that chat open, a few times a second, and only what's new", async (t) => {
  const x = await setup(t), a = await x.join(), b = await x.join(), got = [], other = [];
  let sent = 0; const real = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { sent += d.length; return real.call(this, d); }; t.after(() => { WebSocket.prototype.send = real; });
  const stop = a.watch("chat", (w) => got.push(w)); b.watch("elsewhere", (w) => other.push(w));
  await until(() => got.length && other.length, "told there's nothing yet"); assert.equal(got[0], null); got.length = 0; sent = 0;
  let text = ""; for (let i = 0; i < 100; i++) { const add = `word number ${i} `.repeat(4); text += add; x.write("chat", { deltaText: add, ...(i ? {} : whole(add)) }); await pause(15); }
  await until(() => got.at(-1)?.text === text.trimEnd(), "all of it"); assert.ok(got.length <= 6, `${got.length} updates`); assert.ok(sent < text.length * 4, `${sent} characters for ${text.length}`);
  assert.deepEqual(other, [null]);
  x.write("chat", { replace: true, ...whole("") }); await until(() => got.at(-1) === null, "finished");
  stop(); await pause(50); const n = got.length; x.write("chat", whole("more")); await pause(700); assert.equal(got.length, n);
});
test("opening a chat halfway shows what's already there, also after the connection drops", async (t) => {
  const x = await setup(t), p = await x.join(); let now; x.write("chat", whole("Already written"));
  p.watch("chat", (w) => { now = w; }); await until(() => now?.text === "Already written", "caught up");
  now = undefined;
  p.stop(); p.start(); await until(() => now?.text === "Already written", "after reconnecting");
});

test("steer or queue is kept with the message and sent the same way each time", async () => {
  const rows = new Map([["agent:main:main", {}]]), id = "a".repeat(32), m = { id, key: "agent:main:main", text: "Hi" };
  assert.equal(toSend({ ...m, how: "steer" }, rows)[1].queueMode, "steer"); assert.equal(toSend({ ...m, how: "followup" }, rows)[1].queueMode, "followup");
  for (const how of [undefined, null, "interrupt", "collect", {}]) assert.ok(!("queueMode" in toSend({ ...m, how }, rows)[1]));
  const tries = []; let kept; const box = new Outbox({ saved: [], save: (l) => { kept = l; }, send: async (i) => { tries.push(i.how); return { state: tries.length < 2 ? "unsure" : "sent" }; } });
  box.add({ key: "k", text: "one", how: "followup" }); await box.pump(); assert.equal(kept[0].how, "followup"); await box.pump(); assert.deepEqual(tries, ["followup", "followup"]);
  const later = new Outbox({ saved: [{ ...kept[0], state: "failed" }], save() {}, send: async () => ({ state: "sent" }) }); later.again(kept[0].id); assert.equal(later.items[0].how, "followup");
});
