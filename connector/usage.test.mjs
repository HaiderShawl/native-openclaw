import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryOf, usageCall, usageFor } from "./usage.mjs";

test("usage: asks only for the periods offered, by the phone's own days", () => {
  assert.deepEqual(usageCall({ days: 7, zone: "Asia/Karachi" }), { range: "7d", limit: 1, mode: "specific", timeZone: "Asia/Karachi" });
  assert.deepEqual(usageCall({ days: 30, zone: "Nowhere/Land" }), { range: "30d", limit: 1 }); assert.deepEqual(usageCall({ days: 30 }), { range: "30d", limit: 1 });
  for (const days of [undefined, 1, "all", "toString", "__proto__"]) assert.throws(() => usageCall({ days }), /isn't available/);
});
test("usage: models by cost, and nothing about the account", () => {
  const t = (totalTokens, totalCost) => ({ totalTokens, totalCost });
  const u = usageFor({ totals: { ...t(30, 3), missingCostEntries: 2 }, startDate: "2026-12-19", endDate: "2026-12-25", aggregates: { byModel: [{ provider: "p", model: "cheap", totals: t(20, 1) }, { provider: "p", model: "big", totals: t(10, 2) }, { provider: "x", model: "none", totals: t(0, 0) }], costDaily: [{ date: "2026-12-25", ...t(30, 3) }, { date: "bad" }] } },
    { providers: [{ provider: "openai", displayName: "OpenAI", accountEmail: "me@example.com", plan: "team", windows: [{ label: "5h", usedPercent: 140, resetAt: 5000 }, { label: "odd" }] }, { provider: "empty" }] }, new Map([["p/big", "Big One"]]), 1000);
  assert.deepEqual(u.models.map((m) => m.name), ["Big One", "cheap"]); assert.deepEqual(u.daily, [{ date: "2026-12-25", tokens: 30, cost: 3 }]); assert.equal(u.unpriced, true);
  assert.deepEqual(u.plans, [{ name: "OpenAI", windows: [{ label: "5h", used: 100, resetAt: 4000 }] }]); assert.ok(!JSON.stringify(u).includes("example.com"));
  assert.deepEqual(usageFor(null, null, null), { tokens: 0, cost: 0, unpriced: false, models: [], from: null, to: null, daily: [], plans: [] });
});
test("memory: only when OpenClaw really knows", () => {
  assert.deepEqual(memoryOf({ totalTokens: 17014, contextTokens: 258400, totalTokensFresh: true }), { used: 17014, size: 258400 });
  for (const s of [null, {}, { totalTokens: 5 }, { totalTokens: 5, contextTokens: 9, totalTokensFresh: false }]) assert.equal(memoryOf(s), null);
});
