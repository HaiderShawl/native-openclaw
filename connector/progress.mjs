// Progress on the iPhone's Lock Screen: what it says, how it's locked, and what its buttons may do.
// Updates travel through the mailbox and Apple, and neither can read them: the phone makes a new key for each one and sends it here locked.
import crypto from "node:crypto";
import { snip } from "./alerts.mjs";
import { SILENT } from "./history.mjs";

const LONGEST = 8 * 3600_000; // iPhone takes it off the Lock Screen after this long
const SETTLE = 4000; // a finished chat may start on the next message at once
const GRACE = 45_000; // a chat that was only just written to may still look finished from last time
const STEP_GAP = 6000; // Apple slows down whoever sends small changes too often
const SHORT = 5 * 60, LONG = 4 * 3600 - 60; // seconds a finished one stays. Longer when it's the only thing that told the person; iPhone allows 4 hours
const STALE = 20 * 60, AGAIN = 9 * 60_000; // when it counts as out of date, and how often we say it still holds
const b64 = (b) => b.toString("base64url"), cut = (s, n) => { const a = [...String(s ?? "").replace(/\s+/g, " ").trim()]; return a.length > n ? `${a.slice(0, n - 1).join("").trimEnd()}…` : a.join(""); };
export const isKey = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
const isId = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(v);
export const isApple = (v) => typeof v === "string" && /^[0-9a-f]{32,400}$/.test(v);

/** way: "down" to the phone, "up" from it, so neither can be played back as the other. */
export function lock(value, key, id, way) { const n = crypto.randomBytes(12), c = crypto.createCipheriv("chacha20-poly1305", Buffer.from(key, "base64url"), n, { authTagLength: 16 }); c.setAAD(Buffer.from(`native-lock-v1|${id}|${way}`)); return b64(Buffer.concat([n, c.update(JSON.stringify(value), "utf8"), c.final(), c.getAuthTag()])); }
export function unlock(data, key, id, way) {
  try { const all = Buffer.from(String(data), "base64url"), d = crypto.createDecipheriv("chacha20-poly1305", Buffer.from(key, "base64url"), all.subarray(0, 12), { authTagLength: 16 }); d.setAAD(Buffer.from(`native-lock-v1|${id}|${way}`)); d.setAuthTag(all.subarray(-16)); return JSON.parse(Buffer.concat([d.update(all.subarray(12, -16)), d.final()]).toString("utf8")); } catch { return null; }
}

/** What an agent is doing, without names of files or commands: anyone near the phone can read it. */
export function stepNow(name) {
  const n = String(name ?? "");
  if (["progress_card", "message", "wait", "ask_user"].includes(n)) return null;
  if (/^web_?search$/i.test(n)) return "Searching the web";
  if (/^web_?fetch$/i.test(n) || /browser/i.test(n)) return "Reading a web page";
  if (/^(bash|shell|exec|process)$/i.test(n)) return "Running a command";
  if (n === "read") return "Reading a file"; if (/^(write|edit|apply_patch)$/i.test(n)) return "Changing a file";
  if (n === "native_draft") return "Writing a draft";
  return "Using a tool";
}
/** How far each busy chat is: what the agent does right now, how much it has done, and its own checklist (OpenClaw's progress card) when it keeps one. */
export function createTracks() {
  const all = new Map(), of = (key) => { const t = all.get(key); if (t && !t.over) return t; const n = { doing: null, acts: 0, plan: null }; all.set(key, n); if (all.size > 200) all.delete(all.keys().next().value); return n; };
  return {
    get: (key) => all.get(key) ?? null, clear: () => all.clear(),
    /** Something the agent did. Returns whether there is anything new to show. */
    did(key, doing, act = true) { if (!doing) return false; const t = of(key), fresh = act || t.doing !== doing; t.at = Date.now(); t.doing = doing; if (act) t.acts++; return fresh; },
    card(key, card) { const t = of(key), plan = planOf(card); t.at = Date.now(); if (plan?.done !== t.plan?.done || plan?.total !== t.plan?.total) t.acts = 0; t.plan = plan && { ...plan, at: t.at }; },
    over(key) { const t = all.get(key); if (t) t.over = true; }, // still shown until OpenClaw says the chat is done; the next run starts anew
  };
}
/** An agent's checklist in numbers. A count it gives itself ("12 of 30") says more than the steps, so that goes first. */
export function planOf(card) {
  const steps = Array.isArray(card?.steps) ? card.steps : [], now = steps.find((s) => s.status === "in_progress") ?? steps.find((s) => s.status === "pending"), tag = /^\s*<progress\b[^>]*>/i.exec(card?.markdown ?? "")?.[0], num = (k) => Number(new RegExp(`\\b${k}="(\\d{1,6})"`).exec(tag ?? "")?.[1] ?? NaN), done = num("value"), total = num("max"), step = now?.step ?? null;
  if (total >= 2 && done >= 0 && done <= total) return { done, total, step, count: true };
  return steps.length >= 2 ? { done: steps.filter((s) => s.status === "completed").length, total: steps.length, step } : null;
}
/** Where the marker stands, from 0 to 1. With a checklist, by what is ticked off. Without one, it moves on a little less each time the agent does something, and no number is shown.
 *  since: when this run began, so nothing is left over from the one before. */
