// The package, validators, service, journal, handler and client are real.
// Only product records, credentials, provider effects and network are synthetic.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { actorHash } from "@uchibeke/gallivant/actor-bridge";
import { createNodeActorHost } from "@uchibeke/gallivant/actor-bridge/http";
import { reviewBinding, selectReviewPolicy } from "../../lib/review_policy.mjs";

const require = createRequire(resolve(process.env.ACTOR_TEST_INSTALL, "package.json"));
const { installedActorArtifact } = await import("../../scripts/actor-bridge-qualification.mjs");
installedActorArtifact(process.env.ACTOR_TEST_INSTALL);
const lock = require("./package-lock.json").packages;
assert.equal(lock["node_modules/@nityentertainment/actors"].version, "0.7.0");
assert.equal(lock["node_modules/@nityentertainment/services-core"].version, "0.2.2");
const work = require("@nityentertainment/actors/roles/work");
const runtime = require("@nityentertainment/actors/runtime");
const { RoleCatalog } = require("@nityentertainment/actors/service");
const scope = { productId: "work", tenantId: "company", environment: "preview" };
const ref = id => ({ id, revision: "1" });
const resource = id => ({ productId: "work", namespace: "repository", id });
const evidence = (id, sha256 = actorHash(id)) => ({
  producerScope: scope, resource: resource(id), revision: "1", receiptRef: resource("receipt"), sha256,
});
const actor = actorId => ({ registryId: "registry", actorId });
const participant = pin => ({ actorRef: actor(pin.actor), principalRef: resource(pin.principal),
  instanceRef: { actorRef: actor(pin.actor), instanceId: pin.session }, contextHash: pin.context });
const head = "a".repeat(40), base = "b".repeat(40), repository = resource("widget");
const taskRef = { executorId: "native", taskId: "task" };

function workRecord(intent, reviewPolicy = null) {
  const review = Boolean(reviewPolicy);
  const { bindings } = intent;
  const template = review ? work.GeneralReviewer : work.SoftwareEngineerTemplate;
  const def = review ? work.WORK_SCHEMA_IDS.repositoryReview : work.WORK_SCHEMA_IDS.repositoryAuthor;
  const templateRef = { id: template.id, revision: template.revision, sha256: template.contentHash };
  const configuration = { schema: template.configuration.schema, data: { ...template.configuration.data, templateRef, requestedPins: { skillRefs: [] } } };
  const person = review ? bindings.reviewer : bindings.author;
  const actorRef = actor(person.actor), roleRef = { actorRef, assignmentId: review ? "reviewer" : "author" };
  const deploymentRef = { actorRef, deploymentId: "preview" }, contextSnapshotRef = { actorRef, recordId: "snap", revision: "1" };
  const context = { roleRef, deploymentRef, generation: 1, descriptorRef: def.descriptorRef, configurationRef: ref("cfg"),
    contextSnapshotRef, contextHash: person.context };
  const approval = evidence("approval"), allocation = resource("allocation");
  const input = review ? { repository, head, base, taskRef, inputHash: actorHash("change"), aggregate: evidence("aggregate"),
    criteria: evidence("criteria"), rubric: configuration.data.review } :
    { repository, base, brief: evidence("brief"), instructions: evidence("instructions"), requirements: evidence("requirements", intent.proposalHash),
      verification: evidence("verification"), completionTarget: "delivery_ready" };
  const method = review ? "requestReview" : "requestChange";
  const payload = { schema: review ? work.WORK_SCHEMA_IDS.repositoryReviewCommand : work.WORK_SCHEMA_IDS.repositoryAuthorCommand,
    data: { ...context, approval, allocationRef: allocation, input } };
  const request = { resourceId: "widget", expectedRevision: "1", input: {
    generation: 1, deploymentRef, contextSnapshotRef, operation: work.WORK_TASK_OPERATIONS[method], payload,
    limits: { money: { currency: "USD", micros: 1000000 }, inputTokens: 1000, outputTokens: 1000, toolCalls: 1, durationMs: 60000, concurrency: 1 },
  } };
  const resolved = { descriptor: work.workRoleDescriptor(def.protocol), availableMethods: [method], configuration, context,
    contextInput: { schema: def.contextSchemaRef, data: input }, approval, allocation, inputHash: actorHash(request.input),
    access: { resource: repository, consumerScope: scope }, deployment: { id: "preview", actorRef, roleRef, generation: 1, revision: "1",
      consumerScope: scope, status: "active", expiresAt: intent.expiresAt, pins: { roleConfiguration: ref("cfg") }, instanceRef: review ? participant(person).instanceRef : { actorRef, instanceId: intent.instance } } };
  if (!review) return { request, resolved, bindings };
  const routeRef = ref("isolated"), principal = resource(person.principal);
  resolved.review = { scope, current: input, associationEvidence: evidence("association"), contributors: [participant(bindings.author)],
    contextControllers: [principal], verdictControllers: [principal], verdictOwnerRef: principal,
    reviewer: { association: participant(person), passportRef: resource("passport"), routeRef, qualification: {
      reference: evidence("qualification"), roleRef, descriptorRef: def.descriptorRef, templateRef, review: input.rubric, routeRef, expiresAt: intent.expiresAt,
    } } };
  const pr = { headRefOid: head, baseRefOid: base, body: "synthetic" };

  const binding = reviewBinding(pr, reviewPolicy);
  const record = { status: "completed", binding, evidence: { binding, head, base, repository: "acme/widget", pr: 1, digest: input.aggregate.sha256 },
    result: { reviewedHead: head, inputDigest: input.aggregate.sha256, verdict: "clear", findings: [], unresolvedScope: [] } };
  return { request, resolved, bindings, native: { taskRef, commandId: "review", repository, pr,
    reviewerSession: "b", writerSessions: ["a"], verdictOwner: principal,
    entry: { firstPartyReview: record, reviewPolicy, repo: "acme/widget", pr: 1 }, inputHash: input.inputHash,
    templateRevision: template.contentHash, receipt: evidence("result", actorHash(record)) } };
}

