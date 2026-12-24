// The mailbox's own rules: who gets in, what happens to floods and dead connections, and what it keeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import WebSocketClient from "ws";
import { newIdentity, prove, randomId, ticketId } from "@native/shared";
import { startRelay } from "./local.mjs";

const loadNetwork = async () => { const src = (await import("node:fs")).readFileSync(new URL("./mailbox.js", import.meta.url), "utf8"); return import("data:text/javascript," + encodeURIComponent(/export function network[\s\S]*?\n}\n/.exec(src)[0])); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 5000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error("timed out: " + what); await pause(15); } };
/** A bare connection, so we can misbehave in ways the app never would. ping: behave like a living device. */
function plug(relay, room, { ping = true, compress = false } = {}) {
  const ws = new WebSocketClient(`ws://127.0.0.1:${relay.port}/r/${room}`, { perMessageDeflate: compress }), got = [];
  const c = { ws, got, get out() { return ws.readyState >= 2; }, code: null, status: null, say: (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m)), has: (t) => got.find((m) => m.t === t),
    async auth(id, role, extra = {}) { await until(() => c.has("hello"), "hello"); c.say({ t: "auth", role, room, key: id.signPub, sig: prove(id, c.has("hello").nonce, room, role), ...extra }); return c; } };
  ws.on("message", (d) => got.push(JSON.parse(d))); ws.on("close", (code) => { c.code = code; clearInterval(c.beat); }); ws.on("error", () => {}); ws.on("unexpected-response", (_, r) => { c.status = r.statusCode; ws.terminate(); });
  if (ping) c.beat = setInterval(() => ws.readyState === 1 && c.say('{"t":"ping"}'), 2000);
  return c;
}
async function room(t, o) {
  const relay = await startRelay(o), all = [], me = newIdentity();
  t.after(async () => { for (const c of all) { clearInterval(c.beat); c.ws.terminate(); } await relay.stop(); });
  const open = (id = me.signPub, x) => { const c = plug(relay, id, x); all.push(c); return c; };
  return { relay, me, open, host: async (x) => { const h = await open(me.signPub, x).auth(me, "host"); await until(() => h.has("ready"), "host in"); return h; },
    async phone(h, id = newIdentity(), x) { h.say({ t: "phones", list: [...(h.list ??= []), id.signPub] }); h.list.push(id.signPub); await pause(60); const p = await open(me.signPub, x).auth(id, "phone"); await until(() => p.has("ready"), "phone in"); return Object.assign(p, { id }); } };
}

