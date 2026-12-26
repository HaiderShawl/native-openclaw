// The mailbox: passes locked messages between one computer ("host") and its phones. Runs on Cloudflare.
// It can see which devices talk, when, and message sizes. It cannot read or forge messages, and never stores them.
// It also hands Lock Screen updates to Apple, because only the app's maker has the key Apple asks for. Those are locked too:
// only the phone can open them. Button presses from a Lock Screen come in at /tap, locked the same way.
// Each computer gets its own Room, which sleeps while nothing is happening so it costs next to nothing.
import { DurableObject } from "cloudflare:workers";
import { verify } from "@native/shared";

const MAX_FRAME = 512 * 1024, MAX_PHONES = 20, MAX_WAITING = 20;
const SIGN_IN_MS = 10_000; // time to prove who you are
const SILENT_MS = 20_000; // devices ping every 4 seconds; after this long they're gone
const CHECK_MS = 10_000;
const BURST = 120, PER_SECOND = 12; // for one connection
const HOST_BURST = 1200, HOST_PER_SECOND = 120; // for the computer, which answers all its phones over one connection
const ROOM_BURST = 20_000, ROOM_PER_SECOND = 5; // for a computer and all its phones together, over a long stretch
const UNUSED_MS = 30 * 24 * 3600_000; // a computer away this long is forgotten here. It lists its phones again when it's back
const isKey = (s) => typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s);
const MAX_LOCKED = 3000, TAP_MS = 20_000; // Apple takes 4 KB at most. How long the computer has to answer a button
const PUSH_BURST = 120, PUSH_PER_SECOND = 0.5; // Lock Screen updates for one computer's phones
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
    const [, room, tap] = /^\/r\/([A-Za-z0-9_-]{43})(\/tap)?$/.exec(pathname) ?? [];
    if (!room || (tap && !env.APNS_KEY)) return new Response("not found", { status: 404 });
    // Only computers on the list may use this mailbox: "*" lets everyone in, an empty list nobody. A blocked one never gets in.
    const list = (v) => String(v ?? "").split(",").map((s) => s.trim()), allowed = list(env.ALLOWED_ROOMS);
    if ((!allowed.includes("*") && !allowed.includes(room)) || list(env.BLOCKED_ROOMS).includes(room)) return new Response("not allowed", { status: 403 });
    if (tap) {
      if (req.method !== "POST" || Number(req.headers.get("content-length") ?? 1e9) > 4096) return new Response("not allowed", { status: 405 });
    } else if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("websocket only", { status: 426 });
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
    if (req.method === "POST") return this.#tap(req);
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
      this.#say(ws, { t: "ready", phones: this.#phones().map((p) => p.c.me), ...(this.env.APNS_KEY ? { apple: 1, ring: 1 } : {}) });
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

  /** A button on a Lock Screen, which has no connection of its own. The ID is one the computer told us, and nobody can guess it. */
  #taps = new Map();
  async #tap(req) {
    const say = (status, body = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    let m; try { m = JSON.parse(await req.text()); } catch {}
    if (!isId(m?.id) || typeof m.data !== "string" || m.data.length > MAX_LOCKED || !this.#fact("taps")?.includes(m.id)) return say(404);
    const host = this.#host(); if (!host || Date.now() - this.#heard(host) > SILENT_MS) return say(503);
    if (this.#taps.size >= MAX_WAITING) return say(429);
    const id = crypto.randomUUID();
    const data = await new Promise((yes) => { const t = setTimeout(() => yes(undefined), TAP_MS); this.#taps.set(id, (v) => { clearTimeout(t); yes(v); }); this.#say(host.ws, { t: "tap", id, act: m.id, data: m.data }); });
    this.#taps.delete(id); return data ? say(200, { data }) : say(data === null ? 404 : 504);
  }
  /** One update for one Lock Screen. Only this kind can be sent, and what it says is locked, so nobody can use us to send alerts.
   *  ring: with a sound. The words Apple wants with that are always these, so they give nothing away. */
  #pushes = { left: PUSH_BURST, at: Date.now() }; #pass = null;
  async #push(m) {
    const env = this.env, whole = (v) => Number.isSafeInteger(v) && v > 0;
    if (!env.APNS_KEY) return { status: 501 };
    if (typeof m.to !== "string" || !/^[0-9a-f]{32,400}$/.test(m.to) || !["update", "end"].includes(m.event) || typeof m.s !== "string" || !/^[A-Za-z0-9_-]+$/.test(m.s) || m.s.length > MAX_LOCKED || !whole(m.at) || !whole(m.stale) || (m.gone !== undefined && !whole(m.gone))) return { status: 400, reason: "bad push" };
    const b = this.#pushes, now = Date.now(); b.left = Math.min(PUSH_BURST, b.left + ((now - b.at) / 1000) * PUSH_PER_SECOND); b.at = now; if (b.left < 1) return { status: 429, reason: "too many" }; b.left--;
    if (!this.#pass || this.#pass.until < now) this.#pass = await env.APPLE.get(env.APPLE.idFromName("pass")).pass();
    const res = await fetch(`${env.APNS_URL || `https://api.${m.env === "sandbox" ? "sandbox." : ""}push.apple.com`}/3/device/${m.to}`, { method: "POST", signal: AbortSignal.timeout(10_000),
      headers: { authorization: `bearer ${this.#pass.jwt}`, "apns-push-type": "liveactivity", "apns-topic": `${env.APNS_TOPIC}.push-type.liveactivity`, "apns-priority": m.high ? "10" : "5", "apns-expiration": String(m.stale) },
      body: JSON.stringify({ aps: { timestamp: m.at, event: m.event, "content-state": { s: m.s }, "stale-date": m.stale, ...(m.ring === true && m.event === "update" ? { alert: { title: "Native", body: "Open Native to see what's new.", sound: "default" } } : {}), ...(m.gone ? { "dismissal-date": m.gone } : {}) } }) });
    if (res.status === 200) return { status: 200 };
    const reason = String((await res.json().catch(() => null))?.reason ?? "").slice(0, 60); if (/ProviderToken/.test(reason)) this.#pass = null;
    return { status: res.status, reason };
  }

  /** Only devices that have proved who they are take from the shared allowance, or a stranger could use it up and lock the owner out. */
  #tooFast(ws, role = null) {
    const take = (b, most, perSecond) => { const now = Date.now(); b.left = Math.min(most, b.left + ((now - b.at) / 1000) * perSecond) - 1; b.at = now; return b.left < 0; };
    const own = role === "host" ? [HOST_BURST, HOST_PER_SECOND] : [BURST, PER_SECOND];
    if (this.#budget.get(ws)?.role !== role) this.#budget.set(ws, { role, left: own[0], at: Date.now() }); // starts afresh once signed in
    return take(this.#budget.get(ws), ...own) || (!!role && take(this.#shared, ROOM_BURST, ROOM_PER_SECOND));
  }
  async webSocketMessage(ws, raw) {
    const c = ws.deserializeAttachment(); if (!c || c.gone) return;
    if (this.#tooFast(ws, c.role)) return this.#drop(ws, 4008, "too many messages");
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
    if (c.role === "host" && m.t === "taps" && Array.isArray(m.list)) return this.#keepFact("taps", m.list.filter(isId).slice(0, MAX_PHONES));
    if (c.role === "host" && m.t === "tapped") { this.#taps.get(m.id)?.(typeof m.data === "string" ? m.data : null); return; }
    if (c.role === "host" && m.t === "push" && isId(m.id)) { const r = await this.#push(m).catch(() => ({ status: 502, reason: "no answer from Apple" })); return this.#say(ws, { t: "pushed", id: m.id, ...r }); }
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

/** Signs in to Apple for every Room. One place, because Apple refuses a sender who makes a new pass too often. A pass lasts an hour; the key never leaves here. */
export class Apple extends DurableObject {
  async pass() {
    const old = await this.ctx.storage.get("pass"), now = Date.now(), { APNS_KEY, APNS_KEY_ID, APNS_TEAM } = this.env;
    if (old && old.key === APNS_KEY_ID && old.until > now) return { jwt: old.jwt, until: old.until };
    const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""), text = (v) => new TextEncoder().encode(JSON.stringify(v));
    const der = Uint8Array.from(atob(APNS_KEY.replace(/-----[A-Z ]+-----|\s/g, "")), (c) => c.charCodeAt(0)), key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const head = `${b64(text({ alg: "ES256", kid: APNS_KEY_ID }))}.${b64(text({ iss: APNS_TEAM, iat: Math.floor(now / 1000) }))}`, sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head));
    const pass = { jwt: `${head}.${b64(sig)}`, until: now + 45 * 60_000, key: APNS_KEY_ID };
    await this.ctx.storage.put("pass", pass); return { jwt: pass.jwt, until: pass.until };
  }
}
