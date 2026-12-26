// Runs the built add-on against a pretend OpenClaw and a real relay.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { WebSocketServer } from "ws";
import { fromB64 } from "@native/shared";
import { Phone, pair } from "@native/shared/phone";
import { startRelay } from "../relay/local.mjs";

const stray = []; // anything that would have reached OpenClaw itself
process.on("uncaughtException", (e) => stray.push(e)); process.on("unhandledRejection", (e) => stray.push(e));
globalThis.issued = [];
const stubs = {
  "openclaw/plugin-sdk/plugin-entry": "export const definePluginEntry = (e) => e;",
  "openclaw/plugin-sdk/device-bootstrap": "export const issueDeviceBootstrapToken = async (p) => { globalThis.issued.push(p); return { token: 'once' }; };",
};
registerHooks({
  resolve: (s, c, next) => stubs[s] ? { url: `stub:${s}`, shortCircuit: true } : next(s, c),
  load: (u, c, next) => u.startsWith("stub:") ? { format: "module", source: stubs[u.slice(5)], shortCircuit: true } : next(u, c),
});
const wait = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error("waited too long for: " + fn); await new Promise((r) => setTimeout(r, 40)); } };

let tool, toolOptions;
let cron = [{ id: "j1", name: "News", schedule: { kind: "every", everyMs: 3600_000 }, payload: { kind: "agentTurn", message: "Hi" }, enabled: true }];
let chat = []; const BIG = crypto.randomBytes(1_000_003), downloads = [];
let older = false; // an OpenClaw from before a message could say when it should be read
let web, relay, gateway, calls = [], connects = [], sockets = new Set(), service, methods = {}, dir, start;
const row = { key: "agent:main:main", sessionId: "s1", hasActiveRun: false, status: "done", lastActivityAt: Date.now() };
before(async () => {
  relay = await startRelay({ port: 0 });
  web = http.createServer((q, r) => { if (q.url === "/api/chat/media/x?mediaTicket=t") return r.end(BIG); if (q.url === "/huge") { const b = Buffer.alloc(1e6); let n = 0; const go = () => { while (n++ < 40) if (!r.write(b)) return r.once("drain", go); r.end(); }; r.on("error", () => {}); return go(); } r.statusCode = 404; r.end(); });
  await new Promise((r) => web.listen(0, "127.0.0.1", r)); gateway = new WebSocketServer({ server: web });
  gateway.on("connection", (ws) => {
    sockets.add(ws); ws.on("close", () => sockets.delete(ws));
    ws.send(JSON.stringify({ type: "event", event: "connect.challenge", payload: { nonce: "n", ts: Date.now() } }));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw), ok = (payload) => ws.send(JSON.stringify({ type: "res", id: m.id, ok: true, payload }));
      if (m.method === "connect") { connects.push(m.params); return ok({ server: { version: "test" }, auth: { deviceToken: "lasting", scopes: m.params.scopes } }); }
      calls.push([m.method, m.params]);
      if (/^sessions\.(subscribe|list)$/.test(m.method)) return ok({ ts: Date.now(), sessions: [row] });
      if (m.method === "question.list") return ok({ questions: [] });
      if (/approval\.list$/.test(m.method)) return ok([]);
      if (m.method === "agents.list") return ok({ agents: [{ id: "main", name: "main" }] });
      if (m.method === "chat.send" && older && "queueMode" in m.params) return ws.send(JSON.stringify({ type: "res", id: m.id, ok: false, error: { code: "INVALID_REQUEST", message: "invalid chat.send params: at root: unexpected property 'queueMode'" } }));
      if (m.method === "chat.send") return ok({ status: "started" });
      if (m.method === "sessions.patch") return m.params.label === "Taken" ? ws.send(JSON.stringify({ type: "res", id: m.id, ok: false, error: { code: "INVALID_REQUEST", message: "label already in use: Taken" } })) : ok({ ok: true });
      if (m.method === "sessions.search") return ok({ results: [{ sessionKey: row.key, messageId: "m1", role: "assistant", timestamp: Date.now(), snippet: "Eleven lemons" }, { sessionKey: "agent:main:secret", messageId: "m2", role: "user", timestamp: 1, snippet: "lemons" }] });
      if (m.method === "models.list") return ok({ models: [{ id: "a", provider: "p", name: "A", tags: ["default"], thinkingLevels: [{ id: "low" }] }] });
      if (m.method === "sessions.describe") return ok({ session: { model: "a", modelProvider: "p", totalTokens: 50, contextTokens: 200 } });
      if (m.method === "sessions.usage") return ok({ totals: { totalTokens: 9, totalCost: 0.5 }, aggregates: { byModel: [{ provider: "p", model: "a", totals: { totalTokens: 9, totalCost: 0.5 } }] } });
      if (m.method === "usage.status") return ok({ providers: [{ provider: "p", accountEmail: "me@example.com", windows: [{ label: "5h", usedPercent: 9 }] }] });
      if (m.method === "cron.list") return ok({ jobs: cron });
      if (m.method === "cron.remove") { cron = []; return ws.send(JSON.stringify({ type: "res", id: m.id, ok: false, error: { code: "UNAVAILABLE", message: "removed, but session cleanup failed: missing scope: operator.admin" } })); }
      if (m.method === "artifacts.list") return ok({ artifacts: [{ id: "big", title: "Report.pdf", mimeType: "application/pdf", sizeBytes: BIG.length, messageSeq: 2, download: { mode: "url" } }, { id: "small", title: "note.txt", mimeType: "text/plain", sizeBytes: 5, messageSeq: 5, download: { mode: "bytes" } }] });
      if (m.method === "artifacts.download") { const id = m.params.artifactId; downloads.push(id); return id === "small" ? ok({ artifact: {}, encoding: "base64", data: Buffer.from("hello").toString("base64") }) : id === "missing" ? ws.send(JSON.stringify({ type: "res", id: m.id, ok: false, error: { code: "INVALID_REQUEST", message: "artifact not found" } })) : ok({ artifact: {}, url: id === "away" ? "https://elsewhere.example/x" : id === "huge" ? "/huge" : id === "expired" ? "/nope" : "/api/chat/media/x?mediaTicket=t" }); }
      ok({ messages: chat });
    });
  });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "addon-"));
  const entry = (await import("./dist/index.js")).default;
  const relayUrl = `ws://127.0.0.1:${relay.port}`;
  entry.register({ pluginConfig: { relayUrl }, logger: { info() {} }, registerService: (s) => { service = s; }, registerCli() {}, registerTool: (t, o) => { tool = t; toolOptions = o; },
    registerGatewayMethod: (n, run, o) => { methods[n] = Object.assign((params) => new Promise((yes, no) => run({ params, respond: (ok, v, e) => ok ? yes(v) : no(new Error(e.message)) })), o); } });
  start = () => service.start({ stateDir: dir, config: { gateway: { port: web.address().port } } });
  await start();
});
after(async () => { phone?.stop(); await service.stop(); for (const s of sockets) s.terminate(); gateway.close(); web.closeAllConnections(); web.close(); await relay.stop(); fs.rmSync(dir, { recursive: true }); });
const status = () => methods["native-agents.status"]();

