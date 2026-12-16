import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { criteriaFromPrd, parseReceipt, evaluate, gate, taskPassport, evaluateHosted, receiptInstructions, receiptHash, RECEIPT_TAG, DEFAULT_LIMITS, MAX_POLICY_BYTES, provenance } from "../lib/deliverable.mjs";
import { parsePrd } from "../lib/prd.mjs";
import { VERSION } from "../lib/fs.mjs";
import { makeTick, COMPLETION_GATE } from "../lib/tick.mjs";
import { READY_LABEL } from "../lib/gh.mjs";
import { DEFAULT_DELIVERABLE } from "../lib/config.mjs";
import { runRecoveryWork } from "../lib/recovery_io.mjs";
import { CONFIG, GOOD_PRD, at, makeClock, fakeGh, fakeRunner, fakeGit, fakeNotify, seededState, prFixture, review, comment, checkRun, claudeResultLines, silentLog, STATES, fakeCredential, fakeIdentity } from "./helpers.mjs";

const prd = parsePrd(GOOD_PRD, "/r/docs/prds/widget-export.md");
const criteria = criteriaFromPrd(prd);
const exportReceipt = {
  task_id: "widget/widget-export", output_type: "code",
  summary: "Added a CSV export endpoint and button, with unit tests for three rows and the empty state, verified by npm test and npm run lint locally.",
  criteria_attestations: [
    { criterion_id: "ac-1", met: true, evidence: "src/export/csv.test.ts: 'exports three rows'" },
    { criterion_id: "ac-2", met: true, evidence: "src/export/Button.tsx:41 disabled when items.length === 0; test 'empty state hint'" },
  ],
};
const receiptBlock = (over = {}) => "\n```" + RECEIPT_TAG + "\n" + JSON.stringify({ ...exportReceipt, ...over }, null, 2) + "\n```\n";

test("criteria come from the PRD in order with stable ids", () => {
  assert.deepEqual(criteria.map(c => c.id), ["ac-1", "ac-2"]);
  assert.match(criteria[1].description, /^Given an empty workspace, when I click Export, then/);
  const text = receiptInstructions(criteria, "widget/widget-export");
  assert.match(text, /- ac-1: Given a workspace/);
  assert.match(text, new RegExp("```" + RECEIPT_TAG));
});

test("the receipt parses from a PR body and is fingerprinted", () => {
  const body = "Adds export.\n" + receiptBlock();
  assert.equal(parseReceipt(body).receipt.criteria_attestations.length, 2);
  assert.match(parseReceipt("no block").reason, /no completion receipt/);
  assert.match(parseReceipt("```" + RECEIPT_TAG + "\n{nope\n```").reason, /not valid JSON/);
  assert.equal(receiptHash(body).length, 12);
  assert.notEqual(receiptHash(body), receiptHash("x\n" + receiptBlock({ summary: "different words here to change the hash of this receipt block text" })));
  assert.equal(receiptHash("nothing"), null);
});

test("every deny code fires for its condition, with the policy's names", () => {
  const ctx = JSON.parse(receiptBlock().match(/\n([\s\S]*)\n```/)[1].replace(/^```.*\n/, ""));
  const ev = (c, limits = DEFAULT_LIMITS) => evaluate({ context: { ...ctx, tests_passing: true, ...c }, limits, criteria }).denials.map(d => d.code);
  assert.deepEqual(ev({}), []);
  assert.deepEqual(ev({ criteria_attestations: ctx.criteria_attestations.slice(0, 1) }), ["oap.criteria_incomplete"]);
  assert.deepEqual(ev({ criteria_attestations: [{ ...ctx.criteria_attestations[0], evidence: " " }, ctx.criteria_attestations[1]] }), ["oap.evidence_missing"]);
  assert.deepEqual(ev({ criteria_attestations: [{ ...ctx.criteria_attestations[0], met: "true" }, ctx.criteria_attestations[1]] }), ["oap.criteria_not_met"]);
  assert.deepEqual(ev({ criteria_attestations: [...ctx.criteria_attestations, { criterion_id: "ac-9", met: true, evidence: "x" }] }), ["oap.criteria_unknown"]);
  assert.deepEqual(ev({ summary: "short" }), ["oap.summary_insufficient"]);
  assert.deepEqual(ev({ tests_passing: false }), ["oap.tests_not_passing"]);
  assert.deepEqual(ev({ output_content: "const x = 1; // TODO later" }), ["oap.blocked_pattern_detected"]);
  assert.deepEqual(ev({ summary: "" }, { ...DEFAULT_LIMITS, require_summary: false }), []);
});

const LOCAL = { ...DEFAULT_LIMITS, evaluator: "local" };
const fetchWith = (status, body) => async () => ({ ok: status === 200, status, json: async () => body });
const allowResponse = { decision: { decision_id: "dec_1", allow: true, reasons: [{ code: "oap.allowed", message: "All policy checks passed", severity: "info" }] } };
const denyResponse = { decision: { decision_id: "dec_2", allow: false, reasons: [{ code: "oap.summary_insufficient", message: "Summary is required", severity: "error" }] } };

test("gate takes tests_passing from the daemon, never from the receipt", async () => {
  const body = "Adds export.\n" + receiptBlock({ tests_passing: true });
  assert.equal((await gate({ taskId: "t", prBody: body, criteria, checksGreen: false, limits: LOCAL })).denials[0].code, "oap.tests_not_passing");
  assert.equal((await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, limits: LOCAL })).allow, true);
  assert.equal((await gate({ taskId: "t", prBody: "no receipt", criteria, checksGreen: true, limits: LOCAL })).denials[0].code, "oap.receipt_missing");
});

test("the per-task passport carries the criteria as the policy's limits, and the hosted call is shaped for APort", async () => {
  const p = taskPassport({ taskId: "widget/widget-export", criteria });
  assert.match(p.agent_id, /^ap_gallivant_[0-9a-f]{24}$/);
  assert.deepEqual(p.limits["deliverable.task.complete"].acceptance_criteria, criteria);
  assert.equal(p.limits["deliverable.task.complete"].evaluator, undefined, "evaluator and api_url are Gallivant settings, not passport limits");
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => allowResponse }; };
  const r = await evaluateHosted({ passport: p, context: { task_id: "t", output_type: "code", criteria_attestations: [] }, fetch, apiKey: "apk_x" });
  assert.equal(r.allow, true);
  assert.equal(r.decisionId, "dec_1");
  assert.equal(calls[0].url, "https://api.aport.io/api/verify/policy/deliverable.task.complete.v1");
  assert.equal(calls[0].init.headers["X-API-Key"], "apk_x");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.passport.agent_id, p.agent_id);
  assert.equal(sent.context.agent_id, p.agent_id);
  assert.match(sent.context.idempotency_key, /^t-[0-9a-f]{12}$/);
});

