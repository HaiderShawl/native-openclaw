// What the agents used: each model, each day, and how much of a subscription is left.
const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const part = (t) => ({ tokens: num(t?.totalTokens), cost: num(t?.totalCost) });
export const RANGES = { 7: "7d", 30: "30d" };

/** What to ask OpenClaw for. Days follow the phone's own clock, so "today" is the person's today. Only totals are used, so ask for just one chat. */
export function usageCall({ days, zone } = {}) {
  if (!Object.hasOwn(RANGES, days)) throw new Error("That period isn't available");
  let own = {}; try { if (typeof zone === "string" && zone.length < 60) { new Intl.DateTimeFormat("en", { timeZone: zone }); own = { mode: "specific", timeZone: zone }; } } catch {}
  return { range: RANGES[days], limit: 1, ...own };
}
/** How full a chat's memory is, or null while OpenClaw doesn't know. */
export function memoryOf(s) { const used = num(s?.totalTokens), size = num(s?.contextTokens); return used && size && s.totalTokensFresh !== false ? { used, size } : null; }

/** plans: from OpenClaw's own check of each subscription. The account's email address is in there too, and stays behind. */
export function usageFor(res, plans, names, clockOffset = 0) {
  const a = res?.aggregates ?? {};
  const models = (a.byModel ?? []).map((m) => ({ name: String(names?.get(`${m.provider}/${m.model}`) ?? m.model ?? "Unknown").slice(0, 60), ...part(m.totals) })).filter((m) => m.tokens || m.cost).sort((x, y) => y.cost - x.cost || y.tokens - x.tokens).slice(0, 30);
  return {
    ...part(res?.totals), unpriced: num(res?.totals?.missingCostEntries) > 0, models,
    from: res?.startDate ?? null, to: res?.endDate ?? null,
    daily: (a.costDaily ?? a.daily ?? []).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d?.date)).slice(-31).map((d) => ({ date: d.date, ...part(d) })),
    plans: (plans?.providers ?? []).map((p) => ({ name: String(p.displayName ?? p.provider).slice(0, 40), windows: (p.windows ?? []).filter((w) => typeof w?.usedPercent === "number").slice(0, 6).map((w) => ({ label: String(w.label ?? "").slice(0, 30), used: Math.min(100, Math.max(0, w.usedPercent)), resetAt: typeof w.resetAt === "number" ? w.resetAt - clockOffset : null })) })).filter((p) => p.windows.length).slice(0, 8),
  };
}
