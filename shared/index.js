// Keys, sealing and pairing codes. Used unchanged by the connector, the relay and the phone app.
import nacl from "tweetnacl";

const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const AT = new Uint8Array(128); for (let i = 0; i < 64; i++) AT[A.charCodeAt(i)] = i;
export function toB64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += A[n >> 18] + A[(n >> 12) & 63] + (i + 1 < bytes.length ? A[(n >> 6) & 63] : "") + (i + 2 < bytes.length ? A[n & 63] : "");
  }
  return out;
}
export function fromB64(text) {
  if (typeof text !== "string" || /[^A-Za-z0-9_-]/.test(text) || text.length % 4 === 1) throw new Error("bad encoding");
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0, n = 0, at = 0;
  for (let i = 0; i < text.length; i++) { n = (n << 6) | AT[text.charCodeAt(i)]; bits += 6; if (bits >= 8) { bits -= 8; out[at++] = (n >> bits) & 255; n &= (1 << bits) - 1; } }
  return out;
}
export function utf8(text) {
  const s = unescape(encodeURIComponent(text)), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
export function fromUtf8(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return decodeURIComponent(escape(s));
}
/** Stands for a chat in an alert. Only a phone and its computer know the salt, so nobody between them can tell which chat it is. */
export const chatRef = (salt, key) => toB64(nacl.hash(utf8(`${salt}:${key}`))).slice(0, 22);
export const setRandom = (fn) => nacl.setPRNG((x, n) => { x.set(fn(n)); });
export const randomId = (n = 16) => toB64(nacl.randomBytes(n));

/** A device's two keys: one proves who it is to the relay, one locks messages. */
export function newIdentity() {
  const sign = nacl.sign.keyPair(), box = nacl.box.keyPair();
  return { signPub: toB64(sign.publicKey), signKey: toB64(sign.secretKey), boxPub: toB64(box.publicKey), boxKey: toB64(box.secretKey) };
}

const proofText = (nonce, room, role) => utf8(`native-relay-v1|${nonce}|${room}|${role}`);
export const prove = (id, nonce, room, role) => toB64(nacl.sign.detached(proofText(nonce, room, role), fromB64(id.signKey)));
export function verify(signPub, sig, nonce, room, role) {
  try { return nacl.sign.detached.verify(proofText(nonce, room, role), fromB64(sig), fromB64(signPub)); } catch { return false; }
}

/** Lock a message so only the other device can open it. */
export function seal(value, theirBoxPub, myBoxKey) {
  const nonce = nacl.randomBytes(24);
  const locked = nacl.box(utf8(JSON.stringify(value)), nonce, fromB64(theirBoxPub), fromB64(myBoxKey));
  const out = new Uint8Array(24 + locked.length); out.set(nonce); out.set(locked, 24);
  return toB64(out);
}
export function open(data, theirBoxPub, myBoxKey) {
  try {
    const all = fromB64(data), plain = nacl.box.open(all.subarray(24), all.subarray(0, 24), fromB64(theirBoxPub), fromB64(myBoxKey));
    return plain ? JSON.parse(fromUtf8(plain)) : null;
  } catch { return null; }
}
/** Locks text this device keeps for itself, with a key only it has. */
export const newKey = () => toB64(nacl.randomBytes(32));
export function lockText(text, key) { const nonce = nacl.randomBytes(24), locked = nacl.secretbox(utf8(text), nonce, fromB64(key)), out = new Uint8Array(24 + locked.length); out.set(nonce); out.set(locked, 24); return toB64(out); }
export function unlockText(data, key) { try { const all = fromB64(data), plain = nacl.secretbox.open(all.subarray(24), all.subarray(0, 24), fromB64(key)); return plain ? fromUtf8(plain) : null; } catch { return null; } }
export function same(a, b) { try { return nacl.verify(fromB64(a), fromB64(b)); } catch { return false; } }

/** The relay only learns this fingerprint of a pairing secret, never the secret. */
export const ticketId = (secret) => toB64(nacl.hash(utf8(`native-ticket-v1|${secret}`)).subarray(0, 32));

/** What a new person types where OpenClaw runs. ADDON is the add-on's name in OpenClaw's store. */
export const ADDON = "@haidershawl/native", NEEDS_OPENCLAW = "2026.11.34";
export const SETUP = [`openclaw plugins install ${ADDON}`, "openclaw native-agents pair"];

export const PAIR_LINK = "nativeagents://pair#";
export const makePairCode = ({ relay, room, boxPub, secret, expiresAt }) => toB64(utf8(JSON.stringify([1, relay, room, boxPub, secret, expiresAt])));
export function readPairCode(text) {
  try {
    const [v, relay, room, boxPub, secret, expiresAt] = JSON.parse(fromUtf8(fromB64(String(text).trim().split("#").pop())));
    if (v !== 1 || !/^wss?:\/\//.test(relay) || fromB64(room).length !== 32 || fromB64(boxPub).length !== 32 || fromB64(secret).length !== 32) return null;
    return { relay, room, boxPub, secret, expiresAt };
  } catch { return null; }
}
