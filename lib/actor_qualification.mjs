import { recoveryDigest as digest } from "./recovery_digest.mjs";
import { loadQualificationManifest, nativeQualificationSteps, protectedQualification, qualificationFixtureBinding,
  qualificationGate, readQualificationEvidence, validateQualificationCases, verifyCaseReceipt, verifyQualificationSignature,
  verifyQualificationSteps } from "./recovery_qualification.mjs";
import { prepareQualificationCase } from "./recovery_qualification_run.mjs";
import { repositoryIdentity, assertBranchName } from "./repository.mjs";
import { MAX_DELIVERY_OPERATIONS } from "./task_delivery_store.mjs";

const need = (ok, message = "Incomplete or mismatched Actor qualification evidence") => {
  if (!ok) throw qualificationGate(message);
};
const hash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const same = (a, b) => digest(a) === digest(b);
const exact = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k));
const launchSteps = { approval: "owner", launch: "supervisor" };
const liveSteps = { ...launchSteps, occurrence: "registry", execution: "execution", review: "reviewer",
  delivery: "delivery", barrier: "registry", restart: "supervisor" };
const signers = [...new Set([...Object.values(nativeQualificationSteps), ...Object.values(liveSteps), "fixtures", "aggregate"])];
const effects = ["prepare", "validate", "start", "publish-disposable-pr", "review", "revoke", "reconcile"];
const references = ["registry", "home", "tenant", "deployment", "instance", "assignment", "passport", "context",
  "mandate", "occurrence", "source", "input", "author", "reviewer", "approval", "preAction", "routeQualification"];
export const actorSuites = ["actor-standing-qualification", "actor-bridge-package", "actor-phase-controls",
  "actor-budget-allocation", "task-delivery-cancellation"].map(name => name + ".test.mjs");
export const actorFixtures = [
  "independent case signatures reject stale, partial, altered and fixture evidence",
  "reconciliation settles lost native acknowledgements in reserved slots without launch",
  "fresh phase authority survives no missing adapter or route handoff",
  "one review effect per produced head, recheck generation after asynchronous admission",
  "unknown preparation acceptance reconciles only the original stopped operation",
  "expired allocation uses only maintenance on the original remote ledger",
  ...["saved", "discovered", "late", "running"].map(mode => "delayed Actor resume with " + mode + " hosted result"),
  "closed preparation drains once after restart and cancelled",
  "closed preparation drains once after restart and succeeded",
  "one approved occurrence survives lost replies at each phase and independent reviewed handoff",
  "receipt warning and drain retain replay and cancellation at 256",
  "source withdrawal and changed ready input stop before dispatch",
  "packed exports resolve with ordinary dependencies and no private package",
  "mounted executor bounds both streams, rejects spoofing, GET and management",
  "concurrent review admission and lost replies use one unchanged child identity",
  "close fences before owner I/O, preserves unknown cost and replays one acknowledgement across late settlement",
  "full ordinary receipt store still reserves and settles cancellation",
  "exact cancellation replay with controls disabled reconciles only its durable owned execution after restart",
];

export function checkCommissioning(capacity) {
  need(exact(capacity, ["used", "available", "mutations", "stop"]) && count(capacity.used) &&
    capacity.available === MAX_DELIVERY_OPERATIONS - capacity.used && capacity.available >= 3 &&
    same(capacity.mutations, ["prepare", "validate", "start"]) && capacity.stop === "drain",
  "Reserve three ordinary mutations in the original scope, then stop admission and drain.");
}

