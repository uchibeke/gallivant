import { actorJournal, createActorBudgetTarget, createActorPhaseControls, actorHash } from "../../lib/actor_bridge.mjs";
import { scopeKey } from "../../lib/task_delivery_store.mjs";

export async function funded(root, intent, scope, operationId, overrides = {}) {
  const journal = actorJournal(root), pins = {}, tickets = {};
  const binding = actorHash([scopeKey(scope), intent.product, intent.caller, operationId]);
  const target = createActorBudgetTarget({ journal, resolveAllocation: id => pins[id],
    observeUsage: async () => ({ revision: 1, consumedUsd: null, final: false }), ...overrides });
  const commands = {};
  for (const [phase, capacity] of Object.entries({ preparation: 200000, author: 400000, reviewer: 300000, repair: 100000 })) {
    const actor = { registryId: intent.home, actorId: phase === "reviewer" ? intent.bindings.reviewer.actor : intent.actor };
    const consumer = { productId: intent.product, tenantId: intent.tenant, environment: intent.environment };
    const id = "env_" + actorHash([actor, consumer, intent.deployment, "native", "task", phase]);
    const envelope = { id, actor, scope: consumer, deploymentId: intent.deployment, deploymentGeneration: intent.generation,
      roleId: phase, executorId: "native", taskKey: "task", phase, capacity, expiresAt: intent.expiresAt,
      pool: { registryId: intent.home, owner: { type: "account", id: "owner" }, currency: "USD" }, generation: 1, periodId: "today" };
    pins[id] = { binding, operationId, occurrence: intent.occurrence, envelope };
    tickets[phase] = id;
    commands[phase] = {};
    for (const kind of ["install", "close"]) commands[phase][kind] = { schemaVersion: 1, kind, envelope,
      commandId: actorHash(["actor-budget-command-v1", id, 1, kind]) };
    await target.deliver(commands[phase].install);
  }
  const controls = createActorPhaseControls({ journal, authorize: () => true,
    resolvePlan: () => ({ ownerApproved: true, assurance: "estimate", tickets }), ...overrides });
  const bind = { intent, taskId: "task-" + "a".repeat(24), operationId, binding, inputHash: actorHash(intent) };
  return { journal, target, pins, tickets, commands, controls, bind, task: { id: bind.taskId, actorBinding: binding } };
}

export function fixture(root, overrides) {
  const scope = { tenant: "tenant", account: "account", environment: "preview", region: "US" };
  const intent = { ...scope, product: "work", caller: "owner", repo: "acme/widget", repositoryId: "widget",
    actor: "author", home: "home", deployment: "deploy", generation: 7, expiresAt: Date.now() + 60000,
    occurrence: "event", harness: "codex", allowance: { budgetUsd: 1, runtimeMs: 60000 },
    bindings: { reviewer: { actor: "other", principal: "reviewer", context: "independent" }, templateRevision: "v1" } };
  return funded(root, intent, scope, "op", overrides);
}
