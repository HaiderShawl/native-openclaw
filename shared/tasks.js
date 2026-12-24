// Saying when a task runs in plain words, and asking an agent to set one up.
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const clock = (h, m) => new Date(2026, 0, 5, h, m).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** A daily, weekday or weekly time as its parts, or null for anything more unusual. */
export function readCron(expr) {
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7])$/.exec(String(expr).trim()); if (!m || +m[1] > 59 || +m[2] > 23) return null;
  return { minute: +m[1], hour: +m[2], days: m[3] === "*" ? "daily" : m[3] === "1-5" ? "weekdays" : +m[3] % 7 };
}
export const toCron = ({ minute, hour, days }) => `${minute} ${hour} * * ${days === "daily" ? "*" : days === "weekdays" ? "1-5" : days}`;
/** nextAt matters when a schedule names no time zone: then it follows the server's clock, and only the next run says what that is here. */
export function whenWords(w, now = Date.now(), here = Intl.DateTimeFormat().resolvedOptions().timeZone, nextAt = null) {
  if (w?.kind === "at") return w.at ? `Once, ${new Date(w.at).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", ...(new Date(w.at).getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) })} at ${clock(new Date(w.at).getHours(), new Date(w.at).getMinutes())}` : "Once";
  if (w?.kind === "every" && w.ms) { const n = w.ms / 60_000, [k, unit] = n % 1440 === 0 ? [n / 1440, "day"] : n % 60 === 0 ? [n / 60, "hour"] : [Math.round(n), "minute"]; return k === 1 ? `Every ${unit}` : `Every ${k} ${unit}s`; }
  if (w?.kind === "cron") { const p = readCron(w.expr); if (!p) return "On its own schedule";
    if (!w.tz) { const n = nextAt && new Date(nextAt), same = n && n.getHours() === p.hour && n.getMinutes() === p.minute; if (!n) return `${p.days === "daily" ? "Every day" : p.days === "weekdays" ? "Weekdays" : `Every ${DAYS[p.days]}`} at ${clock(p.hour, p.minute)} (server time)`;
      return `${p.days === "daily" ? "Every day" : p.days === "weekdays" ? (same ? "Weekdays" : "Five days a week") : `Every ${DAYS[n.getDay()]}`} at ${clock(n.getHours(), n.getMinutes())}`; }
    const day = p.days === "daily" ? "Every day" : p.days === "weekdays" ? "Weekdays" : `Every ${DAYS[p.days]}`;
    return `${day} at ${clock(p.hour, p.minute)}${w.tz !== here ? ` (${w.tz.split("/").at(-1).replaceAll("_", " ")} time)` : ""}`; }
  return "On its own schedule";
}
/** OpenClaw lets agents add tasks, not apps. So the app asks the agent, in words the person can read. */
export function taskRequest({ name, text, when }) {
  const exact = when.kind === "at" ? new Date(when.at).toISOString() : when.kind === "every" ? `every ${Math.round(when.ms / 60_000)} minutes` : `cron ${when.expr}, ${when.tz}`;
  return `${name.trim()}: please set this up as a scheduled task.\n\nWhen: ${whenWords(when)} (${exact})\nWhat to do: ${text.trim()}\n\nRun it in this chat, so I see the results here. Don't do it now. When it's set up, reply with one short line.`;
}
