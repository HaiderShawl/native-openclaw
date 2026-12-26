// OpenClaw's chat history, reduced to a conversation: what the person said, what the agent answered,
// and, folded away, the notes and steps it took to get there.
import { draftRef, MAX_BODY, toDraft } from "@native/shared/drafts";
import { filesIn, mineIn, withoutPaths } from "./attached.mjs";

const textOf = (c) => typeof c === "string" ? c : Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n") : "";
const has = (c, type) => Array.isArray(c) && c.some((b) => type.test(b?.type ?? ""));
export const MAX_TEXT = 30_000;
const MAX_STEPS = 150, MAX_ALL = 220_000; // bytes: the relay carries at most 512 KB at a time, and locking adds a third
export const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
export const SILENTS = ["NO_REPLY", "HEARTBEAT_OK"], SILENT = new RegExp(`^(${SILENTS.join("|")})$`);
/** "I'm checking…" remarks made while working. OpenClaw marks them; the answer itself is not marked. */
const isNote = (m) => !!m.openclawStreamFallback || /:commentary:/.test(m.__openclaw?.mirrorIdentity ?? "") || has(m.content, /^toolCall$/);
const short = (s, n = 90) => { const t = String(s).replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n).trimEnd()}…` : t; };

/** The add-on's tool for showing the person a message to send. It only shows it. */
export const DRAFT_TOOL = "native_draft";

/** One tool use in plain words, or null when it says nothing useful to a person. */
export function stepText(name, args) {
  const a = args && typeof args === "object" ? args : {};
  if (["progress_card", "message", "wait", "ask_user"].includes(name)) return null;
  if (name === DRAFT_TOOL) return "Wrote a draft";
  if (/^web_?search$/i.test(name)) return typeof a.query === "string" ? `Searched for “${short(a.query, 70)}”` : "Searched the web";
  if (/^web_?fetch$/i.test(name)) { try { const u = new URL(a.url); return `Read ${short(u.host.replace(/^www\./, "") + u.pathname.replace(/\/$/, ""), 70)}`; } catch { return "Read a web page"; } }
  if (/^(bash|shell|exec|process)$/i.test(name)) return typeof a.command === "string" ? `Ran ${short(a.command.replace(/^\S*sh -l?c '([\s\S]*)'$/, "$1"), 70)}` : null; // the rest are wrappers around other steps
  if (/^(read|write|edit|apply_patch)$/i.test(name)) return name === "read" ? "Read a file" : "Changed a file";
  return `Used ${short(name.replace(/_+/g, " "), 40)}`;
}

/** before: only what came before the message with this ID, for loading older ones a page at a time. */
export function fromHistory(res, { busy = !!res.inFlightRun, count = 40, now = Date.now(), before } = {}) {
  const out = [], used = new Map();
  let steps = [], cards = [], asked = null, last = null, soon = false;
  const idOf = (m, who) => { const id = m.__openclaw?.id ?? `${who}-${m.timestamp ?? "x"}`, n = used.get(id) ?? 0; used.set(id, n + 1); return n ? `${id}~${n}` : id; };
  const work = () => { const w = steps.length ? { steps: steps.length > MAX_STEPS ? [{ kind: "note", text: "Earlier steps aren't shown" }, ...steps.slice(-MAX_STEPS)] : steps, ms: asked && last ? Math.max(0, last - asked) : null } : null; steps = []; return w; };
  const step = (kind, text) => { const p = steps.at(-1); if (p?.text !== text) steps.push({ kind, text }); };
  const drafts = () => { const l = cards; cards = []; return l.length ? { drafts: l } : null; };
  const close = () => { const w = work(), d = drafts(); if (w || d) out.push({ id: idOf({ timestamp: last }, "work"), who: "work", text: "", at: last, ...(w ? { work: w } : {}), ...d }); };
  for (const m of res.messages ?? []) {
    const who = m.role === "user" ? "you" : m.role === "assistant" ? "agent" : null;
    if (!who) continue;
    const raw = textOf(m.content ?? m.text).replace(/^\s*\[\[[^\]\n]{1,60}\]\]\s*/, "").trim(), { text, pending } = who === "agent" ? withoutPaths(raw) : { text: raw, pending: false }, files = who === "you" ? mineIn(m) : filesIn(m.content), picture = !files.length && Array.isArray(m.content) && m.content.some((b) => /image/.test(b?.type ?? "") && !b.artifactId);
    soon = pending && !files.length && now - (m.timestamp ?? 0) < 90_000; // its files are still being attached
    if (who === "you") { close(); asked = m.timestamp ?? null; }
    last = m.timestamp ?? last;
    if (who === "agent") for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "toolCall" && b.name === DRAFT_TOOL && !(b.arguments?.body?.length > MAX_BODY)) { // a longer one was refused, and the agent told so
      const d = toDraft(b.arguments), ref = draftRef(b.id ?? idOf(m, who), 0); if (d && !cards.some((x) => x.ref === ref)) cards.push({ ...d, ref });
    }
    if (who === "agent" && isNote(m) && !files.length) {
      if (text) step("note", short(text, 400));
      for (const b of Array.isArray(m.content) ? m.content : []) if (b?.type === "toolCall") { const t = stepText(String(b.name ?? "tool"), b.arguments); if (t) step("tool", t); }
      continue;
    }
    if ((!text && !picture && !files.length) || SILENT.test(text)) continue;
    const w = who === "agent" ? work() : null;
    out.push({ id: idOf(m, who), who, text: text.slice(0, MAX_TEXT), cut: text.length > MAX_TEXT, at: m.timestamp ?? null, picture, ...(files.length ? { files } : {}), ...(w ? { work: w } : {}), ...(who === "agent" ? drafts() : null),
      ...(who === "you" && typeof m.idempotencyKey === "string" ? { sendId: m.idempotencyKey.replace(/:user$/, "") } : {}) });
  }
  const doing = busy ? steps.at(-1)?.text ?? null : null;
  if (!busy) close();
  const end = before === undefined ? out.length : Math.max(0, out.findIndex((m) => m.id === before));
  let from = Math.max(0, end - count), size = 0;
  for (let i = end - 1; i >= from; i--) { size += bytes(out[i]); if (size > MAX_ALL && i < end - 1) { from = i + 1; break; } }
  if (before !== undefined) return { messages: out.slice(from, end), doing: null, older: from > 0 };
  return { messages: out.slice(from), doing, ...(soon ? { soon } : {}), older: from > 0 || !!res.hasMore };
}
