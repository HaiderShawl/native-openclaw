// Messages an agent suggests sending for the person. Native shows each as a card with Edit and Send.
// Send only asks the agent: the words that go are exactly the ones on the card.

export const MAX_BODY = 8000;
const MAX_LINE = 500, MAX_WHO = 2500, MAX_RAW = 20_000; // MAX_WHO: about 80 addresses. All of them with the longest body still fit in one message
const HEADS = { to: "to", cc: "cc", bcc: "bcc", from: "from", subject: "subject" };
export const LABELS = [["to", "To"], ["cc", "Cc"], ["bcc", "Bcc"], ["from", "From"], ["subject", "Subject"]];
const TURNS = /[\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g; // these can make text read in a different order than it's sent
const wordsOf = (v) => Array.isArray(v) ? v.filter((x) => typeof x === "string").join(", ") : typeof v === "string" ? v : "";
const TAIL = /\(truncated\)[.…\s]*$/i;
/** One line. exact: an address, so nothing in it may be hidden, or one address could pass for another. */
const line = (v, max = MAX_LINE, exact = false) => wordsOf(v).slice(0, MAX_RAW).replace(/[\p{Cc}\u2028\u2029]+/gu, " ").replace(exact ? /\p{Cf}/gu : TURNS, "").replace(/ {2,}/g, " ").trim().slice(0, max);
export const cleanSubject = (v) => line(v);
export const cleanBody = (v) => typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(TURNS, "").replace(/^\n+/, "").trimEnd() : "";

/** Makes a draft from what an agent gave, or null when there's nothing to send. cut: part of it is missing, so it mustn't be sent. */
export function toDraft(v) {
  if (!v || typeof v !== "object") return null;
  const text = cleanBody(v.body), d = { body: text.slice(0, MAX_BODY) }; let cut = text.length > MAX_BODY || TAIL.test(text); if (!text) return null;
  // A cut address can be someone else's, and a cut list leaves people out, so these count as missing parts too.
  for (const k of Object.keys(HEADS)) { const max = k === "subject" ? MAX_LINE : MAX_WHO, t = line(v[k], max + 1, k !== "subject"); if (t) d[k] = t.slice(0, max); if (t.length > max || TAIL.test(t) || wordsOf(v[k]).length > MAX_RAW) cut = true; }
  if (!d.to) return null;
  for (const [k, max] of [["about", 160], ["why", 400], ["app", 30]]) { const t = line(v[k], max); if (t) d[k] = t; }
  if (typeof v.source === "string" && /^https:\/\/\S{1,2000}$/.test(v.source)) d.source = v.source;
  if (cut) d.cut = true;
  return d;
}
export const isEmail = (d) => d.subject !== undefined || /mail|outlook/i.test(d.app ?? "") || /\S@\S+\.\S/.test(d.to);

/** Reads "To: …, Subject: …, then the words". Null unless it starts with those lines and says who it's for or what about. */
function readDraft(text) {
  const rows = text.replace(/\r\n?/g, "\n").replace(/^\n+/, "").split("\n"), v = {}; let i = 0;
  for (; i < rows.length; i++) {
    const m = /^(?:[-*•] +)?(?:\*\*|__)?(to|cc|bcc|from|subject)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/i.exec(rows[i].trim()); if (!m) break;
    const k = HEADS[m[1].toLowerCase()]; if (k in v) return null; v[k] = m[2].replace(/^`(.*)`$/, "$1").replace(/^\[([^\]]+)\]\(mailto:\1\)$/i, "$1").replace(/^<([^<>]+)>$/, "$1");
  }
  if (!v.to || (i < 2 && !v.subject)) return null;
  const rest = rows.slice(i).join("\n").replace(/^\s*(?:\*\*|__)?(?:body|message)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?[ \t]*\n?/i, "");
  return toDraft({ ...v, body: rest });
}
const quick = /^[ \t>*_•-]{0,12}(to|subject)[*_]{0,2} ?:/im;
/** Splits a reply into its words and its drafts. Only drafts with a clear beginning and end count: in a code block, a quote,
 *  or between two lines. Anything else stays as text, so no stray sentence can end up in what's sent. Null when there are none. */