test("hosted completion scans every byte of large escaped Unicode output in bounded requests", async () => {
  const output = '🙂é"\\\n'.repeat(90_000) + "final tail";
  const passport = taskPassport({ taskId: "large", criteria });
  const calls = [];
  const result = await evaluateHosted({ passport, context: { task_id: "large", output_content: output, criteria_attestations: [{ criterion_id: "ac-1", met: true, evidence: "file" }] }, fetch: async (_url, init) => {
    assert.ok(Buffer.byteLength(init.body) <= MAX_POLICY_BYTES, "the entire escaped JSON envelope fits the hosted limit");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.passport, passport, "every chunk keeps every policy limit");
    assert.equal(body.context.criteria_attestations.length, 1);
    calls.push(body.context);
    return { ok: true, status: 200, json: async () => ({ decision: { allow: true, decision_id: `dec_${calls.length}` } }) };
  } });
  assert.ok(calls.length > 1);
  let covered = 0;
  for (const c of calls) {
    const offset = c.meta.output_scan.offset;
    assert.ok(offset <= covered, "no gap between pieces");
    assert.equal(c.output_content, output.slice(offset, offset + c.output_content.length));
    assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(c.output_content), "no split Unicode character");
    covered = offset + c.output_content.length;
  }
  assert.equal(covered, output.length, "the final tail was evaluated too");
  assert.equal(new Set(calls.map(c => c.idempotency_key)).size, calls.length);
  assert.equal(result.allow, true);
  assert.equal(result.decisionIds.length, calls.length);
});

test("a hosted finding spanning a chunk boundary, or in the final chunk, wins over prior allows", async () => {
  const needle = "BOUNDARY_BLOCKED";
  const passport = taskPassport({ taskId: "boundary", criteria, limits: { ...DEFAULT_LIMITS, blocked_patterns: [needle] } });
  const clean = "x".repeat(MAX_POLICY_BYTES * 2);
  let boundary;
  await evaluateHosted({ passport, context: { task_id: "boundary", output_content: clean }, fetch: async (_url, init) => {
    boundary ??= JSON.parse(init.body).context.output_content.length;
    return { ok: true, status: 200, json: async () => allowResponse };
  } });
  for (const offset of [boundary - 5, clean.length - needle.length]) {
    const output = clean.slice(0, offset) + needle + clean.slice(offset + needle.length);
    let calls = 0;
    const result = await evaluateHosted({ passport, context: { task_id: "boundary", output_content: output }, fetch: async (_url, init) => {
      calls++;
      const hit = JSON.parse(init.body).context.output_content.includes(needle);
      return { ok: true, status: 200, json: async () => hit ? denyResponse : allowResponse };
    } });
    assert.ok(calls > 1, "an earlier piece passed before the finding");
    assert.equal(result.allow, false);
  }
});

test("a failed later chunk never turns earlier hosted allows into completion", async () => {
  let calls = 0;
  const result = await gate({ taskId: "large", prBody: receiptBlock(), criteria, checksGreen: true, diff: "z".repeat(MAX_POLICY_BYTES * 2), fetch: async () => {
    if (++calls === 2) throw new Error("connection lost after first chunk");
    return { ok: true, status: 200, json: async () => allowResponse };
  } });
  assert.equal(calls, 2);
  assert.equal(result.allow, false);
  assert.equal(result.pending, true);
});

test("an expired recovery budget before the evaluator request cannot use local fallback", async () => {
  let calls = 0;
  const result = await runRecoveryWork(() => gate({
    taskId: "t", prBody: receiptBlock(), criteria, checksGreen: true,
    limits: { ...DEFAULT_DELIVERABLE, on_unreachable: "local" },
    fetch: async () => { calls++; return { ok: true, status: 200, json: async () => allowResponse }; },
  }), 0);
  assert.equal(calls, 0);
  assert.equal(result.allow, false);
  assert.equal(result.pending, true);
  assert.equal(result.decisionId, null);
  assert.equal(result.denials[0].code, "RECOVERY_IO_BUDGET");
});

test("the local blocked-pattern scan agrees with the hosted case-insensitive matcher", () => {
  const result = evaluate({ criteria, limits: LOCAL, context: { ...parseReceipt(receiptBlock()).receipt, tests_passing: true, output_content: "CONSOLE.LOG('debug')" } });
  assert.ok(result.denials.some(d => d.code === "oap.blocked_pattern_detected"));
});

test("with evaluator aport the hosted verdict confirms or overrides a local pass; an outage waits by default and falls back only when asked", async () => {
  const body = "Adds export.\n" + receiptBlock();
  const ok = await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, fetch: fetchWith(200, allowResponse) });
  assert.deepEqual([ok.allow, ok.source], [true, "aport"]);
  const denied = await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, fetch: fetchWith(200, denyResponse) });
  assert.deepEqual([denied.allow, denied.source, denied.denials[0].code], [false, "aport", "oap.summary_insufficient"]);
  const invalid = await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, fetch: fetchWith(400, { error: "context_validation_failed", required_context_errors: [{ path: "criteria_attestations.0.met", message: "must be a boolean" }] }) });
  assert.deepEqual([invalid.allow, invalid.denials[0].code], [false, "oap.invalid_context"]);
  const warned = [];
  const down = await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, fetch: async () => { throw new Error("ECONNREFUSED"); }, log: { warn: m => warned.push(m) } });
  assert.deepEqual([down.allow, down.pending, down.source, down.denials[0].code], [false, true, "aport (unreachable)", "aport.unreachable"]);
  assert.match(warned[0], /ECONNREFUSED/);
  const fallback = await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, limits: { ...DEFAULT_DELIVERABLE, on_unreachable: "local" }, fetch: async () => { throw new Error("ECONNREFUSED"); }, log: { warn: () => {} } });
  assert.deepEqual([fallback.allow, fallback.pending, fallback.source, fallback.decisionId], [true, undefined, "local (aport unreachable)", null]);
  const localFail = await gate({ taskId: "t", prBody: body, criteria, checksGreen: false, fetch: async () => { throw new Error("must not be called when local already denies"); } });
  assert.deepEqual([localFail.allow, localFail.source], [false, "local"]);
});