export function placeOf(track, since) {
  const t = track && !(track.at < since - 1500) ? track : null, some = 1 - 0.82 ** (t?.acts ?? 0), plan = t?.plan && !(t.plan.at < since - 1500) ? t.plan : null, two = (f) => Math.round(Math.min(0.95, Math.max(0.05, f)) * 100) / 100;
  if (!plan) return { f: two(0.06 + 0.7 * some), doing: t?.doing ?? null };
  const { done, total, step, count } = plan, left = done < total;
  return { f: two((done + (left ? (count ? 0 : 0.15 + 0.7 * some) : 0)) / total), doing: t.doing, step: left ? step : null, sub: count ? `${done} of ${total} done` : `Step ${Math.min(done + 1, total)} of ${total}`, ...(!count && total <= 8 ? { seg: total } : {}) };
}
/** What can be answered right there. A Lock Screen has room for only a few lines, so only something that surely fits whole gets an Approve button. The rest opens the app. */
/** How many lines a text takes. An iPhone moves a whole word to the next line, and may also break after a slash, a dash or the like. We can't know which, so the worst of them counts. */
const BREAKS = [/\s/, /[\s/]/, /[\s-]/, /[\s/-]/, /[^\w]/];
function linesOf(text, wide, stop) {
  let n = 1, col = 0, word = 0; // col: how full the line is, spaces included. word: what can't be split from here on
  const put = () => { if (!word) return; if (col && col + word > wide) { n++; col = 0; } n += Math.ceil(word / wide) - 1; col += word - (Math.ceil(word / wide) - 1) * wide; word = 0; };
  for (const c of text) if (/\s/.test(c)) { put(); if (++col > wide) { n++; col = 1; } } else { word++; if (stop.test(c)) put(); }
  put(); return n;
}
const fits = (t, wide) => (!t ? 0 : /^[\x20-\x7e]*$/.test(t) ? Math.max(...BREAKS.map((b) => linesOf(t, wide, b))) : 99), ROOM = [34, 14, 9]; // ROOM: the longest answer, with one, two or three side by side
export function askOf(n, preview) {
  if (n.type === "approval") {
    const facts = new Map(n.facts ?? []), plain = [...facts.keys()].every((k) => ["Runs on", "Folder", "Program"].includes(k)) && !n.detail && ["gateway", "sandbox", undefined].includes(facts.get("Runs on")), where = [...facts.values()].join(" · "), x = n.command ?? "";
    const whole = preview && plain && !n.cut && !!x.trim() && fits(x, 38) + fits(where.replaceAll("·", "-"), 46) <= 3;
    return { p: "approval", n: n.id, l: whole ? "Wants to run a command" : "Needs your approval", ...(whole ? { x, w: where || null, ok: true } : {}) };
  }
  const q = n.questions?.[0], most = ROOM[(q?.options.length ?? 0) - 1], whole = preview && n.questions?.length === 1 && !n.elsewhere && !n.detail && !q.multi && fits(q.text ?? "", 40) <= 2 && !!most && q.options.every((o) => o.label.length <= most && !o.description);
  return { p: "question", n: n.id, l: "Has a question for you", ...(preview && q ? { x: whole ? q.text : cut(q.text, 80) } : {}), ...(whole ? { o: q.options.map((o) => o.label), ok: true } : {}) };
}
/** g: these are our own general words, not the agent's, so they may stay readable when the iPhone hides what's private.
 *  One line for all the chats followed. What needs the person comes first, then what's still going, then how it ended.
 *  chats: [{ key, at }], at being when following began. Returns { s, over }: over once nothing is going on any more. */