function validateCase(test, routes, limits) {
  const native = test.mode === "native";
  const shared = ["id", "mode", "operation", "route", "launch", "environment", "startsAt", "deadlineMs", "maxTurns", "maxSpendMicros"];
  need(exact(test, native ? shared : [...shared, "repository", "review", "refs", "generation", "effects", "assurance", "target", "capacity"]) &&
    test.id === (native ? "actor-native" : "actor-live") && (native || test.mode === "live") &&
    hash(test.operation) && hash(test.launch) && routes.has(test.route) &&
    count(test.startsAt) && test.startsAt >= limits.startsAt && count(test.deadlineMs) && test.deadlineMs > 0 &&
    test.deadlineMs <= limits.expiresAt - test.startsAt && count(test.maxTurns) && count(test.maxSpendMicros));
  const env = test.environment, route = routes.get(test.route);
  need(exact(env, ["digest", "platform", "arch", "node"]) && hash(env.digest) && ["linux", "darwin"].includes(env.platform) &&
    ["arm64", "x64"].includes(env.arch) && /^v\d+\.\d+\.\d+$/.test(env.node));
  if (native) return need(!test.maxTurns && !test.maxSpendMicros && route.capabilities.includes("verify-disposable-isolation"));
  const { repository, review, refs } = test;
  const reviewer = routes.get(review?.route);
  need(exact(repository, ["identity", "host", "id", "base", "credentialRef"]) && hash(repository.id) &&
    repository.credentialRef === route.credentialRef && repositoryIdentity(repository.identity).remoteIdentity === repository.identity &&
    repositoryIdentity(repository.identity).host === repository.host && assertBranchName(repository.base) === repository.base);
  need(exact(review, ["route", "capture"]) && typeof review.capture === "boolean" && reviewer?.harness === "codex" &&
    (!review.capture || reviewer.capabilities.includes("browser-capture")) && review.route !== test.route &&
    test.maxSpendMicros > 0 && test.maxSpendMicros <= route.maxSpendMicros + reviewer.maxSpendMicros &&
    test.maxTurns >= 2 && test.assurance === "owner-approved-estimate" && test.target === "delivery_ready" && same(test.effects, effects));
  need(exact(refs, references) && Object.values(refs).every(hash) && refs.author !== refs.reviewer &&
    count(test.generation) && test.generation > 0);
  checkCommissioning(test.capacity);
}

function checkLaunch(scope, test, receipt) {
  const { approval, launch } = verifyQualificationSteps(scope, test, receipt, launchSteps);
  const proofs = ["isolation", "runtime", "cleanInstall", "client", "artifact"];
  if (test.mode === "live") {
    proofs.push("owner", "host", "plugin", "authorModel", "reviewModel", "allowance", "registry", "preAction", "routeQualification");
    if (test.review.capture || scope.routes.get(test.route).capabilities.includes("browser-capture")) proofs.push("capture");
  }
  const { facts } = launch;
  need(approval.observation === digest(approval.facts) && launch.observation === digest(facts));
  need(approval.observedAt <= launch.observedAt && same(approval.facts, { mode: test.mode, operation: test.operation,
    manifest: scope.admission.digest, approved: true, disposableOnly: true, expiresAt: test.startsAt + test.deadlineMs }));
  need(exact(facts, ["mode", "operation", "launch", "environment", "route", "reviewRoute", "proofs"]) &&
    facts.mode === test.mode && facts.launch === test.launch && facts.operation === test.operation &&
    facts.environment === test.environment.digest && facts.route === test.route && facts.reviewRoute === (test.review?.route ?? null) &&
    exact(facts.proofs, proofs) && Object.values(facts.proofs).every(hash) && facts.proofs.artifact === digest(scope.artifact));
  if (test.mode === "live") need(facts.proofs.preAction === test.refs.preAction &&
    facts.proofs.routeQualification === test.refs.routeQualification && facts.proofs.registry === digest(test.refs) &&
    facts.proofs.owner === test.refs.approval);
  return launch.observedAt;
}

