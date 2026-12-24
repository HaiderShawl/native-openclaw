// Photos and files from a phone. They arrive in pieces, wait here briefly in memory, then go to OpenClaw with their message.
import { cleanName, PART } from "./attached.mjs";

export const MAX_SEND = 18_000_000, MAX_FILES = 10; // OpenClaw takes about 19 MB in one message
const MAX_PICTURE = 6_000_000, HEX = /^[0-9a-f]{32}$/;
const count = (size) => Math.ceil(size / PART);

/** Checks what a phone says it will send. Returns a tidy list, or throws with a reason to show the person. */
export function checkFiles(files) {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files) || files.length > MAX_FILES) throw new Error(`You can send up to ${MAX_FILES} files at a time`);
  const list = files.map((f) => {
    if (!f || !HEX.test(f.id) || !Number.isInteger(f.size) || f.size < 0 || typeof f.type !== "string" || !/^[\w.+-]{1,60}\/[\w.+-]{1,100}$/.test(f.type)) throw new Error("That file isn't valid");
    if (!f.size) throw new Error("That file is empty");
    if (/^image\//.test(f.type) && f.size > MAX_PICTURE) throw new Error("That picture is too big. The limit is 6 MB");
    return { id: f.id, name: cleanName(f.name, f.type), type: f.type, size: f.size };
  });
  if (list.reduce((n, f) => n + f.size, 0) > MAX_SEND) throw new Error(`That's too much for one message. The limit is ${MAX_SEND / 1e6} MB`);
  return list;
}

export function createInbox({ keepMs = 10 * 60_000, maxHeld = 40_000_000 } = {}) {
  const held = new Map(); // file ID -> { size, parts, at }
  const tidy = () => { const now = Date.now(); let all = 0;
    for (const [id, h] of [...held].reverse()) { all += h.size; if (now - h.at > keepMs || (all > maxHeld && h !== [...held.values()].at(-1))) held.delete(id); } };
  const timer = setInterval(tidy, 60_000); timer.unref?.();
  return {
    /** Which pieces are still needed, per file. Null when everything is here. */
    missing(files) {
      let need = null;
      for (const f of files) {
        let h = held.get(f.id);
        if (!h || h.size !== f.size) { held.delete(f.id); held.set(f.id, h = { size: f.size, parts: new Array(count(f.size)).fill(null), at: 0 }); }
        h.at = Date.now();
        const gaps = h.parts.flatMap((p, i) => (p ? [] : i)); if (gaps.length) (need ??= {})[f.id] = gaps;
      }
      tidy(); return need;
    },
    put({ id, part, data }) {
      const h = held.get(id); if (!h) throw new Error("This file needs to be sent again");
      if (!Number.isInteger(part) || part < 0 || part >= h.parts.length || typeof data !== "string" || data.length > PART * 1.4) throw new Error("That file isn't valid");
      const b = Buffer.from(data, "base64url"); if (b.length !== (part === h.parts.length - 1 ? h.size - part * PART : PART)) throw new Error("That file isn't valid");
      h.parts[part] = b; h.at = Date.now(); return true;
    },
    /** What OpenClaw expects. The same files always give the same result, so a retry is recognised. */
    attachments: (files) => files.map((f) => ({ type: /^image\//.test(f.type) ? "image" : /^audio\//.test(f.type) ? "audio" : "file", mimeType: f.type, fileName: f.name, content: Buffer.concat(held.get(f.id).parts).toString("base64") })),
    drop(files) { for (const f of files) held.delete(f.id); },
    clear() { clearInterval(timer); held.clear(); },
    get size() { return held.size; },
  };
}
