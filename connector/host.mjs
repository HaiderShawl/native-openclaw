// The computer's side of the relay: pairs phones, sends them live state, and carries out what they ask.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makePairCode, newIdentity, open, prove, randomId, same, seal, ticketId, verify } from "@native/shared";
import { RelayLink } from "@native/shared/link";
import { isToken, newPhonePush, sendPush, toPush } from "./alerts.mjs";
import { bytes } from "./history.mjs";
import { createProgress } from "./progress.mjs";

const MAX_PHONES = 20; // the mailbox lets in no more than this
const WORDS_MS = 600; // how often a phone gets what an agent is writing. The mailbox allows about 5 messages a second for everyone together
const PIECE = 200_000; // bytes of chats in one update; the mailbox carries at most 512 KB, and locking adds a third
const DEFAULT_FILE = path.join(os.homedir(), ".native-connector", "host.json");

// Only what can be seen: hidden characters could change what a terminal shows.
const nameOf = (v) => String(v || "").replace(/[\p{C}\u2028\u2029]+/gu, " ").replace(/ {2,}/g, " ").trim().slice(0, 40) || "Phone";
function write(file, me) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file + ".new", JSON.stringify(me, null, 2), { mode: 0o600 }); fs.renameSync(file + ".new", file); }
/** This computer's ID and its paired phones, made the first time. A damaged file is set aside, instead of failing at every start. */
export function loadHost(file = DEFAULT_FILE, log = () => {}) {
  let me = null;
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, "utf8"); // not readable at all says nothing about what's in it, so that still fails
    try { const v = JSON.parse(text), { signPub, boxPub, boxKey } = v.identity; if (verify(signPub, prove(v.identity, "check", signPub, "host"), "check", signPub, "host") && Array.isArray(v.phones) && v.phones.every((p) => typeof p?.sign === "string" && typeof p.box === "string") && open(seal("ok", boxPub, boxKey), boxPub, boxKey) === "ok") me = v; } catch {}
    if (me) for (const p of me.phones) p.name = nameOf(p.name);
    else { fs.renameSync(file, file + ".damaged"); log("the list of paired phones was damaged and has been set aside. Pair your phones again"); }
  }
  me ??= { identity: newIdentity(), phones: [] }; write(file, me); return me;
}

/** Several very long commands or questions waiting at once wouldn't fit. Then some show only their start, and can't be approved or answered from the phone. */
export function fitNeeds(view, max = 120_000) {
  if (bytes(view.needs ?? []) <= max) return view;
  let size = 0; return { ...view, needs: view.needs.map((n) => { const b = bytes(n); if (size + b <= max) { size += b; return n; } const s = { ...n, ...(n.type === "approval" ? { cut: true } : { elsewhere: true, questions: (n.questions ?? []).slice(0, 1).map((q) => ({ ...q, text: String(q.text ?? "").slice(0, 300), options: [] })) }), ...(n.command ? { command: n.command.slice(0, 300) } : {}), ...(n.detail ? { detail: n.detail.slice(0, 300) } : {}) }; size += bytes(s); return s; }) };
}

