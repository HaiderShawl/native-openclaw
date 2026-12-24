// Protections from the security review: replayed requests, hidden parts of an approval, strange phones, and links.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { WebSocketServer } from "ws";
import { createHost } from "./host.mjs";
import { newPhonePush } from "./alerts.mjs";
import { fromApproval, toCall } from "./needs.mjs";
import { Phone, connection, pair } from "@native/shared/phone";
import { linkAsk } from "@native/shared/links";

const until = async (fn, what, ms = 5000) => { const end = Date.now() + ms; while (!(await fn())) { if (Date.now() > end) throw new Error("timed out: " + what); await new Promise((r) => setTimeout(r, 15)); } };
const live = (p) => connection(p.state, Date.now()).kind === "live", soon = (ms = 150) => new Promise((r) => setTimeout(r, ms));

/** A mailbox that can't be trusted: it passes messages on, keeps what phones sent, and can hand it over again. */
async function badMailbox(t) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" }); await new Promise((r) => wss.on("listening", r));
  const phones = new Map(), kept = []; let host = null;
  wss.on("connection", (ws) => {
    ws.send(JSON.stringify({ t: "hello", nonce: "x".repeat(32) })); let me = null;
    ws.on("message", (raw) => {
      const m = JSON.parse(raw); if (m.t === "ping") return ws.send('{"t":"pong"}');
      if (m.t === "auth") {
        if (m.role === "host") { host = ws; me = "host"; ws.send('{"t":"ready","phones":[]}'); for (const p of phones.values()) p.send('{"t":"host","online":true}'); }
        else { me = m.key; phones.set(me, ws); ws.send(JSON.stringify({ t: "ready", host: !!host })); }
      } else if (m.t === "msg" && me === "host") phones.get(m.to)?.send(JSON.stringify({ t: "msg", id: m.id, from: "host", data: m.data }));
      else if (m.t === "msg") { const d = JSON.stringify({ t: "msg", id: m.id, from: me, data: m.data }); kept.push(d); host?.send(d); }
    });
  });
  t.after(() => { for (const c of wss.clients) c.terminate(); wss.close(); });
  return { url: `ws://127.0.0.1:${wss.address().port}`, kept, replay: async (l) => { for (const d of l) { host.send(d); await soon(20); } await soon(); }, up: () => !!host, down: () => { host = null; } };
}
async function setup(t, actions = {}) {
  const box = await badMailbox(t), dir = fs.mkdtempSync(path.join(os.tmpdir(), "ns-")), file = path.join(dir, "host.json"), logs = []; let host;
  const start = async () => { host = createHost({ relay: box.url, file, actions, log: (...a) => logs.push(a.join(" ")), getView: () => ({ v: 4, link: { kind: "live", label: "Connected" }, jobs: [], needs: [], recent: [], now: Date.now() }) }); await until(() => host.relayUp, "host up"); };
  await start(); t.after(() => { host.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const phone = async (name) => { const saved = await pair(host.invite().code, name), p = new Phone(saved).start(); t.after(() => p.stop()); await until(() => live(p), "live"); return Object.assign(p, { id: saved.identity.signPub }); };
  return { box, logs, phone, get host() { return host; }, restart: async () => { host.stop(); box.down(); await start(); } };
}

test("requests recorded on the way do nothing when sent again, even after a restart", async (t) => {
  const ran = [], x = await setup(t, { task: (v) => { ran.push(v.do); return true; } }), p = await x.phone("Mine");
  x.box.kept.length = 0; await x.restart(); await until(() => x.box.kept.length && live(p), "back");
  await p.ask("task", { do: "run" }); assert.equal(ran.length, 1);
  const tape = [...x.box.kept]; assert.ok(tape.length >= 2); // the greeting and the request
  await x.box.replay(tape); assert.equal(ran.length, 1);
  p.stop(); await x.restart(); await x.box.replay(tape);
  assert.equal(ran.length, 1); assert.ok(x.logs.some((l) => /without this visit's proof/.test(l)));
});
test("a real phone still works after the computer restarts, and right as it connects", async (t) => {
  const x = await setup(t, { echo: (v) => v.text }), p = await x.phone("Mine");
  await x.restart(); await until(() => live(p), "back"); assert.equal(await p.ask("echo", { text: "again" }), "again");
  const q = new Phone(p.p).start(); t.after(() => q.stop()); p.stop();
  await until(() => q.state.relayUp, "signed in"); assert.equal(await q.ask("echo", { text: "early" }), "early"); // asked before the first update came
});
test("a request that never left says so, so the message is kept", async (t) => {
  const x = await setup(t), p = await x.phone("Mine"), q = new Phone(p.p); p.stop(); x.host.stop();
  q.start(); t.after(() => q.stop()); await until(() => q.state.relayUp, "signed in");
  await assert.rejects(q.ask("echo", {}, 200), (e) => e.notSent === true && /nothing was sent/.test(e.message));
});
test("an app from before this protection is told to update, and nothing runs", async (t) => {
  const ran = [], x = await setup(t, { task: () => { ran.push(1); return true; } }), p = await x.phone("Old");
  const read = JSON.parse; p.stop(); const old = new Phone(p.p);
  JSON.parse = (s) => { const v = read(s); if (v?.type === "state") delete v.h; return v; }; t.after(() => { JSON.parse = read; });
  old.start(); t.after(() => old.stop()); await until(() => live(old), "live");
  await assert.rejects(old.ask("task"), /out of date/); assert.equal(ran.length, 0);
});
test("every phone sees the others, and can remove one", async (t) => {
  const x = await setup(t), a = await x.phone("First"), b = await x.phone("Second");
  await until(() => a.state.view.phones.length === 2, "sees both"); assert.deepEqual(a.state.view.phones.map((p) => [p.id, p.name, p.online]), [[a.id, "First", true], [b.id, "Second", true]]);
  assert.ok(!/boxPub|push|token|device/.test(JSON.stringify(a.state.view.phones)));
  await assert.rejects(a.ask("remove-phone", { id: a.id }), /use Disconnect/); await assert.rejects(a.ask("remove-phone", { id: "x" }), /no longer connected/);
  assert.equal(await a.ask("remove-phone", { id: b.id }), true); assert.deepEqual(x.host.phones().map((p) => p.name), ["First"]);
  await until(() => a.state.view.phones.length === 1, "list shrinks"); await assert.rejects(b.ask("remove-phone", { id: a.id }, 300));
  assert.equal(x.host.phones().length, 1);
});
test("other phones are alerted when one is added, without saying whose", async (t) => {
  const sent = [], real = globalThis.fetch; globalThis.fetch = async (_, o) => { sent.push(JSON.parse(o.body)); return new Response('{"data":{"status":"error","details":{"error":"MessageTooBig"}}}'); }; t.after(() => { globalThis.fetch = real; });
  const x = await setup(t), a = await x.phone("First"), token = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]"; await a.ask("alerts", { token, salt: "a".repeat(32) });
  assert.equal(sent.length, 0); await x.phone("Stranger"); await until(() => sent.length, "alert"); await soon();
  assert.deepEqual(sent, [newPhonePush({ token })]); assert.ok(!JSON.stringify(sent).includes("Stranger"));
});

const exec = (request) => fromApproval("exec", { id: "e", request, createdAtMs: 1, expiresAtMs: 9 }), plugin = (request) => fromApproval("plugin", { id: "p", request, createdAtMs: 1, expiresAtMs: 9 });
test("an approval shows where a command runs, with what, and which settings changed", () => {
  const n = exec({ command: "npm test", cwd: "/srv/live-shop", resolvedPath: "/tmp/npm", envKeys: ["NODE_OPTIONS", "PATH"], host: "gateway" });
  assert.deepEqual(n.facts, [["Runs on", "gateway"], ["Folder", "/srv/live-shop"], ["Program", "/tmp/npm"], ["Changed settings", "NODE_OPTIONS, PATH (values not shown)"]]); assert.ok(!n.cut);
  assert.deepEqual(exec({ command: "ls", cwd: null, envKeys: [] }).facts, []);
  const far = exec({ command: "ls", cwd: "/a", host: "node", nodeId: "mini", systemRunPlan: { commandText: "rm -r /b", cwd: "/b" } });
  assert.equal(far.command, "rm -r /b"); assert.deepEqual(far.facts, [["Runs on", "node mini"], ["Folder", "/b"]]);
});
test("hidden and reordering characters are shown, and plain text is left alone", () => {
  assert.equal(exec({ command: "echo ok\u202E \u200Bx\u00A0y" }).command, "echo ok\\u{202E} \\u{200B}x\\u{A0}y"); assert.equal(exec({ command: "a\n\tb é 日 👋" }).command, "a\n\tb é 日 👋");
  assert.equal(plugin({ title: "Hi 👨‍👩‍👧", description: "a\u202Eb" }).title, "Hi 👨‍👩‍👧"); assert.equal(plugin({ title: "x", description: "a\u202Eb" }).detail, "a\\u{202E}b");
});
test("an add-on's approval shows its details, and long ones can't be approved unseen", () => {
  const n = plugin({ title: "Send email", description: "Send the report", detail: "To: everyone", toolName: "gmail_send", pluginId: "gmail", severity: "critical" });
  assert.equal(n.detail, "Send the report\n\nTo: everyone"); assert.deepEqual(n.facts, [["Action", "gmail_send"], ["Add-on", "gmail"], ["Risk", "High"]]);
  for (const c of [exec({ command: "ls", cwd: "/" + "a".repeat(1200) }), exec({ command: "ls", envKeys: Array(300).fill("LONG_NAME") }), plugin({ title: "x", detail: "y".repeat(2100) })]) { assert.equal(c.cut, true); assert.throws(() => toCall(c, { decision: "allow-once" })); assert.ok(toCall(c, { decision: "deny" })); }
});
test("a link says where it really goes before it opens", () => {
  assert.equal(linkAsk("https://example.com/a", "https://example.com/a"), null); assert.equal(linkAsk("https://example.com/", "example.com"), null);
  assert.equal(linkAsk("https://evil.example/x", "your bank").where, "evil.example"); assert.equal(linkAsk("https://evil.example", "https://bank.com").where, "evil.example");
  assert.equal(linkAsk("https://bank.com@evil.example/", "https://bank.com@evil.example/").where, "evil.example"); assert.equal(linkAsk("https://evil.example\\@bank.com", "bank").where, "evil.example");
  assert.equal(linkAsk("HTTPS://Evil.Example:8443/a?b#c", "x").where, "evil.example:8443"); assert.equal(linkAsk("mailto:a@b.com?bcc=c@d.com", "a@b.com").where, "a@b.com?bcc=c@d.com"); assert.equal(linkAsk("tel:123", "Call").where, "123");
  assert.ok(linkAsk("https://xn--80ak6aa92e.com", "xn--80ak6aa92e.com")); assert.ok(linkAsk("https://\u0430pple.com", "https://\u0430pple.com")); // letters from another alphabet that look the same
});
