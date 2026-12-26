// The words an agent is writing right now, before the message is finished and saved.
import { withoutPaths } from "./attached.mjs";
import { MAX_TEXT, SILENTS } from "./history.mjs";

/** What a person may see of a message that isn't finished: no tags, no file paths, none of OpenClaw's own signals, not even the start of one. */
export function readable(raw) {
  let t = String(raw).trimStart();
  if (/^\[\[[^\]\n]{0,60}\]?$/.test(t)) return ""; // a tag that isn't complete yet
  t = t.replace(/^\[\[[^\]\n]{1,60}\]\]\s*/, ""); if (t === "[") return "";
  if (SILENTS.some((s) => s.startsWith(t.trim()))) return "";
  const at = t.lastIndexOf("\n") + 1, end = t.slice(at); // the last line may be the start of a file's path
  if (/^ {0,3}(M(E(D(I(A(:\s*)?)?)?)?)?)$/.test(end)) t = t.slice(0, at);
  return withoutPaths(t).text.trimEnd().slice(0, MAX_TEXT);
}

/** Follows OpenClaw's "chat" events. OpenClaw sends the first part of a message whole, then only what was added.
 *  When a message is finished, or saved with more to come, it is empty again: the chat itself has it by then. */
export function createWords() {
  const now = new Map(); let count = 0; // chat -> { id, run, raw, text }. id changes with every new message
  return {
    /** Returns whether what a person sees has changed. */
    take(key, p) {
      const old = now.get(key);
      if (p.state !== "delta") { if (!["final", "aborted", "error"].includes(p.state) || !old || (p.runId && old.run !== p.runId)) return false; now.delete(key); return !!old.text; }
      const c = p.message?.content, whole = Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n") : typeof c === "string" ? c : null, added = typeof p.deltaText === "string" ? p.deltaText : "";
      const goes = old && old.run === p.runId; if (whole === null && !p.replace && !goes) return false; // we missed how it began, so there's nothing to add to
      const raw = (whole ?? (p.replace ? added : old.raw + added)).slice(0, MAX_TEXT * 2);
      if (!raw) { now.delete(key); return !!old?.text; }
      const text = readable(raw); now.set(key, { id: goes ? old.id : ++count, run: p.runId, raw, text });
      return text !== (old?.text ?? "") || !goes;
    },
    get(key) { const w = now.get(key); return w?.text ? { id: w.id, text: w.text } : null; },
    /** Contact with OpenClaw was lost, so nothing is known to be under way. Returns the chats this changes. */
    clear() { const keys = [...now.keys()]; now.clear(); return keys; },
  };
}