export function progressOf(view, chats, { preview, track = () => null, now }) {
  const found = chats.map((c) => {
    const j = view.jobs.find((x) => x.key === c.key), need = view.needs.find((n) => n.sessionKey === c.key && n.open !== false && n.expiresAt > now);
    if (need) return { rank: 0, j, key: c.key, need };
    if (!j) return { rank: view.link.kind !== "live" || now - c.at < GRACE ? 1 : 9, key: c.key, at: c.at }; // without contact, a chat that isn't listed may still be there
    if (["working", "queued", "quiet", "unsure"].includes(j.kind)) return { rank: 1, j, key: c.key, at: j.endedAt >= j.startedAt ? c.at : j.startedAt }; // just started: OpenClaw still gives the times of the run before
    if ((j.endedAt ?? 0) < c.at - 1500 && now - c.at < GRACE) return { rank: 1, j, key: c.key, at: c.at };
    return { rank: j.kind === "failed" ? 2 : 3, j, key: c.key, at: j.endedAt };
  }).sort((a, b) => a.rank - b.rank || (b.at ?? 0) - (a.at ?? 0));
  const top = found[0]; if (!top || top.rank === 9) return { s: null, over: true };
  const { j, key } = top, base = { k: key, a: cut(j?.agent.name ?? "OpenClaw", 30), ...(j?.agent.emoji ? { i: cut(j.agent.emoji, 4) } : {}), ...(preview && j && j.title !== j.agent.name && j.title !== "New chat" ? { c: cut(j.title, 50) } : {}) };
  const busy = found.filter((f) => f.rank === 1).length;
  if (top.need) return { s: { ...base, ...askOf(top.need, preview) }, over: false };
  const place = placeOf(track(key), top.at ?? 0), doing = place.doing ?? "Working on it", step = preview && place.step ? cut(place.step, 60) : null, why = view.link.kind !== "live" ? "Can't reach OpenClaw right now" : j?.kind === "queued" ? "Waiting to start" : null, sub = [place.sub, !why && step && place.doing].filter(Boolean).join(" · ");
  if (top.rank === 1) return { s: { ...base, p: "work", l: why ?? step ?? doing, ...(why || !step ? { g: true } : {}), f: place.f, ...(place.seg ? { seg: place.seg } : {}), ...(sub ? { sub } : {}), ...(top.at ? { at: Math.round(top.at) } : {}), ...(j?.canStop ? { stop: Math.round(top.at ?? 0) } : {}), ...(busy > 1 ? { m: busy - 1 } : {}) }, over: false };
  const failed = j.kind === "failed", stopped = j.kind === "stopped", said = preview && !SILENT.test(j.preview ?? "") ? snip(j.preview) : "";
  return { s: { ...base, p: failed ? "failed" : stopped ? "stopped" : "done", l: failed ? "Couldn't finish" : stopped ? "Stopped" : said || "Finished" }, over: true };
}

/** Follows it for every phone. phones(): the paired ones, each keeping its own in phone.lock. say(phone, value): straight to an open app.
 *  apple(push): through the mailbox. taps(ids): which Lock Screens may send us button presses. */