export function splitDrafts(text) {
  if (typeof text !== "string" || !quick.test(text)) return null;
  const rows = text.replace(/\r\n?/g, "\n").split("\n"), out = []; let words = [], found = false;
  const flush = () => { const t = words.join("\n").trim(); if (t) out.push({ text: t }); words = []; };
  const rule = (r) => /^ {0,3}([-*_])(?: *\1){2,} *$/.test(r);
  for (let i = 0; i < rows.length; i++) {
    let end = -1, inside = null; const fence = /^ {0,3}(`{3,}|~{3,})[^`]*$/.exec(rows[i]);
    if (fence) {
      end = rows.findIndex((r, n) => n > i && new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},} *$`).test(r)); if (end < 0) { words.push(...rows.slice(i)); break; }
      inside = rows.slice(i + 1, end).join("\n");
    } else if (/^ {0,3}>/.test(rows[i])) {
      end = i; while (end + 1 < rows.length && /^ {0,3}>/.test(rows[end + 1])) end++;
      inside = rows.slice(i, end + 1).map((r) => r.replace(/^ {0,3}> ?/, "")).join("\n");
    } else if (rule(rows[i])) {
      end = rows.findIndex((r, n) => n > i && rule(r)); if (end > 0) inside = rows.slice(i + 1, end).join("\n");
    }
    const d = inside === null ? null : readDraft(inside);
    if (d) { found = true; flush(); out.push({ draft: d }); i = end; }
    else if (fence || /^ {0,3}>/.test(rows[i])) { words.push(...rows.slice(i, end + 1)); i = end; }
    else words.push(rows[i]);
  }
  flush(); return found ? out : null;
}

/** A short name for one draft, the same on every phone, so a card knows it was already dealt with. */
export function draftRef(messageId, n) { let a = 0x811c9dc5, b = 0x9e3779b9; for (const ch of `${messageId}#${n}`) { const x = ch.codePointAt(0); a = Math.imul(a ^ x, 0x01000193) >>> 0; b = Math.imul(b ^ x, 0x85ebca6b) >>> 0; } return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0"); }

/** What the agent is asked when the person presses Send. No line inside the draft is the same as the ones around it, so its end is clear. */
export function sendRequest(d, ref) {
  const rows = new Set(d.body.split("\n")); let edge = "-".repeat(10); while (rows.has(edge)) edge += "-";
  return [`Send this ${isEmail(d) ? "email" : "message"} for me, exactly as written between the lines. I've checked it. If it answers something, send it as a reply there. If you can't send it, tell me why. (Draft ${ref}${d.app ? `, ${d.app}` : ""})`,
    "", edge, ...LABELS.flatMap(([k, name]) => (d[k] ? [`${name}: ${d[k]}`] : [])), "", d.body, edge].join("\n");
}
/** The other way round: which draft a message from the person asks to send. Null for any other message. draft: what was sent, unless only part of the message is here. */
export function sendAsked(text) {
  if (typeof text !== "string" || !text.startsWith("Send this ")) return null;
  const m = /^Send this (email|message) for me, exactly as written between the lines\.[^\n]{0,300} \(Draft ([0-9a-f]{16})(?:, ([^\n]{1,30}))?\)\n\n(-{10,})\n/.exec(text); if (!m) return null;
  const rest = text.slice(m[0].length), all = rest.endsWith(`\n${m[4]}`), stop = rest.length - m[4].length - 1, v = {};
  const rows = (all ? rest.slice(0, stop) : rest).split("\n"); let i = 0;
  for (; i < rows.length && rows[i]; i++) { const h = LABELS.find(([, name]) => rows[i].startsWith(`${name}: `)); if (!h) break; v[h[0]] = rows[i].slice(h[1].length + 2); }
  return { ref: m[2], email: m[1] === "email", to: v.to ?? "", draft: all ? toDraft({ ...v, app: m[3], body: rows.slice(i + 1).join("\n") }) : null };
}