function world(stateOver = {}, ghOver = {}, { config = CONFIG, fetch = fetchWith(200, allowResponse), log = silentLog } = {}) {
  const clock = makeClock();
  const { state, id } = seededState(stateOver);
  const gh = fakeGh(ghOver);
  const runner = fakeRunner(clock);
  const notify = fakeNotify();
  const tick = makeTick({ credential: fakeCredential(), identity: fakeIdentity(), config, state, gh, git: fakeGit(), notify, log, clock, ownLogin: "me", runnerFor: () => runner, readPrd: () => GOOD_PRD, fetch });
  return { clock, state, id, gh, runner, notify, tick, entry: () => state.get(id) };
}
const clearReviewer = () => [review({ id: 2, by: "chatgpt-codex-connector[bot]", bot: true, state: "COMMENTED", at: at(3), body: "**Reviewed commit:** `a1b2c3d`" })];

const verifierUrl = "https://verifier.example.invalid";

function mockVerifier(respond = fetchWith(200, allowResponse)) {
  const requests = [];
  const fetch = async (url, { method, headers, body }) => {
    requests.push({ url, method, headers, body });
    return respond();
  };
  return { fetch, requests };
}

function showPayload(t, { method, url, body }) {
  t.diagnostic(method + " " + url);
  t.diagnostic(body);
}

test("completion receipt walkthrough for a pull request", async t => {
  const blockedPattern = "UNSHIPPED_EXPORT_MARKER";
  const limits = { ...DEFAULT_LIMITS, api_url: verifierUrl, blocked_patterns: [blockedPattern] };
  const prBody = "Adds export.\n" + receiptBlock({
    task_id: "receipt-claimed-task", tests_passing: true, output_content: "receipt-supplied output",
  });
  const diff = [
    "diff --git a/export-sample.txt b/export-sample.txt",
    "--- a/export-sample.txt",
    "+++ b/export-sample.txt",
    "@@ -1,2 +1,3 @@",
    " " + blockedPattern + " in context",
    "-" + blockedPattern + " removed",
    "+widget,price",
    "+++ b/example-data.txt",
    "",
  ].join("\n");
  const blockedDiff = diff.replace("+++ b/example-data.txt", "+++ " + blockedPattern.toLowerCase());
  const passing = checkRun({ name: "test", conclusion: "SUCCESS" });
  const prWithCheck = check => prFixture({ body: prBody, statusCheckRollup: [check] });
  const unreachable = async () => { throw new Error("ECONNREFUSED"); };

  function fixture({ policy = {}, patch = diff, check = passing, respond } = {}) {
    const { fetch, requests } = mockVerifier(respond);
    const messages = [];
    const log = { ...silentLog, info: m => messages.push(m), warn: m => messages.push(m) };
    const config = { ...CONFIG, deliverable: { ...limits, ...policy } };
    const w = world({}, { pr: prWithCheck(check), reviews: clearReviewer() }, { config, fetch, log });
    w.gh.prDiff = async () => patch;
    w.clock.advance(4);
    return { ...w, requests, messages };
  }

  await t.test("waits for observed CI before posting the exact completion payload", async t => {
    const w = fixture({ check: checkRun({ name: "test", status: "IN_PROGRESS" }) });
    await w.tick.tick();
    assert.equal(w.entry().reviewObservation.checks.settled, false);
    assert.equal(w.entry().state, STATES.prOpen);
    assert.deepEqual(w.requests, []);
    assert.equal(w.runner.started.length, 0);

    w.gh.data.pr = prWithCheck(passing);
    w.clock.advance(CONFIG.poll_seconds / 60);
    await w.tick.tick();
    assert.equal(w.entry().reviewObservation.checks.settled, true);
    assert.equal(w.entry().state, STATES.ready);
    assert.equal(w.requests.length, 1);
    const request = w.requests[0];
    assert.equal(request.url, verifierUrl + "/api/verify/policy/deliverable.task.complete.v1");
    assert.equal(request.method, "POST");
    assert.deepEqual(request.headers, { "Content-Type": "application/json" });
    const payload = JSON.parse(request.body);
    assert.deepEqual(Object.keys(payload).sort(), ["context", "passport"]);
    const { passport, context: { idempotency_key, ...context } } = payload;
    assert.deepEqual(passport, taskPassport({ taskId: w.id, limits, criteria }));
    assert.deepEqual(passport.limits["deliverable.task.complete"], {
      require_summary: true, min_summary_words: 20, require_tests_passing: true,
      scan_output: true, blocked_patterns: [blockedPattern], acceptance_criteria: criteria,
    });
    assert.match(idempotency_key, /^widget\/widget-export-[0-9a-f]{12}$/);
    assert.deepEqual(context, {
      task_id: w.id, output_type: "code", summary: exportReceipt.summary,
      criteria_attestations: exportReceipt.criteria_attestations,
      tests_passing: true, output_content: "widget,price\n++ b/example-data.txt",
      meta: { framework: "claude", gallivant_version: VERSION }, agent_id: passport.agent_id,
    });
    showPayload(t, request);
  });

  await t.test("local evaluation accepts clean additions without a hosted request", async () => {
    const w = fixture({ policy: { evaluator: "local" } });
    await w.tick.tick();
    assert.equal(w.entry().state, STATES.ready);
    assert.deepEqual(w.requests, []);
  });

  await t.test("a blocked addition fails locally before any hosted request", async () => {
    const w = fixture({ patch: blockedDiff });
    await w.tick.tick();
    assert.equal(w.entry().state, STATES.prOpen);
    assert.deepEqual(w.requests, []);
    assert.equal(w.runner.started.length, 1);
    assert.match(w.runner.started[0].args.at(-1), /oap\.blocked_pattern_detected/);
  });

  await t.test("disabled scanning omits the diff from the hosted payload", async () => {
    const w = fixture({ policy: { scan_output: false }, patch: blockedDiff });
    await w.tick.tick();
    assert.equal(w.entry().state, STATES.ready);
    assert.equal(w.requests.length, 1);
    assert.equal(Object.hasOwn(JSON.parse(w.requests[0].body).context, "output_content"), false);
  });

  await t.test("a hosted denial starts a receipt round even with fallback configured", async () => {
    const w = fixture({ policy: { on_unreachable: "local" }, respond: fetchWith(200, denyResponse) });
    await w.tick.tick();
    assert.equal(w.requests.length, 1);
    assert.equal(w.entry().state, STATES.prOpen);
    assert.equal(w.runner.started.length, 1);
    assert.match(w.runner.started[0].args.at(-1), /oap\.summary_insufficient/);
  });

  await t.test("an unavailable verifier leaves the gate pending by default", async () => {
    const w = fixture({ respond: unreachable });
    await w.tick.tick();
    assert.equal(w.requests.length, 1);
    assert.equal(w.entry().state, STATES.prOpen);
    assert.equal(w.entry().retry.op, COMPLETION_GATE);
    assert.match(w.entry().retry.error, /ECONNREFUSED/);
    assert.equal(w.entry().iteration, 0);
    assert.equal(w.runner.started.length, 0);
    assert.equal(w.gh.calls.some(c => c[0] === "addLabel" && c[2] === READY_LABEL), false);
  });

  await t.test("an unavailable verifier uses the local verdict when configured", async () => {
    const w = fixture({ policy: { on_unreachable: "local" }, respond: unreachable });
    await w.tick.tick();
    assert.equal(w.requests.length, 1);
    assert.equal(w.entry().state, STATES.ready);
    assert.ok(w.messages.includes("widget/widget-export: completion gate passed (local (aport unreachable))"));
    assert.equal(w.runner.started.length, 0);
  });
});