export function createProgress({ phones, save, say, apple, taps, getView, track, act, log = () => {}, settle = SETTLE, gap = STEP_GAP }) {
  const last = new Map(), timers = new Map(); // by its ID. last: { text, at, sent }
  const ids = () => phones().flatMap((p) => p.lock?.id ?? []);
  const drop = (phone) => { const id = phone.lock?.id; if (!id) return; clearTimeout(timers.get(id)); timers.delete(id); last.delete(id); delete phone.lock; save(); taps(ids()); };
  /** Takes it off the Lock Screen when there's nothing left to tell: the chat is gone, the phone was removed, or it has been there too long. Also through Apple, because the app may be closed. */
  const leave = (phone) => {
    const l = phone.lock; if (!l) return; let was = {}; try { was = JSON.parse(last.get(l.id)?.text ?? "{}"); } catch {}
    send(phone, { k: was.k ?? l.chats.at(-1)?.key ?? "", a: was.a ?? "OpenClaw", ...(was.i ? { i: was.i } : {}), p: "stopped", l: "Stopped" }, true, true, false, true); drop(phone);
  };
  const later = (phone, ms) => { const { id } = phone.lock; clearTimeout(timers.get(id)); const t = setTimeout(() => { timers.delete(id); if (phone.lock?.id === id) look(phone); }, ms); t.unref?.(); timers.set(id, t); };
  const now = (l) => { const at = Date.now(); return progressOf(getView(), l.chats, { preview: l.preview, track, now: at }); };
  /** Each update carries a later time than the one before, because iPhone ignores older ones. ahead: how far the phone's clock is ahead of ours, since it started with its own time. */
  function wrap(l, s) { const m = last.get(l.id) ?? {}; m.t = Math.max(Math.ceil(Date.now() / 1000 + (l.ahead ?? 0)), (m.t ?? 0) + 1); last.set(l.id, m); return { t: m.t, s: lock({ ...s, t: m.t }, l.k, l.id, "down") }; }
  /** ring: with a sound, and only through Apple. Had the app shown it first, iPhone would skip this one as old, and stay silent. Resolves to whether Apple took it. */
  const send = (...a) => deliver(...a).catch((e) => { log("couldn't update a lock screen:", e.message); return false; }); // never throws: this runs inside OpenClaw
  async function deliver(phone, s, end, high, ring = false, now = false) {
    const l = phone.lock, { t, s: sealed } = wrap(l, s), stay = now ? 0 : last.get(l.id).rang ? LONG : SHORT; // now: take it away at once
    if (!ring) say(phone, { type: "progress", id: l.id, ...(now ? {} : { data: sealed }), t, end, ...(end ? { stay } : {}) }); // not "s": every message to a phone already has one
    if (!l.token) return false;
    const { token } = l;
    return apple({ to: token, env: l.env, event: end ? "end" : "update", s: sealed, at: t, stale: t + STALE, ...(end ? { gone: t + stay } : {}), high, ...(ring ? { ring } : {}) }).then((r) => {
      if (r.status === 200) return true; log("lock screen update refused:", r.status, r.reason ?? "");
      if ((r.status === 410 || /DeviceToken|ExpiredToken/.test(r.reason ?? "")) && phone.lock?.token === token) { delete phone.lock.token; save(); }
      return false;
    }, (e) => { log("lock screen update not sent:", e.message); return false; });
  }
  /** Sends what changed, if anything, and sets when to look again. */
  function look(phone) {
    const l = phone.lock; if (!l) return; const t = Date.now(); if (t - l.at > LONGEST) return leave(phone);
    const seen = getView(); if (seen.link.kind !== "live" && !seen.jobs.length) return later(phone, gap); // OpenClaw just started and its chats aren't read yet, so nothing is known
    const { s, over } = now(l), m = last.get(l.id) ?? {}; last.set(l.id, m);
    if (over) {
      const wait = m.rang ? settle * 2 : settle; // once it ends it leaves the Dynamic Island, so give it time to be seen there
      m.over ??= t; if (t - m.over < wait) return later(phone, wait - (t - m.over) + 20);
      if (!s) return leave(phone);
      send(phone, s, true, true); return drop(phone);
    }
    m.over = m.rang = undefined;
    const text = JSON.stringify(s), phase = `${s.p}|${s.n ?? ""}|${s.k}`, turn = phase !== m.phase, since = t - (m.sent ?? 0);
    if (!turn && text !== m.text && since < gap) return later(phone, gap - since + 20);
    if (turn || text !== m.text || since >= AGAIN) { Object.assign(m, { text, phase, sent: t }); send(phone, s, false, turn); }
    const young = l.chats.map((c) => c.at + GRACE - t).filter((x) => x > 0); // a chat that never started is given up on then
    later(phone, Math.min(AGAIN, ...young) + 20);
  }
  const all = () => { for (const p of phones()) if (p.lock) try { look(p); } catch (e) { log("couldn't update a lock screen:", e.message); } };
  return {
    changed: all, leave,
    /** Makes the Lock Screen itself tell the person, instead of a notification next to it that says the same.
     *  Null when it isn't showing this. Otherwise resolves to whether Apple took it; when not, a notification is still needed. */
    ring(phone, { what, id, key }) {
      const l = phone.lock; if (!l?.token || Date.now() - l.at > LONGEST) return null;
      const { s, over } = now(l); if (!s || !(id ? s.n === id : over && s.k === key && s.p === (what === "failed" ? "failed" : "done"))) return null;
      const m = last.get(l.id) ?? {}; last.set(l.id, m); Object.assign(m, { text: JSON.stringify(s), phase: `${s.p}|${s.n ?? ""}|${s.k}`, sent: Date.now(), rang: !id });
      return send(phone, s, false, true, true).then((ok) => { if (!ok) { m.rang = false; delete m.text; if (phone.lock?.id === l.id) later(phone, gap); } return ok; }); // not taken: shown again without a sound
    },
    /** The mailbox may have forgotten which Lock Screens may send us button presses. */
    sync() { for (const p of phones()) if (p.lock && Date.now() - p.lock.at > LONGEST) leave(p); taps(ids()); },
    /** What a phone asks for: start one, follow another chat with it, give its address at Apple, or end it. */
    set(phone, v) {
      if (v.id === null) { drop(phone); return { on: false }; }
      if (!isId(v.id)) throw new Error("That isn't valid");
      if (v.k !== undefined) { if (!isKey(v.k)) throw new Error("That isn't valid"); drop(phone); phone.lock = { id: v.id, k: v.k, at: Date.now(), chats: [], preview: v.preview === true }; }
      const l = phone.lock; if (l?.id !== v.id) return { on: false }; // it ended meanwhile, so the phone starts a new one
      if (typeof v.preview === "boolean") l.preview = v.preview;
      if (Number.isFinite(v.now)) l.ahead = Math.min(86_400, Math.max(0, Math.ceil(v.now - Date.now() / 1000)));
      if (v.token !== undefined) { if (!isApple(v.token)) throw new Error("That isn't valid"); const m = last.get(l.id); if (m && l.token !== v.token) { delete m.text; delete m.sent; } l.token = v.token; l.env = v.env === "sandbox" ? "sandbox" : "production"; }
      if (typeof v.key === "string" && v.key.length <= 400) { l.chats = [...l.chats.filter((c) => c.key !== v.key), { key: v.key, at: Date.now() }].slice(-20); const m = last.get(l.id); if (m) m.over = undefined; }
      save(); taps(ids()); look(phone); return { on: true };
    },
    /** A button pressed on a Lock Screen. Only what is shown there right now can be answered, and only once. */
    async tap(id, data) { // the answer can get lost on its way back, so what it shows is sent once more, through Apple
      const phone = phones().find((p) => p.lock?.id === id), l = phone?.lock, v = l && unlock(data, l.k, id, "up"); if (!v) return null;
      let reply;
      try {
        const { s, over } = now(l); if (!s || over) throw new Error("This has already finished");
        if (v.do === "stop") { if (typeof s.stop !== "number" || s.stop !== v.ref || s.k !== v.k) throw new Error("This has already changed"); await act.stop({ key: s.k }); }
        else {
          if (!v.n || s.n !== v.n) throw new Error("This is no longer waiting for an answer");
          const n = getView().needs.find((x) => x.id === v.n);
          if (v.do === "deny" && s.p === "approval") await act.answer({ id: v.n, decision: "deny" });
          else if (!s.ok) throw new Error("Open Native to see all of it first");
          else if (v.do === "approve" && s.p === "approval") { if (v.x !== s.x) throw new Error("This has already changed"); await act.answer({ id: v.n, decision: "allow-once" }); }
          else if (v.do === "answer" && s.p === "question" && Number.isInteger(v.o) && n.questions[0].options[v.o] && v.x === s.o[v.o]) await act.answer({ id: v.n, answers: { [n.questions[0].id]: [n.questions[0].options[v.o].value] } });
          else throw new Error("That isn't valid");
        }
        log("lock screen:", v.do); reply = { ok: true };
      } catch (e) { reply = { ok: false, message: String(e.message).slice(0, 120) }; }
      if (phone.lock?.id === id) { const { s } = now(l); if (s) { const m = last.get(id); if (m) { const text = JSON.stringify(s); if (reply.ok || text !== m.text) { delete m.text; later(phone, gap); } m.sent = Date.now(); m.phase = `${s.p}|${s.n ?? ""}|${s.k}`; } reply.s = wrap(l, s).s; } }
      return lock(reply, l.k, id, "up-reply");
    },
    stop() { for (const t of timers.values()) clearTimeout(t); timers.clear(); },
  };
}