test("only computers on the list can use it, and an empty list means nobody", async (t) => {
  const mine = newIdentity(), other = newIdentity();
  const x = await room(t, { allowed: `${mine.signPub}, ${newIdentity().signPub}` });
  const ok = await x.open(mine.signPub).auth(mine, "host"); await until(() => ok.has("ready"), "allowed");
  const no = x.open(other.signPub); await until(() => no.status, "refused"); assert.equal(no.status, 403);
  const y = await room(t, { allowed: "" }); const no2 = y.open(mine.signPub); await until(() => no2.status, "refused"); assert.equal(no2.status, 403);
  for (const path of ["/", "/r/short", `/r/${mine.signPub}/x`]) assert.equal((await fetch(`http://127.0.0.1:${x.relay.port}${path}`)).status, 404);
});
test("nobody can pretend to be the computer or a paired phone", async (t) => {
  const x = await room(t), h = await x.host(), p = await x.phone(h), thief = newIdentity();
  const tries = [["host", thief, {}], ["host", thief, { key: x.me.signPub }], ["phone", thief, { key: p.id.signPub }], ["admin", thief, {}]];
  for (const [role, id, extra] of tries) { const c = await x.open().auth(id, role, extra); await until(() => c.code, role); assert.equal(c.code, 4001); }
  const c = await x.open().auth(thief, "phone"); await until(() => c.code, "stranger"); assert.equal(c.code, 4003);
  // A sign-in recorded earlier is worthless on a new connection.
  const old = prove(x.me, p.has("hello").nonce, x.me.signPub, "host"), r = x.open(); await until(() => r.has("hello"), "hello");
  r.say({ t: "auth", role: "host", room: x.me.signPub, key: x.me.signPub, sig: old }); await until(() => r.code, "replay"); assert.equal(r.code, 4001);
  assert.equal(h.code, null); assert.equal(p.code, null);
});
test("messages go only to the right device, and can't be sent under another name", async (t) => {
  const x = await room(t), h = await x.host(), a = await x.phone(h), b = await x.phone(h);
  a.say({ t: "msg", id: randomId(), data: "from-a", from: b.id.signPub, to: b.id.signPub }); await until(() => h.has("msg"), "arrived");
  assert.equal(h.has("msg").from, a.id.signPub);
  h.say({ t: "msg", id: randomId(), to: a.id.signPub, data: "for-a" }); await until(() => a.has("msg"), "reply"); await pause(100);
  assert.equal(b.has("msg"), undefined);
});
test("a new, empty mailbox asks a phone to try again instead of saying it was removed", async (t) => {
  const x = await room(t), id = newIdentity(), early = await x.open().auth(id, "phone"); await until(() => early.code, "asked to retry"); assert.equal(early.code, 4006);
  const h = await x.host(); await x.phone(h, id);
});
test("a phone can't change who is allowed or make pairing codes", async (t) => {
  const x = await room(t), h = await x.host(), p = await x.phone(h), pal = newIdentity();
  p.say({ t: "phones", list: [p.id.signPub, pal.signPub] }); await until(() => p.code, "thrown out"); assert.equal(p.code, 4004);
  const c = await x.open().auth(pal, "phone"); await until(() => c.code, "refused"); assert.equal(c.code, 4003);
});
test("floods, junk and huge messages end only that connection", async (t) => {
  const x = await room(t), h = await x.host(), good = await x.phone(h);
  const bad = async (what, code, setup) => { const p = await x.phone(h); setup(p); await until(() => p.code, what); assert.equal(p.code, code, what); };
  await bad("flood", 4008, (p) => { for (let i = 0; i < 400; i++) p.say({ t: "msg", id: randomId(), data: "x" }); });
  await bad("junk", 4004, (p) => p.say("not json")); await bad("null", 4004, (p) => p.say("null")); await bad("binary", 1009, (p) => p.ws.send(Buffer.from([1, 2])));
  await bad("huge", 1009, (p) => p.say({ t: "msg", id: randomId(), data: "x".repeat(600_000) }));
  good.say({ t: "msg", id: "still-here", data: "y" }); await until(() => h.got.some((m) => m.id === "still-here"), "others unharmed"); assert.equal(h.code, null);
});
test("many strangers waiting at the door don't keep the owner out", async (t) => {
  const x = await room(t), crowd = Array.from({ length: 60 }, () => x.open(undefined, { ping: false })); await until(() => crowd.every((c) => c.has("hello")), "crowd", 10_000);
  const h = await x.host(); assert.ok(h.has("ready")); await until(() => crowd.filter((c) => !c.out).length <= 20, "crowd thinned");
});
test("a pairing code outlives a short break in the computer's connection", async (t) => {
  const x = await room(t), h = await x.host(), secret = randomId(32); h.say({ t: "ticket", id: ticketId(secret), until: Date.now() + 60_000 }); await until(() => h.has("ticket-ok"), "ticket"); h.ws.close(); await pause(100);
  const p = await x.open().auth(newIdentity(), "phone", { ticket: ticketId(secret) }); await until(() => p.has("ready"), "let in"); assert.equal(p.has("ready").host, false);
});
test("a device that dies without a goodbye is noticed", { timeout: 60_000 }, async (t) => {
  const x = await room(t), h = await x.host({ ping: false }), p = await x.phone(h);
  const stranger = x.open(undefined, { ping: false });
  await until(() => p.got.some((m) => m.t === "host" && m.online === false), "computer gone", 40_000); await until(() => h.code !== null, "computer told"); assert.equal(h.code, 4005);
  assert.ok(p.got.findLast((m) => m.t === "host").hostSeenAt > Date.now() - 60_000);
  assert.ok(stranger.out); assert.equal(p.code, null); assert.ok(p.has("pong"));
});
test("allowed phones survive a restart, and messages are never stored", async (t) => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path"), dir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-"));
  const first = await room(t, { dir }), h = await first.host(), p = await first.phone(h);
  p.say({ t: "msg", id: randomId(), data: "LOCKED-TEXT", keep: true }); await until(() => h.has("msg"), "arrived");
  await first.relay.stop(); assert.ok(first.relay.stored().includes(p.id.signPub)); assert.ok(!first.relay.stored().includes("LOCKED-TEXT"));
  const second = await startRelay({ dir }), back = await plug(second, first.me.signPub).auth(p.id, "phone"); await until(() => back.has("ready"), "remembered");
  clearInterval(back.beat); back.ws.terminate(); await second.stop(); fs.rmSync(dir, { recursive: true });
});
test("with everyone let in, a blocked computer still isn't", async (t) => {
  const bad = newIdentity(), x = await room(t, { allowed: "*", blocked: `${newIdentity().signPub},${bad.signPub}` });
  const no = x.open(bad.signPub); await until(() => no.status, "refused"); assert.equal(no.status, 403); assert.ok((await x.host()).has("ready"));
});
test("too many new connections from one address are turned away", async (t) => {
  const x = await room(t, { limits: { PER_ADDRESS: 5 } }), all = Array.from({ length: 12 }, () => x.open(newIdentity().signPub)); await until(() => all.every((c) => c.status || c.has("hello")), "answers");
  assert.equal(all.filter((c) => c.has("hello")).length, 5); assert.ok(all.filter((c) => c.status).every((c) => c.status === 429));
});
test("one home's IPv6 addresses count as one", async (t) => {
  const { network } = await loadNetwork();
  assert.equal(network("2001:db8:1:2:3:4:5:6"), network("2001:DB8:0001:2::9")); assert.notEqual(network("2001:db8:1:2::1"), network("2001:db8:1:3::1"));
  assert.equal(network("2001:db8::1"), "2001:db8:0:0"); assert.equal(network("::1"), "0:0:0:0"); assert.equal(network("203.0.113.7"), "203.0.113.7"); assert.equal(network(null), "unknown");
});
test("a computer and its phones together can't send without end", async (t) => {
  const x = await room(t, { script: (s) => s.replace(/ROOM_BURST = 2e4/, "ROOM_BURST = 90") }), h = await x.host(), a = await x.phone(h), b = await x.phone(h);
  for (const p of [a, b]) for (let i = 0; i < 60; i++) p.say({ t: "msg", id: randomId(), data: "x" });
  await until(() => a.code === 4008 || b.code === 4008, "stopped"); assert.ok(h.got.filter((m) => m.t === "msg").length <= 95);
});
test("strangers leave nothing behind, and a computer unused for long is forgotten until it's back", { timeout: 60_000 }, async (t) => {
  const x = await room(t, { script: (s) => s.replace(/UNUSED_MS = [^;,]+/, "UNUSED_MS = 1500").replace(/CHECK_MS = 1e4/, "CHECK_MS = 1000") }), stranger = await x.open().auth(newIdentity(), "phone");
  await until(() => stranger.code, "turned away"); assert.equal(stranger.code, 4006); assert.ok(!x.relay.stored().includes("CREATE TABLE phones"));
  const h = await x.host(), p = await x.phone(h), id = p.id; const again = async () => { const c = await x.open().auth(id, "phone"); await until(() => c.code || c.has("ready"), "answer"); return c; };
  p.ws.close(); await pause(3500); const still = await again(); assert.ok(still.has("ready")); still.ws.close(); // the computer is here, so it isn't unused
  h.ws.close(); await pause(5000); assert.equal((await again()).code, 4006); // "try again", not "removed"
  const back = await x.host(); back.say({ t: "phones", list: [id.signPub] }); await pause(100); assert.ok((await again()).has("ready"));
});
