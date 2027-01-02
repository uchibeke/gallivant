import { test } from "node:test";
import assert from "node:assert/strict";
import { actorFixture } from "./fixtures/actor-intake.mjs";
import { actorHash, createActorExecutorBridge, createActorPhaseControls, roleDescriptors } from "../lib/actor_bridge.mjs";
import { taskStore } from "../lib/task_store.mjs";
import { deliveryCapacity } from "../lib/task_delivery_store.mjs";
import { PREPARATION_PENDING } from "../lib/task_prepare.mjs";

const invoke = (f, action, fields = {}) =>
  createActorExecutorBridge(f.options).execute({ ...f.command, action, ...fields }, "owner");

for (const end of ["cancelled", "succeeded"]) test("closed preparation drains once after restart and " + end, async () => {
  const f = await actorFixture(), { options, w, funding } = f;
  const prior = options.contextFor;
  let now = Date.now(), stopped = false, polls = 0, stops = 0, launches = 0;
  const run = { id: "owned", running: true, execution: { operationId: "prepare-1", transport: "remote",
    providerState: "running", acceptance: "accepted", providerJobId: "one", turnId: "root" } };
  const runner = { current: () => run, state: () => ({ stopped }), reconcile: () => { polls++; },
    cancel(reason) { assert.equal(reason, "preparation-timeout"); stops++; stopped = true; } };
  w.ctx.clock = { now: () => now };
  w.ctx.executionFor = key => { assert.match(key, /^intake\/task-/); return runner; };
  options.contextFor = async (...args) => {
    const bound = await prior(...args);
    bound.taskOptions.prepare = (_ctx, task, store) => {
      launches++;
      task.attempts.push({ name: "prepare-1", run: run.id, execution: run.execution, startedAt: now,
        deadline: now + 500, reservedUsd: 0.2, cost: null, settled: false });
      store.save(task);
      return PREPARATION_PENDING;
    };
    return bound;
  };
  const { taskId, revision } = await invoke(f, "submit");
  const key = "intake/" + taskId, saved = () => taskStore(w.home).read(taskId).attempts[0];
  await funding.target.deliver(funding.commands.preparation.close);
  options.currentGrant = () => assert.fail("maintenance cannot mint a grant");
  await invoke(f, "get");
  assert.equal(polls, 0);
  run.execution.operationId = "prepare-2";
  await assert.rejects(invoke(f, "reconcile"), { code: "TASK_PREPARATION_UNKNOWN" });
  run.execution.operationId = "prepare-1";
  await invoke(f, "resume", { phaseId: "resume", expectedRevision: revision });
  assert.equal(polls, 1);
  assert.ok(w.ctx.state.startClaim(key));
  now += 501;
  await invoke(f, "reconcile");
  await invoke(f, "reconcile");
  assert.equal(saved().cancellation.status, "pending");
  assert.ok(w.ctx.state.startClaim(key));
  Object.assign(run, { running: false, exit: 1, message: "late draft" });
  Object.assign(run.execution, { providerState: end, collected: true, costUsd: end === "cancelled" ? null : 0.12 });
  await invoke(f, "reconcile");
  const last = saved();
  await invoke(f, "reconcile");
  await invoke(f, "resume", { phaseId: "resume", expectedRevision: revision });
  assert.deepEqual(saved(), last);
  assert.equal(last.message, undefined);
  assert.equal(last.quarantined, true);
  assert.equal(last.cost, run.execution.costUsd);
  assert.equal(w.ctx.state.startClaim(key), null);
  assert.deepEqual([launches, stops, Object.keys(options.store.read(f.scope).operations).length], [1, 1, 1]);
});

