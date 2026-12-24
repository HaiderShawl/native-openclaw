// Things that once went wrong: cut commands, chats too big to carry, repeated pairings, lost updates, half-saved files.
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { test } from "node:test";
import { setTimeout as rest } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { MAX_DATA } from "@native/shared/link";
import { newIdentity, seal } from "@native/shared";
import { connection, pair, Phone, withChange } from "@native/shared/phone";
import { Outbox } from "@native/shared/outbox";
import { createPace, createQueue } from "@native/shared/pace";
import { startRelay } from "../relay/local.mjs";
import { createFetcher, PART } from "./attached.mjs";
import { createEngine } from "./engine.mjs";
import { loadDevice, saveDevice } from "./gateway.mjs";
import { bytes, fromHistory } from "./history.mjs";
import { createHost, fitNeeds } from "./host.mjs";
import { fromApproval, toCall } from "./needs.mjs";
import { fitTasks, fromTask, toTask } from "./tasks.mjs";

const until = async (fn, what, ms = 6000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error("timed out: " + what); await rest(15); } };
const folder = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "nf-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const live = (p) => connection(p.state, Date.now()).kind === "live";
async function setup(t, { actions = {}, view = () => ({}) } = {}) {
  const relay = await startRelay({ port: 0 }), url = `ws://127.0.0.1:${relay.port}`, phones = [];
  const host = createHost({ relay: url, file: path.join(folder(t), "host.json"), actions, getView: () => ({ v: 3, link: { kind: "live", label: "Connected", lastHeardAt: Date.now() }, jobs: [], needs: [], recent: [], now: Date.now(), ...view() }) });
  t.after(async () => { phones.forEach((p) => p.stop()); host.stop(); await relay.stop(); }); await until(() => host.relayUp, "host up");
  return { host, relay, url, async add(name = "p", device) { const p = new Phone(await pair(host.invite().code, name, 5000, device)).start(); phones.push(p); await until(() => live(p), "live"); return p; } };
}

test("an approval that isn't shown whole can be declined, but not approved", () => {
  const exec = (request) => fromApproval("exec", { id: "e", request, createdAtMs: 1, expiresAtMs: 9 }), plugin = (request) => fromApproval("plugin", { id: "e", request, createdAtMs: 1, expiresAtMs: 9 });
  for (const n of [exec({ command: "x".repeat(8000) + "; rm -rf ~" }), exec({ command: "ls", warningText: "w".repeat(2001) }), exec({}), plugin({ title: "Pay", description: "d".repeat(2001) }), plugin({ title: "t".repeat(201) })]) {
    assert.equal(n.cut, true); assert.throws(() => toCall(n, { decision: "allow-once" }), /approve it in OpenClaw/); assert.equal(toCall(n, { decision: "deny" })[1].decision, "deny");
  }
  for (const n of [exec({ command: "x".repeat(8000) }), plugin({ title: "Pay" })]) { assert.ok(!("cut" in n)); assert.equal(toCall(n, { decision: "allow-once" })[1].decision, "allow-once"); }
  const many = fitNeeds({ needs: Array.from({ length: 30 }, (_, i) => ({ id: `${i}`, type: "approval", command: "漢".repeat(8000) })) }); assert.ok(bytes(many.needs) < 160_000); assert.equal(many.needs[0].cut, undefined); assert.equal(many.needs.at(-1).cut, true);
});

const say = (text, i) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: i, __openclaw: { id: `m${i}` } });
test("long chats in any alphabet fit in one message, and every older message can be reached", () => {
  const a = newIdentity(), res = { messages: Array.from({ length: 60 }, (_, i) => say("漢字🙂".repeat(4000), i + 1)) };
  let page = fromHistory(res, { busy: false }), all = page.messages; assert.ok(seal({ result: page }, a.boxPub, a.boxKey).length < MAX_DATA); assert.equal(page.older, true); assert.equal(page.messages.at(-1).id, "m60");
  while (page.older) { page = fromHistory(res, { busy: false, before: all[0].id }); assert.ok(page.messages.length); assert.ok(seal({ result: page }, a.boxPub, a.boxKey).length < MAX_DATA); all = [...page.messages, ...all]; }
  assert.deepEqual(all.map((m) => m.id), res.messages.map((m) => m.__openclaw.id)); assert.deepEqual(fromHistory(res, { before: "nope" }), { messages: [], doing: null, older: false });
});
test("an answer with very many steps still fits", () => {
  const h = fromHistory({ messages: [{ role: "user", content: "Go", timestamp: 1 }, ...Array.from({ length: 900 }, (_, i) => ({ ...say(`${i} ${"漢".repeat(500)}`, i + 2), openclawStreamFallback: {} })), say("Done", 9999)] }, { busy: false });
  assert.equal(h.messages.at(-1).work.steps.length, 151); assert.ok(bytes(h) < 390_000);
});
test("an answer too big for the mailbox is refused, and nobody is cut off", async (t) => {
  const x = await setup(t, { actions: { big: async () => "漢".repeat(200_000), ok: async () => 1 } }), p = await x.add();
  await assert.rejects(p.ask("big"), /too big/); assert.equal(await p.ask("ok"), 1); assert.ok(live(p)); assert.ok(x.host.relayUp);
  await assert.rejects(p.ask("ok", { text: "漢".repeat(200_000) }), (e) => e.notSent === true); assert.equal(await p.ask("ok"), 1);
});

