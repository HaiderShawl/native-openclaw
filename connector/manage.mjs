// Changing a chat (name, pin, color, snooze, archive, model) and searching inside chats.
import { memoryOf } from "./usage.mjs";

export const COLORS = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"];
const isMain = (key) => /^agent:[^:]+:main$/.test(key), DAY = 86400_000;
const flag = (v) => { if (typeof v !== "boolean") throw new Error("That change isn't valid"); return v; };

/** The calls that make one change, and what the chat looks like afterwards. now is OpenClaw's own time. */
export function toPatch(v, row, now) {
  const p = {}, then = {}, first = [];
  if (v.delete !== undefined) { // OpenClaw lets us delete only chats that were put away first
    if (v.delete !== true || Object.keys(v).some((k) => ["name", "color", "pinned", "archived", "snoozeMs"].includes(k))) throw new Error("That change isn't valid");
    if (isMain(row.key)) throw new Error("The agent's own chat can't be deleted");
    if (!row.sessionId) throw new Error("This chat hasn't started yet");
    const one = { key: row.key, expectedSessionId: row.sessionId };
    return { calls: [...(row.archived ? [] : [["sessions.patch", { ...one, archived: true }]]), ["sessions.delete", { ...one, deleteTranscript: true, archivedOnly: true }]], then: { deleted: true } };
  }
  if (v.name !== undefined) {
    if (isMain(row.key)) throw new Error("The agent's own chat keeps the agent's name");
    const name = v.name === null ? null : String(v.name).replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
    if (name !== null && (!name || [...name].length > 80)) throw new Error(name ? "That name is too long" : "Write a name first");
    p.label = name; then.label = then.displayName = name ?? undefined;
  }
  if (v.color !== undefined) { if (v.color !== null && !COLORS.includes(v.color)) throw new Error("That color isn't valid"); p.color = v.color; then.color = v.color ?? undefined; }
  if (v.pinned !== undefined) {
    p.pinned = then.pinned = flag(v.pinned);
    if (v.pinned && row.snoozedUntil > now) { first.push(["sessions.patch", { key: row.key, expectedSessionId: row.sessionId, snoozedUntil: null }]); then.snoozedUntil = undefined; } // OpenClaw won't pin a snoozed chat
  }
  if (v.archived !== undefined || v.snoozeMs !== undefined) {
    if (isMain(row.key)) throw new Error("The agent's own chat always stays in the list");
    if (!row.sessionId) throw new Error("This chat hasn't started yet");
    p.expectedSessionId = row.sessionId;
    if (v.archived !== undefined) p.archived = then.archived = flag(v.archived);
    if (v.snoozeMs !== undefined) {
      if (v.snoozeMs !== null && !(v.snoozeMs >= 60_000 && v.snoozeMs <= 366 * DAY)) throw new Error("Pick a later time");
      p.snoozedUntil = v.snoozeMs === null ? null : Math.round(now + v.snoozeMs); then.snoozedUntil = p.snoozedUntil ?? undefined;
    }
  }
  if (!Object.keys(p).length) throw new Error("Nothing to change");
  return { calls: [...first, ["sessions.patch", { key: row.key, ...p }]], then };
}
export function whyNot(e) {
  if (!e.info) return new Error("No confirmation from OpenClaw. Check the chat before trying again.");
  if (/label.*(in use|exists|taken|already)/i.test(e.message)) return new Error("Another chat already has that name");
  if (/admin|scope|forbidden/i.test(`${e.info.code} ${e.message}`)) return new Error("OpenClaw only lets its owner change this");
  return new Error(`OpenClaw didn't accept it: ${String(e.message).slice(0, 200)}`);
}

const THINK = { off: "Off", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra", persistent: "Persistent", adaptive: "Automatic" };
const level = (id) => THINK[id] ?? String(id)[0].toUpperCase() + String(id).slice(1);
/** The models to choose from, and what this chat uses now. */
export function modelsFor(list, session) {
  const models = (list?.models ?? []).filter((m) => m?.id && m.available !== false).slice(0, 60).map((m) => ({ id: `${m.provider}/${m.id}`, name: String(m.name ?? m.id).slice(0, 60), by: m.providerName ?? m.provider,
    levels: (m.thinkingLevels ?? []).map((l) => ({ id: l.id, name: level(l.id) })), usual: m.thinkingDefault ?? null, ...(m.tags?.includes("default") ? { usualModel: true } : {}), ...(m.recommended ? { good: true } : {}) }));
  const now = session?.model ? `${session.modelProvider}/${session.model}` : null, inUse = models.find((m) => m.id === now) ?? models.find((m) => m.usualModel);
  return { models, model: session?.modelOverrideSource ? now : null, using: inUse?.id ?? now, usingName: inUse?.name ?? session?.modelDisplayName ?? session?.model ?? null, think: session?.thinkingLevel ?? null, usualThink: session?.thinkingDefault ?? inUse?.usual ?? null, memory: memoryOf(session) };
}
/** model null: OpenClaw's usual one. think null: the model's usual amount. */
export function toModel({ model, think }, { models, using }) {
  const p = {};
  if (model !== undefined) { if (model !== null && !models.some((m) => m.id === model)) throw new Error("That model isn't available any more"); p.model = model; }
  const m = models.find((x) => x.id === (model === undefined ? using : model)) ?? models.find((x) => x.usualModel);
  if (think !== undefined) { if (think !== null && !m?.levels.some((l) => l.id === think)) throw new Error("This model doesn't have that setting"); p.thinkingLevel = think; }
  if (!Object.keys(p).length) throw new Error("Nothing to change");
  return p;
}

/** Messages that match, newest first, only from chats this phone can open. */
export const found = (res, titleFor) => (res?.results ?? []).flatMap((r) => {
  const t = titleFor(r?.sessionKey); if (!t || !["user", "assistant"].includes(r.role) || typeof r.snippet !== "string") return [];
  return [{ key: r.sessionKey, id: String(r.messageId), who: r.role === "user" ? "you" : "agent", text: r.snippet.replace(/\s+/g, " ").trim().slice(0, 240), at: r.timestamp ?? null, ...t }];
}).sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
