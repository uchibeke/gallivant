import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "./fixtures/actor-controls.mjs";
import { actorHash, projectActorResult } from "../lib/actor_intake.mjs";
import { actorPhase } from "../lib/actor_phase.mjs";
import { completionView } from "../lib/task_completion.mjs";
import { cancelActorRunner } from "../lib/task_delivery_cancel.mjs";

const setup = options => fixture(mkdtempSync(join(tmpdir(), "phases-")), options);
const refused = { code: "ACTOR_FENCED" };

test("hard money and unapproved estimates fail before any native launch", async () => {
  for (const plan of [{ assurance: "hard", ownerApproved: true }, { assurance: "estimate" }]) {
    const { controls, bind } = await setup({ resolvePlan: () => plan });
    assert.throws(() => controls.bind(bind), refused);
  }
});

test("fresh phase authority survives no missing adapter or route handoff", async () => {
  let active = true;
  const { controls, bind, task } = await setup({ authorize: () => active });
  controls.bind(bind);
  assert.throws(() => actorPhase({}, task, "author"), refused);
  assert.throws(() => controls.check(task, "author", { route: "other" }), refused);
  assert.equal(controls.check(task, "preparation").assurance, "estimate");
  active = false;
  for (const phase of ["author", "preparation", "repair", "reviewer", "publication", "control"])
    assert.throws(() => controls.check(task, phase), refused);
});

test("one review effect per produced head, recheck generation after asynchronous admission", async () => {
  const seen = [];
  const { controls, bind, task } = await setup({ async admitReview(effect) {
    seen.push(effect);
    if (seen.length === 3) controls.fence(task.actorBinding, "stop", 8);
    return { effectId: effect.effectId, effectHash: actorHash(effect) };
  } });
  controls.bind(bind);
  const review = letter => controls.review(task, letter.repeat(40), "route");
  assert.deepEqual(await review("a"), await review("a"));
  await review("b");
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].effectId, seen[1].effectId);
  assert.equal(seen[0].taskId, seen[1].taskId);
  await assert.rejects(review("c"), refused);
  assert.throws(() => controls.check(task, "author"), refused);
  assert.equal(controls.fence(task.actorBinding, "other").operationId, "stop");
});

test("unknown preparation acceptance reconciles only the original stopped operation", async () => {
  const calls = [];
  const run = { id: "one", running: true, execution: { acceptance: "unknown", operationId: "prepare-1" } };
  const runner = { current: () => run, state: () => ({ stopped: true }),
    cancel: () => { calls.push("cancel"); return { confirmed: false }; },
    reconcile: () => { calls.push("lookup"); } };
  assert.equal(await cancelActorRunner(runner, () => false), "pending");
  assert.equal(await cancelActorRunner(runner, r => r.execution.operationId === "prepare-1"), "pending");
  assert.deepEqual(calls, ["cancel", "lookup"]);
  assert.equal(await cancelActorRunner({ current: () => run }), "unsupported");
});

test("only matching completion evidence can project a result or memory", () => {
  const pin = { taskId: "one", inputHash: actorHash("input"), revision: 2, observedAt: new Date().toISOString(), target: "integrated" };
  const view = { taskId: "one", approval: { revision: 2 }, original: "private", status: "done",
    completion: completionView({ version: 1, target: "integrated" }, { state: "done" }) };
  assert.equal(projectActorResult(view, pin).state, "unknown");
  view.completion.status = "awaiting_integration";
  assert.equal(projectActorResult(view, pin).state, "pending");
  view.completion = completionView({ version: 1, target: "integrated" }, { completionEvidence: { integration: { qualified: true } } });
  const result = projectActorResult(view, { ...pin, memoryAuthorized: true });
  assert.equal(result.memory.state, "fulfilled");
  assert.ok(!JSON.stringify(result).includes("private"));
  for (const patch of [{ revision: 3 }, { uncertain: true }, { target: "delivery_ready" }])
    assert.equal(projectActorResult(view, { ...pin, ...patch }).state, "unknown");
});

test("concurrent wakes share one native author capacity and release the exact claim", async () => {
  const { makeState } = await import("../lib/state.mjs");
  const { dispatchCapacity, assertAuthorCapacity } = await import("../lib/dispatch_capacity.mjs");
  const state = makeState(mkdtempSync(join(tmpdir(), "capacity-")));
  const limits = dispatchCapacity({ dispatch_capacity: { preparations: 1 } });
  const repo = "acme/widget", first = "intake/task-a", second = "intake/task-b";
  const claim = state.claimStart(first, null, { actorBinding: "a" }, { repo, limits });
  assert.throws(() => assertAuthorCapacity(state.load(), second, { repo, limits, preparing: true }), { code: "AUTHOR_CAPACITY" });
  assert.throws(() => state.claimStart(second, null, { actorBinding: "b" }, { repo, limits }), { code: "AUTHOR_CAPACITY" });
  state.releaseStart(first, "wrong");
  assert.equal(state.startClaim(first).token, claim.token);
  state.releaseStart(first, claim.token);
  assert.equal(state.claimStart(second, null, { actorBinding: "b" }, { repo, limits }).task.actorBinding, "b");
});

test("concurrent review admission and lost replies use one unchanged child identity", async () => {
  const effects = [];
  const { controls, bind, task } = await setup({ async admitReview(effect) {
    effects.push(effect);
    if (effects.length === 1) throw new Error("lost reply");
    return { effectId: effect.effectId, effectHash: actorHash(effect) };
  } });
  controls.bind(bind);
  const review = () => controls.review(task, "c".repeat(40), "route");
  await assert.rejects(review(), /lost reply/);
  await Promise.all([review(), review()]);
  assert.deepEqual(effects[0], effects[1]);
  assert.equal(effects.length, 2);
});
