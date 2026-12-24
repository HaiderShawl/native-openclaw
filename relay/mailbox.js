// The mailbox: passes locked messages between one computer ("host") and its phones. Runs on Cloudflare.
// It can see which devices talk, when, and message sizes. It cannot read or forge messages, and never stores them.
// Each computer gets its own Room, which sleeps while nothing is happening so it costs next to nothing.
import { DurableObject } from "cloudflare:workers";
import { verify } from "@native/shared";

const MAX_FRAME = 512 * 1024, MAX_PHONES = 20, MAX_WAITING = 20;
const SIGN_IN_MS = 10_000; // time to prove who you are
const SILENT_MS = 20_000; // devices ping every 4 seconds; after this long they're gone
const CHECK_MS = 10_000;
const BURST = 120, PER_SECOND = 12; // for one connection
const ROOM_BURST = 20_000, ROOM_PER_SECOND = 5; // for a computer and all its phones together, over a long stretch
const UNUSED_MS = 30 * 24 * 3600_000; // a computer away this long is forgotten here. It lists its phones again when it's back
const isKey = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s);
const isId = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(s);

/** One home has endless IPv6 addresses, but they share their first four parts. */
export function network(ip) {
  if (!ip?.includes(":")) return ip ?? "unknown";
  const [a, b] = ip.split("::"), head = a ? a.split(":") : [], tail = b ? b.split(":") : [];
  return [...head, ...Array(b === undefined ? 0 : Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail].slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "").toLowerCase()).join(":");
}

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    if (pathname === "/healthz") return new Response("ok");
    const room = /^\/r\/([A-Za-z0-9_-]{43})$/.exec(pathname)?.[1];
    if (!room) return new Response("not found", { status: 404 });
    // Only computers on the list may use this mailbox: "*" lets everyone in, an empty list nobody. A blocked one never gets in.
    const list = (v) => String(v ?? "").split(",").map((s) => s.trim()), allowed = list(env.ALLOWED_ROOMS);
    if ((!allowed.includes("*") && !allowed.includes(room)) || list(env.BLOCKED_ROOMS).includes(room)) return new Response("not allowed", { status: 403 });
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("websocket only", { status: 426 });
    // New connections a minute from one address. Checked before a Room is woken, so a flood costs little.
    // Not counted per computer: then anyone could use up its limit and keep its owner out.
    if (env.PER_ADDRESS && !(await env.PER_ADDRESS.limit({ key: network(req.headers.get("cf-connecting-ip")) })).success) return new Response("too many connections", { status: 429 });
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
  },
};

export class Room extends DurableObject {
  #budget = new WeakMap(); #shared = { left: ROOM_BURST, at: Date.now() };
  constructor(ctx, env) {
    super(ctx, env);
    // Cloudflare answers pings itself, without waking this room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"t":"ping"}', '{"t":"pong"}'));
    this.#kept = ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='facts'").toArray().length > 0;
  }
  // Nothing is written down until the computer itself has signed in, so strangers can't fill our storage with empty rooms.
  #kept = false;
  #keep() { if (this.#kept) return; this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS phones(phone TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS facts(k TEXT PRIMARY KEY, v TEXT);"); this.#kept = true; }
  #sql(q, ...a) { return this.#kept ? this.ctx.storage.sql.exec(q, ...a).toArray() : []; }
  #fact(k) { const r = this.#sql("SELECT v FROM facts WHERE k=?", k)[0]; return r ? JSON.parse(r.v) : null; }
  #keepFact(k, v) { this.#sql("INSERT OR REPLACE INTO facts VALUES(?,?)", k, JSON.stringify(v)); }
  #known(phone) { return this.#sql("SELECT 1 FROM phones WHERE phone=?", phone).length > 0; }

