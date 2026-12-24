// Files and pictures an agent attached to its reply: what they are, and fetching them for a phone in pieces.
// Only things OpenClaw lists as attached in that chat can be fetched, never a path on the computer.
export const PART = 180_000; // sealed and encoded this is about 320 KB, and the relay carries at most 512 KB at a time
export const MAX_FILE = 25_000_000;
const EXT = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf" };
const isId = (v) => typeof v === "string" && /^[\w:.-]{1,200}$/.test(v), num = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : null);

/** A plain file name: no folders, no hidden characters, and with an ending the phone can recognise. */
export function cleanName(name, type) {
  const n = String(name ?? "").split(/[\\/]/).at(-1).replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/^\.+/, "").trim(), ext = /\.[A-Za-z0-9]{1,8}$/.exec(n)?.[0] ?? "";
  const base = [...n.slice(0, n.length - ext.length)].slice(0, 90).join("") || (/^image\//.test(type) ? "Picture" : "File");
  // OpenClaw shrinks big pictures to JPEG but keeps the old name; a wrong ending confuses other apps.
  const wrong = /^image\//.test(type) && EXT[type] && /^\.(png|jpe?g|gif|webp|heic|bmp|tiff?)$/i.test(ext) && ext.toLowerCase().replace("jpeg", "jpg") !== `.${EXT[type]}`;
  return base + (ext && !wrong ? ext : EXT[type] ? `.${EXT[type]}` : "");
}
const ref = (id, name, type, size, more = {}) => { const t = typeof type === "string" ? type.slice(0, 120) : ""; return { id, name: cleanName(name, t), type: t, size: num(size), ...more }; };
const REFUSED = { "file-not-found": "OpenClaw couldn't find this file.", "file-too-large": "This file is too big for OpenClaw to send.", "unsupported-format": "OpenClaw doesn't send this type of file." };
/** Until OpenClaw has attached a file, its reply is a line of text naming the path. That line isn't meant to be read. */
const MEDIA = /^ {0,3}MEDIA:\s*\S.*$/;
export function withoutPaths(text) {
  if (!text.includes("MEDIA:")) return { text, pending: false };
  let code = false, pending = false;
  const kept = text.split("\n").filter((l) => { if (/^\s*(```|~~~)/.test(l)) code = !code; if (code || !MEDIA.test(l)) return true; pending = true; return false; });
  return { text: kept.join("\n").trim(), pending };
}
/** The attachments in one message, including any OpenClaw refused to send, with the reason. */
export const filesIn = (content) => (Array.isArray(content) ? content : []).flatMap((b, i) => {
  if (b?.type === "attachment_error" && b.attachment) return [{ ...ref(`failed-${i}`, b.attachment.label, b.attachment.mimeType, null), failed: REFUSED[b.attachment.code] ?? "OpenClaw couldn't send this file." }];
  if (b?.type === "attachment" && isId(b.attachment?.artifactId)) return [ref(b.attachment.artifactId, b.attachment.label, b.attachment.mimeType, b.attachment.sizeBytes)];
  if (b?.type === "image" && isId(b.artifactId)) return [ref(b.artifactId, b.alt, b.mimeType ?? "image/png", b.sizeBytes, num(b.width) && num(b.height) ? { w: num(b.width), h: num(b.height) } : {})];
  return [];
}).slice(0, 20);
/** The files in a message the person sent. OpenClaw names them but doesn't hand them back; the phone keeps its own copies. */
export const mineIn = (m) => (Array.isArray(m.__openclaw?.media) ? m.__openclaw.media : []).slice(0, 20).map((f, i) => ({ ...ref(`mine-${i}`, f?.fileName, f?.contentType, f?.sizeBytes, num(f?.width) && num(f?.height) ? { w: num(f.width), h: num(f.height) } : {}), mine: true }));
/** What to call a reply that is only files, in the chat list and in alerts. */
export function sentLine(files) {
  const ok = files.filter((f) => !f.failed), pics = ok.filter((f) => /^image\//.test(f.type)).length;
  if (!ok.length) return files.length === 1 ? `Couldn't send ${files[0].name}` : `Couldn't send ${files.length} files`;
  return pics === ok.length ? (pics === 1 ? "Sent a picture" : `Sent ${pics} pictures`) : ok.length === 1 ? `Sent ${ok[0].name}` : `Sent ${ok.length} files`;
}
/** Everything the agent attached in a chat, newest first. Times come from the messages, when they're still loaded. */
export function fileList(res, history) {
  const seen = new Map(); for (const m of history?.messages ?? []) for (const f of filesIn(m.content)) if (!f.failed) seen.set(f.id, { at: m.timestamp ?? null, f });
  return (res?.artifacts ?? []).filter((a) => isId(a?.id) && a.download?.mode !== "unsupported").map((a, i) => ({ ...ref(a.id, a.title, a.mimeType, a.sizeBytes), ...seen.get(a.id)?.f, at: seen.get(a.id)?.at ?? null, n: (a.messageSeq ?? 0) * 1000 - i }))
    .sort((a, b) => b.n - a.n).slice(0, 300).map(({ n, ...f }) => f);
}

const GONE = "This file is no longer on your computer", BIG = `This file is too big for the phone. The limit is ${MAX_FILE / 1e6} MB`;
const HELD = 4, IDLE_MS = 10_000;
/** Fetches a file once, then hands it out in pieces. Held only briefly, so big files don't sit in memory.
 *  A file still being collected keeps its place; others wait for one, so nothing has to be fetched twice. */
export function createFetcher({ url, request, keepMs = 60_000, waitMs = 30_000 }) {
  const held = new Map(), http = url.replace(/^ws/, "http").replace(/\/+$/, "");
  async function load(key, id) {
    let res; try { res = await request("artifacts.download", { sessionKey: key, artifactId: id }, 20_000); } catch (e) { throw new Error(/not.?found|unknown artifact|unsupported/i.test(`${e.info?.code} ${e.message}`) ? GONE : "Couldn't get this file from OpenClaw"); }
    if (res?.artifact?.sizeBytes > MAX_FILE) throw new Error(BIG);
    if (typeof res?.data === "string") { const b = Buffer.from(res.data, "base64"); if (b.length > MAX_FILE) throw new Error(BIG); return b; }
    // Only ever OpenClaw's own address: a link to anywhere else is not followed.
    if (typeof res?.url !== "string" || !/^\/(?!\/)/.test(res.url)) throw new Error("OpenClaw can't share this file");
    const at = new URL(http + res.url); if (at.origin !== new URL(http).origin) throw new Error("OpenClaw can't share this file");
    const r = await fetch(at, { redirect: "error", signal: AbortSignal.timeout(30_000) }).catch(() => { throw new Error("Couldn't get this file from OpenClaw"); });
    if (!r.ok) { await r.body?.cancel(); throw new Error(r.status === 404 || r.status === 410 ? GONE : "Couldn't get this file from OpenClaw"); }
    const parts = []; let size = 0;
    for await (const p of r.body) { size += p.length; if (size > MAX_FILE) throw new Error(BIG); parts.push(p); }
    return Buffer.concat(parts, size);
  }
  const drop = (k) => { clearTimeout(held.get(k)?.t); held.delete(k); };
  const room = () => {
    if (held.size < HELD) return true;
    for (const [k, h] of held) if (h.size && (h.got.size >= Math.ceil(h.size / PART) || Date.now() - h.used > IDLE_MS)) { drop(k); return true; }
    return false;
  };
  return {
    async part(key, id, part) {
      if (!isId(id) || !Number.isInteger(part) || part < 0) throw new Error("That file isn't valid");
      const k = `${key}|${id}`, end = Date.now() + waitMs; let h;
      while (!(h = held.get(k))) {
        if (room()) { held.set(k, h = { data: load(key, id), got: new Set(), used: Date.now(), size: 0 }); h.data.catch(() => { if (held.get(k) === h) drop(k); }); break; }
        if (Date.now() > end) throw new Error("Too many files are loading. Try again in a moment.");
        await new Promise((r) => setTimeout(r, 100));
      }
      const b = await h.data; h.size = Math.max(1, b.length); h.used = Date.now(); h.got.add(part); clearTimeout(h.t); h.t = setTimeout(() => { if (held.get(k) === h) drop(k); }, keepMs); h.t.unref?.();
      if (part * PART >= b.length && part) throw new Error("That file isn't valid");
      return { size: b.length, parts: Math.max(1, Math.ceil(b.length / PART)), data: b.subarray(part * PART, (part + 1) * PART).toString("base64url") };
    },
    clear() { for (const k of [...held.keys()]) drop(k); },
  };
}