export async function installedContract({ options, intent, release, counts, w, scope: deliveryScope }, mount = createNodeActorHost) {
  let expectedRevision;
  intent.bindings.templateRevision = work.GeneralReviewer.contentHash;
  intent.bindings.author.context = intent.context;
  intent.bindings.reviewer.context = actorHash("review");
  const policy = selectReviewPolicy(w.ctx.config, intent.repo, {
    qualified: true, fingerprint: actorHash("reviewer"), route: "codex", run: "synthetic",
  }, { mode: "first-party-required", route: "codex" });
  w.ctx.reviewService = { preflight: async () => policy };
  const author = workRecord(intent), review = workRecord(intent, policy);
  const planner = work.CompanyPlanner;
  const version = ref("v1"), resourceRef = resource("manifest");
  const selectors = { schemaVersion: 1, scope, resourceRef, brandRef: version, locale: "en", timezone: "UTC", policyRef: version };
  const context = { ...selectors, actorRef: "owner", configurationRevision: "1", traceId: "trace" };
  const host = {
    verifyContext: proof => proof === "proof" ? context : null, authorize: () => true,
    configuration: { load: () => ({ ...selectors, revision: "1", configurationType: "nity.actor",
      roleCatalogRef: version, lifecyclePolicyRef: version, projectionPolicyRef: version, memoryPolicyRef: version,
      executionPolicyRef: version, adapterRefs: {}, limits: { maxPayloadBytes: 32768, maxExportBytes: 32768, maxRoles: 3, maxTaskDurationMs: 120000 } }),
    validateReference: () => true },
  };
  const profile = { schemaVersion: 1, ref: version, operations: [work.WORK_TASK_OPERATIONS.requestChange.id],
    authority: "current-instance-passport", evidence: version, limits: { maxDurationMs: 120000, maxCapacity: 1000000, currency: "USD" },
    assurance: "bounded-usage", kind: "external-executor", executorId: "native", routeId: "synthetic",
    capabilities: { durable: true, idempotentSubmission: true, status: true, reconcile: true, cancel: true,
      resume: true, cost: "bounded-usage", phases: ["preparation", "author"] } };
  const db = new DatabaseSync(":memory:");
  const storage = { transactionSync: fn => fn(), sql: { exec(sql, ...args) {
    const rows = db.prepare(sql).all(...args);
    return { toArray: () => rows };
  } } };
  const journal = new runtime.ActorExecutorJournal(storage, new runtime.ActorAuthorizationJournal(storage));
  const bindings = { journal, aport: { authorize: () => ({ expiresAt: intent.expiresAt }) },
    authorize: (task, command) => ({ authority: { effectId: task.taskKey, commandId: command.operationId,
      operation: task.request.operation, intentHash: task.intentHash, deploymentId: intent.deployment, generation: 1,
      scope, deadlineAt: intent.expiresAt, resource: resourceRef, actor: actor("a"), instanceId: intent.instance } }) };
  const identity = { authenticateHost: req => req.headers.get("authorization") === "synthetic" ? "host" : null, resolveContext: () => "proof" };
  const services = { runtime, work, RoleCatalog, profile, host, identity, bindings, manage: proof => proof === "management",
    resolveTask: task => ({ identity: "owner", intent, baseCommit: base, expectedRevision, taskHash: actorHash(task) }),
    readReview: () => review.native,
    resolveWork: kind => kind === "planning" ? {
      descriptor: work.workRoleDescriptor(work.WORK_PROTOCOLS.planning),
      availableMethods: ["prepareContext", "proposeActivity"], configuration: {
        schema: planner.configuration.schema, data: { ...planner.configuration.data,
          templateRef: { id: planner.id, revision: planner.revision, sha256: planner.contentHash },
          requestedPins: { behaviorRef: planner.behaviorRef, skillRefs: [] } },
      },
      contextInput: { schema: work.WORK_SCHEMA_IDS.planning.contextSchemaRef, data: { purpose: evidence("purpose"),
        goals: [], metrics: [], candidates: [], budget: { micros: 0, currency: "USD" }, asOf: Date.now(), supportedPreferences: [] } },
    } : kind === "author" ? author : review };
  const { funded } = await import("./actor-controls.mjs");
  const funding = await funded(resolve(w.home, "installed-controls"), intent, deliveryScope, actorHash(["task", "submit"]));
  options.actorControls = funding.controls;
  const origin = "https://executor.invalid";
  let bridge;
  try {
    bridge = await mount({ origin, allowedOrigins: [origin], delivery: { ...options, services },
      ctx: w.ctx, durable: true, schedule: () => assert.fail("No coordinator wake expected") });
    await exercise(bridge, funding, intent, author, review, counts, () => {
      expectedRevision = w.service.list().tasks[0].revision;
      release();
    });
  } finally { try { await bridge?.dispose(); } finally { db.close(); } }
}

