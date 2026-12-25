// One end of the relay connection: signs in, reconnects, and reports honestly when it can't.
import { open, prove, randomId, seal } from "./index.js";

/** The longest locked message the mailbox carries (512 KB, less a little for the address). Longer ones would cost us the connection. */
export const MAX_DATA = 512 * 1024 - 1024;

export class RelayLink {
  #ws; #timer; #ping; #lastFrame = 0; #delay = 500; #failed = 0; #stopped = false;
  constructor(o) { this.o = o; this.ready = false; }
  start() { this.#stopped = false; this.#connect(); return this; }
  stop() { this.#stopped = true; clearTimeout(this.#timer); clearInterval(this.#ping); this.ready = false; const w = this.#ws; this.#ws = null; try { w?.close(); } catch {} }
  /** Reconnect now, for example when the app comes back to the screen. */
  wake() {
    if (this.#stopped || (this.ready && Date.now() - this.#lastFrame <= 5_000)) return;
    clearTimeout(this.#timer); this.#delay = 500;
    // The old connection is given up here, so nothing may be sent, or waited for, until the new one has signed in.
    if (this.ready) { this.ready = false; this.o.onDown?.("waking"); }
    this.#connect();
  }
  #connect() {
    const { url, identity, room, role, ticket } = this.o;
    try { this.#ws?.close(); } catch {}
    const ws = this.#ws = new WebSocket(`${url.replace(/\/+$/, "")}/r/${room}`); this.#lastFrame = Date.now();
    clearInterval(this.#ping);
    this.#ping = setInterval(() => { if (Date.now() - this.#lastFrame > 11_000) return this.#lost(ws, "silent"); if (this.ready) this.#send({ t: "ping" }); }, 4_000);
    ws.onmessage = (e) => {
      if (ws !== this.#ws) return; this.#lastFrame = Date.now();
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (!m || typeof m !== "object") return;
      // On the computer this runs inside OpenClaw, so nothing the mailbox sends may escape from here as an error.
      try {
        if (m.t === "hello") return ws.send(JSON.stringify({ t: "auth", role, room, key: identity.signPub, sig: prove(identity, m.nonce, room, role), ticket }));
        if (m.t === "ready") { this.ready = true; this.#delay = 500; this.#failed = 0; }
        if (m.t !== "pong") this.o.onMessage(m);
      } catch (err) { if (!this.o.onError) throw err; this.o.onError(err); }
    };
    ws.onerror = () => {};
    ws.onclose = (e) => this.#lost(ws, e.code === 4003 ? "not-paired" : "closed");
  }
  #lost(ws, why) {
    if (ws !== this.#ws) return;
    this.#ws = null; this.ready = false; clearInterval(this.#ping); try { ws.close(); } catch {}
    this.o.onDown?.(why); if (this.#stopped || why === "not-paired") return;
    // A computer nobody is looking at tries less often after a while, and not all of them at the same moment.
    const most = this.o.role === "host" && ++this.#failed > 15 ? 60_000 : 8000;
    this.#timer = setTimeout(() => this.#connect(), this.#delay * (0.8 + Math.random() * 0.2)); this.#delay = Math.min(this.#delay * 1.8, most);
  }
  #send(m) { if (!this.#ws || this.#ws.readyState !== 1) return false; this.#ws.send(JSON.stringify(m)); return true; }
  raw(m) { return this.ready && this.#send(m); }
  /** keep: hold it for the other side for up to a day if they're offline. */
  message(value, { to, theirBoxPub, keep = false, id = randomId() }) {
    const data = seal(value, theirBoxPub, this.o.identity.boxKey);
    if (data.length > MAX_DATA) throw Object.assign(new Error("That's too big to send"), { tooBig: true });
    return this.raw({ t: "msg", id, to, keep, data });
  }
  read(data, theirBoxPub) { return open(data, theirBoxPub, this.o.identity.boxKey); }
}