test("one approved occurrence survives lost replies at each phase and independent reviewed handoff", async () => {
  const f = await actorFixture(), { options, w, scope, command, intent, funding } = f;
  f.release();
  const [planner] = roleDescriptors();
  const unrelated = { ...scope, tenant: "another-company" };
  await options.store.transaction(unrelated, (data, save) => {
    data.tasks["task-" + "b".repeat(24)] = { repositoryId: "widget" };
    data.operations.eligible = { status: "intent", name: "prepare" };
    save(data);
  });
  const before = options.store.read(unrelated);
  const events = [{ tenant: unrelated.tenant, due: 1, incident: "other" }, { ...intent, due: 1 }];
  const eligible = events.filter(event => event.tenant === scope.tenant && event.due <= 1);
  assert.equal(eligible.length, 1);
  const proposal = planner.project(eligible[0], [planner.operation]);
  assert.equal(proposal.incident, intent.incident);
  let reviews = 0, revoked = false;
  options.actorControls = createActorPhaseControls({ journal: funding.journal,
    resolvePlan: () => ({ ownerApproved: true, assurance: "estimate", tickets: funding.tickets }),
    authorize: ({ phase }) => !revoked || phase !== "reviewer",
    admitReview: effect => { reviews++; return { effectId: effect.effectId, effectHash: actorHash(effect) }; } });
  const lost = new Set();
  options.schedule = () => {
    const count = Object.keys(options.store.read(scope).operations).length;
    if (!lost.has(count)) { lost.add(count); throw new Error("host outage"); }
  };
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(invoke(f, "submit"), /host outage/);
    assert.equal(lost.size, i);
  }
  const started = await invoke(f, "submit"), { id } = started.implementation;
  assert.equal(started.status, "started");
  assert.equal(w.runners.get(id).started.length, 1);
  assert.equal(f.counts()[0], 1);
  const task = w.ctx.state.get(id).task, head = "d".repeat(40);
  const { selectReviewPolicy, reviewBinding } = await import("../lib/review_policy.mjs");
  const policy = selectReviewPolicy(w.ctx.config, intent.repo, {
    qualified: true, fingerprint: actorHash("reviewer"), route: "codex", run: "synthetic",
  }, { mode: "first-party-required", route: "codex" });
  const review = () => options.actorControls.review(task, head, policy.route.fingerprint);
  revoked = true;
  await assert.rejects(review(), { code: "ACTOR_FENCED" });
  revoked = false;
  assert.notEqual((await review()).reviewer.principal, intent.bindings.author.principal);
  await review();
  assert.equal(reviews, 1);
  w.runners.get(id).finish([], { exit: 0 });
  const delivery = { repository: intent.repo, base: intent.base, pr: 3, head, gate: { allow: true } };
  w.ctx.state.update(id, { state: "ready-for-human", cursor: { fixed_sha: "old" }, pr: 3, completionEvidence: { delivery } });
  assert.equal((await invoke(f, "get")).result.state, "unknown");
  w.ctx.state.update(id, { cursor: { fixed_sha: head }, last: { run: started.implementation.run, exit: 0 } });
  assert.equal((await invoke(f, "get")).result.state, "unknown", "a gate alone cannot replace independent review");
  const binding = reviewBinding({ headRefOid: head, baseRefName: intent.base }, policy);
  const digest = actorHash("review input");
  w.ctx.state.update(id, { reviewPolicy: policy, reviewHead: head, reviewBinding: binding, firstPartyReview: {
    binding, status: "completed", evidence: { binding, head, repository: intent.repo, pr: 3, digest },
    result: { reviewedHead: head, inputDigest: digest, verdict: "clear", findings: [], unresolvedScope: [] },
  } });
  const { result } = await invoke(f, "get");
  assert.equal(result.state, "fulfilled");
  assert.equal(result.memory.target, "delivery_ready");
  options.currentGrant = () => assert.fail("no new grant for replay");
  assert.equal((await invoke(f, "submit")).taskId, started.taskId);
  await assert.rejects(invoke(f, "submit", { operationId: "second-planner" }), { code: "ACTOR_DUPLICATE" });
  options.authorize = async () => ({ ...scope, tenant: "other" });
  await assert.rejects(invoke(f, "get"), { code: "ACTOR_MANIFEST" });
  assert.equal(w.ctx.state.entries().length, 1);
  assert.equal(command.operationId, "one");
  assert.deepEqual(options.store.read(unrelated), before);
});

test("receipt warning and drain retain replay and cancellation at 256", async () => {
  const f = await actorFixture(), { scope, options } = f;
  f.release();
  const started = await invoke(f, "submit");
  const fill = count => options.store.transaction(scope, (data, save) => {
    for (let i = Object.keys(data.operations).length; i < count; i++) data.operations["other-" + i] = { status: "acknowledged" };
    save(data);
    return deliveryCapacity(data);
  });
  assert.equal((await fill(191)).status, "available");
  assert.equal((await fill(192)).status, "warning");
  assert.deepEqual(options.store.capacity(scope), { used: 192, remaining: 64, status: "warning" });
  assert.equal((await fill(256)).status, "drain");
  await assert.rejects(invoke(f, "submit", { operationId: "new" }), { code: "DELIVERY_CAPACITY" });
  assert.equal((await invoke(f, "submit")).taskId, started.taskId);
  assert.equal((await invoke(f, "cancel", { phaseId: "stop" })).barrier.futureFenced, true);
  assert.equal(deliveryCapacity(options.store.read(scope)).used, 256);
});

