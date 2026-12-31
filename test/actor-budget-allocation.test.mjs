import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fixture } from "./fixtures/actor-controls.mjs";
import { actorHash } from "../lib/actor_intake.mjs";
import { nativeMicros } from "../lib/actor_budget.mjs";
import { taskExecutionConfig } from "../lib/task_allowance.mjs";

const setup = options => fixture(mkdtempSync(join(tmpdir(), "budget-")), options);

for (const state of ["closed", "exhausted"]) test(`rebinding preserves author capacity after preparation is ${state}`, async () => {
  const { target, commands, controls, bind, task, tickets } = await setup({
    observeUsage: () => state === "closed"
      ? { revision: 1, consumedMicros: 50000, returnedMicros: 150000, final: true }
      : { revision: 1, consumedMicros: 200000, final: false },
  });
  controls.bind(bind);
  if (state === "closed") await target.deliver(commands.preparation.close);
  else await target.usage(tickets.preparation);
  controls.bind(bind);
  assert.equal(controls.check(task, "author").micros, 400000);
  assert.throws(() => controls.check(task, "preparation"), { code: "ACTOR_BUDGET" });
  assert.throws(() => controls.bind({ ...bind, operationId: "other" }), { code: "ACTOR_FENCED" });
  const intent = { ...bind.intent, allowance: { ...bind.intent.allowance, budgetUsd: 0.8 } };
  assert.throws(() => controls.bind({ ...bind, intent }), { code: "ACTOR_FENCED" });
});

test("lost install reply, exact query and isolated phase capacities", async () => {
  const { target, commands, controls, bind, task } = await setup();
  const { install } = commands.author;
  const ack = await target.query(install);
  assert.deepEqual(ack, { commandId: install.commandId, commandHash: actorHash(install),
    envelopeId: install.envelope.id, generation: 1, enforcedCapacity: 400000, executorId: "native" });
  assert.deepEqual(await target.deliver(install), ack);
  controls.bind(bind);
  assert.deepEqual(Object.keys(commands).map(phase => controls.check(task, phase).micros), [200000, 400000, 300000, 100000]);
  for (const patch of [{ periodId: "tomorrow" }, { generation: 2 }, { capacity: 1 },
    { pool: { ...install.envelope.pool, currency: "CAD" } }, { phase: "planning" }]) {
    await assert.rejects(target.deliver({ ...install, envelope: { ...install.envelope, ...patch } }), { code: "ACTOR_BUDGET" });
  }
  await assert.rejects(target.query({ ...install, action: "query" }), { code: "ACTOR_BUDGET" });
});

test("close fences before owner I/O, preserves unknown cost and replays one acknowledgement across late settlement", async () => {
  let report;
  const { target, commands, controls, bind, task } = await setup({ observeUsage() {
    if (!report) throw new Error("lost reply");
    return report;
  } });
  controls.bind(bind);
  const { close } = commands.author;
  await assert.rejects(target.deliver(close), /lost reply/);
  assert.equal(await target.query(close), undefined);
  assert.throws(() => controls.check(task, "author"), { code: "ACTOR_BUDGET" });
  report = { revision: 1, consumedUsd: null, final: false };
  const ack = await target.deliver(close);
  assert.equal(ack.enforcedCapacity, 0);
  assert.equal(ack.usage.state, "unknown");
  assert.equal(ack.usage.returned, 0);
  report = { revision: 2, consumedUsd: 0.0110001, final: true, returnedMicros: 388999 };
  const late = await target.usage(close.envelope.id);
  assert.equal(late.consumed, 11001);
  assert.equal(late.state, "closed");
  assert.deepEqual(await target.usage(close.envelope.id), late);
  assert.deepEqual(await target.deliver(close), ack);
  report = { revision: 3, consumedUsd: 0, final: true, returnedMicros: 400000 };
  await assert.rejects(target.usage(close.envelope.id), { code: "ACTOR_BUDGET" });
});

test("unknown native cost cannot fund a retry, distinct repair portion survives", () => {
  assert.equal(nativeMicros(0.0000001), 1);
  assert.equal(nativeMicros(0.0000009, false), 0);
  assert.throws(() => nativeMicros(null));
  const task = { actorBinding: "pin", deliveryAllowance: { budgetUsd: 0.1, runtimeMs: 1000 } };
  const execution = { state: () => ({ operations: { a: { runId: "a", costUsd: null } } }),
    read: () => ({ startedAt: 0, endedAt: 100 }) };
  const run = () => taskExecutionConfig({ max_budget_usd: 10, run_timeout_minutes: 10 }, task, execution);
  assert.throws(run, { code: "EXECUTION_ALLOWANCE" });
  task.deliveryAllowance.phase = "repair";
  assert.equal(run().max_budget_usd, 0.1);
});

test("native observations select one owner and hold partial and unacknowledged amounts", async () => {
  const { nativeUsage } = await import("../lib/actor_budget.mjs");
  const owner = phase => ({ envelope: { phase } });
  const facts = { revision: 1, operations: {
    a: { costUsd: 0.0010001, acceptance: "accepted" },
    b: { actorPhase: "repair", costUsd: 0.005, acceptance: "unknown" },
  }, attempts: [{ settled: true, cost: null }], jobs: { x: { costUsd: 0.02, status: "running" } } };
  assert.deepEqual(nativeUsage(owner("author"), facts), { revision: 1, consumedMicros: 1001, final: false });
  assert.equal(nativeUsage(owner("repair"), facts).consumedMicros, 5000);
  for (const phase of ["preparation", "reviewer", "repair"])
    assert.equal(nativeUsage(owner(phase), { ...facts, returnedMicros: 1 }).final, false);
});
