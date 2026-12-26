// Follows OpenClaw's chats and carries out what phones ask. Used by the helper on a Mac and by the OpenClaw add-on.
// It never starts anything by itself: it only sends, answers or stops when someone asks.
import fs from "node:fs";
import path from "node:path";
import { CLIENT, Gateway, loadDevice, saveDevice } from "./gateway.mjs";
import { createWatch } from "./alerts.mjs";
import { createFetcher, fileList, sentLine } from "./attached.mjs";
import { createHost } from "./host.mjs";
import { bytes, fromHistory } from "./history.mjs";
import { checkFiles, createInbox } from "./incoming.mjs";
import { found, modelsFor, toModel, toPatch, whyNot } from "./manage.mjs";
import { fromApproval, fromQuestion, outcome, toCall } from "./needs.mjs";
import { filesTitle, sendOutcome, stopOutcome, titleFrom, toSend, toStop } from "./outgoing.mjs";
import { createTracks, stepNow } from "./progress.mjs";
import { usageCall, usageFor } from "./usage.mjs";
import { createWords } from "./words.mjs";
import { agentOf, needsTitle, titleOf, view, whyLost } from "./status.mjs";
import { fitTasks, fromTask, toTask } from "./tasks.mjs";

const POLL_MS = 5_000, ANSWER_MS = 6_000, REST_MS = 30_000;
export const PAGE = 100, MAX_CHATS = 1000;

/** dir: where keys, paired phones and chat names are kept. reachable: whether it's worth trying to connect.
 *  setupToken: gets the one-time token for a first connection. */