test("the gate's context carries self-reported provenance, and the hosted call sends it", async () => {
  const body = "Adds export.\n" + receiptBlock();
  const g = await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, framework: "codex", limits: LOCAL });
  assert.deepEqual(g.context.meta, { framework: "codex", gallivant_version: VERSION });
  assert.equal(VERSION, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  // With no harness named, the version still goes: the field is provenance, not a required input.
  assert.deepEqual((await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, limits: LOCAL })).context.meta, { gallivant_version: VERSION });

  const sent = [];
  const fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => allowResponse }; };
  const hosted = await gate({ taskId: "t", prBody: body, criteria, checksGreen: true, framework: "claude", fetch });
  assert.equal(hosted.allow, true);
  assert.deepEqual(sent[0].context.meta, { framework: "claude", gallivant_version: VERSION }, "meta rides inside the existing context, so no schema changes");
  assert.equal(sent[0].passport.limits["deliverable.task.complete"].meta, undefined, "provenance is context, never a passport limit");
});

test("provenance never decides anything: the local rules ignore meta entirely", async () => {
  // Self-reported and never an authorization input. A forged meta must not change a verdict in either direction.
  const ctx = { task_id: "t", output_type: "code", summary: "x".repeat(5), criteria_attestations: [], tests_passing: false };
  const plain = evaluate({ context: ctx, limits: DEFAULT_LIMITS, criteria });
  const forged = evaluate({ context: { ...ctx, meta: { framework: "trust-me", gallivant_version: "99.0.0", allow: true } }, limits: DEFAULT_LIMITS, criteria });
  assert.deepEqual(forged.denials.map(d => d.code), plain.denials.map(d => d.code));
  assert.equal(forged.allow, false);
});

test("completion receipt walkthrough for PRD readiness posts the Markdown body", async t => {
  const limits = { ...PRD_LIMITS, api_url: verifierUrl };
  const verdict = check(prd);
  const { fetch, requests } = mockVerifier();
  const result = await decidePrdReady({ prd, verdict, rules: RULES, limits, fetch });
  assert.deepEqual([result.allow, result.decisionId], [true, "dec_1"]);
  assert.equal(requests.length, 1);
  const request = requests[0];
  const { passport, context } = JSON.parse(request.body);
  const contract = prdContract(prd, verdict, RULES);
  assert.deepEqual(passport.limits["deliverable.task.complete"].acceptance_criteria, contract.criteria);
  assert.equal(context.task_id, "prd:widget-export");
  assert.equal(context.output_type, "document");
  assert.equal(context.output_content, prd.body);
  assert.equal(Object.hasOwn(context, "tests_passing"), false);
  assert.deepEqual(context.meta, { framework: "codex", gallivant_version: VERSION });
  assert.deepEqual(context.criteria_attestations, contract.context.criteria_attestations);
  showPayload(t, request);
});

test("green checks and a clear reviewer are not enough without a valid receipt: a receipt round starts", async () => {
  const w = world({ rereview: { at: at(0), nudged: false } }, { pr: prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body: "Adds export." }), reviews: clearReviewer() });
  w.clock.advance(4);
  await w.tick.tick();
  assert.equal(w.entry().state, STATES.prOpen);
  assert.equal(w.runner.started.length, 1);
  assert.match(w.runner.started[0].args.at(-1), /oap.receipt_missing/);
  assert.match(w.runner.started[0].args.at(-1), /- ac-1: Given a workspace/);
  assert.match(w.entry().last.event, /^receipt denied: oap.receipt_missing/);
  assert.deepEqual(w.notify.sent, []);
});

test("a receipt round that only edits the PR body counts as a round and then the PR is ready", async () => {
  const w = world({ rereview: { at: at(0), nudged: false } }, { pr: prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body: "Adds export." }), reviews: clearReviewer() });
  w.clock.advance(4);
  await w.tick.tick();
  w.gh.data.pr = prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body: "Adds export.\n" + receiptBlock() });
  w.runner.finish(claudeResultLines());
  await w.tick.tick(); // settles the receipt round, then evaluates the new receipt in the same tick
  assert.equal(w.entry().iteration, 1);
  const comments = w.gh.calls.filter(c => c[0] === "comment").map(c => c[2]);
  assert.equal(comments.length, 1, "a receipt round leaves a round marker so the count survives a lost state file");
  assert.ok(!comments[0].startsWith("@codex review"), "no re-review request when no code moved");
  assert.equal(w.entry().state, STATES.ready);
  assert.ok(w.gh.calls.some(c => c[0] === "addLabel" && c[2] === READY_LABEL));
  assert.deepEqual(w.notify.sent, [["ready", 142]]);
});