  // Everything we need to know about a connection is attached to it, because memory is lost while asleep.
  #all() { return this.ctx.getWebSockets().map((ws) => ({ ws, c: ws.deserializeAttachment() })).filter((x) => x.c && !x.c.gone); }
  #host() { return this.#all().find((x) => x.c.role === "host"); }
  #phones() { return this.#all().filter((x) => x.c.role === "phone"); }
  #set(ws, patch) { const c = { ...ws.deserializeAttachment(), ...patch }; ws.serializeAttachment(c); return c; }
  #say(ws, m) { try { ws?.send(JSON.stringify(m)); } catch {} }
  #heard({ ws, c }) { return Math.max(c.at, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0); }

  async fetch(req) {
    const waiting = this.#all().filter((x) => !x.c.role).sort((a, b) => a.c.at - b.c.at);
    for (const x of waiting.slice(0, Math.max(0, waiting.length - MAX_WAITING + 1))) this.#drop(x.ws, 4000, "too slow");
    const { 0: theirs, 1: ws } = new WebSocketPair();
    this.ctx.acceptWebSocket(ws);
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replaceAll("+", "-").replaceAll("/", "_");
    ws.serializeAttachment({ nonce, room: new URL(req.url).pathname.slice(3), at: Date.now() });
    this.#say(ws, { t: "hello", nonce });
    await this.#plan();
    return new Response(null, { status: 101, webSocket: theirs });
  }