test("pairing again replaces the same phone, and disconnecting removes it", async (t) => {
  const x = await setup(t), id = "ab".repeat(16); await x.add("one", id); const p = await x.add("one", id); assert.equal(x.host.phones().length, 1);
  await x.add("other"); assert.equal(x.host.phones().length, 2); assert.equal(await p.ask("leave"), true); await until(() => x.host.phones().length === 1, "left"); assert.equal(x.host.phones()[0].name, "other");
});
test("the 21st phone works: the one that's been away longest makes room", async (t) => {
  const x = await setup(t); let first; for (let i = 0; i < 20; i++) { const p = await x.add(`p${i}`); if (!i) first = p; else if (i < 19) p.stop(); }
  await until(() => x.host.phones().filter((p) => p.online).length === 2, "most are away"); const p = await x.add("p20"); await rest(100);
  assert.ok(live(p)); assert.ok(!p.state.removed); assert.ok(live(first)); const names = x.host.phones().map((q) => q.name); assert.equal(names.length, 20); assert.ok(!names.includes("p1")); assert.ok(names.includes("p0") && names.includes("p20"));
});
test("one phone gets one alert, even when it was paired twice", async (t) => {
  const sent = [], real = globalThis.fetch; t.after(() => { globalThis.fetch = real; }); globalThis.fetch = async (_, o) => { sent.push(JSON.parse(o.body)); return new Response('{"data":{"status":"error","details":{"error":"X"}}}'); };
  const x = await setup(t), token = "ExpoPushToken[abcdefghijklmnop]"; for (const c of "ab") await (await x.add()).ask("alerts", { token, salt: c.repeat(32) });
  x.host.alert({ what: "reply", key: "k", agent: "A" }); await rest(100); assert.equal(sent.filter((m) => m.title !== "A new phone was connected").length, 1); assert.deepEqual(x.host.phones().map((p) => p.alerts), [false, true]);
});

test("only what changed is sent, and a lost update is noticed", async (t) => {
  let jobs = Array.from({ length: 900 }, (_, i) => ({ key: `k${i}`, title: `Chat ${i}`, preview: "漢".repeat(150) })), needs = []; const x = await setup(t, { view: () => ({ jobs, needs }) });
  const p = await x.add(); await until(() => p.state.view.jobs.length === 900, "all chats, in parts"); let got = 0; const real = WebSocket.prototype.send; WebSocket.prototype.send = function (d) { if (String(d).includes('"to"')) got += d.length; return real.call(this, d); }; t.after(() => { WebSocket.prototype.send = real; });
  jobs = jobs.map((j) => (j.key === "k5" ? { ...j, title: "New name" } : j)).filter((j) => j.key !== "k6"); needs = [{ id: "n", expiresAt: 5 }]; x.host.changed();
  await until(() => p.state.view.jobs.find((j) => j.key === "k5").title === "New name", "change"); assert.equal(p.state.view.jobs.length, 899); assert.equal(p.state.view.needs.length, 1); assert.ok(got < 3000, `${got}`);
  got = 0; const heard = p.state.heardAt; await until(() => p.state.heardAt > heard, "still there"); assert.ok(got < 600, `${got}`); assert.ok(live(p));
  WebSocket.prototype.send = function (d) { return String(d).includes('"to"') ? undefined : real.call(this, d); }; jobs = jobs.map((j) => (j.key === "k7" ? { ...j, title: "Missed" } : j)); x.host.changed(); await rest(500); WebSocket.prototype.send = real;
  jobs = jobs.map((j) => (j.key === "k8" ? { ...j, title: "Seen" } : j)); x.host.changed(); await until(() => p.state.view.jobs.find((j) => j.key === "k7").title === "Missed" && p.state.view.jobs.length === 899, "caught up");
});
test("a change never touches the view it's added to", () => { const v = { jobs: [{ key: "a", n: 1 }, { key: "b" }], link: { kind: "live", lastHeardAt: 1 }, needs: [], now: 1 }, w = withChange(v, { now: 2, heard: 5, jobs: [{ key: "a", n: 2 }], gone: ["b"] }); assert.deepEqual(w, { jobs: [{ key: "a", n: 2 }], link: { kind: "live", lastHeardAt: 5 }, needs: [], now: 2 }); assert.equal(v.jobs.length, 2); });

