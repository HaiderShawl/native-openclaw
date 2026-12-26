// Turns what OpenClaw reports into the one status we show.
// Rule: only claim what we can prove. Anything unclear is "unsure".

export const QUIET_AFTER_MS = 2 * 60_000;

const ENDED = {
  done: ["done", "Done"],
  failed: ["failed", "Failed"],
  timeout: ["failed", "Timed out"],
  killed: ["stopped", "Stopped"],
  interrupted: ["stopped", "Interrupted"],
};

/** Status of one job, assuming we are in live contact with OpenClaw. */
export function jobStatus(row, { now, lastSignalAt }) {
  if (row.hasActiveRun === true) {
    if (row.status === "queued") return { kind: "queued", label: "Waiting to start" };
    const quietFor = lastSignalAt ? now - lastSignalAt : null;
    if (quietFor !== null && quietFor >= QUIET_AFTER_MS) {
      return { kind: "quiet", label: "Running, but quiet" };
    }
    return { kind: "working", label: "Working" };
  }
  if (row.waitingForBackgroundProcess || row.hasActiveSubagentRun) {
    return { kind: "working", label: "Working in the background" };
  }
  if (row.subagentRunState === "paused") return { kind: "queued", label: "Paused, waiting to continue" };
  // OpenClaw says a run is going but also that nothing is active: don't pick a side.
  if (row.hasActiveRun !== false) return { kind: "unsure", label: "Not sure" };
  if (row.status === "queued") return { kind: "queued", label: "Waiting to start" };
  if (ENDED[row.status]) {
    const [kind, label] = ENDED[row.status];
    return { kind, label };
  }
  if (row.status === undefined) return { kind: "idle", label: "Nothing run yet" };
  return { kind: "unsure", label: "Not sure" };
}

/** What we show for the connection itself. */
export function linkStatus(link) {
  switch (link.state) {
    case "live": return { kind: "live", label: "Connected" };
    case "lost": return { kind: "down", label: "Lost contact, checking why" };
    case "openclaw-down": return { kind: "down", label: "OpenClaw isn't answering" };
    case "unreachable": return { kind: "down", label: "Can't reach the computer" };
    case "pairing": return { kind: "wait", label: "Waiting for approval" };
    case "blocked": return { kind: "down", label: "OpenClaw refused the connection" };
    default: return { kind: "wait", label: "Connecting" };
  }
}

/** Silence alone doesn't say whose fault it is. The tunnel checks itself within 12 seconds,
 *  so only blame OpenClaw if the tunnel is still up after that, or a fresh attempt is refused. */
export function whyLost({ wasLive, tunnelUp, noAnswer, silentMs }) {
  if (!tunnelUp) return "unreachable";
  if (wasLive || (noAnswer && silentMs < 14_000)) return "lost";
  return "openclaw-down";
}

/** Chats started from the app have an ID for a name until they are given a real one. */
const usable = (row) => [row.displayName, row.label, row.derivedTitle].find((t) => t && !/app-[0-9a-f]{8}/.test(t));
export const needsTitle = (row) => /:app-[0-9a-f]{32}$/.test(row.key) && !usable(row);
export const agentOf = (key, names, emojis) => { const id = /^agent:([^:]+):/.exec(key)?.[1] ?? "main", name = names?.get(id); return { id, name: name && name !== "main" ? name : id === "main" ? "OpenClaw" : id, emoji: emojis?.get(id) ?? null }; };
/** The agent's own main chat carries the agent's name, not the name of whoever wrote to it first. */
export const titleOf = (row, names) => /^agent:[^:]+:main$/.test(row.key) ? agentOf(row.key, names).name
  : needsTitle(row) ? "New chat" : String(usable(row) || row.key).replace(/ id:\d+$/, "").replace(/^agent:[^:]+:/, "");

/** v: which things this helper can do, so an app never offers something an older one would ignore. 2: files, managing chats, search, models, tasks.
 *  3: older messages and archived chats in pages, and one task on its own.
 *  5: whether a message to a busy agent is read now or next. (4 came with drafts and snoozing.)
 *  6: usage, and how full a chat's memory is.
 *  The full view: once contact is lost, no job may keep claiming a live status. */
export function view({ link, rows, signals, needs = new Map(), names, emojis, now, clockOffset = 0 }) {
  const live = link.state === "live";
  const waiting = [...needs.values()].map((n) => {
    const expiresAt = n.expiresAt - clockOffset, open = now < expiresAt;
    return { ...n, expiresAt, createdAt: n.createdAt - clockOffset, open, canAnswer: live && open && !n.sending,
      job: rows.get(n.sessionKey) ? titleOf(rows.get(n.sessionKey), names) : null };
  }).sort((a, b) => a.expiresAt - b.expiresAt);
  const jobs = [...rows.values()].map((row) => {
    const at = (t) => (typeof t === "number" ? t - clockOffset : null);
    const last = Math.max(signals.get(row.key) ?? 0, at(row.lastActivityAt) ?? 0, at(row.startedAt) ?? 0) || null;
    let s = jobStatus(row, { now, lastSignalAt: last });
    if (waiting.some((n) => n.open && n.sessionKey === row.key)) s = { kind: "needs", label: "Needs you" };
    const settled = ["done", "failed", "stopped", "idle"].includes(s.kind);
    const shown = live ? s : { kind: "unsure", label: settled ? `Was: ${s.label}` : `Not sure (was: ${s.label})` };
    return {
      key: row.key,
      title: titleOf(row, names),
      agent: agentOf(row.key, names, emojis),
      main: /^agent:[^:]+:main$/.test(row.key),
      auto: /^agent:[^:]+:cron:/.test(row.key),
      preview: row.lastMessagePreview ? String(row.lastMessagePreview).replace(/(^|\s)MEDIA:\s*("[^"]*"?|\S+)/g, " ").replace(/\s+/g, " ").trim().slice(0, 160) || null : null,
      replyAt: at(row.lastAssistantMessage?.timestamp),
      mark: row.lastAssistantMessage?.timestamp ?? null, // OpenClaw's own time, never converted: it says which reply this is
      channel: row.channel ?? null,
      sid: row.sessionId ?? null,
      ...(row.pinned === true ? { pinned: true } : {}), ...(row.color ? { color: row.color } : {}), ...(row.archived === true ? { archived: true } : {}),
      ...(at(row.snoozedUntil) > now ? { snoozedUntil: at(row.snoozedUntil) } : {}),
      canStop: live && (row.hasActiveRun === true || !!row.waitingForBackgroundProcess || !!row.hasActiveSubagentRun || row.status === "queued"),
      kind: shown.kind,
      label: shown.label,
      error: row.lastRunError ? String(row.lastRunError).slice(0, 240) : null,
      startedAt: at(row.startedAt),
      endedAt: at(row.endedAt),
      lastSignalAt: last,
    };
  });
  const order = ["needs", "failed", "quiet", "working", "queued", "unsure", "stopped", "done", "idle"];
  jobs.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || (b.lastSignalAt ?? 0) - (a.lastSignalAt ?? 0));
  return { v: 6, link: { ...linkStatus(link), detail: link.detail ?? null, lastHeardAt: link.lastHeardAt ?? null, version: link.version ?? null }, jobs, needs: waiting, now };
}
