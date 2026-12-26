// Sending messages and stopping jobs. The phone gives every message one ID and reuses it on every retry;
// OpenClaw refuses to run the same ID twice, even after it restarts.

/** Returns the one call OpenClaw expects, or throws with a reason to show the person. */
/** how: what to do with it while the agent is busy. steer: read it now, as part of what it's doing. followup: start on it afterwards. Not given: OpenClaw's own setting decides. */
export function toSend({ id, key, text, tried, sid, how }, rows, started = new Set(), files = []) {
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) throw new Error("This message has no valid ID");
  if (typeof text !== "string" || (!text.trim() && !files.length)) throw new Error("The message is empty");
  if (text.length > 20_000) throw new Error("The message is too long");
  // These run OpenClaw commands, such as wiping the chat, instead of talking to the agent.
  if (/^[\s\p{C}]*[/!]/u.test(text)) throw new Error("Messages can't start with / or ! here. Use OpenClaw for commands.");
  // A second message can follow the first before OpenClaw lists the new chat.
  if (!rows.has(key) && !started.has(key)) {
    const agents = new Set(["main", ...[...rows.keys()].map((k) => /^agent:([^:]+):/.exec(k)?.[1])]);
    const m = /^agent:([^:]+):app-([0-9a-f]{32})$/.exec(key);
    if (!m || !agents.has(m[1]) || (m[2] !== id && !tried)) throw new Error("That chat is no longer listed");
  }
  return ["chat.send", { sessionKey: key, message: text, idempotencyKey: id,
    // OpenClaw remembers IDs per chat. If the chat was restarted meanwhile, refuse rather than risk sending twice.
    // Every try must carry exactly the same details as the first, or OpenClaw rejects it as a different message.
    ...(typeof sid === "string" ? { expectedSessionId: sid } : {}), ...(how === "steer" || how === "followup" ? { queueMode: how } : {}) }];
}

/** sent: OpenClaw has it. wait: definitely not taken, safe to retry. unsure: retry with the same ID. failed: tell the person. */
export function sendOutcome(res, e) {
  if (!e) return res?.status === "error" ? { state: "failed", message: "OpenClaw couldn't run it." } : { state: "sent" };
  if (!e.info) return { state: "unsure" };
  const reason = e.info.details?.reason;
  if (reason === "chat-input-failed") return { state: "failed", message: "OpenClaw got it but couldn't run it." };
  if (reason === "session-incarnation-changed" || reason === "session-changed") return { state: "failed", message: "This chat was restarted in OpenClaw. Check it before sending again." };
  if (/^This message failed/.test(e.message)) return { state: "sent" }; // it arrived; the job itself shows the failure
  if (e.info.retryable || e.info.code === "UNAVAILABLE") return { state: "unsure" };
  return { state: "failed", message: `OpenClaw didn't accept it: ${String(e.message).slice(0, 200)}` };
}

/** A short name for a first message that is only files. */
export const filesTitle = (files) => { const pics = files.filter((f) => /^image\//.test(f.type)).length; return pics === files.length ? (pics === 1 ? "Photo" : `${pics} photos`) : files.length === 1 ? files[0].name : `${files.length} files`; };
/** A short title from the first message, for chats started here. "Can you find me…" becomes "Find me…". */
export const titleFrom = (text) => {
  const all = String(text).replace(/\s+/g, " ").trim(), cut = all.replace(/^(hi|hey|hello)\b[,!. ]*/i, "").replace(/^(can|could|would|will) you (please )?/i, "").replace(/^please /i, "");
  const t = cut.length > 2 ? cut[0].toUpperCase() + cut.slice(1) : all;
  return t.length <= 48 ? t : `${t.slice(0, 48).replace(/\s+\S*$/, "")}…`;
};

export const toStop = (key) => ["sessions.abort", { key, clearQueued: true, userInitiated: true }];
export function stopOutcome(res) {
  if (res?.status === "aborted") return "Stopped";
  if (res?.status === "no-active-run") return "Nothing was running";
  throw new Error("OpenClaw didn't say whether it stopped");
}
