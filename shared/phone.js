// The phone's side: pairing, live state, and what we can honestly say about it.
import { newIdentity, randomId, readPairCode, ticketId } from "./index.js";
import { RelayLink } from "./link.js";

export const FRESH_MS = 12_000;

/** What to tell the person about the connection. Each place it can break gets its own words. */
export function connection(s, now, late = false) { // late: it has taken so long that something must be wrong
  const heard = s.heardAt ? { lastHeardAt: s.heardAt } : {};
  if (s.removed) return { kind: "down", label: "This phone was removed", detail: "To connect it again, make a new code where OpenClaw runs.", ...heard };
  if (!s.relayUp) { const lost = late || (s.everUp && !s.waking); return { kind: lost ? "down" : "wait", label: lost ? "No connection" : "Connecting", detail: lost ? "Can't reach our service. Check your signal." : null, ...heard }; }
  if (s.hostOnline === false) return { kind: "down", label: "Can't reach OpenClaw", detail: "The computer it runs on may be off, asleep or offline.", lastHeardAt: Math.max(s.heardAt ?? 0, s.hostSeenAt ?? 0) || undefined };
  if (!s.view || now - s.heardAt > FRESH_MS) return { kind: "wait", ...(late ? { label: "OpenClaw isn't answering", detail: "It may be busy or starting up. This keeps trying." } : { label: "Waiting for your computer", detail: null }), ...heard };
  const l = s.view.link;
  return { kind: l.kind, label: l.label, detail: null, lastHeardAt: l.lastHeardAt ? l.lastHeardAt - s.offset : undefined };
}
/** Jobs as they may be shown right now: nothing keeps a live status once contact is lost. calm: contact is only just being made, so what was known still stands. */
export function jobsNow(s, live, calm = live) {
  if (!s.view) return { jobs: [], needs: [], recent: [], phones: [] };
  const t = (v) => (typeof v === "number" ? v - s.offset : v);
  const now = Date.now();
  return {
    jobs: s.view.jobs.map((j) => ({ ...j, canStop: live && !!j.canStop, startedAt: t(j.startedAt), endedAt: t(j.endedAt), lastSignalAt: t(j.lastSignalAt), replyAt: t(j.replyAt), ...(j.snoozedUntil ? { snoozedUntil: t(j.snoozedUntil) } : {}),
      ...(calm || j.kind === "unsure" ? {} : { kind: "unsure", label: ["done", "failed", "stopped", "idle"].includes(j.kind) ? `Was: ${j.label}` : `Not sure (was: ${j.label})` }) })),
    needs: s.view.needs.map((n) => ({ ...n, expiresAt: t(n.expiresAt), canAnswer: live && n.canAnswer && t(n.expiresAt) > now })),
    recent: (s.view.recent ?? []).map((r) => ({ ...r, at: t(r.at) })),
    phones: (s.view.phones ?? []).map((p) => ({ ...p, pairedAt: t(p.pairedAt), seenAt: t(p.seenAt) })),
  };
}

/** The last full view, with an update added: changed chats replaced, new ones added, gone ones removed. */
export function withChange(view, v) {
  let jobs = view.jobs;
  if (v.jobs || v.gone) {
    const next = new Map(jobs.map((j) => [j.key, j]));
    for (const k of v.gone ?? []) next.delete(k);
    for (const j of v.jobs ?? []) next.set(j.key, j);
    jobs = [...next.values()];
  }
  const link = v.link ?? view.link;
  return { ...view, ...v.rest, link: v.heard === undefined ? link : { ...link, lastHeardAt: v.heard }, jobs, now: v.now };
}