  /** Look again soon while someone is signing in or a phone is open. In an empty room, look again when it counts as unused. */
  async #plan() {
    const all = this.#all(), soon = all.some((x) => x.c.role !== "host");
    if (!soon && (all.length || !this.#kept)) return;
    const next = Date.now() + (soon ? CHECK_MS : UNUSED_MS), set = await this.ctx.storage.getAlarm();
    if (set === null || (soon && set > next)) await this.ctx.storage.setAlarm(next);
  }
  async alarm() {
    const now = Date.now();
    for (const x of this.#all()) {
      if (!x.c.role) { if (now - x.c.at >= SIGN_IN_MS) this.#drop(x.ws, 4000, "too slow"); }
      else if (now - this.#heard(x) > SILENT_MS) this.#drop(x.ws, 4005, "silent");
    }
    if (!this.#all().length && (!this.#kept || now - (this.#fact("lastHost") ?? 0) >= UNUSED_MS)) { this.#kept = false; return this.ctx.storage.deleteAll(); }
    await this.#plan();
  }

  /** End a connection and tell the other side straight away, without waiting for it to agree. */
  #drop(ws, code, why) {
    const c = ws.deserializeAttachment();
    if (c && !c.gone) { this.#set(ws, { gone: true }); this.#left(c, ws); }
    try { ws.close(code, why); } catch {}
  }
  #left(c, ws) {
    if (c.role === "host") {
      const seen = this.#heard({ ws, c }); this.#keepFact("lastHost", seen);
      for (const p of this.#phones()) this.#say(p.ws, { t: "host", online: false, hostSeenAt: seen });
    } else if (c.role === "phone") this.#say(this.#host()?.ws, { t: "phone", id: c.me, online: false });
  }
  async webSocketClose(ws) { this.#drop(ws, 1000, "bye"); await this.#plan(); }
  async webSocketError(ws) { this.#drop(ws, 1011, "error"); await this.#plan(); }

  #join(ws, c, m) {
    const { role, key, sig, ticket } = m, no = () => this.#drop(ws, 4001, "not recognised");
    if (m.room !== c.room || !isKey(key) || !["host", "phone"].includes(role) || !verify(key, sig, c.nonce, c.room, role)) return no();
    const now = Date.now(); let host = this.#host();
    if (role === "host") {
      if (key !== c.room) return no();
      if (host) { this.#set(host.ws, { gone: true }); try { host.ws.close(4002, "replaced"); } catch {} }
      this.#keep(); this.#keepFact("lastHost", now); this.#set(ws, { role, me: "host", at: now });
      this.#say(ws, { t: "ready", phones: this.#phones().map((p) => p.c.me) });
      for (const p of this.#phones()) this.#say(p.ws, { t: "host", online: true });
      return;
    }
    const known = this.#known(key), t = known ? null : this.#fact("ticket");
    const invited = !known && !!t && t.until > now && t.id === ticket;
    // In a brand new mailbox the computer hasn't said yet who is allowed. Ask to try again instead of "you were removed".
    if (!known && !invited) return this.#fact("listed") ? this.#drop(ws, 4003, "not paired") : this.#drop(ws, 4006, "not ready");
    // A computer that lost power never says goodbye, so check before claiming it's there.
    if (host && now - this.#heard(host) > SILENT_MS) { this.#drop(host.ws, 4005, "silent"); host = null; }
    for (const p of this.#phones()) if (p.c.me === key) { this.#set(p.ws, { gone: true }); try { p.ws.close(4002, "replaced"); } catch {} }
    this.#set(ws, { role, me: key, invited, at: now });
    this.#say(ws, { t: "ready", host: !!host, hostSeenAt: host ? now : this.#fact("lastHost") });
    this.#say(host?.ws, { t: "phone", id: key, online: true });
  }

  #tooFast(ws) {
    const take = (b, most, perSecond) => { const now = Date.now(); b.left = Math.min(most, b.left + ((now - b.at) / 1000) * perSecond) - 1; b.at = now; return b.left < 0; };
    if (!this.#budget.has(ws)) this.#budget.set(ws, { left: BURST, at: Date.now() });
    return take(this.#budget.get(ws), BURST, PER_SECOND) || take(this.#shared, ROOM_BURST, ROOM_PER_SECOND);
  }
  async webSocketMessage(ws, raw) {
    const c = ws.deserializeAttachment(); if (!c || c.gone) return;
    if (this.#tooFast(ws)) return this.#drop(ws, 4008, "too many messages");
    if (typeof raw !== "string" || raw.length > MAX_FRAME) return this.#drop(ws, 1009, "too big");
    let m; try { m = JSON.parse(raw); } catch {}
    if (!m || typeof m !== "object") return this.#drop(ws, 4004, "bad message");
    if (!c.role) { if (m.t !== "auth") return this.#drop(ws, 4001, "not recognised"); this.#join(ws, c, m); return this.#plan(); }
    if (m.t === "ping") return this.#say(ws, { t: "pong" });
    if (c.role === "host" && m.t === "ticket") {
      this.#keepFact("ticket", isKey(m.id) ? { id: m.id, until: Math.min(Number(m.until) || 0, Date.now() + 15 * 60_000) } : null);
      return this.#say(ws, { t: "ticket-ok" });
    }
    if (c.role === "host" && m.t === "phones" && Array.isArray(m.list)) return this.#allow(new Set(m.list.filter(isKey).slice(0, MAX_PHONES)));
    if (m.t !== "msg" || !isId(m.id) || typeof m.data !== "string") return this.#drop(ws, 4004, "bad message");
    const to = c.role === "phone" ? this.#host() : this.#phones().find((p) => p.c.me === m.to);
    this.#say(to?.ws, { t: "msg", id: m.id, from: c.me, data: m.data });
  }
  #allow(want) {
    if (!this.#fact("listed")) this.#keepFact("listed", true);
    const had = new Set(this.#sql("SELECT phone FROM phones").map((r) => r.phone)), open = this.#phones();
    for (const p of want) if (!had.has(p)) this.#sql("INSERT INTO phones VALUES(?)", p);
    for (const p of open) if (p.c.invited && want.has(p.c.me)) this.#set(p.ws, { invited: false });
    for (const p of had) if (!want.has(p)) { this.#sql("DELETE FROM phones WHERE phone=?", p); for (const o of open) if (o.c.me === p) this.#drop(o.ws, 4003, "removed"); }
  }
}