test("source withdrawal and changed ready input stop before dispatch", async () => {
  const f = await actorFixture(), { options, w } = f;
  const grant = options.currentGrant;
  options.currentGrant = async args => ({ ...await grant(args), sourceHash: actorHash("withdrawn") });
  await assert.rejects(invoke(f, "submit"), { code: "ACTOR_STALE_GRANT" });
  assert.deepEqual(f.counts(), [0, 0]);
  options.currentGrant = grant;
  await assert.rejects(invoke(f, "submit"), { code: "ACTOR_HELD" });
  const saved = taskStore(w.home), [task] = saved.list();
  task.original = "unapproved replacement";
  saved.save(task);
  f.release();
  await assert.rejects(invoke(f, "submit"), { code: "ACTOR_BRIEF_CHANGED" });
  assert.equal(w.ctx.state.entries().length, 0);
});

test("missing admission emits only a JSON refusal on stderr", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = fileURLToPath(new URL("../scripts/actor-bridge-qualification.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--mode", "live"], {
    env: { GALLIVANT_QUALIFICATION_TASK: "" }, encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  const report = JSON.parse(result.stderr);
  assert.equal(report.result, "refused");
  assert.match(report.remedy, /disposable qualification task/);
});

test("qualification refuses worker authority, incomplete results and unsafe commissioning", async () => {
  const { actorQualificationCommand, installedActorArtifact } = await import("../scripts/actor-bridge-qualification.mjs");
  const { checkCommissioning, checkActorFixtures } = await import("../lib/actor_qualification.mjs");
  for (const args of [["--mode", "live"], ["--mode", "live", "--manifest", "worker.json"], ["--mode", "evidence"]])
    await assert.rejects(actorQualificationCommand(args, { task: null }), { code: "RECOVERY_QUALIFICATION" });
  assert.throws(() => installedActorArtifact(null));
  assert.throws(() => checkActorFixtures({ result: "passed", exit: 0, passed: 1 }));
  const plan = { used: 253, available: 3, mutations: ["prepare", "validate", "start"], stop: "drain" };
  checkCommissioning(plan);
  assert.throws(() => checkCommissioning({ ...plan, used: 254, available: 2 }));
  assert.throws(() => checkCommissioning({ ...plan, stop: "rotate" }));
});

test("independent case signatures reject stale, partial, altered and fixture evidence", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { recoveryDigest: digest } = await import("../lib/recovery_digest.mjs");
  const { qualificationBinding } = await import("../lib/recovery_qualification.mjs");
  const { verifyActorCase } = await import("../lib/actor_qualification.mjs");
  const refs = Object.fromEntries(("registry home tenant deployment instance assignment passport context mandate occurrence " +
    "source input author reviewer approval preAction routeQualification").split(" ").map(k => [k, digest(k)]));
  const route = digest("route"), review = digest("review");
  const test = { mode: "live", id: "actor-live", operation: digest("operation"),
    environment: { platform: "linux", node: "v22.0.0", arch: "x64", digest: digest("environment") },
    startsAt: 10, deadlineMs: 90, maxTurns: 3, maxSpendMicros: 8, launch: digest("launch"), route, refs, generation: 1,
    review: { route: review, capture: false }, target: "delivery_ready", assurance: "owner-approved-estimate",
    effects: ["prepare", "validate", "start", "publish-disposable-pr", "review", "revoke", "reconcile"],
    repository: { identity: "github.com/example/disposable", base: "main", host: "github.com", id: digest("repo"), credentialRef: "fixture" },
    capacity: { available: 256, used: 0, mutations: ["prepare", "validate", "start"], stop: "drain" } };
  const scope = { artifact: { code: digest("code") }, admission: { digest: digest("manifest") }, profile: { digest: digest("profile") },
    id: "test", clock: { now: () => 50 }, manifest: { cases: [test], limits: { startsAt: 1, expiresAt: 100 }, signers: {} },
    routes: new Map([[route, { credentialRef: "fixture", capabilities: [], account: "a", maxSpendMicros: 4 }],
      [review, { harness: "codex", account: "b", maxSpendMicros: 4 }]]) };
  const binding = qualificationBinding(scope, test);
  const keys = {};
  function signed(step, owner, facts, observedAt = 20) {
    const pair = keys[owner] ??= generateKeyPairSync("ed25519");
    scope.manifest.signers[owner] = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
    const record = { version: 1, step, binding, observedAt, result: "passed", facts, observation: digest(facts) };
    return { record, signature: sign(null, Buffer.from(digest(record), "hex"), pair.privateKey).toString("base64url") };
  }
  const task = digest("task"), work = { task, input: refs.input, head: "a".repeat(40), revision: 2 };
  const receipt = {
    approval: signed("approval", "owner", { mode: "live", operation: test.operation, manifest: scope.admission.digest,
      approved: true, disposableOnly: true, expiresAt: 100 }),
    launch: signed("launch", "supervisor", { mode: "live", launch: test.launch, environment: test.environment.digest,
      route, reviewRoute: review, operation: test.operation, proofs: {
        ...Object.fromEntries("isolation runtime cleanInstall client host plugin authorModel reviewModel allowance".split(" ").map(k => [k, digest(k)])),
        registry: digest(refs), owner: refs.approval, preAction: refs.preAction, routeQualification: refs.routeQualification,
        artifact: digest(scope.artifact) } }),
    occurrence: signed("occurrence", "registry", { task, occurrence: refs.occurrence, source: refs.source, claims: 1, graph: false }),
    execution: signed("execution", "execution", { ...work, author: refs.author, operation: test.operation, tasks: 1,
      launches: 1, spendMicros: 4, turns: 2, modelPolls: 0, extraApprovals: 0, route }),
    review: signed("review", "reviewer", { ...work, reviewer: refs.reviewer, route: review, independent: true, verdict: "clear" }),
    delivery: signed("delivery", "delivery", { ...work, repository: test.repository.id, target: test.target, verified: true, memory: true, merged: false }),
    barrier: signed("barrier", "registry", { task, generation: 2, staleRejected: true, postFenceLaunches: 0 }),
    restart: signed("restart", "supervisor", { task, operation: test.operation, replayed: true, duplicateLaunches: 0, heldUsagePreserved: true }),
  };
  assert.equal(verifyActorCase(scope, test, receipt).digest, digest(receipt));
  for (const change of [
    r => delete r.barrier, r => r.review.record.facts.independent = false,
    r => r.delivery = signed("delivery", "delivery", r.delivery.record.facts, 9),
    r => r.launch = signed("launch", "supervisor", { ...r.launch.record.facts, mode: "fixtures" }),
    r => r.execution = signed("execution", "execution", { ...r.execution.record.facts, launches: 2 }),
  ]) {
    const bad = structuredClone(receipt);
    change(bad);
    assert.throws(() => verifyActorCase(scope, test, bad), { code: "RECOVERY_QUALIFICATION" });
  }
});

