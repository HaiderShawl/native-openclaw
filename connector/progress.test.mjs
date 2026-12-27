import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { askOf, createProgress, createTracks, lock, placeOf, planOf, progressOf, stepNow, unlock } from "./progress.mjs";

const pause = (ms) => new Promise((r) => setTimeout(r, ms)), key = () => crypto.randomBytes(32).toString("base64url"), KEY = "agent:main:app-1";
const job = (o) => ({ key: KEY, title: "Trip plan", agent: { id: "main", name: "Atlas" }, kind: "working", canStop: true, startedAt: 1000, ...o });
const command = (o) => ({ id: "n1", type: "approval", sessionKey: KEY, command: "npm test", facts: [["Runs on", "gateway"], ["Folder", "/home/me"]], expiresAt: Date.now() + 60_000, ...o });
const question = (o) => ({ id: "q1", type: "question", sessionKey: KEY, questions: [{ id: "a", text: "Which one?", multi: false, other: false, options: [{ label: "Red", value: "r" }, { label: "Blue", value: "b" }] }], expiresAt: Date.now() + 60_000, ...o });
const view = (jobs = [job()], needs = []) => ({ jobs, needs, link: { kind: "live" } });

test("a locked update opens only with its own key, ID and direction", () => {
  const k = key(), s = lock({ a: 1 }, k, "one", "down");
  assert.deepEqual(unlock(s, k, "one", "down"), { a: 1 }); assert.equal(unlock(s, k, "two", "down"), null); assert.equal(unlock(s, k, "one", "up"), null); assert.equal(unlock(s, key(), "one", "down"), null);
  for (const bad of ["", "x", undefined, s.slice(0, -2) + "AA"]) assert.equal(unlock(bad, k, "one", "down"), null);
});
test("Approve is offered only for a command that is shown whole", () => {
  assert.equal(askOf(command(), true).ok, true); assert.equal(askOf(command(), true).x, "npm test");
  const no = [[command(), false], [command({ cut: true }), true], [command({ command: "x".repeat(130) }), true], [command({ command: "a\nb" }), true], [command({ command: "rm аll" }), true], [command({ command: null }), true], [command({ detail: "Careful" }), true],
    [command({ facts: [["Runs on", "node laptop"]] }), true], [command({ facts: [["Changed settings", "PATH"]] }), true], [command({ facts: [["Folder", "/x".repeat(80)]] }), true], [{ ...command(), command: null, title: "Pay", facts: [["Amount", "5"]] }, true]];
  for (const [n, preview] of no) { const s = askOf(n, preview); assert.equal(s.ok, undefined, JSON.stringify(n)); assert.equal(s.x, undefined); }
  assert.deepEqual(askOf(question(), true).o, ["Red", "Blue"]); assert.equal(askOf(question(), false).x, undefined);
  const q = question().questions[0];
  for (const o of [{ elsewhere: true }, { detail: "More" }, { questions: [q, q] }, { questions: [{ ...q, multi: true }] }, { questions: [{ ...q, options: [] }] }, { questions: [{ ...q, options: [{ label: "x".repeat(40) }] }] }, { questions: [{ ...q, text: "w ".repeat(90) }] }]) assert.equal(askOf(question(o), true).ok, undefined);
});
test("a command counts as whole only when its lines fit the way an iPhone breaks them", () => {
  const bare = (x, facts = []) => askOf(command({ command: x, facts }), true).ok, long = "rm -rf /srv/data/archive_of_all_photos_2024_2025 /srv/data/archive_of_all_videos_2024_2025 ~/Documents";
  assert.equal(long.length < 3 * 38, true); assert.equal(bare(long), undefined); // few enough letters, but whole words need a fourth line
  assert.equal(bare(`${"a".repeat(30)} ${"b".repeat(30)} ${"c".repeat(30)}`), true); assert.equal(bare(`${"a".repeat(20)} ${"b".repeat(20)} ${"c".repeat(20)} ${"d".repeat(20)}`), undefined);
  assert.equal(bare(`x${"/" + "a".repeat(20)}${"/" + "b".repeat(20)}${"/" + "c".repeat(20)}${"/" + "d".repeat(20)}`), undefined); // a path may break at its slashes
  assert.equal(bare("x".repeat(114)), true); assert.equal(bare("x".repeat(115)), undefined); assert.equal(bare(`ls${" ".repeat(200)}; rm x`), undefined); assert.equal(bare("git status && npm test"), true);
  assert.equal(bare("npm test", [["Folder", `/home/${"a".repeat(30)}/${"b".repeat(30)}`]]), true); assert.equal(bare("npm test", [["Folder", `/${"a".repeat(30)}/${"b".repeat(30)}/${"c".repeat(30)}`]]), undefined);
});
test("the reply on a finished card reads like an alert, and the agent's own words are never marked as general", () => {
  const now = Date.now(), chats = [{ key: KEY, at: now - 9000 }], end = (preview) => progressOf(view([job({ kind: "done", startedAt: now - 8000, endedAt: now, preview })]), chats, { preview: true, now }).s.l;
  assert.equal(end("**Done!** I made `x` ## Next # 5"), "Done! I made x Next # 5"); assert.equal(end("See [the list](https://x.example/a/very/lo"), "See the list"); for (const x of ["NO_REPLY", "HEARTBEAT_OK", null, "``"]) assert.equal(end(x), "Finished", x); assert.equal([...end("word ".repeat(60))].length <= 140, true);
  const at = (plan, o) => progressOf({ ...view([job({ startedAt: now })]), ...o }, chats, { preview: true, now, track: () => ({ at: now, doing: "Writing", acts: 1, plan: { ...plan, at: now } }) }).s;
  for (const plan of [{ done: 3, total: 30, step: "Emailing Dr Smith", count: true }, { done: 1, total: 12, step: "Emailing Dr Smith" }, { done: 1, total: 3, step: "Emailing Dr Smith" }]) { const s = at(plan); assert.equal(s.l, "Emailing Dr Smith"); assert.equal(s.g, undefined); }
  assert.equal(at({ done: 3, total: 3, step: null }).g, true); const off = at({ done: 1, total: 3, step: "Emailing Dr Smith" }, { link: { kind: "down" } }); assert.equal(off.g, true); assert.ok(!JSON.stringify(off).includes("Smith"));
});
test("what shows: needs you first, then working, then how it ended", () => {
  const now = Date.now(), chats = [{ key: KEY, at: now - 100_000 }, { key: "b", at: now - 100_000 }], see = (v, o) => progressOf(v, chats, { preview: true, now, ...o });
  const b = job({ key: "b", title: "Other" });
  assert.equal(see(view([job(), b], [command()])).s.p, "approval"); assert.equal(see(view([job(), b])).s.m, 1);
  const w = see(view(), { track: () => ({ at: now, doing: "Searching the web", acts: 1 }) }).s; assert.equal(w.l, "Searching the web"); assert.equal(w.c, "Trip plan"); assert.equal(w.stop, 1000);
  const done = see(view([job({ kind: "done", endedAt: now, preview: "All booked", canStop: false })])); assert.equal(done.over, true); assert.equal(done.s.l, "All booked"); assert.equal(done.s.stop, undefined);
  assert.equal(see(view([job({ kind: "failed", endedAt: now }), b])).s.p, "work");
  const quiet = JSON.stringify([see(view([job({ kind: "done", endedAt: now, preview: "All booked" })]), { preview: false }), see(view([job()], [command()]), { preview: false })]); for (const x of ["Trip", "booked", "npm", "/home"]) assert.ok(!quiet.includes(x), x);
  assert.equal(see(view([], [command({ expiresAt: now - 1 })])).s, null);
  // Written to a moment ago: how it ended last time isn't news.
  assert.equal(progressOf(view([job({ kind: "done", endedAt: now - 60_000 })]), [{ key: KEY, at: now }], { now }).s.p, "work");
  assert.equal(progressOf(view([job({ startedAt: 1000, endedAt: 2000 })]), [{ key: KEY, at: now }], { now }).s.at, now); // the times are still those of the run before
  assert.equal(stepNow("exec"), "Running a command"); assert.equal(stepNow("secret_tool_name"), "Using a tool"); assert.equal(stepNow("wait"), null);
});