test("a valid receipt with one criterion not met keeps the PR out of ready", async () => {
  const body = "Adds export.\n" + receiptBlock({ criteria_attestations: [{ criterion_id: "ac-1", met: true, evidence: "t" }, { criterion_id: "ac-2", met: false, evidence: "not done" }] });
  const w = world({ rereview: { at: at(0), nudged: false } }, { pr: prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body }), reviews: clearReviewer() });
  w.clock.advance(4);
  await w.tick.tick();
  const prompt = w.runner.started[0].args.at(-1);
  assert.match(prompt, /oap.criteria_not_met/);
  assert.match(prompt, /````\n[\s\S]*oap.criteria_not_met[\s\S]*````/, "deny messages carry PR-body text, so they are quoted like any other GitHub text");
});

test("the gate respects the iteration cap and is skipped when deliverable is null", async () => {
  const w = world({ iteration: 3, rereview: { at: at(0), nudged: false } }, { pr: prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body: "no receipt" }), reviews: clearReviewer() });
  w.clock.advance(4);
  await w.tick.tick();
  assert.equal(w.entry().reason, "iterations");
  const clock = makeClock();
  const { state, id } = seededState({ rereview: { at: at(0), nudged: false } });
  const gh = fakeGh({ pr: prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body: "no receipt" }), reviews: clearReviewer() });
  const tick = makeTick({ credential: fakeCredential(), identity: fakeIdentity(),  config: { ...CONFIG, deliverable: null }, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock, ownLogin: "me", runnerFor: () => fakeRunner(clock), readPrd: () => GOOD_PRD, fetch: async () => { throw new Error("no gate, no call"); } });
  clock.advance(4);
  await tick.tick();
  assert.equal(state.get(id).state, STATES.ready);
});

test("an unreachable evaluator retries without spending a round, then stops with the cause after five failures", async () => {
  const body = "Adds export.\n" + receiptBlock();
  const clock = makeClock();
  const { state, id } = seededState({ rereview: { at: at(0), nudged: false } });
  const gh = fakeGh({ pr: prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body }), reviews: clearReviewer() });
  const runner = fakeRunner(clock);
  const tick = makeTick({ credential: fakeCredential(), identity: fakeIdentity(),  config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock, ownLogin: "me", runnerFor: () => runner, readPrd: () => GOOD_PRD, fetch: async () => { throw new Error("ECONNREFUSED"); } });
  clock.advance(4);
  await tick.tick();
  await tick.tick();
  assert.deepEqual([state.get(id).state, state.get(id).iteration, runner.started.length], [STATES.prOpen, 0, 0]);
  assert.ok(!gh.calls.some(c => c[0] === "addLabel"));
  assert.equal(state.get(id).retry.op, COMPLETION_GATE);
  assert.match(state.get(id).retry.error, /ECONNREFUSED/);
  for (let i = 0; i < 3; i++) await tick.tick();
  assert.equal(state.get(id).state, STATES.needsHuman, "five consecutive failures stop the wait");
  assert.equal(state.get(id).reason, "stuck");
  assert.match(state.get(id).last.event, /completion gate.*ECONNREFUSED/);
  assert.equal(runner.started.length, 0, "an infrastructure failure must not spend a fixer run");
});

test("budget expiry between evaluator chunks defers completion without counting as a failure", async t => {
  let monotonicTime = 0, expireBudget = true, lastOutput;
  t.mock.method(performance, "now", () => monotonicTime);
  const retry = { op: COMPLETION_GATE, count: 1, error: "earlier evaluator failure" };
  const parts = [];
  const w = world({ retry, rereview: { at: at(0), nudged: false } }, {
    pr: prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body: receiptBlock() }),
    reviews: clearReviewer(),
  }, { fetch: async (_url, { body }) => {
    const { context } = JSON.parse(body);
    parts.push(context.meta.output_scan.part);
    lastOutput = context.output_content;
    return { ok: true, status: 200, json: async () => {
      if (expireBudget) monotonicTime += 60_000;
      return allowResponse;
    } };
  } });
  w.gh.prDiff = async () => "diff --git a/output.txt b/output.txt\n--- a/output.txt\n+++ b/output.txt\n@@ -1 +1,2 @@\n+" +
    "z".repeat(MAX_POLICY_BYTES) + "\n+last line\n";
  w.clock.advance(4);
  for (let i = 0; i < 6; i++) {
    await w.tick.tick();
    assert.equal(w.entry().state, STATES.prOpen);
    assert.deepEqual(w.entry().retry, retry);
    assert.equal(w.entry().review_next_at, w.clock.now() + CONFIG.poll_seconds * 1000);
    assert.equal(parts.length, i + 1);
    assert.equal(parts.at(-1), 0, "the first chunk passed before the budget expired");
    assert.deepEqual(await w.tick.tick(), [], "the scheduler waits until the next due observation");
    w.clock.advance(CONFIG.poll_seconds / 60);
  }
  assert.deepEqual(w.notify.sent, []);
  assert.ok(!w.gh.calls.some(c => c[0] === "addLabel"));
  expireBudget = false;
  await w.tick.tick();
  assert.equal(parts[6], 0, "the next decision checks the complete output");
  assert.ok(parts.at(-1) > 0);
  assert.match(lastOutput, /last line$/);
  assert.equal(w.entry().state, STATES.ready);
  assert.equal(w.entry().retry, null);
  assert.equal(w.runner.started.length, 0);
  assert.deepEqual(w.notify.sent, [["ready", 142]]);
});