test("coming back to the app: old requests end at once, and new ones never break the new connection", async (t) => {
  const x = await setup(t, { actions: { slow: async () => { await rest(400); return 1; }, ok: async () => 2 } }), p = await x.add(), W = globalThis.WebSocket, real = Date.now; t.after(() => { globalThis.WebSocket = W; Date.now = real; });
  let opened = 0; globalThis.WebSocket = class extends W { constructor(u) { super(u); opened++; } send(d) { if (String(d).includes('"auth"')) return void setTimeout(() => super.send(d), 500); super.send(d); } };
  const old = p.ask("slow"); Date.now = () => real() + 7000; p.wake(); Date.now = real; await assert.rejects(old, /may or may not/); assert.equal(connection(p.state, Date.now()).label, "Connecting");
  await rest(100); await assert.rejects(p.ask("ok"), (e) => e.notSent === true); await until(() => live(p), "back"); assert.equal(await p.ask("ok"), 2); assert.equal(opened, 1);
});

test("a key file is swapped in whole, and a broken one is set aside", (t) => {
  const d = folder(t), a = loadDevice(d); saveDevice({ ...a, token: "x" }, d); assert.equal(loadDevice(d).token, "x"); assert.deepEqual(fs.readdirSync(d), ["device.json"]); assert.equal(fs.statSync(path.join(d, "device.json")).mode & 0o77, 0);
  for (const bad of ['{"id":"ab', "", "{}", '{"id":"a","publicKey":"b","privateKey":"c"}']) { fs.writeFileSync(path.join(d, "device.json"), bad); const b = loadDevice(d); assert.notEqual(b.id, a.id); assert.equal(loadDevice(d).id, b.id); assert.equal(fs.readFileSync(path.join(d, "device.json.damaged"), "utf8"), bad); }
});

test("many pictures at once are each fetched once, and a stuck one doesn't block the rest", async () => {
  let full = 0; const f = createFetcher({ url: "ws://x", request: async () => { full++; await rest(10); return { data: Buffer.alloc(PART * 5).toString("base64") }; } });
  await Promise.all(Array.from({ length: 12 }, async (_, i) => { const { parts } = await f.part("k", `p${i}`, 0); await Promise.all(Array.from({ length: parts - 1 }, async (_, n) => { await rest(Math.random() * 60); return f.part("k", `p${i}`, n + 1); })); })); assert.equal(full, 12); f.clear();
  const g = createFetcher({ url: "ws://x", waitMs: 200, request: async () => ({ data: Buffer.alloc(PART * 2).toString("base64") }) }); for (let i = 0; i < 4; i++) await g.part("k", `h${i}`, 0); await assert.rejects(g.part("k", "h9", 0), /Too many files/); await g.part("k", "h0", 1); await g.part("k", "h9", 0); g.clear();
});
test("requests are spaced out, a few files at a time, and a tapped one goes first", async () => {
  const pace = createPace(20), t0 = Date.now(); await Promise.all(Array.from({ length: 6 }, pace)); assert.ok(Date.now() - t0 >= 95);
  const q = createQueue(2), order = []; let now = 0, most = 0; const run = (n) => async () => { order.push(n); most = Math.max(most, ++now); await rest(10); now--; if (n === "b") throw new Error("no"); return n; };
  const all = ["a", "b", "c", "d"].map((n) => q.add(run(n), { id: n })); const tapped = q.add(run("e"), { id: "e", first: true }); q.hurry("d"); await assert.rejects(all[1]); assert.equal(await tapped, "e"); await Promise.all([all[0], all[2], all[3]]); assert.equal(most, 2); assert.deepEqual(order, ["a", "b", "d", "e", "c"]);
});

