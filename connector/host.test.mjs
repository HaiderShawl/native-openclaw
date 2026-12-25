import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import net from "node:net";
import { startRelay } from "../relay/local.mjs";
import { createHost } from "./host.mjs";
import { Phone, connection, jobsNow, pair } from "@native/shared/phone";
import { Outbox, newMessageId } from "@native/shared/outbox";
import { sendOutcome, stopOutcome, titleFrom, toSend } from "./outgoing.mjs";
import { fromB64, fromUtf8, toB64, utf8 } from "@native/shared";
const until = async (fn, what, ms = 5000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error("timed out: " + what); await new Promise((r) => setTimeout(r, 15)); } };
/** A network we can cut. */
async function wire(target) {
  const socks = new Set(); let cut = false;
  const s = net.createServer((a) => { if (cut) return a.destroy(); const b = net.connect(target, "127.0.0.1"); for (const x of [a, b]) { socks.add(x); x.on("error", () => {}); x.on("close", () => { a.destroy(); b.destroy(); }); } a.pipe(b); b.pipe(a); });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { url: `ws://127.0.0.1:${s.address().port}`, cut() { cut = true; for (const x of socks) x.destroy(); }, mend() { cut = false; }, close() { cut = true; for (const x of socks) x.destroy(); s.close(); } };
}
async function setup(t, actions = {}) {
  const relay = await startRelay({ port: 0 }), w = await wire(relay.port);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nh-")), "host.json");
  let title = "SECRET-TITLE";
  const host = createHost({ relay: `ws://127.0.0.1:${relay.port}`, publicRelay: w.url, file, actions, getView: () => ({ link: { kind: "live", label: "Connected" }, jobs: [{ key: "a", title, kind: "working", label: "Working" }], needs: [], now: Date.now() }) });
  const phones = [];
  t.after(async () => { phones.forEach((p) => p.stop()); host.stop(); w.close(); await relay.stop(); });
  await until(() => host.relayUp, "host up");
  return { relay, host, w, file, add(p) { phones.push(p); return p; }, rename(x) { title = x; host.changed(); } };
}
const live = (p) => connection(p.state, Date.now()).kind === "live";