export function createEngine({ url, dir, titlesFile = path.join(dir, "titles.json"), client = CLIENT, setupToken, reachable = () => true, relay, publicRelay, computer, trace = false, log = () => {}, onChange = () => {} }) {
const device = loadDevice(dir);
const started = Date.now();
const link = { state: "connecting", lastHeardAt: null };
let rows = new Map(), clockOffset = 0, gw = null, retry = null, delay = 1000, stopping = false, starting = false;
const needs = new Map(), recent = [], signals = new Map(), words = createWords();
const sending = new Map(), begun = new Set(), names = new Map(), emojis = new Map(), tracks = createTracks(); // tracks: how far each busy chat is
// Names we worked out for chats started in the app, kept so a restart doesn't turn them all into "New chat".
const TITLES = titlesFile;
const titles = new Map((() => { try { return Object.entries(JSON.parse(fs.readFileSync(TITLES, "utf8"))); } catch { return []; } })());
function nameChat(key, title) {
  titles.set(key, title);
  const keep = [...titles].filter(([k, t]) => t && (rows.has(k) || k === key));
  try { fs.writeFileSync(TITLES + ".new", JSON.stringify(Object.fromEntries(keep)), { mode: 0o600 }); fs.renameSync(TITLES + ".new", TITLES); } catch (e) { log("couldn't save chat names:", e.message); }
}
function setLink(state, detail = null) {
  if (link.state !== state || link.detail !== detail) log("link:", state, detail ?? "");
  link.state = state; link.detail = detail; push();
}

async function connect() {
  clearTimeout(retry);
  if (stopping || gw || starting || !reachable()) return;
  let poll = null, me, bootstrapToken;
  if (!device.token && setupToken) {
    starting = true;
    try { bootstrapToken = await setupToken(); } catch (e) { setLink("blocked", e.message); if (!stopping) { retry = setTimeout(connect, delay); delay = Math.min(delay * 1.7, 60_000); } return; } finally { starting = false; }
    if (stopping || gw || !reachable()) return;
  }
  me = gw = new Gateway({
    url, device, bootstrapToken, client, save: (d) => saveDevice(d, dir),
    onFrame: () => { link.lastHeardAt = Date.now(); },
    onHello: async (hello, scopes) => {
      link.version = hello.server?.version;
      log("connected to OpenClaw", link.version, "access:", scopes.join(", "));
      try {
        const ask = async (method) => {
          await readChats(me, method);
          await syncNeeds(me);
          // OpenClaw doesn't name jobs started here, so use their first message. One read per job, one job at a time.
          const bare = [...rows.values()].find((r) => needsTitle(r) && !titles.has(r.key));
          if (method === "sessions.list" && bare) {
            titles.set(bare.key, null);
            const h = await me.request("chat.history", { sessionKey: bare.key, limit: 200 }, ANSWER_MS).catch(() => null);
            const first = h && fromHistory(h).messages.find((m) => m.who === "you");
            if (first) nameChat(bare.key, first.text ? titleFrom(first.text) : first.files ? filesTitle(first.files) : "Photo"); else if (!h) titles.delete(bare.key);
          }
        };
        await ask("sessions.subscribe");
        const list = await me.request("agents.list", {}, ANSWER_MS).catch(() => null); // names are a nicety: carry on without them
        for (const a of list?.agents ?? []) { names.set(a.id, a.identity?.name ?? a.name); emojis.set(a.id, a.identity?.emoji ?? null); }
        setLink("live"); delay = 1000;
        const again = () => { poll = setTimeout(async () => {
          try { await ask("sessions.list"); push(); again(); }
          catch (e) { me.close(refused(e)); }
        }, POLL_MS); };
        again();
      } catch (e) { me.close(refused(e)); }
    },
    onEvent: (event, p) => {
      if (/^(exec\.approval|plugin\.approval|question)\.(requested|resolved)$/.test(event)) syncNeeds(me).then(push, () => {});
      const key = p.sessionKey ?? p.key ?? p.session?.key;
      if (key) signals.set(key, Date.now());
      if (event === "sessions.changed" && p.session?.key) {
        touched.add(p.session.key);
        if (p.reason === "delete" || p.session.archived === true) rows.delete(p.session.key);
        else rows.set(p.session.key, { ...rows.get(p.session.key), ...p.session });
      }
      const writing = event === "chat" && p.state === "delta" || event === "agent" && p.stream === "assistant";
      if (event === "chat" && key && words.take(key, p)) host?.words(key);
      if (key && event === "session.tool" && p.data?.phase === "start") tracks.did(key, stepNow(p.data.name));
      if (key && event === "chat" && p.state === "delta" && tracks.did(key, "Writing", tracks.get(key)?.doing !== "Writing")) host?.changed();
      if (key && event === "progressCard.changed") me.request("progressCard.get", { sessionKey: key }, ANSWER_MS).then((r) => { tracks.card(key, r?.card); host?.changed(); }, () => {});
      if (key && event === "chat" && ["final", "aborted", "error"].includes(p.state)) tracks.over(key);
      if (trace) log("event:", event, key ?? "", p.reason ?? "", p.session ? JSON.stringify(pick(p.session)) : "");
      if (key && !writing) push(); // words arrive many times a second and change nothing in the list; the next regular update carries the time
    },
    onClose: (info) => {
      clearTimeout(poll); if (gw === me) gw = null; for (const k of words.clear()) host?.words(k); tracks.clear();
      const e = info.error;
      if (e?.code === "PAIRING_REQUIRED" || e?.code === "NOT_PAIRED") setLink("pairing", e.requestId ? `Request ${e.requestId}` : null);
      else if (e?.code && e.code !== "UNAVAILABLE") setLink("blocked", `${e.code}: ${e.message}`);
      else setLink(whyLost({ wasLive: link.state === "live", tunnelUp: reachable(),
        noAnswer: /no answer|stopped answering/.test(info.reason ?? ""), silentMs: Date.now() - (link.lastHeardAt ?? started) }));
      if (!stopping && reachable()) { retry = setTimeout(connect, delay); delay = Math.min(delay * 1.7, 10_000); }
    },
  });
}
// OpenClaw answering "no" is not the same as OpenClaw not answering.
const refused = (e) => e.info ? { reason: e.message, error: { code: e.info.code ?? "REFUSED", message: e.message } }
  : { reason: e.timedOut ? "stopped answering" : e.message };
const pick = (r) => ({ status: r.status, hasActiveRun: r.hasActiveRun, activeRunIds: r.activeRunIds, abortedLastRun: r.abortedLastRun, lastRunError: r.lastRunError });
const LIST = { limit: PAGE, rowMode: "sidebar", includeLastMessage: true };
const rowsOf = (list) => list.sessions.map((r) => [r.key, Object.assign({}, ...(r.sharedFacts ?? []).map((i) => list.sharedFacts?.[i]), r)]);
/** The pages after the first. Returns what they held, and whether there was still more after our limit. */
async function otherPages(g, first, params, ms) {
  const found = []; let next = first.hasMore ? first.nextOffset ?? first.sessions.length : null;
  while (next && next < MAX_CHATS) { const p = await g.request("sessions.list", { ...LIST, ...params, offset: next }, ms); found.push(...rowsOf(p)); next = p.hasMore && p.sessions.length ? p.nextOffset ?? next + p.sessions.length : null; }
  return { found, more: !!next };
}
let restAt = 0, moreChats = false; const touched = new Set(); // chats OpenClaw told us about while we were reading the list
/** OpenClaw lists 100 chats at a time, newest first. The first page is read every time, the others less often. */
async function readChats(g, method) {
  touched.clear();
  const res = await g.request(method, LIST, ANSWER_MS), list = res.list ?? res, page = new Map(rowsOf(list));
  // Small differences are only the time an answer takes to arrive. Following them would make every chat look changed each time.
  if (typeof list.ts === "number") { const now = list.ts - Date.now(); if (Math.abs(now - clockOffset) > 500) clockOffset = now; }
  const all = !list.hasMore, due = method === "sessions.subscribe" || Date.now() - restAt > REST_MS;
  rows = new Map([...page, ...(all ? [] : [...rows].filter(([k]) => !page.has(k)))]);
  if (all) { moreChats = false; return; }
  if (!due) return;
  const { found, more } = await otherPages(g, list, {}, ANSWER_MS), here = new Set([...page.keys(), ...found.map(([k]) => k)]);
  for (const [k, r] of found) if (!page.has(k) && !touched.has(k)) rows.set(k, r);
  for (const k of [...rows.keys()]) if (!here.has(k) && !touched.has(k)) rows.delete(k);
  restAt = Date.now(); moreChats = more;
}

// OpenClaw's list is the truth. When something leaves it, ask OpenClaw what happened.
let syncing = null, again = false;
function syncNeeds(g) {
  if (syncing) { again = true; return syncing; }
  return syncing = (async () => {
    do {
      again = false;
      const [ex, pl, qu] = await Promise.all(["exec.approval.list", "plugin.approval.list", "question.list"].map((m) => g.request(m, {}, ANSWER_MS)));
      const list = (r) => Array.isArray(r) ? r : r.approvals ?? r.items ?? [];
      const found = [...list(ex).map((r) => fromApproval("exec", r)), ...list(pl).map((r) => fromApproval("plugin", r)), ...qu.questions.map(fromQuestion)];
      const ids = new Set(found.map((n) => n.id));
      for (const old of [...needs.values()]) if (!ids.has(old.id)) await settle(g, old);
      for (const n of found) needs.set(n.id, { ...n, sending: needs.get(n.id)?.sending });
    } while (again);
  })().finally(() => { syncing = null; });
}
async function settle(g, item, known) {
  let record = known;
  if (!record) try {
    record = item.type === "approval" ? (await g.request("approval.get", { id: item.id }, ANSWER_MS)).approval
      : (await g.request("question.get", { id: item.id }, ANSWER_MS)).question;
  } catch (e) { if (!e.info) throw e; }
  if (!needs.delete(item.id)) return;
  recent.unshift({ id: item.id, key: item.sessionKey ?? null, type: item.type, title: String(item.command ?? item.questions?.[0]?.text ?? item.title).slice(0, 300), result: outcome(record), at: Date.now() });
  recent.length = Math.min(recent.length, 20);
  log("settled:", item.type, item.id, outcome(record));
}
async function answer(body) {
  const item = needs.get(body.id), g = gw;
  if (!item) throw new Error("This is no longer waiting for an answer");
  if (link.state !== "live" || !g) throw new Error("Not connected, so nothing was sent");
  if (item.sending) throw new Error("Already sending");
  const [method, params] = toCall(item, body);
  item.sending = true; push();
  try {
    const res = await g.request(method, params, ANSWER_MS);
    await settle(g, item, res.approval ?? res);
    return outcome(res.approval ?? res);
  } catch (e) {
    if (needs.has(item.id)) needs.get(item.id).sending = false;
    if (e.info) throw new Error(`OpenClaw didn't accept it: ${e.message}`);
    throw new Error("No confirmation from OpenClaw. It may or may not have arrived.");
  } finally { push(); }
}

// OpenClaw's chat list leaves out replies that are only files: no time, no preview. Look in the chat itself, once per turn.
const looked = new Map(), onlyFiles = new Map();
// Goes by times: the regular list has no run IDs, only the live updates do.
const unheard = (r) => r.endedAt && r.hasActiveRun !== true && (r.lastInteractionAt ?? 0) > (r.lastAssistantMessage?.timestamp ?? 0) && Date.now() + clockOffset - (r.lastActivityAt ?? 0) < 7 * 86400_000;
function lookForFiles() {
  if (link.state !== "live" || !gw) return;
  for (const [k, r] of rows) {
    const turn = `${r.startedAt ?? ""}|${r.endedAt}`;
    if (unheard(r) && looked.get(k) !== turn) { looked.set(k, turn); lookIn(k, turn, 5).catch(() => { if (looked.get(k) === turn) setTimeout(() => looked.delete(k), 20_000).unref?.(); }); }
  }
}
async function lookIn(key, turn, tries) {
  const h = fromHistory(await gw.request("chat.history", { sessionKey: key, limit: 60 }, 12_000), { busy: false }), m = h.messages.at(-1);
  // The reply is saved, and its files attached, a moment after the run ends.
  if ((h.soon || m?.who !== "agent") && tries > 1) { await new Promise((r) => setTimeout(r, 2500)); return stopping || looked.get(key) !== turn ? null : lookIn(key, turn, tries - 1); }
  if (m?.who !== "agent" || !m.files) return;
  onlyFiles.set(key, { at: m.at, text: m.text || sentLine(m.files) }); push();
}
const filled = (k, r) => { const f = onlyFiles.get(k), t = titles.get(k); return { ...r, ...(t ? { derivedTitle: r.derivedTitle ?? t } : {}), ...(f && f.at > Math.max(r.lastAssistantMessage?.timestamp ?? 0, r.lastInteractionAt ?? 0) ? { lastMessagePreview: f.text, lastAssistantMessage: { text: f.text, timestamp: f.at } } : {}) }; };
const shown = (from) => view({ link, rows: new Map([...from].map(([k, r]) => [k, filled(k, r)])), signals, needs, names, emojis, now: Date.now(), clockOffset });
const current = () => ({ recent, ...(moreChats ? { more: MAX_CHATS } : {}), ...shown(rows) });
// Phones reach us through the relay. With no relay set, only the local page works.
const host = relay ? createHost({ relay, publicRelay, file: path.join(dir, "host.json"), computer, log, getView: current, getTrack: tracks.get, getWords: (key) => (rows.has(key) || begun.has(key) ? words.get(key) : null),
  actions: { answer, send, stop: ({ key }) => stopJob(String(key)), history: ({ key, count, around, before }) => history(String(key), count, around, before), files: ({ key }) => files(String(key)), file: ({ key, id, part }) => (usable(String(key)), fetcher.part(String(key), id, part)),
    put: (v) => inbox.put(v), manage, archived, search, models: ({ key }) => models(String(key)), model: setModel, tasks, task, usage } }) : null;
const fetcher = createFetcher({ url, request: (...a) => gw.request(...a) });
const inbox = createInbox(), delivered = new Set();
let away = new Map(); // archived chats, as last looked up
function usable(key) {
  if (!rows.has(key) && !away.has(key)) throw new Error("That chat is no longer listed");
  if (link.state !== "live" || !gw) throw new Error("Can't load this until OpenClaw is back");
}
async function files(key) {
  usable(key);
  const [res, h] = await Promise.all([gw.request("artifacts.list", { sessionKey: key, messageRole: "assistant" }, 12_000), gw.request("chat.history", { sessionKey: key, limit: 1000 }, 12_000).catch(() => null)]);
  return fileList(res, h);
}
async function history(key, count, around, before) {
  usable(key);
  let many = Number.isInteger(count) ? Math.min(Math.max(count, 40), 400) : 40;
  const res = await gw.request("chat.history", { sessionKey: key, limit: many > 40 || around || before ? 1000 : 400 }, 12_000), busy = !!res.inFlightRun || rows.get(key)?.hasActiveRun === true;
  if (typeof before === "string") return fromHistory(res, { busy, count: many, before });
  if (typeof around !== "string") return fromHistory(res, { busy, count: many });
  // Opened from a search result: load back as far as that message, with a few before it.
  // It may not all fit in one answer. hit: the message is in this one. there: it exists further back, so ask for older pages.
  const parts = [], all = []; let page = fromHistory(res, { busy, count: 1000 });
  for (;;) { parts.push(page.messages); if (!page.older || page.messages.some((m) => m.id === around) || !page.messages.length) break; page = fromHistory(res, { busy, count: 1000, before: page.messages[0].id }); }
  for (const p of parts.reverse()) all.push(...p);
  const i = all.findIndex((m) => m.id === around); if (i >= 0) many = Math.max(many, Math.min(400, all.length - i + 8));
  const out = fromHistory(res, { busy, count: many });
  return { ...out, count: many, hit: out.messages.some((m) => m.id === around), there: i >= 0 };
}
async function send(m) {
  let call, files; try { files = checkFiles(m.files); call = toSend(m, rows, begun, files); } catch (e) { if (link.state === "live") return { state: "failed", message: e.message }; }
  if (link.state !== "live" || !gw) return { state: "wait" };
  if (sending.has(m.id)) return sending.get(m.id);
  if (files.length) {
    if (delivered.has(m.id)) return { state: "sent" }; // our answer got lost on the way: don't ask for the files again
    const need = inbox.missing(files); if (need) return { state: "missing", need };
    call[1].attachments = inbox.attachments(files);
  }
  const ms = files.length ? 60_000 : 12_000, go = () => gw.request(call[0], call[1], ms);
  // An older OpenClaw doesn't know this detail and refuses the whole message, before doing anything. Then its own setting decides.
  const job = go().catch((e) => { if (!call[1].queueMode || !e.info || !/queueMode/.test(e.message) || !gw) throw e; delete call[1].queueMode; return go(); }).then((r) => sendOutcome(r), (e) => sendOutcome(null, e))
    .then((r) => { log("message:", m.id.slice(0, 8), m.tried ? "(retry)" : "", r.state, r.message ?? ""); if (r.state === "sent") { begun.add(m.key); asked.add(m.key); if (files.length) { inbox.drop(files); delivered.add(m.id); if (delivered.size > 500) delivered.delete(delivered.values().next().value); } } return r; })
    .finally(() => { sending.delete(m.id); push(); });
  sending.set(m.id, job);
  if (m.key.endsWith(`:app-${m.id}`)) nameChat(m.key, m.text.trim() ? titleFrom(m.text) : filesTitle(files));
  return job;
}
const need = () => { if (link.state !== "live" || !gw) throw new Error("Not connected, so nothing was changed"); return gw; };
const change = async (method, params) => { try { return await need().request(method, params, 12_000); } catch (e) { throw /^Not connected/.test(e.message) ? e : whyNot(e); } };
async function manage(v) {
  need(); const key = String(v.key), row = rows.get(key) ?? away.get(key); if (!row) throw new Error("That chat is no longer listed");
  const { calls, then } = toPatch(v, row, Date.now() + clockOffset);
  let put = false; // away, on its way to being deleted
  for (const [method, params] of calls) {
    try { const r = await change(method, params); if (method === "sessions.delete" && r?.deleted === false) throw new Error("OpenClaw didn't delete it"); }
    catch (e) { if (put) { rows.delete(key); away.set(key, { ...row, archived: true }); push(); throw new Error(`It's in Archived now, but wasn't deleted. ${e.message}`); } throw e; }
    put = then.deleted && method === "sessions.patch";
  }
  if (then.deleted) { rows.delete(key); away.delete(key); log("chat deleted"); push(); return true; }
  const now = { ...row, ...then }; // shown at once; OpenClaw's own list follows
  if (now.archived) { rows.delete(key); away.set(key, now); } else { away.delete(key); rows.set(key, now); }
  log("chat changed:", Object.keys(v).filter((k) => !["key", "type", "s", "n"].includes(k)).join(", ")); push(); return true;
}
/** from: where to carry on, for an app that reads them in parts. Without it, as many as fit in one answer. */
async function archived({ from } = {}) {
  if (!(from > 0)) { const g = need(), res = await g.request("sessions.list", { ...LIST, archived: true }, 12_000), { found } = await otherPages(g, res, { archived: true }, 12_000); away = new Map([...rowsOf(res), ...found]); }
  const all = shown(away).jobs.sort((a, b) => (b.lastSignalAt ?? 0) - (a.lastSignalAt ?? 0)), start = Number.isInteger(from) && from > 0 ? from : 0, list = []; let size = 0;
  for (const j of all.slice(start)) { size += bytes(j); if (size > 250_000) break; list.push(j); }
  return from === undefined ? list : { list, next: start + list.length < all.length && list.length ? start + list.length : null };
}
async function search({ query }) {
  const q = typeof query === "string" ? query.trim().slice(0, 200) : ""; if (q.length < 2) return [];
  const res = await need().request("sessions.search", { query: q, limit: 25 }, 12_000);
  if ((res.results ?? []).some((r) => !rows.has(r.sessionKey) && !away.has(r.sessionKey))) await archived().catch(() => {});
  return found(res, (k) => { const r = rows.get(k) ?? away.get(k); return r ? { title: titleOf(filled(k, r), names), agent: agentOf(k, names, emojis), ...(away.has(k) ? { archived: true } : {}) } : null; }).map((r) => ({ ...r, at: r.at && r.at - clockOffset }));
}
async function models(key) {
  usable(key);
  const [list, s] = await Promise.all([gw.request("models.list", { view: "configured", sessionKey: key }, 12_000), gw.request("sessions.describe", { key }, 12_000)]);
  return modelsFor(list, s.session);
}
async function setModel({ key, model, think }) {
  const now = await models(String(key)); await change("sessions.patch", { key: String(key), ...toModel({ model, think }, now) });
  return models(String(key));
}
async function usage(v) {
  const g = need(), call = usageCall(v);
  // Adding up a month can take OpenClaw a while the first time.
  const sum = g.request("sessions.usage", call, 40_000).catch((e) => { if (!e.info || !call.timeZone) throw e; return g.request("sessions.usage", { range: call.range, limit: 1 }, 40_000); }); // an older one doesn't know time zones
  const [res, plans, list] = await Promise.all([sum.catch((e) => { throw e.info ? new Error(`OpenClaw couldn't add this up: ${e.message}`) : e; }), g.request("usage.status", {}, 12_000).catch(() => null), g.request("models.list", { view: "configured" }, 12_000).catch(() => null)]);
  return usageFor(res, plans, new Map((list?.models ?? []).map((m) => [`${m.provider}/${m.id}`, m.name])), clockOffset);
}
const jobsAt = async () => (await need().request("cron.list", { includeDisabled: true, limit: 200 }, 12_000)).jobs ?? [];
// Results land in the chat a task belongs to, or in a chat of its own.
const chatOf = (j) => [/^(current|session)/.test(j.sessionTarget ?? "") ? j.sessionKey : null, `agent:${j.agentId ?? j.effectiveAgentId ?? "main"}:cron:${j.id}`, j.sessionKey].find((k) => k && rows.has(k)) ?? null;
const asTask = (j) => { const t = fromTask(j, chatOf); return { ...t, nextAt: t.nextAt && t.nextAt - clockOffset, lastAt: t.lastAt && t.lastAt - clockOffset }; };
async function tasks() { return fitTasks((await jobsAt()).map(asTask)); }
async function task(v) {
  if (v.do === "read") { const j = (await jobsAt()).find((x) => x.id === v.id); if (!j) throw new Error("That task is no longer there"); return asTask(j); } // all of its text, when the list had room for only the start
  const job = (await jobsAt()).find((j) => j.id === v.id), [method, params] = toTask(v, job);
  try { await change(method, params); }
  // Deleting also tidies up its old runs, which needs more access than we have. The task itself is gone by then.
  catch (e) { if (v.do !== "delete" || (await jobsAt()).some((j) => j.id === v.id)) throw e; }
  log("task:", v.do); return tasks();
}
async function stopJob(key) {
  if (link.state !== "live" || !gw) throw new Error("Not connected, so nothing was stopped");
  if (!rows.has(key)) throw new Error("That chat is no longer listed");
  let res; try { res = await gw.request(...toStop(key), 12_000); }
  catch (e) { throw new Error(e.info ? `OpenClaw didn't stop it: ${e.message}` : "No confirmation from OpenClaw. Check the chat's status."); }
  log("stop:", key, res?.status); push();
  return stopOutcome(res);
}
const asked = new Set(), news = createWatch(asked);
function push() {
  lookForFiles();
  host?.changed(); onChange();
  if (host) try { for (const n of news(current(), clockOffset)) host.alert(n); } catch (e) { log("couldn't check for alerts:", e.message); }
}

return {
  connect, current, answer, setLink, link, host,
  /** The way to OpenClaw is back: don't wait out the last delay. */
  retryNow() { delay = 1000; return connect(); },
  drop(reason) { gw?.close({ reason }); },
  stop() { stopping = true; clearTimeout(retry); fetcher.clear(); inbox.clear(); host?.stop(); gw?.close({ reason: "stopping" }); },
};
}