async function exercise(bridge, funding, intent, author, review, counts, release) {
  const signal = new AbortController().signal;
  const origin = "https://executor.invalid";
  const envelope = { schemaVersion: 1, operationId: "submit", taskKey: "task" };
  const submit = { ...envelope, action: "submit", request: {
    operation: work.WORK_TASK_OPERATIONS.requestChange.id, operationSchema: work.WORK_SCHEMA_IDS.repositoryAuthorCommand,
    manifest: resource("manifest"), inputHash: author.resolved.inputHash, deploymentId: intent.deployment,
    generation: 1, deadlineAt: intent.expiresAt, profile: ref("v1"),
    allocations: ["preparation", "author"].map(phase => ({ phase, executorId: "native", ticketId: funding.tickets[phase], currency: "USD", capacity: funding.commands[phase].install.envelope.capacity })),
  } };
  let status;
  const send = runtime.createActorExecutorHttpClient({ origin, authenticate: () => ({ authorization: "synthetic" }),
    fetch: async (url, init) => {
      assert.equal(String(url), origin + "/v1/actor-executor/commands");
      const response = await bridge.handle(new Request(url, init));
      status = response.status;
      return response;
    } });
  assert.equal((await bridge.roles.planning("current", "planner")).kind, "idle");
  assert.equal((await bridge.roles.review("current", "reviewer")).verdict.kind, "clear");
  const proof = review.resolved.review;
  const initialRevision = review.bindings.templateRevision;
  review.bindings.templateRevision = work.StaffEngineer.contentHash;
  await assert.rejects(bridge.roles.review("current", "reviewer"));
  review.bindings.templateRevision = initialRevision;
  review.native.pr.headRefOid = "c".repeat(40);
  await assert.rejects(bridge.roles.review("current", "reviewer"));
  review.native.pr.headRefOid = head;
  proof.reviewer.association.principalRef = resource("a");
  await assert.rejects(bridge.roles.review("current", "reviewer"));
  proof.reviewer.association.principalRef = resource("b");
  proof.verdictControllers.push(resource("a"));
  await assert.rejects(bridge.roles.review("current", "reviewer"));
  proof.verdictControllers.pop();
  review.bindings.reviewer.session = "a";
  await assert.rejects(bridge.roles.review("current", "reviewer"));
  review.bindings.reviewer.session = "b";
  review.native.entry.firstPartyReview.result.verdict = "findings";
  await assert.rejects(bridge.roles.review("current", "reviewer"));
  await assert.rejects(bridge.management({ action: "capabilities" }, "proof"));
  assert.equal((await bridge.management({ action: "capabilities" }, "management")).live, false);
  for (const action of ["setup", "revoke", "budget", "capabilities"]) {
    const response = await bridge.handle(new Request(origin + "/v1/actor-executor/commands", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...envelope, action }),
    }));
    assert.equal(response.status, 400);
  }
  const post = (path, body, headers = {}) => bridge.handle(new Request(origin + path, {
    method: "POST", headers: { "content-type": "application/json", authorization: "synthetic", ...headers },
    body: JSON.stringify(body),
  }));
  const path = "/v1/actor-executor/commands";
  assert.equal((await post("/wrong", submit)).status, 404);
  assert.equal((await post(path, submit, { "x-verified-context": "spoof" })).status, 400);
  assert.equal((await post(path, submit, { authorization: "wrong" })).status, 403);
  assert.equal((await post(path, { ...submit, schemaVersion: 2 })).status, 400);
  assert.equal((await post(path, { ...submit, tenant: "other" })).status, 400);
  await assert.rejects(send({ ...submit, approved: true }, signal));
  const bad = { ...submit, taskKey: "wrong-hash", request: { ...submit.request, inputHash: actorHash("other") } };
  await assert.rejects(send(bad, signal));
  assert.deepEqual(counts(), [0, 0]);
  const pending = await send(submit, signal);
  assert.equal(status, 202);
  assert.equal(pending.state, "unknown");
  assert.deepEqual(await send(submit, signal), pending);
  assert.deepEqual(counts(), [1, 2]);
  release();
  const resume = { ...envelope, action: "resume", phase: "preparation", operationId: "continue" };
  await assert.rejects(send({ ...resume, phase: "author" }, signal));
  const accepted = await send(resume, signal);
  assert.equal(status, 200, JSON.stringify(accepted));
  assert.equal(accepted.state, "running");
  const swapped = runtime.createActorExecutorHttpClient({ origin, authenticate: () => ({}),
    fetch: async () => Response.json({ ...envelope, operationId: "wrong", ok: true, observation: accepted }) });
  await assert.rejects(swapped(submit, signal), { code: "RECONCILIATION_REQUIRED" });
  assert.deepEqual(accepted.taskRef, taskRef);
  assert.equal(accepted.inputHash, submit.request.inputHash);
  assert.deepEqual(await send(resume, signal), accepted);
  assert.deepEqual(await send(submit, signal), accepted);
  for (const action of ["get", "reconcile"]) {
    const command = { ...envelope, action, operationId: action };
    assert.deepEqual(await send(command, signal), accepted);
    assert.deepEqual((await bridge.command(command, "proof", signal)).value, accepted);
  }
  const cancel = { ...envelope, operationId: "cancel", action: "cancel" };
  assert.equal((await send(cancel, signal)).state, "cancel-requested");
  assert.equal((await send(cancel, signal)).state, "cancel-requested");
  assert.deepEqual(counts(), [1, 5]);
}