export class Phone {
  #link; #n = 0; #waiting = new Map(); #session = randomId(); #lastN = 0; #changes = false;
  #proof = null; #open = false; #held = []; #watch = null; // proof: the computer's value for this visit, which every request carries back
  /** saved: { view, heardAt, offset } from last time, shown until there is something newer. */
  constructor(pairing, onChange, saved = null) {
    this.p = pairing; this.onChange = onChange;
    this.state = { relayUp: false, everUp: false, hostOnline: null, hostSeenAt: null, view: null, heardAt: null, offset: 0, removed: false, waking: false, ...saved };
  }
  #set(patch) { this.state = { ...this.state, ...patch }; this.onChange?.(this.state); }
  start() {
    this.#link = new RelayLink({ url: this.p.relay, identity: this.p.identity, room: this.p.room, role: "phone", ticket: this.p.ticket,
      onMessage: (m) => this.#on(m),
      onDown: (why) => { this.#fail("The connection dropped. It may or may not have arrived."); this.#set({ relayUp: false, waking: why === "waking", ...(why === "not-paired" ? { removed: true } : {}) }); } }).start();
    return this;
  }
  stop() { this.#link?.stop(); this.#fail("Stopped"); }
  wake() { this.#link?.wake(); }
  #fail(message) { this.#held = []; for (const w of this.#waiting.values()) { clearTimeout(w.t); w.no(w.sent ? new Error(message) : Object.assign(new Error("Not connected, so nothing was sent."), { notSent: true })); } this.#waiting.clear(); }
  #say(value, id = randomId()) { return this.#link.message({ ...value, ...(this.#proof ? { h: this.#proof } : {}), s: this.#session, n: ++this.#n }, { theirBoxPub: this.p.boxPub, id }) && id; }
  #fresh() { this.#session = randomId(); this.#n = 0; this.#lastN = 0; this.#changes = false; this.#proof = null; this.#open = false; } // a new session makes every older message worthless
  #hello() { this.#say({ type: "hello", can: 1 }); } // can 1: understands updates that carry only what changed
  #look() { if (this.#watch && this.#open) this.#say({ type: "watch", key: this.#watch.key }); }
  /** Follow the words being written in one chat. onWords(w): { id, text }, or null once there are none, which also means the finished message can be loaded. Returns how to stop. */
  watch(key, onWords) {
    const w = this.#watch = { key, onWords, now: null }; this.#look();
    return () => { if (this.#watch !== w) return; this.#watch = null; if (this.#open) this.#say({ type: "watch", key: null }); };
  }
  #words(v) {
    const w = this.#watch; if (!w || w.key !== v.key) return;
    const had = w.now?.id === v.id ? w.now.text : "";
    if (v.id !== null && v.from > had.length) return; // the start is missing; it was asked for again
    w.now = v.id === null ? null : { id: v.id, text: had.slice(0, v.from) + v.text }; w.onWords(w.now);
  }
  #on(m) {
    if (m.t === "ready") {
      this.#fresh();
      this.#set({ relayUp: true, everUp: true, waking: false, hostOnline: m.host, hostSeenAt: m.hostSeenAt });
      if (m.host && !this.p.ticket) this.#hello();
      this.onReady?.(m);
    } else if (m.t === "host") {
      this.#set({ hostOnline: m.online, hostSeenAt: m.hostSeenAt ?? this.state.hostSeenAt });
      // The computer restarted while we stayed connected: it has forgotten us, so start over with it.
      if (m.online && !this.p.ticket) { this.#fail("The connection dropped. It may or may not have arrived."); this.#fresh(); this.#hello(); }
    } else if (m.t === "msg" && m.from === "host") {
      const v = this.#link.read(m.data, this.p.boxPub);
      if (!v || v.s !== this.#session || !(v.n > this.#lastN)) return; // forged, old or repeated
      const missed = this.#changes && v.n !== this.#lastN + 1; this.#lastN = v.n;
      // One update never arrived, so what we'd be adding to is no longer right. Ask for everything again.
      if (missed && v.type !== "state") this.#say({ type: "again" });
      if (v.type === "state") {
        const first = !this.#open; this.#proof = v.h ?? null; this.#open = true; const held = this.#held; this.#held = [];
        this.#set({ view: v.view, heardAt: Date.now(), offset: v.view.now - Date.now() }); for (const go of held) go(); if (first) this.#look();
      }
      if (v.type === "change" && this.state.view) { this.#changes = true; const view = withChange(this.state.view, v); this.#set({ view, heardAt: Date.now(), offset: view.now - Date.now() }); }
      if (v.type === "words") this.#words(v);
      if (v.type === "progress") this.onProgress?.(v); // what the Lock Screen should show
      if (v.type === "paired") this.onPaired?.(v);
      if (v.type === "reply") { const w = this.#waiting.get(v.re); if (w) { this.#waiting.delete(v.re); clearTimeout(w.t); v.ok ? w.yes(v.result) : w.no(new Error(v.message)); } }
    }
  }
  /** Ask the connector something. Fails loudly rather than pretending. */
  ask(type, body = {}, ms = 15_000) {
    return new Promise((yes, no) => {
      const id = randomId();
      const t = setTimeout(() => { this.#waiting.delete(id); no(w.sent ? new Error("No confirmation yet. It may or may not have arrived.") : Object.assign(new Error("Your computer didn't answer, so nothing was sent."), { notSent: true })); }, ms), w = { yes, no, t, sent: false };
      this.#waiting.set(id, w);
      const go = () => {
        if (!this.#waiting.has(id)) return; // gave up waiting
        let why = null; try { if (!this.#say({ type, ...body }, id)) why = "Not connected, so nothing was sent."; else w.sent = true; } catch (e) { why = e.message; }
        if (why) { clearTimeout(t); this.#waiting.delete(id); no(Object.assign(new Error(why), { notSent: true })); }
      };
      // Just connected: the computer's value for this visit comes with its first update, so wait for that.
      if (this.#open || !this.#link?.ready) go(); else this.#held.push(go);
    });
  }
  pairHello(secret, name, device) { return this.#link.raw({ t: "msg", id: randomId(), data: `${this.p.identity.boxPub}.` + sealPair(this, secret, name, device) }); }
  get session() { return this.#session; }
}
import { seal } from "./index.js";
const sealPair = (ph, secret, name, device) => seal({ type: "pair", secret, name, ...(device ? { device } : {}), sign: ph.p.identity.signPub, s: ph.session }, ph.p.boxPub, ph.p.identity.boxKey);

/** Trade a one-time code for a lasting pairing. Returns what the phone must store.
 *  device: an ID this phone keeps, so pairing again replaces its old pairing instead of adding one. */
export function pair(code, name, ms = 20_000, device = null) {
  const c = readPairCode(code);
  if (!c) return Promise.reject(new Error("That code isn't valid. Copy the whole code and try again."));
  if (c.expiresAt < Date.now()) return Promise.reject(new Error("That code has expired. Make a new one with the second command."));
  const saved = { relay: c.relay, room: c.room, boxPub: c.boxPub, identity: newIdentity() };
  return new Promise((yes, no) => {
    const ph = new Phone({ ...saved, ticket: ticketId(c.secret) }, (s) => { if (s.removed) end(no, new Error("That code was already used or has expired.")); });
    const t = setTimeout(() => end(no, new Error(ph.state.everUp ? "Your OpenClaw didn't answer. Check that it's running, then make a new code." : "Can't reach our service. Check your signal.")), ms);
    const end = (fn, v) => { clearTimeout(t); ph.stop(); fn(v); };
    ph.onReady = () => ph.pairHello(c.secret, name, device);
    ph.onPaired = (v) => end(yes, { ...saved, computer: v.computer });
    ph.start();
  });
}