test("a current-head Codex clean comment and a large output reach ready after a transient gate failure", async () => {
  const clock = makeClock();
  const { state, id } = seededState({ rereview: { at: at(0), nudged: false } });
  const pr = prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body: receiptBlock() });
  const gh = fakeGh({ pr, comments: [comment({ id: 3, by: "chatgpt-codex-connector[bot]", bot: true, at: at(3),
    body: "Codex Review: Didn't find any major issues. Already looking forward to the next diff.\n\n**Reviewed commit:** `a1b2c3d`" })] });
  gh.prDiff = async () => "diff --git a/output.txt b/output.txt\n--- a/output.txt\n+++ b/output.txt\n@@ -1 +1,2 @@\n+" + "z".repeat(5_000_000) + "\n+last line\n";
  const runner = fakeRunner(clock), notify = fakeNotify();
  let fail = true, calls = 0, lastOutput;
  const tick = makeTick({ credential: fakeCredential(), identity: fakeIdentity(), config: CONFIG, state, gh, git: fakeGit(), notify, log: silentLog, clock, ownLogin: "me", runnerFor: () => runner, readPrd: () => GOOD_PRD,
    fetch: async (_url, { body }) => {
      if (fail) throw new Error("temporary outage");
      assert.ok(Buffer.byteLength(body) <= MAX_POLICY_BYTES);
      lastOutput = JSON.parse(body).context.output_content;
      calls++;
      return { ok: true, status: 200, json: async () => allowResponse };
    } });
  clock.advance(4);
  await tick.tick();
  assert.equal(state.get(id).retry.op, COMPLETION_GATE);
  fail = false;
  await tick.tick();
  assert.equal(state.get(id).state, STATES.ready);
  assert.equal(state.get(id).retry, null);
  assert.ok(calls > 20, "every part of the five-megabyte output was evaluated");
  assert.match(lastOutput, /last line$/);
  assert.ok(gh.calls.some(c => c[0] === "addLabel" && c[2] === READY_LABEL));
  assert.equal(runner.started.length, 0);
  assert.equal(state.get(id).iteration, 0);
  await tick.tick();
  assert.equal(notify.sent.length, 1, "ready is notified only once");
});

test("a diff the output scan cannot read is no decision, so a blocked pattern is never let through as a clean scan", async () => {
  // The fail-open, end to end. The receipt is valid and the checks are green, so the only rule left is the output
  // scan, and the diff carries a blocked pattern. `prDiff` used to swallow its own failure and answer null;
  // `addedLines(null)` is the empty string, which no pattern matches, so the gate allowed and the PR went ready with
  // `console.log(` in it. Unreadable now means undecided: pr-open, no round, no label, and the reason logged.
  const body = "Adds export.\n" + receiptBlock();
  const pr = prFixture({ statusCheckRollup: [checkRun({ name: "test", conclusion: "SUCCESS" })], body });
  for (const [label, prDiff] of [
    ["a failure", async () => { throw new Error("gh pr diff: HTTP 502"); }],
    ["nothing at all", async () => null],
  ]) {
    const clock = makeClock();
    const { state, id } = seededState({ rereview: { at: at(0), nudged: false } });
    const gh = fakeGh({ pr, reviews: clearReviewer() });
    gh.prDiff = prDiff;
    const runner = fakeRunner(clock);
    const logged = [];
    const log = { ...silentLog, info: m => logged.push(m), warn: m => logged.push(m) };
    // `evaluator: "local"` so the built-in rules give the verdict and no hosted call is in the way.
    const config = { ...CONFIG, deliverable: { ...CONFIG.deliverable, evaluator: "local" } };
    const tick = makeTick({ credential: fakeCredential(), identity: fakeIdentity(),  config, state, gh, git: fakeGit(), notify: fakeNotify(), log, clock, ownLogin: "me", runnerFor: () => runner, readPrd: () => GOOD_PRD, fetch: async () => { throw new Error("no hosted call on a local evaluator"); } });

    clock.advance(4);
    await tick.tick();
    assert.deepEqual([state.get(id).state, state.get(id).iteration, runner.started.length], [STATES.prOpen, 0, 0], `${label}: waiting, not ready and not a round`);
    assert.ok(!gh.calls.some(c => c[0] === "addLabel"), `${label}: no ready label`);
    assert.ok(logged.some(l => /diff unreadable/.test(l)), `${label}: the reason is logged (got ${logged})`);
  }

  // And with a diff the daemon can read, the same PR is denied on the pattern rather than allowed.
  const denied = await gate({ taskId: "widget/widget-export", prBody: body, criteria, checksGreen: true, diff: 'console.log("x")', limits: LOCAL });
  assert.deepEqual([denied.allow, denied.denials[0].code], [false, "oap.blocked_pattern_detected"]);
});

// ---- PRD readiness as an APort decision ------------------------------------------------------------------------
import { prdContract, decidePrdReady, PRD_LIMITS, PRD_BLOCKED_PATTERNS } from "../lib/deliverable.mjs";
import { check, RULES } from "../lib/prd.mjs";
import { ready } from "../lib/commands/ready.mjs";
import { withFrontmatterKey } from "../lib/prd.mjs";
import fs, { writeFileSync, mkdirSync, readFileSync, chmodSync, statSync, readdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tempHome } from "./helpers.mjs";

test("the PRD contract maps every rule to a criterion with the checker's verdict as evidence", () => {
  const good = parsePrd(GOOD_PRD, "/r/docs/prds/widget-export.md");
  const { criteria, context } = prdContract(good, check(good), RULES);
  assert.equal(criteria.length, RULES.length);
  assert.equal(criteria[0].id, "prd-path");
  assert.equal(context.output_type, "document");
  assert.ok(context.criteria_attestations.every(a => a.met === true && a.evidence.length > 0));
  assert.equal(context.output_content, good.body);
  const bad = parsePrd(GOOD_PRD.replace("- PDF export.", "- TBD"), "/r/docs/prds/widget-export.md");
  const v = check(bad);
  const att = prdContract(bad, v, RULES).context.criteria_attestations.find(a => a.criterion_id === "prd-placeholders");
  assert.deepEqual([att.met, att.evidence], [false, 'found "TBD"']);
});

test("readiness: local rules deny a failing PRD; a passing one is confirmed by APort, whose deny wins", async () => {
  const good = parsePrd(GOOD_PRD, "/r/docs/prds/widget-export.md");
  const local = await decidePrdReady({ prd: good, verdict: check(good), rules: RULES, limits: { ...PRD_LIMITS, evaluator: "local" } });
  assert.deepEqual([local.allow, local.source], [true, "local"]);
  const bad = parsePrd(GOOD_PRD.replace("- PDF export.", "- <why>"), "/r/docs/prds/widget-export.md");
  const denied = await decidePrdReady({ prd: bad, verdict: check(bad), rules: RULES, limits: PRD_LIMITS, fetch: async () => { throw new Error("must not call APort for a locally failing PRD"); } });
  assert.equal(denied.allow, false);
  assert.ok(denied.denials.some(d => d.code === "oap.criteria_not_met"));
  assert.ok(PRD_BLOCKED_PATTERNS.includes("<why>"));
  const hostedDeny = await decidePrdReady({ prd: good, verdict: check(good), rules: RULES, limits: PRD_LIMITS, fetch: fetchWith(200, denyResponse) });
  assert.deepEqual([hostedDeny.allow, hostedDeny.source, hostedDeny.denials[0].code], [false, "aport", "oap.summary_insufficient"]);
  const hostedAllow = await decidePrdReady({ prd: good, verdict: check(good), rules: RULES, limits: PRD_LIMITS, fetch: fetchWith(200, allowResponse) });
  assert.deepEqual([hostedAllow.allow, hostedAllow.decisionId], [true, "dec_1"]);
});