test("the bar follows what was really done, and never what was left from the run before", () => {
  const steps = (...l) => ({ steps: l.map((status, i) => ({ step: `Secret step ${i + 1}`, status })) }), t = createTracks(), now = Date.now(), at = (o) => progressOf(view([job({ startedAt: now - 5000 })]), [{ key: KEY, at: now - 5000 }], { now, preview: true, track: t.get, ...o }).s;
  const start = at(); assert.ok(start.f < 0.1); assert.equal(start.l, "Working on it"); assert.equal(start.sub, undefined);
  let last = start.f; for (let i = 0; i < 40; i++) { t.did(KEY, "Using a tool"); const { f } = at(); assert.ok(f >= last && f < 0.8); last = f; }
  assert.equal(t.did(KEY, null), false); assert.equal(t.did(KEY, "Writing", true), true); assert.equal(t.did(KEY, "Writing", false), false);
  t.card(KEY, steps("completed", "in_progress", "pending", "pending")); let s = at(); assert.equal(s.l, "Secret step 2"); assert.equal(s.sub, "Step 2 of 4 · Writing"); assert.equal(s.seg, 4); assert.ok(s.f > 0.25 && s.f < 0.5);
  s = at({ preview: false }); assert.ok(!JSON.stringify(s).includes("Secret")); assert.equal(s.l, "Writing"); assert.equal(s.sub, "Step 2 of 4");
  t.card(KEY, steps("completed", "completed")); s = at(); assert.equal(s.f, 0.95); assert.equal(s.l, "Writing"); // ticked off, but not over yet
  t.card(KEY, { markdown: '<progress aria-label="Files" value="12" max="30"></progress> Going well', ...steps("in_progress", "pending") }); s = at(); assert.equal(s.f, 0.4); assert.match(s.sub, /^12 of 30 done/); assert.equal(s.seg, undefined);
  t.over(KEY); assert.equal(at().f, 0.4); t.did(KEY, "Reading a file"); assert.ok(at().f < 0.3); assert.equal(at().sub, undefined); // a new run
  assert.ok(placeOf({ at: now - 60_000, doing: "Old", acts: 9, plan: { done: 3, total: 4, at: now - 60_000 } }, now).f < 0.1); assert.equal(placeOf({ at: now, acts: 0, plan: { done: 3, total: 4, at: now - 60_000 } }, now).sub, undefined);
  for (const bad of [null, {}, steps("pending"), { markdown: 'See <progress value="1" max="2">' }, { markdown: '<progress value="9" max="2">' }, { markdown: '<progress value="x" max="0">' }]) assert.equal(planOf(bad), null, JSON.stringify(bad));
});

