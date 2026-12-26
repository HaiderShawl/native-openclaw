// Messages written on the phone. Each is saved before it is sent and keeps one ID for life, so a retry can't run it twice.
import { fromB64, randomId } from "./index.js";

const HOLD_MS = 12 * 3600_000, KEEP_SENT_MS = 24 * 3600_000;
export const newMessageId = () => Array.from(fromB64(randomId(16)), (b) => b.toString(16).padStart(2, "0")).join("");

export class Outbox {
  #busy = new Set(); #later = new Map();
  /** onSent(item): called once a message has gone, the moment to keep what belongs to it.
   *  send(item) returns { state, message }, or throws. An error with notSent === true means it never left the phone. */
  constructor({ saved, save, send, onChange, onSent, now = Date.now }) {
    Object.assign(this, { save, send, onChange, onSent, now });
    // Sent messages are dropped from here after a day, so hand over the ones that went before anyone was listening.
    for (const i of Array.isArray(saved) ? saved : []) if (i?.id && i.state === "sent") onSent?.(i);
    this.items = (Array.isArray(saved) ? saved : []).filter((i) => i?.id && i.key && now() - i.at < 30 * 24 * 3600_000 && !(i.state === "sent" && now() - i.at > KEEP_SENT_MS))
      .map((i) => (i.state === "sending" ? { ...i, state: "waiting" } : i));
  }
  #put(items) { this.save(items); this.items = items; this.onChange?.(items); }
  #patch(id, p) { this.#put(this.items.map((i) => (i.id === id ? { ...i, ...p } : i))); }
  /** how: "steer" or "followup", when the person chose what a busy agent does with it. Kept for every retry. */
  add({ key, text, sid = null, id = newMessageId(), files, how }) {
    this.#put([...this.items, { id, key, text, sid, ...(files?.length ? { files } : {}), ...(how ? { how } : {}), at: this.now(), tried: false, state: "waiting", note: null }]); // throws if it can't be saved
    return id;
  }
  /** Only a message that never left the phone, or was refused, can be taken back. */
  remove(id) { const i = this.items.find((x) => x.id === id); if (i && (["failed", "held"].includes(i.state) || (i.state === "waiting" && !i.tried))) this.#put(this.items.filter((x) => x.id !== id)); }
  /** The person chose to send again: a refused message gets a new ID, unless its ID names a job that never started. A reused ID keeps the same details. */
  again(id, sid) {
    const i = this.items.find((x) => x.id === id); if (!i || !["failed", "held"].includes(i.state)) return;
    const fresh = !i.tried || (!sid && i.key.endsWith(`app-${i.id}`)) ? i.id : newMessageId();
    this.#put(this.items.map((x) => (x.id === id ? { ...i, id: fresh, sid: fresh === i.id && i.tried ? i.sid : sid ?? i.sid, at: this.now(), tried: fresh === i.id ? i.tried : false, state: "waiting", note: null } : x)));
  }
  /** The chat history shows these arrived. That settles it, whatever we thought before. */
  arrived(ids) { const has = new Set(ids); if (this.items.some((i) => has.has(i.id))) this.#put(this.items.filter((i) => !has.has(i.id))); }
  clear() { this.#put([]); }
  /** Send what's waiting: in order within a job, never two at once. patient: leave recently unconfirmed ones a little longer. */
  async pump(patient = false) {
    if (!patient) this.#later.clear();
    const late = this.items.filter((i) => i.state === "waiting" && !i.tried && this.now() - i.at > HOLD_MS);
    if (late.length) this.#put(this.items.map((i) => (late.includes(i) ? { ...i, state: "held", note: "Written a while ago. Still want to send it?" } : i)));
    await Promise.all([...new Set(this.items.map((i) => i.key))].map((key) => this.#job(key)));
  }
  async #job(key) {
    if (this.#busy.has(key)) return;
    this.#busy.add(key);
    try {
      for (;;) {
        const i = this.items.find((x) => x.key === key && x.state === "waiting"); if (!i || (this.#later.get(i.id)?.at ?? 0) > this.now()) return;
        this.#patch(i.id, { state: "sending", tried: true }); // saved first: if the app dies now, we know it may have gone
        let r; try { r = await this.send(i); } catch (e) { r = { state: e.notSent ? "wait" : "unsure" }; }
        if (!this.items.some((x) => x.id === i.id)) continue; // history already proved it arrived
        if (r.state === "sent") { this.onSent?.(i); this.#patch(i.id, { state: "sent" }); }
        else if (r.state === "failed") this.#patch(i.id, { state: "failed", note: r.message });
        else { const n = (this.#later.get(i.id)?.n ?? 0) + 1; if (r.state !== "wait") this.#later.set(i.id, { n, at: this.now() + Math.min(60_000, 2000 * 2 ** n) });
          this.#patch(i.id, { state: "waiting", tried: r.state === "wait" ? i.tried : true }); return; }
      }
    } finally { this.#busy.delete(key); }
  }
}