test("reconciliation settles lost native acknowledgements in reserved slots without launch", async () => {
  const f = await actorFixture(), { options, scope, w } = f;
  f.release();
  const store = options.store;
  let lost = 0;
  options.store = { ...store, transaction: (scope, fn) => store.transaction(scope, (data, save) =>
    fn(data, value => {
      const receipts = Object.values(value.operations);
      if (receipts.length === lost + 1 && receipts.at(-1).status === "acknowledged") {
        lost++;
        throw new Error("crash before receipt save");
      }
      return save(value);
    })) };
  for (let phase = 1; phase <= 3; phase++) {
    await assert.rejects(invoke(f, "submit"), /crash before receipt save/);
    assert.equal((await invoke(f, "get")).acceptance, "unknown");
    const before = Object.keys(store.read(scope).operations);
    if (phase === 3) await store.transaction(scope, (data, save) => {
      for (let i = 3; i < 256; i++) data.operations["other-" + i] = { status: "acknowledged" };
      save(data);
    });
    assert.equal((await invoke(f, "reconcile")).acceptance, "accepted", "lost phase " + phase);
    const { operations } = store.read(scope);
    assert.equal(operations[before.at(-1)].status, "acknowledged");
    assert.equal(Object.keys(operations).length, phase === 3 ? 256 : phase);
  }
  assert.equal(w.ctx.state.entries().length, 1);
  assert.equal(f.counts()[0], 1);
});