test("connects with limited access and never asks for admin", async () => {
  await wait(async () => (await status()).openclaw === "Connected");
  const want = ["operator.approvals", "operator.questions", "operator.read", "operator.write"];
  assert.deepEqual(issued, [{ profile: { roles: ["operator"], scopes: want } }]);
  assert.deepEqual(connects[0].scopes, want);
  assert.deepEqual(connects[0].auth, { bootstrapToken: "once" });
});
test("only the owner can add or remove phones", () => {
  assert.equal(methods["native-agents.pair"].scope, "operator.admin");
  assert.equal(methods["native-agents.remove"].scope, "operator.admin");
  assert.equal(methods["native-agents.status"].scope, "operator.read");
});
test("keys are private files in OpenClaw's own folder", () => {
  for (const f of ["device.json", "host.json"]) assert.equal(fs.statSync(path.join(dir, "native-agents", f)).mode & 0o77, 0);
});

let phone, saved;
test("a phone pairs, sees chats and sends once", async () => {
  await wait(async () => (await status()).mailbox === "Connected");
  const { code } = await methods["native-agents.pair"]();
  saved = await pair(code, "Test phone");
  await assert.rejects(pair(code, "Second phone", 3000)); // one use only
  phone = new Phone(saved).start();
  await wait(() => phone.state.view?.jobs.length === 1);
  const id = "a".repeat(32);
  assert.equal((await phone.ask("send", { id, key: row.key, text: "hi" })).state, "sent");
  assert.deepEqual(calls.filter(([m]) => m === "chat.send").map(([, p]) => p.idempotencyKey), [id]);
});
test("nothing is ever sent, stopped or answered on its own", () => {
  assert.equal(calls.filter(([m]) => /send|abort|resolve/.test(m)).length, 1); // the one message above
});
test("garbage and dropped connections never reach OpenClaw as errors, and it reconnects", async () => {
  for (const bad of ["not json", "null", "[]", '{"type":"event","event":"sessions.changed","payload":null}', '{"type":"event","event":"sessions.changed","payload":{"session":7}}']) {
    const n = connects.length;
    for (const s of sockets) s.send(bad);
    await new Promise((r) => setTimeout(r, 150));
    await wait(async () => (await status()).openclaw === "Connected" && (connects.length >= n));
  }
  const n = connects.length;
  for (const s of sockets) s.terminate();
  await wait(() => connects.length > n); await wait(async () => (await status()).openclaw === "Connected");
  assert.deepEqual(connects.at(-1).auth, { token: "lasting" }); assert.equal(issued.length, 1);
  assert.deepEqual(stray, []);
});
test("stops cleanly, and a reload keeps the phone paired", async () => {
  await service.stop();
  await wait(() => sockets.size === 0);
  await assert.rejects(status(), /isn't running/);
  const n = connects.length; await new Promise((r) => setTimeout(r, 1500));
  assert.equal(connects.length, n);
  await start();
  await wait(async () => { const s = await status(); return s.openclaw === "Connected" && s.phones[0]?.online; });
  assert.equal(issued.length, 1); phone.stop();
  assert.deepEqual(stray, []);
});
test("a removed phone is cut off", async () => {
  const [p] = (await status()).phones;
  await methods["native-agents.remove"]({ id: p.id });
  assert.equal((await status()).phones.length, 0);
  await assert.rejects(new Promise((_, no) => { const p = new Phone(saved, (s) => { if (s.removed) { p.stop(); no(new Error("removed")); } }).start(); }), /removed/);
});

test("a reply to a message from the phone sends one alert, with nothing private in it", async () => {
  const sent = [], real = globalThis.fetch; globalThis.fetch = async (u, o) => String(u) === "https://exp.host/--/api/v2/push/send" ? (sent.push(JSON.parse(o.body)), new Response('{"data":{"status":"ok","id":"x"}}')) : real(u, o);
  let p; const event = (session) => { Object.assign(row, session); for (const s of sockets) s.send(JSON.stringify({ type: "event", event: "sessions.changed", payload: { sessionKey: row.key, session: { ...row } } })); };
  try {
    p = new Phone(await pair((await methods["native-agents.pair"]()).code, "Alert phone")).start(); await wait(() => p.state.view);
    row.channel = "telegram";
    assert.deepEqual(await p.ask("alerts", { token: "ExpoPushToken[abcdefghijklmnop]", salt: "0f".repeat(16) }), { on: true });
    const at = Date.now() + 60_000, turn = async (n) => { event({ hasActiveRun: true, status: "running" }); await new Promise((r) => setTimeout(r, 50)); event({ hasActiveRun: false, status: "done", lastMessagePreview: "PRIVATE ANSWER", lastAssistantMessage: { timestamp: at + n * 10_000 } }); };
    await turn(1); await new Promise((r) => setTimeout(r, 300)); assert.equal(sent.length, 0); // written from Telegram, which alerts by itself
    assert.equal((await p.ask("send", { id: "ab".repeat(16), key: row.key, text: "PRIVATE QUESTION" })).state, "sent"); await turn(2);
    await wait(() => sent.length); await new Promise((r) => setTimeout(r, 300)); assert.equal(sent.length, 1); assert.equal(sent[0].title, "OpenClaw replied"); assert.doesNotMatch(JSON.stringify(sent), /PRIVATE|agent:main/);
    assert.deepEqual(await p.ask("alerts", { token: "ExpoPushToken[abcdefghijklmnop]", salt: "0f".repeat(16), preview: true }), { on: true });
    assert.equal((await p.ask("send", { id: "cd".repeat(16), key: row.key, text: "Another" })).state, "sent"); await turn(3); await wait(() => sent.length > 1);
    assert.equal(sent[1].title, "OpenClaw"); assert.equal(sent[1].body, "PRIVATE ANSWER"); assert.doesNotMatch(JSON.stringify(sent[1]), /agent:main/); // asked for previews
    // OpenClaw's list says nothing about a reply that is only a file: its preview is still the person's own message.
    assert.equal((await p.ask("send", { id: "ef".repeat(16), key: row.key, text: "Just the file" })).state, "sent"); const then = at + 50_000;
    chat = [{ role: "user", content: "Just the file", timestamp: then - 9 }]; const file = { type: "attachment", attachment: { artifactId: "f1", label: "Plan.docx", mimeType: "x", sizeBytes: 9 } };
    event({ hasActiveRun: false, status: "done", startedAt: then - 8, endedAt: then + 1, lastInteractionAt: then - 9, lastMessagePreview: "Just the file" }); await new Promise((r) => setTimeout(r, 400)); assert.equal(sent.length, 2); // not saved yet, then not attached yet
    chat[1] = { role: "assistant", content: "MEDIA:/home/node/Plan.docx", timestamp: Date.now() }; await new Promise((r) => setTimeout(r, 2600)); assert.equal(sent.length, 2);
    chat[1] = { role: "assistant", content: [file], timestamp: then }; await wait(() => sent.length > 2); await new Promise((r) => setTimeout(r, 200)); assert.equal(sent.length, 3); assert.equal(sent[2].body, "Sent Plan.docx");
    const j = await wait(() => p.state.view.jobs.find((x) => x.key === row.key && x.preview === "Sent Plan.docx")); assert.equal(j.mark, then);
    await new Promise((r) => setTimeout(r, 5500)); assert.equal(p.state.view.jobs.find((x) => x.key === row.key).preview, "Sent Plan.docx"); assert.equal(sent.length, 3); chat = []; // still so after the list is read again
    assert.equal((await status()).phones.find((x) => x.name === "Alert phone").alerts, true);
  } finally { globalThis.fetch = real; p?.stop(); await methods["native-agents.remove"]({ id: (await status()).phones.find((x) => x.name === "Alert phone")?.id }).catch(() => {}); }
});

test("a file reaches the phone whole, in pieces, and only from OpenClaw itself", async () => {
  let p; try {
    p = new Phone(await pair((await methods["native-agents.pair"]()).code, "File phone")).start(); await wait(() => p.state.view); await wait(async () => (await status()).openclaw === "Connected");
    const key = row.key, list = await p.ask("files", { key }); assert.deepEqual(list.map((f) => [f.id, f.name, f.size]), [["small", "note.txt", 5], ["big", "Report.pdf", BIG.length]]);
    const first = await p.ask("file", { key, id: "big", part: 0 }); assert.equal(first.size, BIG.length);
    const rest = await Promise.all(Array.from({ length: first.parts - 1 }, (_, i) => p.ask("file", { key, id: "big", part: i + 1 })));
    assert.ok(Buffer.concat([first, ...rest].map((x) => fromB64(x.data))).equals(BIG)); assert.equal(downloads.filter((x) => x === "big").length, 1); // fetched once
    assert.equal(Buffer.from(fromB64((await p.ask("file", { key, id: "small", part: 0 })).data)).toString(), "hello");
    await assert.rejects(p.ask("file", { key, id: "missing", part: 0 }), /no longer on your computer/); await assert.rejects(p.ask("file", { key, id: "expired", part: 0 }), /no longer on your computer/);
    await assert.rejects(p.ask("file", { key, id: "away", part: 0 }), /can't share/); await assert.rejects(p.ask("file", { key, id: "huge", part: 0 }), /too big/);
    for (const bad of [{ id: "../../etc/passwd", part: 0 }, { id: "big", part: 99 }, { id: "big", part: -1 }, { id: 5, part: 0 }]) await assert.rejects(p.ask("file", { key, ...bad }), /isn't valid/);
    await assert.rejects(p.ask("file", { key: "agent:main:other", id: "big", part: 0 }), /no longer listed/);
  } finally { p?.stop(); await methods["native-agents.remove"]({ id: (await status()).phones.find((x) => x.name === "File phone")?.id }).catch(() => {}); }
  assert.deepEqual(stray, []);
});

test("photos and files from the phone reach OpenClaw whole and once, and other changes go through", async () => {
  let p; const size = 2_000_017, data = crypto.randomBytes(size), PART = 180_000, before = () => calls.filter(([m]) => m === "chat.send").length, n = before();
  try {
    p = new Phone(await pair((await methods["native-agents.pair"]()).code, "Sender")).start(); await wait(() => p.state.view); assert.equal(p.state.view.v, 6); await wait(async () => (await status()).openclaw === "Connected");
    const key = row.key, m = { id: "9a".repeat(16), key, text: "", files: [{ id: "7b".repeat(16), name: "scan.pdf", type: "application/pdf", size }] };
    const first = await p.ask("send", m); assert.equal(first.state, "missing"); assert.equal(before(), n); const need = first.need[m.files[0].id]; assert.equal(need.length, 12);
    await Promise.all(need.map((part) => p.ask("put", { id: m.files[0].id, part, data: data.subarray(part * PART, (part + 1) * PART).toString("base64url") })));
    assert.equal((await p.ask("send", m)).state, "sent"); const sent = calls.filter(([x]) => x === "chat.send").at(-1)[1]; assert.equal(sent.message, ""); assert.equal(sent.attachments[0].fileName, "scan.pdf"); assert.ok(Buffer.from(sent.attachments[0].content, "base64").equals(data));
    assert.equal((await p.ask("send", { ...m, tried: true })).state, "sent"); assert.equal(before(), n + 1); // a repeat doesn't ask for the file again, or send twice
    await assert.rejects(p.ask("put", { id: "00".repeat(16), part: 0, data: "aa" }), /sent again/); assert.equal((await p.ask("send", { ...m, id: "8a".repeat(16), files: [{ ...m.files[0], size: 99e6 }] })).state, "failed");
    await p.ask("manage", { key, color: "red" }); assert.deepEqual(calls.at(-1), ["sessions.patch", { key, color: "red" }]); await assert.rejects(p.ask("manage", { key: "agent:main:other", color: "red" }), /no longer listed/); await assert.rejects(p.ask("manage", { key, name: "x" }), /keeps the agent's name/);
    assert.deepEqual((await p.ask("search", { query: "lemons" })).map((r) => r.id), ["m1"]); assert.equal((await p.ask("models", { key })).usingName, "A"); assert.deepEqual((await p.ask("models", { key })).memory, { used: 50, size: 200 });
    const used = await p.ask("usage", { days: 7, zone: "Europe/Paris" }); assert.equal(used.cost, 0.5); assert.equal(used.models[0].name, "A"); assert.equal(used.plans[0].windows[0].used, 9); assert.ok(!JSON.stringify(used).includes("example.com")); await assert.rejects(p.ask("usage", { days: 3 }), /isn't available/);
    assert.equal((await p.ask("tasks"))[0].name, "News"); assert.deepEqual(await p.ask("task", { id: "j1", do: "delete" }), []); await assert.rejects(p.ask("task", { id: "j1", do: "run" }), /no longer there/);
  } finally { p?.stop(); await methods["native-agents.remove"]({ id: (await status()).phones.find((x) => x.name === "Sender")?.id }).catch(() => {}); }
  assert.deepEqual(stray, []);
});
test("words reach the phone as they're written, without the chat list being sent each time, and a message can wait its turn", async () => {
  let p; const event = (payload) => { for (const w of sockets) w.send(JSON.stringify({ type: "event", event: "chat", payload: { sessionKey: row.key, runId: "r9", ...payload } })); }, got = [], sent = () => calls.filter(([m]) => m === "chat.send").map(([, v]) => v);
  try {
    p = new Phone(await pair((await methods["native-agents.pair"]()).code, "Reader")).start(); await wait(async () => p.state.view && (await status()).openclaw === "Connected"); let updates = 0; p.onChange = () => { updates++; };
    p.watch(row.key, (w) => got.push(w)); await wait(() => got.length); assert.deepEqual(got, [null]);
    event({ state: "delta", replace: true, deltaText: "One", message: { role: "assistant", content: [{ type: "text", text: "One" }] } }); for (let i = 0; i < 30; i++) { event({ state: "delta", deltaText: ` ${i}` }); await new Promise((r) => setTimeout(r, 40)); }
    await wait(() => got.at(-1)?.text.endsWith(" 29")); assert.match(got.at(-1).text, /^One 0 1 2/); assert.ok(got.length <= 6, `${got.length} parts`); assert.ok(updates <= 2, `${updates} list updates`);
    event({ state: "final" }); await wait(() => got.at(-1) === null);
    const m = { id: "3c".repeat(16), key: row.key, text: "Later please", how: "followup" }; assert.equal((await p.ask("send", m)).state, "sent"); assert.equal(sent().at(-1).queueMode, "followup");
    older = true; const n = sent().length; assert.equal((await p.ask("send", { ...m, id: "4d".repeat(16) })).state, "sent"); assert.equal(sent().length, n + 2); assert.ok(!("queueMode" in sent().at(-1))); assert.equal(sent().at(-1).idempotencyKey, "4d".repeat(16));
  } finally { older = false; p?.stop(); await methods["native-agents.remove"]({ id: (await status()).phones.find((x) => x.name === "Reader")?.id }).catch(() => {}); }
});
test("the draft tool only shows a draft, and isn't offered in chats held in another app", async () => {
  assert.equal(tool({ deliveryContext: { channel: "telegram" } }), null); assert.equal(tool({ messageChannel: "whatsapp" }), null);
  const t = tool({ messageChannel: "webchat" }), manifest = JSON.parse(fs.readFileSync(new URL("./openclaw.plugin.json", import.meta.url), "utf8"));
  assert.equal(tool({}), t); assert.equal(toolOptions.name, t.name); assert.deepEqual(manifest.contracts.tools, [t.name]); assert.ok(toolOptions.promptGuidance.includes(t.name));
  const before = calls.length, said = async (a) => (await t.execute("x", a)).content[0].text;
  assert.match(await said({ to: "dana@example.com", body: "Hi" }), /Nothing has been sent/); assert.match(await said({ body: "Hi" }), /^Not shown/); assert.match(await said(undefined), /^Not shown/); assert.match(await said({ to: "a", body: "x".repeat(8001) }), /^Not shown/); assert.match(await said({ to: "dana@example.com, ".repeat(300), body: "Hi" }), /^Not shown.*several drafts/);
  assert.equal(calls.slice(before).filter(([m]) => m === "chat.send").length, 0);
});
test("a new install needs no settings: it uses Native's own mailbox, and asks to wait while it can't be reached", { timeout: 20_000 }, async () => {
  const entry = (await import("./dist/index.js")).default, home = fs.mkdtempSync(path.join(os.tmpdir(), "addon-new-")), real = globalThis.WebSocket, asked = []; let s, m = {};
  globalThis.WebSocket = class extends real { constructor(u, ...a) { const away = !String(u).startsWith("ws://127.0.0.1"); if (away) asked.push(String(u)); super(away ? "ws://127.0.0.1:1" : u, ...a); } };
  try {
    entry.register({ pluginConfig: undefined, logger: { info() {} }, registerService: (x) => { s = x; }, registerCli() {}, registerGatewayMethod: (n, run) => { m[n] = (params) => new Promise((yes, no) => run({ params, respond: (ok, v, e) => ok ? yes(v) : no(new Error(e.message)) })); } });
    await s.start({ stateDir: home, config: { gateway: { port: web.address().port } } });
    assert.equal((await m["native-agents.status"]()).mailbox, "Not connected"); await assert.rejects(m["native-agents.pair"](), /Can't reach Native's mailbox yet/);
    assert.match(asked[0], /^wss:\/\/[^/]+\/r\/[\w-]{43}$/);
  } finally { await s.stop(); globalThis.WebSocket = real; fs.rmSync(home, { recursive: true }); }
  assert.deepEqual(stray, []);
});
test("the app asks for the same OpenClaw version and add-on name that the add-on has", async () => {
  const { ADDON, NEEDS_OPENCLAW, SETUP } = await import("@native/shared"), about = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(about.name, ADDON); assert.equal(about.openclaw.compat.minGatewayVersion, NEEDS_OPENCLAW); assert.equal(about.openclaw.compat.pluginApi, `>=${NEEDS_OPENCLAW}`); assert.ok(SETUP[0].endsWith(ADDON));
});