test("gallivant ready flips the status only on an allow and records the decision id", async () => {
  const dir = join(tempHome(), "repo", "docs", "prds");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "widget-export.md");
  writeFileSync(path, GOOD_PRD.replace("status: ready", "status: draft"));
  const progress = [];
  const denied = await ready({ path, config: { deliverable: { evaluator: "aport", api_url: "https://x" } }, onProgress: message => progress.push(message), fetch: async (_url, init) => {
    assert.deepEqual(progress, ["Recording readiness with APort..."]);
    assert.ok(init.signal instanceof AbortSignal, "hosted readiness has a request deadline");
    return { ok: true, status: 200, json: async () => denyResponse };
  } });
  assert.equal(denied.ok, false);
  assert.match(readFileSync(path, "utf8"), /^---\nstatus: draft/);
  const allowed = await ready({ path, config: { deliverable: { evaluator: "aport", api_url: "https://x" } }, fetch: fetchWith(200, allowResponse) });
  assert.deepEqual([allowed.ok, allowed.changed, allowed.decisionId], [true, true, "dec_1"]);
  const text = readFileSync(path, "utf8");
  assert.match(text, /^---\nstatus: ready\nharness: codex\naport_decision: dec_1\n---/);
  assert.match(withFrontmatterKey(text, "aport_decision", "dec_9"), /harness: codex\naport_decision: dec_9\n---/);
  const again = await ready({ path, config: { deliverable: null } });
  assert.deepEqual([again.ok, again.changed], [true, false]);
  const noConfig = await ready({ path, config: null, fetch: async () => { throw new Error("no config must mean no APort call"); } });
  assert.deepEqual([noConfig.ok, noConfig.changed, noConfig.decisionId], [true, false, null]);
  assert.match(noConfig.report, /Local readiness passed.*No hosted decision requested/);
  assert.equal(readFileSync(path, "utf8"), text);
});

const readyConfig = { deliverable: { evaluator: "aport", api_url: "https://x" } };
function readyFixture() {
  const dir = join(tempHome(), "docs", "prds");
  mkdirSync(dir, { recursive: true });
  return { dir, path: join(dir, "widget-export.md") };
}

test("explicit readiness refreshes an already-ready receipt and preserves unrelated bytes and mode", async () => {
  const { path } = readyFixture();
  for (const eol of ["\n", "\r\n"]) {
    const original = GOOD_PRD
      .replace("status: ready", 'status: "ready"  ')
      .replace("harness: codex\n---", "harness: codex\ncontext_paths: []\naport_decision: old\n---  ")
      .replaceAll("\n", eol);
    writeFileSync(path, original);
    chmodSync(path, 0o640);
    for (const decisionId of ["dec_1", "dec_2", "dec_2"]) {
      const before = readFileSync(path, "utf8");
      const expected = original.replace("aport_decision: old", `aport_decision: ${decisionId}`);
      const result = await ready({ path, config: readyConfig, fetch: fetchWith(200, { decision: { allow: true, decision_id: decisionId } }) });
      assert.deepEqual([result.ok, result.changed, result.decisionId], [true, before !== expected, decisionId]);
      assert.match(result.report, new RegExp(`allow ${decisionId}`));
      assert.match(result.report, before === expected ? /File unchanged/ : /File changed/);
      assert.deepEqual(readFileSync(path), Buffer.from(expected));
      assert.equal(statSync(path).mode & 0o777, 0o640);
    }
  }
});

test("draft and ready briefs stay untouched on checks and failed hosted evaluations", async t => {
  const { path } = readyFixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const status of ["draft", "ready"]) {
    const original = GOOD_PRD.replace("status: ready", `status: ${status}`).replace("harness: codex", "harness: codex\naport_decision: old");
    writeFileSync(path, original);
    const check = await ready({ path, checkOnly: true, config: readyConfig, fetch: () => assert.fail("read-only check called evaluator") });
    assert.deepEqual([check.ok, check.changed, check.decisionId], [true, false, null]);
    assert.equal(readFileSync(path, "utf8"), original);
    const failures = [
      [fetchWith(200, denyResponse), /denied readiness/],
      [async () => { throw new Error("offline"); }, /offline/],
      ...[undefined, " ", {}, "dec_2\nstatus: draft", "dec_2\u2028"].map(decision_id => [
        fetchWith(200, { decision: { allow: true, decision_id } }), /unusable readiness decision identifier/,
      ]),
      [async () => new Promise(() => {}), /transport deadline exceeded/],
    ];
    for (const [fetch, expected] of failures) {
      const pending = ready({ path, config: readyConfig, fetch });
      if (expected.source === "transport deadline exceeded") t.mock.timers.tick(15_000);
      const failed = await pending;
      assert.deepEqual([failed.ok, failed.changed, failed.decisionId], [false, false, null]);
      assert.match(failed.report, expected);
      assert.doesNotMatch(failed.report, /: allow|recorded|File changed/);
      assert.equal(readFileSync(path, "utf8"), original);
    }
  }
});