test("pair, see live state, and ask for something", async (t) => {
  const x = await setup(t, { echo: async (v) => v.text + "!" });
  const saved = await pair(x.host.invite().code, "Test phone");
  const p = x.add(new Phone(saved).start()); await until(() => live(p), "live");
  assert.equal(p.state.view.jobs[0].title, "SECRET-TITLE");
  x.rename("Second"); await until(() => p.state.view.jobs[0].title === "Second", "update");
  assert.equal(await p.ask("echo", { text: "héllo 👋" }), "héllo 👋!");
  await assert.rejects(p.ask("constructor"), /can't do that/);
  assert.equal(fs.statSync(x.file).mode & 0o777, 0o600);
});
test("the relay never sees readable content", async (t) => {
  let given = ""; const real = WebSocket.prototype.send; // everything either device hands to the relay
  WebSocket.prototype.send = function (d) { given += d; return real.call(this, d); }; t.after(() => { WebSocket.prototype.send = real; });
  const x = await setup(t, { echo: async (v) => v.text });
  const code = x.host.invite().code, secret = JSON.parse(fromUtf8(fromB64(code)))[4];
  const p = x.add(new Phone(await pair(code, "MY-PHONE-NAME")).start()); await until(() => live(p), "live");
  await p.ask("echo", { text: "PRIVATE-WORDS" });
  assert.ok(given.includes('"t":"auth"') && given.split('"t":"msg"').length > 4); // we really are watching
  const seen = x.relay.stored();
  for (const s of ["PRIVATE-WORDS", "SECRET-TITLE", "MY-PHONE-NAME", secret]) { assert.ok(!seen.includes(s)); assert.ok(!given.includes(s)); }
});
test("a pairing code works once, and strangers are refused", async (t) => {
  const x = await setup(t); const { code } = x.host.invite();
  await pair(code, "first"); await assert.rejects(pair(code, "second", 3000), /already used|expired/);
  const old = JSON.parse(fromUtf8(fromB64(x.host.invite().code))); old[5] = Date.now() - 1;
  await assert.rejects(pair(toB64(utf8(JSON.stringify(old))), "late"), /expired/);
  const wrong = JSON.parse(fromUtf8(fromB64(x.host.invite().code))); wrong[4] = toB64(new Uint8Array(32));
  await assert.rejects(pair(toB64(utf8(JSON.stringify(wrong))), "guess", 3000), /already used|expired/);
  assert.equal(x.host.phones().length, 1);
});
test("lost signal is admitted, then recovers by itself", async (t) => {
  const x = await setup(t, { echo: async () => 1 });
  const p = x.add(new Phone(await pair(x.host.invite().code, "p")).start()); await until(() => live(p), "live");
  x.w.cut(); await until(() => !live(p), "noticed");
  assert.equal(connection(p.state, Date.now()).label, "No connection");
  assert.equal(jobsNow(p.state, false).jobs[0].kind, "unsure");
  await assert.rejects(p.ask("echo"), /nothing was sent/);
  x.rename("Changed while away"); x.w.mend(); await until(() => live(p) && p.state.view.jobs[0].title === "Changed while away", "recovered", 9000);
});
test("computer off is told apart from no signal", async (t) => {
  const x = await setup(t);
  const p = x.add(new Phone(await pair(x.host.invite().code, "p")).start()); await until(() => live(p), "live");
  x.host.stop(); await until(() => !live(p), "noticed"); assert.equal(connection(p.state, Date.now()).label, "Can't reach OpenClaw");
});
test("silence stops being trusted even if the relay claims all is well", () => {
  const s = { relayUp: true, everUp: true, hostOnline: true, heardAt: 1000, offset: 0, view: { link: { kind: "live", label: "Connected" }, jobs: [], needs: [] } };
  assert.equal(connection(s, 2000).kind, "live"); assert.equal(connection(s, 14_000).kind, "wait"); assert.equal(connection(s, 14_000).detail, null); assert.match(connection(s, 14_000, true).label, /answering/); assert.equal(connection({ relayUp: false, everUp: false }, 1).label, "Connecting"); assert.equal(connection({ relayUp: false, everUp: false }, 1, true).label, "No connection");
  const known = { offset: 0, view: { jobs: [{ key: "a", kind: "working", label: "Working", canStop: true }], needs: [{ id: "n", expiresAt: Date.now() + 9e5, canAnswer: true }] } }, soon = jobsNow(known, false, true), lost = jobsNow(known, false); // while reconnecting, what was known stays, but nothing can be pressed
  assert.equal(soon.jobs[0].label, "Working"); assert.equal(soon.jobs[0].canStop, false); assert.equal(soon.needs[0].canAnswer, false); assert.equal(lost.jobs[0].kind, "unsure");
});
test("a repeated message is only acted on once", async (t) => {
  let runs = 0; const x = await setup(t, { go: async () => ++runs });
  const p = x.add(new Phone(await pair(x.host.invite().code, "p")).start()); await until(() => live(p), "live");
  const sent = []; const real = WebSocket.prototype.send;
  WebSocket.prototype.send = function (d) { if (String(d).includes('"t":"msg"')) sent.push([this, d]); return real.call(this, d); };
  await p.ask("go"); WebSocket.prototype.send = real;
  const [ws, d] = sent.find(([, d]) => !JSON.parse(d).to); for (let i = 0; i < 3; i++) ws.send(d);
  await new Promise((r) => setTimeout(r, 200)); assert.equal(runs, 1);
});
test("a removed phone is cut off", async (t) => {
  const x = await setup(t); const p = x.add(new Phone(await pair(x.host.invite().code, "p")).start()); await until(() => live(p), "live");
  x.host.remove(x.host.phones()[0].id); await until(() => p.state.removed, "removed"); assert.equal(connection(p.state, Date.now()).kind, "down");
});

/** Behaves like OpenClaw: one run per ID, however often it is sent. */
const fakeClaw = () => { const runs = [], ids = new Set(); return { runs, take(m) { if (!ids.has(m.id)) { ids.add(m.id); runs.push(m.text); } return { state: "sent" }; } }; };
const box = (o = {}) => { const disk = { v: null }; const make = (send) => new Outbox({ saved: JSON.parse(disk.v ?? "[]"), save: (i) => { disk.v = JSON.stringify(i); }, send, ...o }); return { disk, make }; };

test("messages written with no signal arrive once each, in order", async (t) => {
  const claw = fakeClaw(); const x = await setup(t, { send: async (m) => claw.take(m) });
  const p = x.add(new Phone(await pair(x.host.invite().code, "p")).start()); await until(() => live(p), "live");
  const out = box().make((m) => p.ask("send", m)); x.w.cut(); await until(() => !live(p), "cut");
  for (const text of ["one", "two", "three"]) out.add({ key: "a", text });
  await out.pump(); assert.deepEqual(claw.runs, []); assert.ok(out.items.every((i) => i.state === "waiting" && !i.tried));
  x.w.mend(); await until(() => live(p), "back", 9000); await out.pump();
  assert.deepEqual(claw.runs, ["one", "two", "three"]); assert.ok(out.items.every((i) => i.state === "sent"));
});
test("signal lost after sending but before the reply: retried, run once", async (t) => {
  const claw = fakeClaw(); let calls = 0; const x = await setup(t, { send: async (m) => { calls++; const r = claw.take(m); if (calls === 1) { x.w.cut(); await new Promise((r) => setTimeout(r, 50)); } return r; } });
  const p = x.add(new Phone(await pair(x.host.invite().code, "p")).start()); await until(() => live(p), "live");
  const out = box().make((m) => p.ask("send", m)); out.add({ key: "a", text: "pay the bill" }); await out.pump();
  assert.equal(out.items[0].state, "waiting"); assert.equal(out.items[0].tried, true); out.remove(out.items[0].id); assert.equal(out.items.length, 1);
  x.w.mend(); await until(() => live(p), "back", 9000); await out.pump();
  assert.equal(calls, 2); assert.deepEqual(claw.runs, ["pay the bill"]); assert.equal(out.items[0].state, "sent");
});
test("the app being killed mid-send neither loses nor repeats the message", async () => {
  const claw = fakeClaw(), b = box(); const dying = b.make((m) => { claw.take(m); return new Promise(() => {}); });
  dying.add({ key: "a", text: "hello" }); dying.pump(); await new Promise((r) => setTimeout(r, 10));
  const reborn = b.make(async (m) => claw.take(m)); assert.equal(reborn.items[0].state, "waiting"); assert.equal(reborn.items[0].tried, true);
  await reborn.pump(); assert.deepEqual(claw.runs, ["hello"]);
});
test("old unsent messages ask first, and history settles doubts", async () => {
  let now = 0; const claw = fakeClaw(), out = box({ now: () => now }).make(async (m) => claw.take(m));
  const id = out.add({ key: "a", text: "late" }); now = 13 * 3600_000; await out.pump(); assert.equal(out.items[0].state, "held"); assert.deepEqual(claw.runs, []);
  out.again(id); await out.pump(); assert.deepEqual(claw.runs, ["late"]); out.arrived([id]); assert.equal(out.items.length, 0);
});
test("a message that can't be saved is not accepted", () => { const o = new Outbox({ save() { throw new Error("full"); }, send() {} }); assert.throws(() => o.add({ key: "a", text: "x" }), /full/); assert.equal(o.items.length, 0); });
test("commands, unknown jobs and bad IDs are refused", () => {
  const rows = new Map([["agent:main:a", {}]]), id = newMessageId(), ok = { id, key: "agent:main:a", text: "hi" };
  assert.deepEqual(toSend(ok, rows), ["chat.send", { sessionKey: "agent:main:a", message: "hi", idempotencyKey: id }]);
  for (const text of ["/reset", "  /new", "\u200b/stop", "!ls", "", "  "]) assert.throws(() => toSend({ ...ok, text }, rows));
  assert.throws(() => toSend({ ...ok, key: "agent:main:other" }, rows)); assert.throws(() => toSend({ ...ok, key: `agent:evil:app-${id}` }, rows)); assert.throws(() => toSend({ ...ok, id: "x" }, rows));
  assert.equal(toSend({ ...ok, key: `agent:main:app-${id}` }, rows)[1].sessionKey, `agent:main:app-${id}`);
  // OpenClaw compares every detail of a repeat with the first try, so they must be identical.
  for (const sid of ["s1", null]) assert.deepEqual(toSend({ ...ok, tried: true, sid }, rows), toSend({ ...ok, tried: false, sid }, rows));
});
test("OpenClaw's replies are not over-read", () => {
  const err = (info) => Object.assign(new Error("no"), { info });
  assert.equal(sendOutcome({ status: "in_flight" }).state, "sent"); assert.equal(sendOutcome(null, new Error("closed")).state, "unsure");
  assert.equal(sendOutcome(null, err({ code: "UNAVAILABLE", retryable: true })).state, "unsure"); assert.equal(sendOutcome(null, err({ code: "UNAVAILABLE", details: { reason: "chat-input-failed" } })).state, "failed");
  assert.equal(sendOutcome(null, err({ code: "INVALID_REQUEST" })).state, "failed"); assert.equal(stopOutcome({ status: "aborted" }), "Stopped"); assert.throws(() => stopOutcome({}));
});

test("an unconfirmed message is retried less and less often", async () => {
  let now = 0, calls = 0; const out = box({ now: () => now }).make(async () => { calls++; return { state: "unsure" }; });
  out.add({ key: "a", text: "x" }); await out.pump(); for (now = 3000; now <= 600_000; now += 3000) await out.pump(true);
  assert.ok(calls > 8 && calls < 20, String(calls)); await out.pump(); const c = calls; await out.pump(); assert.equal(calls, c + 1);
});
test("titles are short and whole words", () => { assert.equal(titleFrom("Book  a table"), "Book a table"); assert.equal(titleFrom("Find me a quiet restaurant near the station for Friday evening"), "Find me a quiet restaurant near the station for…"); });
test("polite openings are left out of titles", () => { assert.equal(titleFrom("Hey, can you please find offices?"), "Find offices?"); assert.equal(titleFrom("Hi"), "Hi"); });
test("a quick second message in a brand new chat is accepted, but only there", () => {
  const first = newMessageId(), key = `agent:main:app-${first}`, second = { id: newMessageId(), key, text: "and lunch" };
  assert.throws(() => toSend(second, new Map())); assert.equal(toSend(second, new Map(), new Set([key]))[1].sessionKey, key);
});
test("alerts: turned on by the phone, sent without private words, and off for good when removed", async (t) => {
  const sent = [], real = globalThis.fetch; let answer = { data: { status: "ok", id: "x" } };
  globalThis.fetch = async (u, o) => String(u).includes("exp.host") ? (sent.push(JSON.parse(o.body)), new Response(JSON.stringify(answer))) : real(u, o); t.after(() => { globalThis.fetch = real; });
  const x = await setup(t), p = x.add(new Phone(await pair(x.host.invite().code, "One")).start()), q = x.add(new Phone(await pair(x.host.invite().code, "Two")).start()); await until(() => live(p) && live(q), "live");
  const token = "ExpoPushToken[abcdefghijklmnop]", salt = "0f".repeat(16), news = { what: "reply", key: "agent:main:private-name", agent: "OpenClaw" };
  x.host.alert(news); assert.equal(sent.length, 0);
  await assert.rejects(p.ask("alerts", { token: "https://evil.example", salt }), /isn't valid/); await assert.rejects(p.ask("alerts", { token, salt: "x" }), /isn't valid/);
  assert.deepEqual(await p.ask("alerts", { token, salt }), { on: true }); assert.deepEqual(x.host.phones().map((y) => y.alerts), [true, false]);
  assert.ok(!JSON.stringify([p.state, x.host.phones()]).includes(token)); // nobody else gets to see it
  x.host.alert(news); await until(() => sent.length === 1, "sent"); assert.equal(sent[0].to, token); assert.ok(!JSON.stringify(sent).includes("private-name"));
  assert.deepEqual(await p.ask("alerts", { token: null }), { on: false }); x.host.alert(news); await new Promise((r) => setTimeout(r, 60)); assert.equal(sent.length, 1);
  await p.ask("alerts", { token, salt }); answer = { data: { status: "error", details: { error: "DeviceNotRegistered" } } }; x.host.alert(news);
  await until(() => !x.host.phones()[0].alerts, "forgotten after the phone stopped taking them");
  answer = { data: { status: "ok", id: "x" } }; await p.ask("alerts", { token, salt }); for (let i = 0; i < 50; i++) x.host.alert(news); await until(() => sent.length >= 30, "sent"); await new Promise((r) => setTimeout(r, 60)); assert.ok(sent.length <= 32);
  x.host.remove(x.host.phones()[0].id); const y = x.add(new Phone(await pair(x.host.invite().code, "Three")).start()); await until(() => live(y), "third live"); const had = sent.length;
  await y.ask("alerts", { token, salt, quiet: [news.key, 5, "x".repeat(400)] }); x.host.alert(news); await new Promise((r) => setTimeout(r, 60)); assert.equal(sent.length, had); // hidden for this chat
  x.host.alert({ ...news, key: "agent:main:other" }); for (const what of ["approval", "question", "failed"]) x.host.alert({ ...news, what }); await until(() => sent.length === had + 4, "the ones that matter still come");
  await y.ask("alerts", { token, salt, quiet: [] }); x.host.alert(news); await until(() => sent.length === had + 5, "shown again");
  const n = sent.length; x.host.remove(x.host.phones()[0].id); x.host.remove(x.host.phones()[0]?.id); x.host.alert(news); await new Promise((r) => setTimeout(r, 60)); assert.equal(sent.length, n);
});