const task = (payload, more = {}) => ({ id: "j", name: "T", enabled: true, schedule: { kind: "every", everyMs: 3600_000 }, payload, ...more });
test("a task that runs a script keeps it, whatever is typed", () => {
  for (const p of [{ kind: "script", script: "return 1" }, { kind: "command", argv: ["ls"] }]) { const j = task(p); assert.equal(fromTask(j).fixed, true); assert.equal(fromTask(j).text, null); assert.throws(() => toTask({ id: "j", do: "edit", text: "Hi" }, j), /can't be changed here/); assert.deepEqual(toTask({ id: "j", do: "edit", name: "New" }, j)[1].patch, { name: "New" }); }
  const long = task({ kind: "agentTurn", message: "x".repeat(8001) }); assert.equal(fromTask(long).cut, true); assert.throws(() => toTask({ id: "j", do: "edit", text: "Hi" }, long), /too long/);
});
test("a long list of tasks fits in one message", () => { const l = fitTasks(Array.from({ length: 200 }, () => fromTask(task({ kind: "agentTurn", message: "漢".repeat(8000) })))); assert.ok(bytes(l) < 390_000); assert.equal(l[0].cut, true); assert.ok(!fitTasks([fromTask(task({ kind: "agentTurn", message: "Hi" }))])[0].cut); });

test("what belongs to a sent message is kept the moment it goes, also for ones sent before", async () => {
  const kept = [], o = new Outbox({ saved: [{ id: "old", key: "a", state: "sent", at: 0, files: [1] }], save() {}, send: async () => ({ state: "sent" }), onSent: (i) => kept.push(i.id), now: () => 25 * 3600_000 }); assert.deepEqual(kept, ["old"]); assert.equal(o.items.length, 0);
  const id = o.add({ key: "a", text: "", files: [{ id: "f" }] }); await o.pump(); assert.deepEqual(kept, ["old", id]);
});

/** OpenClaw with more chats than fit on one page. */
async function claw(t, { chats = [], messages = [], refuse = {} } = {}) {
  const s = new WebSocketServer({ port: 0, host: "127.0.0.1" }), asked = []; await new Promise((r) => s.on("listening", r)); t.after(() => { for (const c of s.clients) c.terminate(); s.close(); });
  s.on("connection", (ws) => { ws.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "n", ts: 1 } })); ws.on("message", (raw) => { const m = JSON.parse(raw), p = m.params, ok = (payload) => ws.send(JSON.stringify({ type: "res", id: m.id, ok: true, payload })); asked.push([m.method, p]);
    if (refuse[m.method] === p?.key && p?.key) return ws.send(JSON.stringify({ type: "res", id: m.id, ok: false, error: { code: "UNAVAILABLE", message: "busy" } }));
    if (m.method === "connect") return ok({ server: {}, auth: { deviceToken: "t", scopes: [] } }); if (/approval\.list$/.test(m.method)) return ok([]); if (m.method === "question.list") return ok({ questions: [] }); if (m.method === "agents.list") return ok({ agents: [] });
    if (/^sessions\.(subscribe|list)$/.test(m.method)) { const from = p.offset ?? 0, all = chats.filter((c) => !!c.archived === !!p.archived), end = from + p.limit; return ok({ ts: Date.now(), sessions: all.slice(from, end), hasMore: end < all.length, nextOffset: end < all.length ? end : null }); }
    ok({ messages }); }); });
  return { url: `ws://127.0.0.1:${s.address().port}`, asked, port: s.address().port };
}
const chat = (i, more) => ({ key: `agent:main:c${i}`, displayName: `Chat ${i}`, sessionId: `s${i}`, hasActiveRun: false, status: "done", lastActivityAt: 10_000 - i, ...more });
test("every chat is listed, not only the first 100, and archived ones too", async (t) => {
  const c = await claw(t, { chats: [...Array.from({ length: 230 }, (_, i) => chat(i)), ...Array.from({ length: 130 }, (_, i) => chat(1000 + i, { archived: true }))] }), relay = await startRelay({ port: 0 });
  const e = createEngine({ url: c.url, dir: folder(t), setupToken: async () => "once", relay: `ws://127.0.0.1:${relay.port}` }); let p; t.after(async () => { p?.stop(); e.stop(); await relay.stop(); }); e.connect();
  await until(() => e.current().jobs.length === 230 && e.host.relayUp, "all chats"); p = new Phone(await pair(e.host.invite().code, "p")).start(); await until(() => p.state.view?.jobs.length === 230 && live(p), "on the phone");
  assert.equal((await p.ask("archived")).length, 130); const a = await p.ask("archived", { from: 0 }); assert.equal(a.list.length, 130); assert.equal(a.next, null); assert.equal((await p.ask("archived", { from: 100 })).list.length, 30);
  const n = c.asked.length; await rest(5400); assert.equal(c.asked.slice(n).filter(([m, q]) => m === "sessions.list" && q.offset).length, 0); assert.equal(e.current().jobs.length, 230); // the later pages aren't read every time, and stay
});
test("a search result far back says so, and the pages lead to it", async (t) => {
  const c = await claw(t, { chats: [chat(1)], messages: Array.from({ length: 40 }, (_, i) => say("x".repeat(15_000), i + 1)) }), relay = await startRelay({ port: 0 }), e = createEngine({ url: c.url, dir: folder(t), setupToken: async () => "once", relay: `ws://127.0.0.1:${relay.port}` }); let p; t.after(async () => { p?.stop(); e.stop(); await relay.stop(); }); e.connect();
  await until(() => e.current().link.kind === "live" && e.host.relayUp, "up"); p = new Phone(await pair(e.host.invite().code, "p")).start(); await until(() => live(p), "live"); const key = "agent:main:c1", ask = (o) => p.ask("history", { key, count: 40, ...o });
  let h = await ask({ around: "m3" }), all = h.messages; assert.equal(h.hit, false); assert.equal(h.there, true); while (!all.some((m) => m.id === "m3")) { h = await ask({ before: all[0].id }); assert.ok(h.messages.length); all = [...h.messages, ...all]; }
  assert.equal((await ask({ around: "m39" })).hit, true); assert.equal((await ask({ around: "gone" })).there, false);
});
test("a first setup that fails is tried again", async (t) => {
  const c = await claw(t, { chats: [chat(1)] }); let n = 0; const e = createEngine({ url: c.url, dir: folder(t), setupToken: async () => { if (n++ < 1) throw new Error("not ready"); return "once"; } }); t.after(() => e.stop());
  await e.connect(); assert.equal(e.current().link.kind, "down"); await until(() => e.current().link.kind === "live", "second try"); assert.equal(n, 2);
});
test("a deleted chat leaves the lists; one OpenClaw won't delete is said to be in Archived", async (t) => {
  const c = await claw(t, { chats: [chat(1), chat(2)], refuse: { "sessions.delete": "agent:main:c2" } }), relay = await startRelay({ port: 0 }), e = createEngine({ url: c.url, dir: folder(t), setupToken: async () => "once", relay: `ws://127.0.0.1:${relay.port}` }); let p; t.after(async () => { p?.stop(); e.stop(); await relay.stop(); }); e.connect();
  await until(() => e.current().jobs.length === 2 && e.host.relayUp, "up"); p = new Phone(await pair(e.host.invite().code, "p")).start(); await until(() => live(p), "live"); const changes = () => c.asked.filter(([m]) => /^sessions\.(patch|delete)$/.test(m)).map(([m]) => m);
  assert.equal(await p.ask("manage", { key: "agent:main:c1", delete: true }), true); assert.deepEqual(changes(), ["sessions.patch", "sessions.delete"]); assert.deepEqual(e.current().jobs.map((j) => j.key), ["agent:main:c2"]);
  await assert.rejects(p.ask("manage", { key: "agent:main:c2", delete: true }), /in Archived now, but wasn't deleted/); assert.equal(e.current().jobs.length, 0);
});
test("a computer that keeps failing to connect tries less often, a phone doesn't", async (t) => {
  const real = globalThis.WebSocket; let tries; t.after(() => { globalThis.WebSocket = real; }); t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  globalThis.WebSocket = class { readyState = 0; constructor() { tries++; queueMicrotask(() => this.onclose?.({ code: 1006 })); } close() {} send() {} };
  const { RelayLink } = await import("@native/shared/link");
  for (const [role, least, most] of [["host", 60, 110], ["phone", 440, 580]]) {
    tries = 0; const l = new RelayLink({ url: "ws://x", identity: newIdentity(), room: "r", role }).start();
    for (let s = 0; s < 3600; s++) { await Promise.resolve(); await Promise.resolve(); t.mock.timers.tick(1000); } l.stop();
    assert.ok(tries >= least && tries <= most, `${role}: ${tries}`);
  }
});