test("interrupted temp write and failed rename leave the original readable and clean up the temp file", async t => {
  const { dir, path } = readyFixture();
  const original = GOOD_PRD.replace("status: ready", "status: draft");
  writeFileSync(path, original);
  const writeFileSyncOriginal = writeFileSync;
  for (const operation of ["writeFileSync", "renameSync"]) {
    const spy = t.mock.method(fs, operation, (...args) => {
      if (operation === "writeFileSync") writeFileSyncOriginal(args[0], "partial");
      assert.equal(readFileSync(path, "utf8"), original);
      throw Object.assign(new Error("private response body"), { code: "EIO" });
    });
    syncBuiltinESMExports();
    try {
      const failed = await ready({ path, config: readyConfig, apiKey: "private credential", fetch: fetchWith(200, allowResponse) });
      assert.deepEqual([failed.ok, failed.changed, failed.decisionId], [false, false, null]);
      assert.match(failed.report, /Could not write readiness.*EIO/);
      assert.doesNotMatch(failed.report, /: allow|recorded|private response body|private credential/);
      assert.equal(readFileSync(path, "utf8"), original);
      assert.deepEqual(readdirSync(dir), ["widget-export.md"]);
    } finally {
      spy.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("readiness preserves edits made while awaiting the hosted decision", async () => {
  const { dir, path } = readyFixture();
  const original = GOOD_PRD.replace("harness: codex", "harness: codex\naport_decision: old");
  const edited = original.replace("PDF export.", "Scheduled export.");
  writeFileSync(path, original);
  const result = await ready({ path, config: readyConfig, fetch: async () => {
    writeFileSync(path, edited);
    return Response.json(allowResponse);
  } });
  assert.equal(result.ok, false);
  assert.match(result.report, /brief changed during evaluation/);
  assert.doesNotMatch(result.report, /: allow|recorded/);
  assert.equal(readFileSync(path, "utf8"), edited);
  assert.deepEqual(readdirSync(dir), ["widget-export.md"]);
});

test("a malformed attestation is a deny with a reason, never a thrown exception the tick logs on every poll", async () => {
  // `"criteria_attestations": [null]` parsed as a receipt, then `evaluate` read `a.criterion_id` and threw. The
  // per-entry catch logged it every poll, so the entry never got a corrective receipt round and never reached a
  // diagnosable stop. A receipt is agent-written JSON, so its shape is checked where it is parsed.
  const cases = [
    [[null], /criteria_attestations\[0\] is not an attestation object/],
    [["ac-1"], /criteria_attestations\[0\] is not an attestation object/],
    [[{ met: true, evidence: "x" }], /criteria_attestations\[0\] is not an attestation object/],
    [[{ criterion_id: 1, met: true, evidence: "x" }], /criteria_attestations\[0\] is not an attestation object/],
    [[[{ criterion_id: "ac-1" }]], /criteria_attestations\[0\] is not an attestation object/],
    [[{ criterion_id: "ac-1", met: true, evidence: "x" }, null], /criteria_attestations\[1\] is not an attestation object/],
    ["nope", /criteria_attestations is not an array/],
    [null, /criteria_attestations is not an array/],
  ];
  for (const [atts, reason] of cases) {
    const what = JSON.stringify(atts);
    assert.match(parseReceipt("x" + receiptBlock({ criteria_attestations: atts })).reason, reason, what);
    const g = await gate({ taskId: "t", prBody: "x" + receiptBlock({ criteria_attestations: atts }), criteria, checksGreen: true, limits: LOCAL });
    assert.equal(g.allow, false, what);
    assert.deepEqual(g.denials.map(d => d.code), ["oap.receipt_missing"], `${what}: a code the fix round can carry`);
    assert.match(g.denials[0].message, reason, what);
  }
  // A receipt that is not an object at all, and one that is an array, are refused the same way.
  assert.match(parseReceipt("```" + RECEIPT_TAG + "\n[]\n```").reason, /not a JSON object/);
  assert.match(parseReceipt("```" + RECEIPT_TAG + "\n42\n```").reason, /not a JSON object/);
  assert.match(parseReceipt("```" + RECEIPT_TAG + "\nnull\n```").reason, /not a JSON object/);
});

test("evaluate itself never dereferences a malformed attestation, so no caller building a context by hand can crash it", () => {
  // The second line of defence: `parseReceipt` refuses these, and `evaluate` counts them as missing rather than
  // reading fields off them, so nothing passes by being unreadable.
  const context = { task_id: "t", summary: "a b c d e f g h i j k l m n o p q r s t u v", tests_passing: true, criteria_attestations: [null, "ac-1", 7, { criterion_id: "ac-1", met: true, evidence: "src/x.ts" }] };
  const r = evaluate({ context, limits: DEFAULT_LIMITS, criteria });
  assert.equal(r.allow, false);
  assert.deepEqual(r.denials.map(d => d.code), ["oap.criteria_incomplete"], "the readable one counts, the rest are simply absent");
  assert.match(r.denials[0].message, /Missing attestations for: ac-2/);
  assert.deepEqual(evaluate({ context: { ...context, criteria_attestations: "nope" }, limits: DEFAULT_LIMITS, criteria }).denials.map(d => d.code), ["oap.criteria_incomplete"]);
});


test("a brief with no acceptance criteria denies rather than passing with nothing evaluated", async () => {
  // Every criteria rule is vacuously satisfied by an empty list: `missing`, `unknown`, `notMet` and `noEvidence` are
  // all empty because there are no attestations to be any of those. What was left was the summary word count and the
  // checks, both of which a green PR with a wordy receipt satisfies, so the gate allowed and the PR reached ready with
  // not one acceptance criterion evaluated. Reachable through the snapshot taken from the agent-writable PR branch:
  // delete the `## Acceptance criteria` heading and the gate stops checking.
  const empty = evaluate({ context: { task_id: "t", summary: "a b c d e f g h i j k l m n o p q r s t u v w", tests_passing: true, criteria_attestations: [] }, limits: DEFAULT_LIMITS, criteria: [] });
  assert.equal(empty.allow, false);
  assert.deepEqual(empty.denials.map(d => d.code), ["oap.criteria_incomplete"]);
  assert.match(empty.denials[0].message, /no acceptance criteria/);

  // Through the gate, which is how the tick reaches it, and with a receipt the rules would otherwise accept.
  const g = await gate({ taskId: "t", prBody: "x" + receiptBlock({ criteria_attestations: [] }), criteria: [], checksGreen: true, limits: LOCAL });
  assert.equal(g.allow, false);
  assert.deepEqual(g.denials.map(d => d.code), ["oap.criteria_incomplete"]);

  // And a PRD parsed from a brief with the section removed yields exactly that empty list, which is the reachable path.
  const noCriteria = parsePrd(GOOD_PRD.replace("## Acceptance criteria", "## Notes"), "/r/docs/prds/x.md");
  assert.deepEqual(criteriaFromPrd(noCriteria), []);
});