export function createHost({ relay, publicRelay = relay, file = DEFAULT_FILE, computer = "OpenClaw", getView, getWords = () => null, getTrack = () => null, actions, log = () => {} }) {
  const me = loadHost(file, log), save = () => write(file, me);
  const live = new Map(); // phone -> { s, h, seen, n, can, sent, watch, told, away }. h: see receive. sent: what it already knows, so only changes need sending. watch: the chat it has open. told: which of the words being written there it has. away: the app was just left, though its connection may last a little longer
  let invite = null, pending = null, apple = false, rings = false; // apple: this mailbox can update Lock Screens. rings: with a sound too
  const pushes = new Map(); // updates on their way to Apple, by ID
  /** Throws, and sends nothing, when it's more than the mailbox can carry. */
  const say = (phone, value) => { const c = live.get(phone.sign); if (!c) return false; const ok = link.message({ ...value, ...(value.type === "state" ? { h: c.h } : {}), s: c.s, n: c.n + 1 }, { to: phone.sign, theirBoxPub: phone.box }); c.n++; return ok; };
  const allow = () => link.raw({ t: "phones", list: me.phones.map((p) => p.sign) });
  const ticket = () => invite && link.raw({ t: "ticket", id: ticketId(invite.secret), until: invite.expiresAt });

  const link = new RelayLink({ url: relay, identity: me.identity, room: me.identity.signPub, role: "host",
    onDown: (why) => { if (live.size || link.wasReady) log("relay: lost", why); link.wasReady = false; live.clear(); for (const p of pushes.values()) p.no(new Error("the mailbox connection dropped")); pushes.clear(); },
    onError: (e) => log("relay message failed:", e.message),
    onMessage: (m) => {
      if (m.t === "ready") { link.wasReady = true; apple = m.apple === 1; rings = apple && m.ring === 1; log("relay: connected"); allow(); ticket(); if (apple) { progress.sync(); progress.changed(); } }
      if (m.t === "pushed") { pushes.get(m.id)?.yes(m); pushes.delete(m.id); }
      if (m.t === "tap") progress.tap(m.act, m.data).catch(() => null).then((data) => link.raw({ t: "tapped", id: m.id, ...(data ? { data } : {}) }));
      if (m.t === "phone" && !m.online) live.delete(m.id);
      if (m.t === "msg") receive(m).catch((e) => log("phone message failed:", e.message));
    } });

  async function receive(m) {
    const phone = me.phones.find((p) => p.sign === m.from);
    if (!phone) return tryPair(m);
    const v = link.read(m.data, phone.box);
    if (!v || typeof v.s !== "string" || !Number.isInteger(v.n)) return;
    if (v.type === "hello" && v.n === 1 && live.get(phone.sign)?.s !== v.s && !seen.has(v.s)) { seen.add(v.s); if (seen.size > 5000) seen.delete(seen.values().next().value); live.set(phone.sign, { s: v.s, h: randomId(), seen: 1, n: 0, can: v.can === 1, sent: null }); met(phone); return void update(phone, snapshot()); }
    const c = live.get(phone.sign);
    if (!c || c.s !== v.s || v.n <= c.seen) return; // old or repeated
    c.seen = v.n;
    if (v.type === "again") { c.sent = null; update(phone, snapshot()); c.told = null; return tellWords(phone, c); }
    // Every visit gets a new random value (h), sent locked to the phone, and each request must carry it back.
    // So a request recorded on the way and sent again later, even after a restart here, does nothing.
    if (typeof c.h !== "string" || v.h !== c.h) { log("refused a request without this visit's proof:", phone.name); return void say(phone, { type: "reply", re: m.id, ok: false, message: "This copy of the app is out of date. Close Native and open it again." }); }
    const act = v.type === "watch" ? () => { c.watch = typeof v.key === "string" ? v.key.slice(0, 400) : null; c.told = null; tellWords(phone, c); return true; } : v.type === "away" ? () => { c.away = v.on === true; return true; } : v.type === "lock" ? () => { if (!apple && v.id !== null) throw new Error("This mailbox can't update the Lock Screen"); return progress.set(phone, v); } : v.type === "alerts" ? () => setAlerts(phone, v) : v.type === "leave" ? () => true : v.type === "remove-phone" ? () => dropOther(phone, v.id) : Object.hasOwn(actions, v.type) ? actions[v.type] : null;
    let reply; try { if (!act) throw new Error("This version can't do that yet"); reply = { ok: true, result: await act(v) }; } catch (e) { reply = { ok: false, message: e.message }; }
    try { say(phone, { type: "reply", re: m.id, ...reply }); }
    catch (e) { if (!e.tooBig) throw e; log("answer too big to send:", v.type); say(phone, { type: "reply", re: m.id, ok: false, message: "That's too big to show on the phone" }); }
    if (v.type === "leave") { log("left:", phone.name); remove(phone.sign); }
  }
  function remove(id) { const p = me.phones.find((x) => x.sign === id); if (p) progress.leave(p); me.phones = me.phones.filter((p) => p.sign !== id); live.delete(id); recent.delete(id); save(); allow(); changed(); }
  function dropOther(phone, id) {
    const p = me.phones.find((x) => x.sign === id); if (!p) throw new Error("That phone is no longer connected");
    if (p === phone) throw new Error("To disconnect this phone, use Disconnect this phone");
    log("removed by another phone:", p.name); remove(id); return true;
  }
  /** What every phone is told about the others, so a stranger's would be noticed. */
  const others = () => me.phones.map((p) => ({ id: p.sign, name: p.name, pairedAt: p.pairedAt, seenAt: p.seenAt ?? p.pairedAt, online: live.has(p.sign) }));
  /** When a phone was last here, to the hour. It decides who makes room when the list is full. */
  function met(phone) { if (Date.now() - (phone.seenAt ?? 0) > 3600_000) { phone.seenAt = Date.now(); save(); } }
  const idle = () => me.phones.filter((p) => !live.has(p.sign)).sort((a, b) => (a.seenAt ?? a.pairedAt) - (b.seenAt ?? b.pairedAt));

  /** What phones should see now. Each chat is written out once, however many phones there are. */
  function snapshot() {
    const view = { ...fitNeeds(getView()), phones: others(), ...(apple ? { lock: true } : {}) }, { jobs, now, link: l, ...rest } = view, { lastHeardAt: heard = null, ...about } = l;
    return { view, now, heard, rest, jobs: new Map(jobs.map((j) => [j.key, { j, text: JSON.stringify(j) }])), restText: JSON.stringify(rest), linkText: JSON.stringify(about) };
  }
  /** Splits chats so that each part fits in one message. */
  function pieces(list) { const out = [[]]; let size = 0; for (const x of list) { const n = Buffer.byteLength(x.text); if (size + n > PIECE && out.at(-1).length) { out.push([]); size = 0; } size += n; out.at(-1).push(x.j); } return out; }
  /** Sends one phone what it doesn't know yet. beat: also say so when nothing changed, which shows we're still here. */
  function update(phone, s, beat = true) {
    const c = live.get(phone.sign); if (!c) return;
    if (!c.can) return void say(phone, { type: "state", view: { ...s.view, jobs: pieces(s.jobs.values())[0] } }); // an older app takes only full updates
    if (!c.sent) {
      const [first, ...more] = pieces(s.jobs.values());
      say(phone, { type: "state", view: { ...s.view, jobs: first } });
      for (const jobs of more) say(phone, { type: "change", now: s.now, jobs });
    } else {
      const jobs = [...s.jobs].filter(([k, x]) => c.sent.jobs.get(k) !== x.text).map(([, x]) => x), gone = [...c.sent.jobs.keys()].filter((k) => !s.jobs.has(k));
      const rest = c.sent.rest !== s.restText, about = c.sent.link !== s.linkText;
      if (!jobs.length && !gone.length && !rest && !about && !beat) return;
      const [first, ...more] = pieces(jobs);
      say(phone, { type: "change", now: s.now, heard: s.heard, ...(about ? { link: s.view.link } : {}), ...(rest ? { rest: s.rest } : {}), ...(gone.length ? { gone } : {}), ...(first.length ? { jobs: first } : {}) });
      for (const part of more) say(phone, { type: "change", now: s.now, jobs: part });
    }
    c.sent = { jobs: new Map([...s.jobs].map(([k, x]) => [k, x.text])), rest: s.restText, link: s.linkText };
  }
  /** Sends one phone what was written since last time, in the chat it has open. */
  function tellWords(phone, c) {
    if (live.get(phone.sign) !== c || !c.watch || c.writing) return;
    const w = getWords(c.watch), t = c.told, key = c.watch;
    if (t && t.id === (w?.id ?? null) && t.text === (w?.text ?? "")) return;
    const on = w && t?.id === w.id && w.text.startsWith(t.text) ? t.text.length : 0;
    try { say(phone, w ? { type: "words", key, id: w.id, from: on, text: w.text.slice(on) } : { type: "words", key, id: null }); } catch (e) { return log("couldn't send words:", e.message); }
    c.told = { id: w?.id ?? null, text: w?.text ?? "" };
    c.writing = setTimeout(() => { c.writing = null; tellWords(phone, c); }, WORDS_MS); c.writing.unref?.();
  }
  /** What an agent is writing in this chat changed. */
  const words = (key) => { for (const p of me.phones) { const c = live.get(p.sign); if (c?.watch === key) tellWords(p, c); } };
  const seen = new Set();
  const progress = createProgress({ phones: () => me.phones, save, getView, track: getTrack, act: actions, log,
    say: (phone, v) => { try { say(phone, v); } catch {} },
    taps: (list) => { if (apple) link.raw({ t: "taps", list }); },
    apple: (push) => new Promise((yes, no) => { const id = randomId(), t = setTimeout(() => { pushes.delete(id); no(new Error("no answer from the mailbox")); }, 15_000), end = (f) => (v) => { clearTimeout(t); f(v); }; if (!apple || !link.raw({ t: "push", id, ...push })) return end(no)(new Error("not connected to the mailbox")); pushes.set(id, { yes: end(yes), no: end(no) }); }) });
  function setAlerts(phone, { token, salt, preview, quiet }) {
    if (token !== null && (!isToken(token) || typeof salt !== "string" || !/^[0-9a-f]{32}$/.test(salt))) throw new Error("This phone's alert address isn't valid");
    const hush = Array.isArray(quiet) ? [...new Set(quiet.filter((k) => typeof k === "string" && k.length <= 300))].slice(-500) : []; // chats this phone hides alerts from
    const before = JSON.stringify(phone.push ?? null), now = token === null ? null : { token, salt, ...(preview === true ? { preview } : {}), ...(hush.length ? { quiet: hush } : {}) };
    // One phone has one address. An older pairing that still has it would send every alert twice.
    let moved = false; if (now) for (const p of me.phones) if (p !== phone && p.push?.token === token) { delete p.push; moved = true; } if (moved) save();
    if (JSON.stringify(now) !== before) { if (now) phone.push = now; else delete phone.push; save(); log("alerts", now ? "on:" : "off:", phone.name); }
    return { on: !!now };
  }
  const recent = new Map(); // phone -> when it was last alerted, so a runaway agent can't ring all night
  function alert(what) {
    for (const phone of me.phones) if (phone.push) {
      if (what.what === "reply" && phone.push.quiet?.includes(what.key)) continue; // hidden, but not when it needs an answer or failed
      const now = Date.now(), times = (recent.get(phone.sign) ?? []).filter((t) => now - t < 10 * 60_000), used = phone.push;
      if (times.length >= 30) { log("too many alerts, skipped one"); continue; }
      recent.set(phone.sign, [...times, now]);
      const notify = () => sendPush(toPush(what, used), { log }).then((r) => { if (r === "gone" && phone.push === used) { delete phone.push; save(); log("alerts off, the phone no longer takes them:", phone.name); } }).catch((e) => log("alert failed:", e.message));
      // Told once: when the Lock Screen already shows this, it makes the sound itself. Not while the app is open, where that isn't seen or heard.
      const c = live.get(phone.sign), rung = rings && (!c || c.away) ? progress.ring(phone, what) : null;
      if (rung) rung.then((ok) => { if (!ok && phone.push) notify(); }); else notify();
    }
  }
  function tryPair(m) {
    const [box, data] = String(m.data).split(".");
    const v = invite && data && open(data, box, me.identity.boxKey);
    if (!v || v.type !== "pair" || v.sign !== m.from || !same(v.secret, invite.secret) || invite.expiresAt < Date.now()) return log("pairing refused");
    invite = null; link.raw({ t: "ticket" }); // one use only
    const device = typeof v.device === "string" && /^[0-9a-f]{32}$/.test(v.device) ? v.device : null;
    const phone = { sign: m.from, box, name: nameOf(v.name), pairedAt: Date.now(), ...(device ? { device } : {}) };
    // The same phone pairing again takes its old place. When the list is full, the phone that's been away longest makes room.
    const out = new Set(device ? me.phones.filter((p) => p.device === device) : []); for (const p of idle()) { if (me.phones.length - out.size < MAX_PHONES) break; out.add(p); }
    if (me.phones.length - out.size >= MAX_PHONES) return log("pairing refused: too many phones");
    me.phones = me.phones.filter((p) => !out.has(p)); for (const p of out) { progress.leave(p); live.delete(p.sign); recent.delete(p.sign); log("made room by removing:", p.name); }
    me.phones.push(phone); save(); allow(); live.set(phone.sign, { s: v.s, h: randomId(), seen: 0, n: 0 });
    log("paired:", phone.name); say(phone, { type: "paired", computer }); changed();
    for (const p of me.phones) if (p !== phone && p.push) sendPush(newPhonePush(p.push), { log }).catch((e) => log("alert failed:", e.message));
  }
  const pushAll = (beat = false) => { if (!beat) pending = null; if (!live.size) return;
    let s; try { s = snapshot(); } catch (e) { return log("couldn't update phones:", e.message); }
    for (const p of me.phones) try { update(p, s, beat); } catch (e) { log("couldn't update a phone:", e.message); } };
  function changed() { pending ??= setTimeout(() => { pushAll(); if (apple) progress.changed(); }, 350); }
  const beat = setInterval(() => pushAll(true), 4000);
  link.start();
  return {
    alert,
    changed,
    words,
    invite() { if (me.phones.length >= MAX_PHONES && !idle().length) throw new Error(`${MAX_PHONES} phones are already connected. Remove one first`); invite = { secret: randomId(32), expiresAt: Date.now() + 10 * 60_000 }; if (!ticket()) { invite = null; throw new Error("Can't reach Native's mailbox yet. Check this computer's internet connection, then try again in a minute"); }
      return { code: makePairCode({ relay: publicRelay, room: me.identity.signPub, boxPub: me.identity.boxPub, ...invite }), expiresAt: invite.expiresAt }; },
    phones: () => me.phones.map((p) => ({ id: p.sign, name: p.name, pairedAt: p.pairedAt, online: live.has(p.sign), alerts: !!p.push })),
    remove,
    /** The ID the mailbox knows this computer by. Not a secret. */
    room: me.identity.signPub,
    get relayUp() { return link.ready; },
    stop() { clearInterval(beat); clearTimeout(pending); progress.stop(); link.stop(); },
  };
}
