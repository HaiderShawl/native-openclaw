// Decides when a person should hear about something, and sends the alert.
// Alerts pass through Expo and Apple, who can read them. So the chat's name and the start of the message go in only
// when the phone has asked for previews. The chat's ID, and commands waiting for approval, never do.
import { chatRef } from "@native/shared";
import { SILENT } from "./history.mjs";

const SPARE = 1000; // converted times shift a little with every update
const WORDS = {
  reply: ["replied", "Open to read it."], failed: ["couldn't finish", "Open to see why."],
  approval: ["needs your approval", "Open to answer."], question: ["has a question for you", "Open to answer."],
};

/** Compares each view with the last one. asked: chats someone wrote to from the app and hasn't heard back on. */
export function createWatch(asked = new Set()) {
  let start = null;
  const replies = new Map(), failures = new Map(), told = new Set();
  return (view, clockOffset = 0) => {
    if (view.link.kind !== "live") return []; // old news can't be trusted
    start ??= view.now;
    const out = [];
    for (const n of view.needs) if (n.open && !told.has(n.id)) { told.add(n.id); const j = view.jobs.find((x) => x.key === n.sessionKey); out.push({ what: n.type, id: n.id, key: n.sessionKey ?? "", agent: j?.agent.name ?? "OpenClaw", chat: j?.title, said: n.type === "question" ? n.questions?.[0]?.text : null, until: n.expiresAt }); }
    for (const j of view.jobs) {
      const fresh = (j.mark ?? 0) > (replies.get(j.key) ?? start + clockOffset) + SPARE, broke = j.kind === "failed" && (j.endedAt ?? 0) > (failures.get(j.key) ?? start) + SPARE;
      if (!["done", "failed", "stopped"].includes(j.kind) || (!fresh && !broke)) continue; // still going, or nothing new
      if (j.mark) replies.set(j.key, j.mark); if (broke) failures.set(j.key, j.endedAt);
      // Chats from Telegram and the like already alert there, unless the last word came from the app.
      const elsewhere = !!j.channel && j.channel !== "webchat" && !asked.has(j.key);
      asked.delete(j.key);
      if (broke) out.push({ what: "failed", key: j.key, agent: j.agent.name, chat: j.title });
      else if (fresh && j.kind === "done" && !j.auto && !elsewhere && !j.snoozedUntil && !SILENT.test(j.preview ?? "")) out.push({ what: "reply", key: j.key, agent: j.agent.name, chat: j.title, said: j.preview });
    }
    return out;
  };
}

const PUSH = "https://exp.host/--/api/v2/push/send";
export const isToken = (t) => typeof t === "string" && /^Expo(nent)?PushToken\[[\w-]{10,80}\]$/.test(t);
/** The start of a message on one line, cut between words, without the marks used for bold, headings and code. */
export function snip(text, max = 140) {
  const s = String(text ?? "").replace(/```\w*|`|\*\*|__|^\s*(#{1,6}|>)\s+/gm, "").replace(/!?\[([^\]]*)\]\([^)\s]*(\)|$)/g, "$1").replace(/(^|\s)#{2,6}\s+/g, "$1").replace(/\s+/g, " ").trim(), all = [...s];
  if (all.length <= max) return s;
  const cut = all.slice(0, max - 1).join(""), gap = cut.lastIndexOf(" ");
  return `${(gap > max / 2 ? cut.slice(0, gap) : cut).replace(/[\s,;:.–—-]+$/, "")}…`;
}
export function toPush({ what, key, agent, until, chat, said }, { token, salt, preview }, now = Date.now()) {
  const [does, plain] = WORDS[what], r = chatRef(salt, key), who = snip(agent, 40), name = preview ? snip(chat, 60) : "", words = preview ? snip(said) : "";
  return { to: token, title: what === "reply" && words ? who : `${who} ${does}`, ...(name && name !== who ? { subtitle: name } : {}), body: words || plain, sound: "default", priority: "high", data: { r }, collapseId: r,
    ttl: until ? Math.max(1, Math.round((until - now) / 1000)) : 86_400 };
}
/** Tells a phone that another one can now use this OpenClaw. */
export const newPhonePush = ({ token }) => ({ to: token, title: "A new phone was connected", body: "It can use your OpenClaw. If this wasn't you, open Settings to remove it.", sound: "default", priority: "high", ttl: 86_400 });
/** Expo saying yes only means it will try. This asks how it went with Apple. */
async function delivered(id, log) {
  try {
    const res = await fetch(PUSH.replace("send", "getReceipts"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [id] }), signal: AbortSignal.timeout(10_000) });
    const r = (await res.json())?.data?.[id];
    if (r?.status === "error") { log("alert not delivered:", r.details?.apns?.reason ?? r.details?.error); return r.details?.error === "DeviceNotRegistered" ? "gone" : "failed"; }
    if (r?.status === "ok") log("alert delivered to Apple");
  } catch {}
  return "sent";
}
/** Returns "sent", "gone" when this phone no longer takes alerts, or "failed". */
export async function sendPush(push, { waits = [2000, 8000], check = 15_000, log = () => {} } = {}) {
  for (let i = 0; ; i++) {
    let why;
    try {
      const res = await fetch(PUSH, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(push), signal: AbortSignal.timeout(10_000) });
      const out = await res.json().catch(() => null), t = [out?.data].flat()[0];
      if (t?.status === "ok" && t.id) { await new Promise((r) => setTimeout(r, check)); return await delivered(t.id, log); }
      if (t?.details?.error === "DeviceNotRegistered") return "gone";
      why = t?.details?.error ?? out?.errors?.[0]?.code ?? `answer ${res.status}`;
      if (res.status < 500 && res.status !== 429 && why !== "MessageRateExceeded") { log("alert refused:", why); return "failed"; }
    } catch (e) { why = e.name === "TimeoutError" ? "no answer" : "no connection"; }
    if (i >= waits.length) { log("alert not sent:", why); return "failed"; }
    await new Promise((r) => setTimeout(r, waits[i]));
  }
}