function rig(t, v = view()) {
  const phone = { sign: "p" }, said = [], pushed = [], did = [], o = { v }; let taps = [];
  const p = createProgress({ phones: () => [phone], save() {}, say: (_, x) => said.push(x), apple: (x) => { if (o.broken) throw new Error("broken"); pushed.push(x); return Promise.resolve(o.answer ?? { status: 200 }); }, taps: (l) => { taps = l; }, getView: () => o.v, track: () => null, settle: 60, gap: 80,
    act: { stop: async (x) => did.push(["stop", x]), answer: async (x) => { did.push(["answer", x]); o.v = view([job()]); } } }); t.after(() => p.stop());
  const id = "lock-screen-number-one", k = key(); return { p, o, phone, said, pushed, did, id, k, taps: () => taps, shown: () => unlock(pushed.at(-1).s, k, id, "down"), press: async (x) => { const r = await p.tap(id, lock(x, k, id, "up")); return r && unlock(r, k, id, "up-reply"); } };
}
test("updates: only changes are sent, never too often, and it ends when the chat does", async (t) => {
  const r = rig(t); assert.deepEqual(r.p.set(r.phone, { id: r.id, k: r.k, key: KEY, preview: true }), { on: true }); assert.deepEqual(r.taps(), [r.id]); assert.equal(r.pushed.length, 0); assert.equal(r.said.length, 1); // no address at Apple yet
  r.p.set(r.phone, { id: r.id, token: "ab".repeat(32), env: "sandbox" }); await pause(100); assert.equal(r.pushed.length, 1); assert.equal(r.pushed[0].env, "sandbox"); assert.equal(r.shown().p, "work");
  for (let i = 0; i < 20; i++) r.p.changed(); await pause(100); assert.equal(r.pushed.length, 1);
  r.o.v = view([job()], [command()]); r.p.changed(); assert.equal(r.pushed.length, 2); assert.equal(r.pushed[1].high, true); assert.equal(r.shown().x, "npm test"); // at once
  assert.ok(!JSON.stringify(r.pushed).includes("npm")); assert.ok(r.pushed[1].at > r.pushed[0].at);
  r.o.v = view([job({ kind: "done", startedAt: Date.now(), endedAt: Date.now() + 5, canStop: false })]); r.p.changed(); assert.equal(r.pushed.length, 2); await pause(100);
  assert.equal(r.pushed.at(-1).event, "end"); assert.ok(r.pushed.at(-1).gone > r.pushed.at(-1).at); assert.equal(r.phone.lock, undefined); assert.deepEqual(r.taps(), []);
  assert.deepEqual(r.p.set(r.phone, { id: r.id, key: KEY }), { on: false });
  for (const bad of [{ id: "x" }, { id: r.id, k: "short" }]) assert.throws(() => r.p.set(r.phone, bad));
});
test("told once: the Lock Screen makes the sound for what it shows, and only for that", async (t) => {
  const r = rig(t, view([job()], [command()])), need = { what: "approval", id: "n1", key: KEY }; assert.equal(r.p.ring(r.phone, need), null);
  r.p.set(r.phone, { id: r.id, k: r.k, key: KEY, preview: true }); assert.equal(r.p.ring(r.phone, need), null); // no address at Apple yet
  r.p.set(r.phone, { id: r.id, token: "ab".repeat(32) }); const said = r.said.length, had = r.pushed.length; assert.equal(r.pushed.at(-1).ring, undefined);
  assert.equal(await r.p.ring(r.phone, need), true); assert.equal(r.pushed.length, had + 1); assert.equal(r.pushed.at(-1).ring, true); assert.equal(r.said.length, said); // only through Apple, or iPhone would skip the one with the sound
  r.p.changed(); assert.equal(r.pushed.length, had + 1); // it already shows that
  for (const other of [{ ...need, id: "n2" }, { what: "question", id: "q1", key: KEY }, { what: "reply", key: KEY }, { what: "reply", key: "b" }]) assert.equal(r.p.ring(r.phone, other), null, JSON.stringify(other));
  // Not taken by Apple: the caller sends a notification, and the Lock Screen is tried again without a sound.
  r.o.answer = { status: 429 }; assert.equal(await r.p.ring(r.phone, need), false); r.o.answer = undefined; const n = r.pushed.length; await pause(140); assert.equal(r.pushed.length, n + 1); assert.equal(r.pushed.at(-1).ring, undefined);
  r.o.broken = true; assert.equal(await r.p.ring(r.phone, need), false); r.o.broken = false; await pause(140);
  // The reply: heard once, then it stays until it's seen.
  r.o.v = view([job({ kind: "done", startedAt: Date.now(), endedAt: Date.now() + 5, canStop: false })]); assert.equal(r.p.ring(r.phone, { what: "failed", key: KEY }), null);
  assert.equal(await r.p.ring(r.phone, { what: "reply", key: KEY }), true); assert.equal(r.pushed.at(-1).event, "update"); r.p.changed(); await pause(200);
  const end = r.pushed.at(-1); assert.equal(end.event, "end"); assert.equal(end.ring, undefined); assert.ok(end.gone - end.at > 3 * 3600 && end.gone - end.at < 4 * 3600); assert.equal(r.said.at(-1).stay, end.gone - end.at);
  assert.equal(r.p.ring(r.phone, { what: "reply", key: KEY }), null); // it's over
});
test("it leaves the Lock Screen when its chat is gone, also with the app closed", async (t) => {
  const at = Date.now() - 100_000, follow = (r) => { r.p.set(r.phone, { id: r.id, k: r.k, key: KEY, preview: true }); r.p.set(r.phone, { id: r.id, token: "ab".repeat(32) }); r.phone.lock.chats[0].at = at; };
  let r = rig(t); follow(r); await pause(100); r.o.v = view([]); r.p.changed(); await pause(120);
  const end = r.pushed.at(-1); assert.equal(end.event, "end"); assert.equal(end.gone, end.at); assert.equal(r.shown().p, "stopped"); assert.equal(r.shown().a, "Atlas"); assert.equal(r.said.at(-1).end, true); assert.equal(r.said.at(-1).data, undefined); assert.equal(r.phone.lock, undefined); assert.deepEqual(r.taps(), []);
  r = rig(t); follow(r); r.p.leave(r.phone); assert.equal(r.pushed.at(-1).event, "end"); assert.equal(r.phone.lock, undefined); const n = r.pushed.length; r.p.leave(r.phone); assert.equal(r.pushed.length, n); // the phone was removed
  r = rig(t); follow(r); r.phone.lock.at = Date.now() - 9 * 3600_000; r.p.sync(); assert.equal(r.pushed.at(-1).event, "end"); assert.equal(r.phone.lock, undefined);
});
test("after OpenClaw restarts, a card is kept until the chats are read", async (t) => {
  const r = rig(t, { ...view([]), link: { kind: "wait" } }), at = Date.now() - 600_000; r.phone.lock = { id: r.id, k: r.k, at, token: "ab".repeat(32), env: "production", preview: true, chats: [{ key: KEY, at }] };
  r.p.sync(); r.p.changed(); await pause(250); assert.ok(r.phone.lock); assert.equal(r.pushed.length + r.said.length, 0);
  r.o.v = view(); r.p.changed(); assert.equal(r.pushed.length, 1); assert.equal(r.shown().p, "work"); assert.equal(r.shown().a, "Atlas");
  r.o.v = { ...view([job({ key: "b" })]), link: { kind: "down" } }; r.p.changed(); await pause(250); assert.ok(r.phone.lock); // contact lost: not listed isn't gone
  r.o.v = view([job({ key: "b" })]); r.p.changed(); await pause(200); assert.equal(r.phone.lock, undefined); assert.equal(r.pushed.at(-1).event, "end");
});
test("updates are never older than what a phone with a fast clock put there itself", async (t) => {
  const r = rig(t), fast = Date.now() / 1000 + 90; r.p.set(r.phone, { id: r.id, k: r.k, key: KEY, now: fast }); assert.ok(r.said[0].t >= fast); assert.ok(r.said[0].t < fast + 3);
  r.p.set(r.phone, { id: r.id, token: "ab".repeat(32) }); await pause(100); assert.ok(r.pushed[0].at > r.said[0].t); assert.equal(r.shown().t, r.pushed[0].at);
  for (const [now, ahead] of [[Date.now() / 1000 - 500, 0], [1e12, 86_400]]) { r.p.set(r.phone, { id: r.id, now }); assert.equal(r.phone.lock.ahead, ahead); } r.p.set(r.phone, { id: r.id, now: "x" }); assert.equal(r.phone.lock.ahead, 86_400);
});
test("an answer that gets lost on its way back is made up for through Apple", async (t) => {
  const r = rig(t, view([job()], [command()])); r.p.set(r.phone, { id: r.id, k: r.k, key: KEY, preview: true }); r.p.set(r.phone, { id: r.id, token: "ab".repeat(32) }); await pause(100);
  let n = r.pushed.length; assert.equal((await r.press({ do: "approve", n: "n1", x: "npm test" })).ok, true); await pause(160); assert.equal(r.pushed.length, n + 1); assert.equal(r.shown().p, "work");
  n = r.pushed.length; await pause(160); assert.equal(r.pushed.length, n); // once is enough
  assert.equal((await r.press({ do: "approve", n: "n1", x: "npm test" })).ok, false); await pause(160); assert.equal(r.pushed.length, n); // refused, and nothing changed: the reason stays readable
});
test("an address Apple no longer knows is forgotten", async (t) => {
  const r = rig(t); r.o.answer = { status: 410, reason: "Unregistered" }; r.p.set(r.phone, { id: r.id, k: r.k, key: KEY }); r.p.set(r.phone, { id: r.id, token: "ab".repeat(32) }); await pause(100); assert.equal(r.phone.lock.token, undefined); assert.ok(r.phone.lock.k);
});
test("buttons: do only what is on screen, once, and only with the right key", async (t) => {
  const r = rig(t, view([job()], [command()])); r.p.set(r.phone, { id: r.id, k: r.k, key: KEY, preview: true });
  assert.equal(await r.p.tap(r.id, lock({ do: "approve", n: "n1", x: "npm test" }, key(), r.id, "up")), null); assert.equal(await r.p.tap("someone-elses-screen", "x"), null);
  assert.equal(await r.p.tap(r.id, lock({ do: "approve", n: "n1", x: "npm test" }, r.k, r.id, "down")), null);
  for (const x of [{ do: "approve", n: "n1", x: "npm run" }, { do: "approve", n: "other", x: "npm test" }, { do: "approve" }, { do: "always", n: "n1" }, { do: "answer", n: "n1", o: 0 }, { do: "stop", k: KEY, ref: 1000 }]) assert.equal((await r.press(x)).ok, false, JSON.stringify(x));
  assert.equal(r.did.length, 0);
  const ok = await r.press({ do: "approve", n: "n1", x: "npm test" }); assert.equal(ok.ok, true); assert.deepEqual(r.did, [["answer", { id: "n1", decision: "allow-once" }]]); assert.equal(unlock(ok.s, r.k, r.id, "down").p, "work");
  assert.equal((await r.press({ do: "approve", n: "n1", x: "npm test" })).ok, false); assert.equal(r.did.length, 1);
  assert.equal((await r.press({ do: "stop", k: KEY, ref: 999 })).ok, false); assert.equal((await r.press({ do: "stop", k: "b", ref: 1000 })).ok, false); assert.equal((await r.press({ do: "stop", k: KEY, ref: 1000 })).ok, true); assert.deepEqual(r.did[1], ["stop", { key: KEY }]);
  r.o.v = view([job()], [question()]); assert.equal((await r.press({ do: "answer", n: "q1", o: 1, x: "Red" })).ok, false); assert.equal((await r.press({ do: "answer", n: "q1", o: 1, x: "Blue" })).ok, true); assert.deepEqual(r.did[2], ["answer", { id: "q1", answers: { a: ["b"] } }]);
  // With details off, or when it isn't shown whole, it can be declined but not approved.
  r.p.set(r.phone, { id: r.id, preview: false }); r.o.v = view([job()], [command()]); assert.match((await r.press({ do: "approve", n: "n1", x: "npm test" })).message, /Open Native/); assert.equal((await r.press({ do: "deny", n: "n1" })).ok, true); assert.equal(r.did[3][1].decision, "deny");
});
test("the whole way: phone, computer, mailbox and a pretend Apple", async (t) => {
  const [http, fs, os, path, { startRelay }, { createHost }, { pair, Phone, connection }] = await Promise.all([import("node:http"), import("node:fs"), import("node:os"), import("node:path"), import("../relay/local.mjs"), import("./host.mjs"), import("@native/shared/phone")]);
  const until = async (fn, what) => { const end = Date.now() + 6000; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error("timed out: " + what); await pause(15); } };
  let refuse = false; const got = [], srv = http.createServer((q, s) => { let b = ""; q.on("data", (d) => { b += d; }).on("end", () => { got.push(b); if (refuse) s.writeHead(429); s.end(); }); }); await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const pem = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }), dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-"));
  const relay = await startRelay({ port: 0, apple: { APNS_KEY: pem, APNS_KEY_ID: "K", APNS_TEAM: "T", APNS_TOPIC: "dev.test", APNS_URL: `http://127.0.0.1:${srv.address().port}` } }), url = `ws://127.0.0.1:${relay.port}`, did = []; let needs = [command()];
  const full = () => ({ v: 6, now: Date.now(), link: { kind: "live", label: "Connected", lastHeardAt: Date.now() }, jobs: [job()], needs, recent: [] });
  const host = createHost({ relay: url, file: path.join(dir, "host.json"), getView: full, actions: { answer: async (v) => { did.push(v); needs = []; host.changed(); } } }); let phone;
  t.after(async () => { phone?.stop(); host.stop(); await relay.stop(); srv.closeAllConnections(); srv.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await until(() => host.relayUp, "host up"); phone = new Phone(await pair(host.invite().code, "p", 5000)); const heard = []; phone.onProgress = (v) => heard.push(v); phone.start(); await until(() => connection(phone.state, Date.now()).kind === "live", "live");
  assert.equal(phone.state.view.lock, true); const id = "a-lock-screen-of-mine", k = key();
  assert.deepEqual(await phone.ask("lock", { id, k, key: KEY, preview: true }), { on: true }); await phone.ask("lock", { id, token: "cd".repeat(32), env: "sandbox" });
  await until(() => got.length && heard.length, "both ways"); assert.equal(unlock(JSON.parse(got[0]).aps["content-state"].s, k, id, "down").x, "npm test"); assert.equal(unlock(heard[0].data, k, id, "down").p, "approval");
  // Alerts: a notification while the app is open, the Lock Screen's own sound once it was left, and a notification again when Apple refuses.
  const notes = [], real = globalThis.fetch; globalThis.fetch = async (u, o) => String(u).includes("exp.host") ? (notes.push(o.body), new Response(JSON.stringify({ data: { status: "ok", id: "x" } }))) : real(u, o); t.after(() => { globalThis.fetch = real; });
  await phone.ask("alerts", { token: "ExpoPushToken[abcdefghijklmnop]", salt: "0f".repeat(16) }); const news = { what: "approval", id: "n1", key: KEY, agent: "Atlas" }, rang = () => got.filter((b) => JSON.parse(b).aps.alert);
  host.alert(news); await until(() => notes.length === 1, "a notification"); assert.equal(rang().length, 0);
  await phone.ask("away", { on: true }); host.alert(news); await until(() => rang().length === 1, "a sound"); await pause(60); assert.equal(notes.length, 1); assert.ok(!rang()[0].includes("npm") && !rang()[0].includes("Trip"));
  refuse = true; host.alert(news); await until(() => notes.length === 2, "a notification after all"); refuse = false; host.alert({ ...news, id: "another" }); await until(() => notes.length === 3, "not on the Lock Screen");
  await phone.ask("away", { on: false }); host.alert(news); await until(() => notes.length === 4, "open again");
  phone.stop(); // the app is closed; the button still works
  const res = await fetch(`http://127.0.0.1:${relay.port}/r/${phone.p.room}/tap`, { method: "POST", body: JSON.stringify({ id, data: lock({ do: "approve", n: "n1", x: "npm test" }, k, id, "up") }) }); assert.equal(res.status, 200);
  const r = unlock((await res.json()).data, k, id, "up-reply"); assert.equal(r.ok, true); assert.equal(did.length, 1); assert.equal(did[0].decision, "allow-once"); assert.equal(unlock(r.s, k, id, "down").p, "work");
  const n = got.length; host.remove(host.phones()[0].id); await until(() => got.slice(n).some((b) => JSON.parse(b).aps.event === "end"), "gone from a phone that was removed");
});
