// Speaks OpenClaw's Gateway protocol (v4).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME_DIR = process.env.NATIVE_DIR ?? path.join(os.homedir(), ".native-connector");
// See jobs, answer approvals and questions, send messages and stop jobs. Never settings or pairing (operator.admin).
export const SCOPES = ["operator.approvals", "operator.questions", "operator.read", "operator.write"];
export const CLIENT = { id: "gateway-client", mode: "ui", displayName: "Native status page", version: "0.1.0", platform: "macos" };

export function loadDevice(dir = HOME_DIR) {
  const file = path.join(dir, "device.json");
  if (fs.existsSync(file)) {
    try { const d = JSON.parse(fs.readFileSync(file, "utf8")); crypto.createPrivateKey(d.privateKey); if (d.id && d.publicKey) return d; } catch (e) { if (e.syscall) throw e; /* couldn't read it at all, which says nothing about what's in it */ }
    fs.renameSync(file, file + ".damaged"); // half-written or broken: set it aside and start afresh, instead of failing at every start
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const device = {
    id: crypto.createHash("sha256").update(raw).digest("hex"),
    publicKey: raw.toString("base64url"),
    privateKey: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
  saveDevice(device, dir);
  return device;
}
export function saveDevice(device, dir = HOME_DIR) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written beside the old one and then swapped, so losing power halfway leaves the old one whole.
  const file = path.join(dir, "device.json");
  fs.writeFileSync(file + ".new", JSON.stringify(device, null, 2), { mode: 0o600 }); fs.renameSync(file + ".new", file);
}

/** One connection. Calls back on hello, events and close; never reconnects by itself. */
export class Gateway {
  #ws; #pending = new Map(); #n = 0; #closed = false; #timer;
  constructor({ url, device, bootstrapToken, client = CLIENT, save = saveDevice, onHello, onEvent, onFrame, onClose }) {
    this.o = { url, device, bootstrapToken, client, save, onHello, onEvent, onFrame, onClose };
    this.#ws = new WebSocket(url);
    this.#timer = setTimeout(() => this.close({ reason: "no answer" }), 15_000);
    // Inside OpenClaw an error that escapes here could take OpenClaw down with it, so drop the connection instead.
    this.#ws.onmessage = (m) => { try { this.#frame(JSON.parse(m.data)); } catch (e) { this.close({ reason: `couldn't read a message: ${e.message}` }); } };
    this.#ws.onerror = () => {};
    this.#ws.onclose = (e) => this.close({ reason: e.reason || "connection closed", code: e.code });
  }
  close(info) {
    if (this.#closed) return;
    this.#closed = true;
    clearTimeout(this.#timer);
    for (const p of this.#pending.values()) { clearTimeout(p.t); p.reject(new Error("connection closed")); }
    this.#pending.clear();
    try { this.#ws.close(); } catch {}
    this.o.onClose(this.error ? { ...info, error: this.error } : info);
  }
  request(method, params = {}, timeoutMs = 10_000) {
    if (this.#closed) return Promise.reject(new Error("connection closed"));
    const id = `r${++this.#n}`;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.#pending.delete(id); reject(Object.assign(new Error(`${method} timed out`), { timedOut: true })); }, timeoutMs);
      this.#pending.set(id, { resolve, reject, t });
      this.#ws.send(JSON.stringify({ type: "req", id, method, params }));
    });
  }
  #frame(f) {
    if (this.#closed) return;
    this.o.onFrame?.();
    if (f.type === "event" && f.event === "connect.challenge") return void this.#connect(f.payload);
    if (f.type === "event") return void this.o.onEvent(f.event, f.payload ?? {});
    const p = f.type === "res" && this.#pending.get(f.id);
    if (!p) return;
    this.#pending.delete(f.id); clearTimeout(p.t);
    if (f.ok) p.resolve(f.payload);
    else p.reject(Object.assign(new Error(f.error?.message ?? "request failed"), { info: f.error }));
  }
  /** Everything is inside the try: nothing waits for this, so an error that got out would reach OpenClaw. */
  async #connect(challenge) {
    try {
      const { nonce, ts } = challenge ?? {}, { device, bootstrapToken, client, save } = this.o;
      if (typeof nonce !== "string") throw new Error("OpenClaw's greeting couldn't be read");
      const token = device.token ?? bootstrapToken ?? "";
      const payload = ["v3", device.id, client.id, client.mode, "operator", SCOPES.join(","), String(ts), token, nonce, client.platform, ""].join("|");
      const signature = crypto.sign(null, Buffer.from(payload), device.privateKey).toString("base64url");
      const hello = await this.request("connect", {
        minProtocol: 4, maxProtocol: 4, client, role: "operator", scopes: SCOPES,
        caps: ["roster-message-bodies-optional", "approvals", "exec-approvals", "plugin-approvals"], includeSessionMessageBodies: false,
        auth: device.token ? { token: device.token } : { bootstrapToken },
        device: { id: device.id, publicKey: device.publicKey, signature, signedAt: ts, nonce },
      }, 30_000);
      clearTimeout(this.#timer);
      const granted = hello.auth?.scopes ?? [];
      if (hello.auth?.deviceToken && hello.auth.deviceToken !== device.token) { device.token = hello.auth.deviceToken; save(device); }
      await this.o.onHello(hello, granted);
    } catch (e) {
      this.error = { message: e.message, code: e.info?.details?.code ?? e.info?.code, requestId: e.info?.details?.requestId };
      this.close({ reason: e.message });
    }
  }
}