async function hostedPreparation(t, progressMs = 1) {
  const { draftFor } = await import("./fixtures/task-intake.mjs");
  const { makeExecution } = await import("../lib/execution.mjs");
  const { capabilitiesFor, PREPARATION_BOUNDARY } = await import("../lib/harness.mjs");
  const { prepareTurn } = await import("../lib/task_prepare.mjs");
  const { join } = await import("node:path");
  const f = await actorFixture(), { options, funding, w } = f;
  const contextFor = options.contextFor, phases = [];
  let now = Date.now(), calls = 0, stops = 0, collections = 0, state = "running", completedAt;
  t.mock.method(Date, "now", () => now);
  const clock = { now: () => now };
  options.actorControls = createActorPhaseControls({ journal: funding.journal, clock,
    resolvePlan: () => ({ ownerApproved: true, assurance: "estimate", tickets: funding.tickets }),
    authorize({ phase }) { phases.push(phase); return true; } });
  options.contextFor = async (...args) => {
    const bound = await contextFor(...args);
    bound.taskOptions.prepare = prepareTurn;
    return bound;
  };
  const owned = { providerJobId: "job", turnId: "turn", sessionId: "session" };
  w.ctx.clock = clock;
  w.ctx.executionFor = (taskId, provider) => makeExecution({ taskId, provider, clock, limits: { progressMs },
    root: join(w.home, "hosted"), capabilities: { ...capabilitiesFor(provider), transport: "remote",
      controls: { cancel: true }, preparation: { version: 1, boundary: PREPARATION_BOUNDARY, authority: "text-only", environment: "sandbox" } },
    transport: {
      prepare: async ({ environment, preparation }) => ({ environment, boundary: preparation.boundary }),
      submit: async () => { calls++; return owned; },
      inspect: async () => ({ ...owned, observedAt: now, state, completedAt, events: [] }),
      cancel: async ({ providerJobId }) => { assert.equal(providerJobId, "job"); stops++; return { confirmed: false }; },
      collect: async req => {
        collections++;
        const task = taskStore(w.home).read(req.taskId.split("/").at(-1));
        return { ...req, signal: undefined, completedAt, outcome: { finished: true, ok: true, cost: 0.08,
          lastMessage: JSON.stringify(draftFor(task, { question: true })) } };
      },
    } });
  const { taskId, revision } = await invoke(f, "submit");
  const attempt = () => taskStore(w.home).read(taskId).attempts.at(-1);
  const original = attempt();
  assert.equal(calls, 1);
  assert.equal(original.execution.acceptance, "accepted");
  return { f, taskId, revision, attempt, original, phases,
    report(time, status, completion) { now = time; state = status; completedAt = completion; },
    counts: () => [calls, stops, collections] };
}

test("expired allocation uses only maintenance on the original remote ledger", async t => {
  const { f, taskId, revision, attempt, original, phases, report, counts } = await hostedPreparation(t);
  const now = Math.max(original.deadline, f.intent.expiresAt) + 1;
  report(now, "running");
  phases.length = 0;
  f.options.currentGrant = () => assert.fail("expired grant");
  await invoke(f, "resume", { expectedRevision: revision, phaseId: "original" });
  assert.deepEqual(counts(), [1, 1, 0]);
  assert.equal(attempt().settled, false);
  assert.ok(f.w.ctx.state.startClaim("intake/" + taskId));
  report(now + 60000, "cancelled");
  await invoke(f, "reconcile");
  assert.equal(attempt().run, original.run);
  assert.equal(attempt().quarantined, true);
  assert.equal(attempt().cost, null);
  assert.deepEqual(counts(), [1, 1, 0]);
  assert.deepEqual(phases, ["maintenance", "maintenance"]);
});

for (const mode of ["saved", "discovered", "late", "running"]) test("delayed Actor resume with " + mode + " hosted result", async t => {
  const { f, taskId, revision, attempt, original, report, counts } = await hostedPreparation(t, mode === "saved" ? 1 : 20000);
  const store = taskStore(f.w.home), saved = store.read(taskId), start = original.startedAt;
  saved.attempts[0].deadline = start + 500;
  store.save(saved);
  const completedAt = mode === "running" ? undefined : start + (mode === "late" ? 501 : 300);
  if (mode === "saved") {
    report(start + 400, "succeeded", completedAt);
    await invoke(f, "reconcile");
    assert.equal(attempt().execution.terminalState, "succeeded");
  }
  report(start + 10000, mode === "running" ? "running" : "succeeded", completedAt);
  if (mode === "discovered") {
    await invoke(f, "reconcile");
    assert.deepEqual(counts(), [1, 0, 0]);
  }
  const resume = () => invoke(f, "resume", { expectedRevision: revision, phaseId: "recover" });
  const view = await resume();
  assert.equal(attempt().run, original.run);
  if (mode === "running") {
    assert.deepEqual(counts(), [1, 1, 0]);
    assert.equal(attempt().cancellation.status, "pending");
    return;
  }
  assert.equal(view.status, mode === "late" ? "blocked" : "needs-input");
  assert.equal(attempt().endedAt, completedAt);
  assert.equal(attempt().cost, 0.08);
  assert.equal(attempt().cancellation, undefined);
  assert.equal((await resume()).status, view.status);
  assert.deepEqual(counts(), [1, 0, 1]);
  assert.equal(f.w.ctx.state.startClaim("intake/" + taskId), null);
});
