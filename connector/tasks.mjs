// Tasks an agent runs by itself at set times. OpenClaw lets us change, run and delete them. Only the agent can add one, when asked in a chat.
import { bytes } from "./history.mjs";

const isId = (v) => typeof v === "string" && /^[\w:.-]{1,200}$/.test(v), num = (v) => (Number.isFinite(v) ? v : null);

const whenOf = (s) => (s?.kind === "at" ? { kind: "at", at: typeof s.at === "number" ? s.at : Date.parse(s.at) || null } : s?.kind === "every" ? { kind: "every", ms: num(s.everyMs) } : s?.kind === "cron" ? { kind: "cron", expr: String(s.expr ?? ""), tz: s.tz ?? null } : { kind: "other" });
const MAX_TEXT = 8000, WRITTEN = ["agentTurn", "systemEvent"], said = (j) => String(j.payload?.message ?? j.payload?.text ?? "");
/** Only a message to the agent can be rewritten here. Other tasks run a script or a command, and new words would replace it. */
const canWrite = (j) => WRITTEN.includes(j.payload?.kind);
/** One task, for the phone. chatOf says which listed chat shows its results. */
export function fromTask(j, chatOf = () => null) {
  const s = j.state ?? {}, builtIn = !!j.declarationKey, bad = ["error", "failed", "timeout"].includes(s.lastRunStatus ?? s.lastStatus);
  return { id: j.id, name: String(j.displayName || j.name || "Task").slice(0, 120), text: builtIn || !canWrite(j) ? null : said(j).slice(0, MAX_TEXT), ...(!builtIn && !canWrite(j) ? { fixed: true } : {}), ...(!builtIn && canWrite(j) && said(j).length > MAX_TEXT ? { cut: true } : {}), on: j.enabled !== false, when: whenOf(j.schedule), builtIn,
    nextAt: j.enabled === false ? null : num(s.nextRunAtMs ?? j.nextRunAtMs), lastAt: num(s.lastRunAtMs), last: s.lastRunAtMs ? (bad ? "failed" : "ok") : null, error: bad ? String(s.lastError ?? s.lastErrorReason ?? "").slice(0, 240) || null : null,
    agent: j.agentId ?? j.effectiveAgentId ?? "main", chat: chatOf(j) };
}
/** Many long tasks don't fit in one message. Then the list carries only the start of each, and the task's own page asks for the rest. */
export function fitTasks(list, max = 250_000) {
  for (const n of [1000, 200, 0]) { if (bytes(list) <= max) break; list = list.map((t) => (t.text && t.text.length > n ? { ...t, text: t.text.slice(0, n), cut: true } : t)); }
  return list;
}
function toWhen(w, now) {
  if (w?.kind === "at") { if (!(w.at > now + 30_000)) throw new Error("Pick a time that hasn't passed"); return { kind: "at", at: new Date(w.at).toISOString() }; }
  if (w?.kind === "every") { if (!(w.ms >= 300_000 && w.ms <= 90 * 86400_000)) throw new Error("Pick at least 5 minutes"); return { kind: "every", everyMs: Math.round(w.ms) }; }
  if (w?.kind === "cron" && typeof w.expr === "string" && /^[\d*,/\- ]{9,80}$/.test(w.expr) && w.expr.trim().split(/ +/).length === 5) { try { new Intl.DateTimeFormat("en", { timeZone: w.tz }); } catch { throw new Error("That time zone isn't valid"); } return { kind: "cron", expr: w.expr.trim(), ...(w.tz ? { tz: w.tz } : {}) }; }
  throw new Error("That time isn't valid");
}
/** The one call for what the person pressed. */
export function toTask(v, job, now = Date.now()) {
  if (!isId(v.id) || !job) throw new Error("That task is no longer there");
  if (job.declarationKey) throw new Error("This one is part of OpenClaw, so it can't be changed here");
  if (v.do === "run") return ["cron.run", { id: v.id, mode: "force" }];
  if (v.do === "delete") return ["cron.remove", { id: v.id }];
  if (v.do === "pause" || v.do === "resume") {
    if (v.do === "resume" && job.schedule?.kind === "at" && !(Date.parse(job.schedule.at) > now)) throw new Error("Its time has passed. Change the time first");
    return ["cron.update", { id: v.id, patch: { enabled: v.do === "resume" } }];
  }
  if (v.do !== "edit") throw new Error("This version can't do that yet");
  const patch = {};
  if (v.name !== undefined) { const n = String(v.name).replace(/\s+/g, " ").trim(); if (!n || n.length > 80) throw new Error("Give it a short name"); patch.name = n; }
  if (v.text !== undefined) { const t = String(v.text).trim(); if (!canWrite(job)) throw new Error("This task runs something other than a message to the agent, so what it does can't be changed here"); if (said(job).length > MAX_TEXT) throw new Error("This task's text is too long to change here"); if (!t || t.length > MAX_TEXT) throw new Error("Write what it should do"); patch.payload = job.payload?.kind === "systemEvent" ? { kind: "systemEvent", text: t } : { kind: "agentTurn", message: t }; }
  if (v.when !== undefined) { patch.schedule = toWhen(v.when, now); patch.deleteAfterRun = patch.schedule.kind === "at"; }
  if (!Object.keys(patch).length) throw new Error("Nothing to change");
  return ["cron.update", { id: v.id, patch }];
}