// Pure checker. Signatures bind each owner to the immutable case, profile,
// package, time window and admission. No credentials or execution adapters.
export function verifyActorCase(scope, test, receipt) {
  need(scope.manifest.cases.some(row => same(row, test)));
  validateCase(test, scope.routes, scope.manifest.limits);
  const { approval, launch, ...steps } = receipt ?? {};
  const start = checkLaunch(scope, test, { approval, launch });
  if (test.mode === "native") {
    verifyCaseReceipt(scope, test, steps);
    need(Object.values(steps).every(step => step.record.observedAt >= start));
  } else {
    const records = verifyQualificationSteps(scope, test, receipt, liveSteps);
    const { refs } = test;
    let prior = start;
    for (const name of ["occurrence", "execution", "review", "delivery", "barrier", "restart"]) {
      const step = records[name];
      need(step.observedAt >= prior && step.observation === digest(step.facts));
      prior = step.observedAt;
    }
    const { task, head, revision, spendMicros, turns } = records.execution.facts;
    need(hash(task) && /^[a-f0-9]{40}$/.test(head) && count(revision) && revision > 0 &&
      count(spendMicros) && spendMicros <= test.maxSpendMicros && count(turns) && turns >= 2 && turns <= test.maxTurns);
    const work = { task, head, revision, input: refs.input };
    need(same(records.occurrence.facts, { task, occurrence: refs.occurrence, source: refs.source, claims: 1, graph: false }) &&
      same(records.execution.facts, { ...work, author: refs.author, operation: test.operation, tasks: 1, launches: 1,
        spendMicros, turns, modelPolls: 0, extraApprovals: 0, route: test.route }) &&
      same(records.review.facts, { ...work, reviewer: refs.reviewer, route: test.review.route, independent: true, verdict: "clear" }) &&
      same(records.delivery.facts, { ...work, repository: test.repository.id, target: "delivery_ready", verified: true,
        memory: true, merged: false }) &&
      same(records.barrier.facts, { task, generation: test.generation + 1, staleRejected: true, postFenceLaunches: 0 }) &&
      same(records.restart.facts, { task, operation: test.operation, replayed: true, duplicateLaunches: 0, heldUsagePreserved: true }));
  }
  return { id: test.id, mode: test.mode, digest: digest(receipt) };
}

export function checkActorFixtures(result) {
  need(exact(result, ["suites", "selected", "result", "exit", "timeout", "passed", "missing"]) &&
    same(result.suites, actorSuites) && result.result === "passed" && result.exit === 0 && result.timeout === false && result.passed === actorFixtures.length &&
    same(result.selected, actorFixtures) && same(result.missing, []), "Run every required offline Actor case.");
}

export async function qualifyActor(ctx, id, mode, artifact) {
  const scope = loadQualificationManifest(ctx, id, mode, artifact, "disposable-actor-bridge", signers);
  validateQualificationCases(scope, validateCase);
  const { cases } = scope.manifest;
  need(cases.length === 2 && cases[0].mode === "native" && cases[1].mode === "live" &&
    same(cases[0].environment, cases[1].environment));
  const binding = qualificationFixtureBinding(scope);
  const fixture = verifyQualificationSignature(scope, readQualificationEvidence(scope.root, "fixtures.json"), "fixtures");
  checkActorFixtures(fixture.results);
  need(same(fixture, { version: 1, mode: "fixtures", binding, results: fixture.results, aggregate: digest(fixture.results) }));
  const readCase = (scope, test) => verifyActorCase(scope, test, readQualificationEvidence(scope.root, `cases/${test.id}.json`));
  const results = [];
  for (const test of cases) {
    if (mode === "native" && test.mode !== mode) continue;
    try { results.push(readCase(scope, test)); }
    catch (error) {
      if (!error.missingEvidence || mode !== test.mode) throw error;
      const runtime = { platform: process.platform, arch: process.arch, node: process.version, digest: ctx.qualificationEnvironmentDigest };
      const prepared = await prepareQualificationCase(ctx, scope, test, runtime, {
        remote: true, readCase, verifyCase: verifyActorCase,
        validateBaseline(baseline) {
          need(baseline.launchDigest === test.launch);
          checkLaunch(scope, test, baseline.launchReceipt);
        },
      });
      results.push(await prepared.reconcile());
    }
  }
  if (mode === "check-evidence") {
    const record = verifyQualificationSignature(scope, readQualificationEvidence(scope.root, "aggregate.json"), "aggregate");
    need(same(record, { version: 1, binding, fixture: digest(fixture), cases: results, result: "passed" }));
  }
  need(protectedQualification(ctx, id, mode).profile.digest === scope.profile.digest);
  return results;
}
