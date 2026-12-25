// Approvals and questions waiting for the person, in one simple shape.

const text = (v, max = 2000) => (typeof v === "string" && v.trim() ? v.slice(0, max) : null), over = (v, max) => typeof v === "string" && v.length > max;
const COMMAND = 8000, WORDS = 2000, TITLE = 200, FACT = 1000, QUESTION = 4000, OPTION = 500, MOST = 50;
// Characters that draw nothing, or make text read in another order, could hide part of what's being approved. Show their codes instead.
const code = (c) => `\\u{${c.codePointAt(0).toString(16).toUpperCase()}}`;
const HIDDEN = /[^\P{C}\n\t]|[\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]/gu, ODD_SPACE = /[^\P{Zs} ]/gu;
const plainWords = (v) => (typeof v === "string" ? v.replace(HIDDEN, (c) => (c === "\u200D" ? c : code(c))) : v); // U+200D joins emoji
const exact = (v) => (typeof v === "string" ? v.replace(HIDDEN, code).replace(ODD_SPACE, code) : v);

/** kind is "exec" or "plugin"; rec comes from OpenClaw's own list. */
export function fromApproval(kind, rec) {
  const r = rec.request ?? {};
  const plan = r.systemRunPlan ?? {};
  const scope = r.scope ?? {};
  const facts = [];
  if (scope.kind === "payment" || scope.type === "payment") facts.push(["Amount", [scope.amount, scope.currency].filter(Boolean).join(" ")], ["To", scope.target]);
  else if (scope.target) facts.push(["To", scope.target]);
  if (scope.recipientCount) facts.push(["Recipients", String(scope.recipientCount)]);
  // On another computer, OpenClaw runs the plan it stored, so that is what to show.
  const node = r.host === "node", command = exact((node ? plan.commandText : null) ?? r.command ?? plan.commandText);
  const title = plainWords(r.title), about = plainWords(kind === "exec" ? r.warningText : [r.description, r.detail].filter((v) => text(v)).join("\n\n"));
  if (kind === "exec") {
    if (r.host) facts.push(["Runs on", node && r.nodeId ? `${r.host} ${r.nodeId}` : r.host]);
    facts.push(["Folder", (node ? plan.cwd : null) ?? r.cwd], ["Program", r.resolvedPath]);
    // OpenClaw passes on only the names of these, never their values.
    if (r.envKeys?.length) facts.push(["Changed settings", `${r.envKeys.join(", ")} (values not shown)`]);
  } else facts.push(["Action", r.toolName], ["Add-on", r.pluginId], ["Risk", r.severity === "critical" ? "High" : null]);
  const told = facts.filter(([, v]) => text(String(v ?? ""))).map(([k, v]) => [k, exact(String(v))]);
  // Nobody should approve what they can't see. The phone turns Approve off for these, and so do we (see toCall).
  const cut = (kind === "exec" ? !text(command) || over(command, COMMAND) : over(title, TITLE)) || over(about, WORDS) || told.some(([, v]) => over(v, FACT));
  return {
    id: rec.id, type: "approval", approvalKind: kind,
    sessionKey: r.sessionKey ?? plan.sessionKey ?? null,
    title: kind === "exec" ? "Run this command?" : text(title, TITLE) ?? "Approve this action?",
    command: kind === "exec" ? text(command, COMMAND) : null,
    detail: text(about, WORDS),
    ...(cut ? { cut } : {}),
    facts: told.map(([k, v]) => [k, v.slice(0, FACT)]),
    createdAt: rec.createdAtMs, expiresAt: rec.expiresAtMs,
  };
}

export function fromQuestion(q) {
  // Secrets, links and file pickers need OpenClaw's own screen; never ask for them here.
  const special = q.questions.some((x) => x.isSecret || x.secretStore || x.url || x.resource || x.presentation);
  // Too long to show whole: shown short, and answered in OpenClaw, since nobody should answer what they can't see.
  const long = q.questions.length > MOST || q.questions.some((x) => over(x.question, QUESTION) || x.options.length > MOST || x.options.some((o) => over(o.label, OPTION) || over(o.value, OPTION)));
  const short = (v, max) => (typeof v === "string" ? v.slice(0, max) : v);
  return {
    id: q.id, type: "question", sessionKey: q.sessionKey ?? null, title: "Question for you",
    detail: text(q.message), elsewhere: special || long,
    questions: q.questions.slice(0, MOST).map((x) => ({
      id: x.questionId, text: short(x.question, QUESTION), multi: !!x.multiSelect,
      other: !!x.isOther || x.options.length === 0,
      options: x.options.slice(0, MOST).map((o) => ({ label: short(o.label, OPTION), value: short(o.value ?? o.label, OPTION), description: text(o.description, 300) })),
    })),
    createdAt: q.createdAtMs, expiresAt: q.expiresAtMs,
  };
}

/** Checks an answer from the page and turns it into the one call OpenClaw expects. */
export function toCall(item, answer) {
  if (item.type === "approval") {
    if (!["allow-once", "deny"].includes(answer.decision)) throw new Error("Choose approve or decline");
    if (item.cut && answer.decision !== "deny") throw new Error("Part of this isn't shown here, so approve it in OpenClaw");
    return ["approval.resolve", { id: item.id, kind: item.approvalKind, decision: answer.decision }];
  }
  if (answer.skip === true) return ["question.resolve", { id: item.id, cancel: true }];
  if (item.elsewhere) throw new Error("Answer this one in OpenClaw");
  const answers = {};
  for (const q of item.questions) {
    const got = (answer.answers?.[q.id] ?? []).filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim().slice(0, 4000));
    if (!got.length) throw new Error("Answer every question first");
    if (!q.multi && got.length > 1) throw new Error("Choose one answer");
    if (!q.other && got.some((v) => !q.options.some((o) => o.value === v))) throw new Error("Choose one of the options");
    answers[q.id] = got;
  }
  return ["question.resolve", { id: item.id, answers: { answers } }];
}

/** What to say once OpenClaw no longer lists something as waiting. Only from OpenClaw's own record. */
export function outcome(record) {
  const s = record?.status, d = record?.decision;
  if (s === "expired") return "Expired with no answer";
  if (s === "cancelled") return "Cancelled";
  if (s === "answered") return "Answered";
  if (s === "allowed" || d === "allow-once" || d === "allow-always") return "Approved";
  if (s === "denied" || d === "deny") return "Declined";
  return "No longer waiting";
}
