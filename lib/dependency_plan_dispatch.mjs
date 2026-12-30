import { start } from "./commands/start.mjs";
import { executionRunner } from "./execution.mjs";
import { authorSettled } from "./execution_contract.mjs";
import { qualifiedIntegration, verifyIntegration } from "./dependency_integration.mjs";
import { dependencyIndex, dispatchablePlan, futureDisposition, planNodeRuntime, planPrerequisites } from "./dependency_plan_runtime.mjs";
import { coolingDown, providerScope, serverRetryAt, transientServiceFailure } from "./recovery_cooldown.mjs";
import { runAuthorPreparation, runRecoveryWork } from "./recovery_io.mjs";
import { dispatchCapacity } from "./dispatch_capacity.mjs";
import { planOperator } from "./operator_intent.mjs";
import { pidExists } from "./daemon.mjs";

// A dead admission owner and an absent execution intent prove that the launch
// never crossed the paid boundary. Retain a partial clone and any unknown
// provider intent with their original IDs. A live or reused PID fails closed.
export function reconcileUnsentStarts(ctx) {
  const { state } = ctx;
  for (const [id, slot] of state.savedAuthorReservations?.() ?? []) {
    if (!slot.pid || slot.pid === process.pid || pidExists(slot.pid)) continue;
    const claim = state.startClaim(id), entry = state.get(id);
    // An intake claim can already own a remote planning call. Only the
    // preparation owner can release it after settlement or confirmed stop.
    if (claim?.task?.actorBinding && id === "intake/" + claim.task.id) continue;
    if (!slot.preparing) {
      if (!entry || !ctx.executionFor || !entry.initial_dispatch && (entry.last?.run ?? null) !== slot.previousRun) continue;
      try {
        const ledger = executionRunner(ctx, id, entry.harness).state();
        if (Object.hasOwn(ledger.operations, slot.operation)) continue;
      } catch { continue; }
    }
    if (claim?.token === slot.token && !claim.clone) state.releaseStart(id, slot.token);
    else if (claim?.token === slot.token || entry?.initial_dispatch?.operationId === slot.operation) state.finishUnsentStart(id, slot.token);
    else if (entry && !entry.initial_dispatch) state.releaseAuthorTurn(id, slot.token);
  }
}

export async function tickDependencyPlans(ctx, cycle, waitForEntry = () => null) {
  const { state, config } = ctx;
  const plans = state.graphPlans?.() ?? [];
  if (!plans.length) return [];
  const time = cycle.started, cadence = (config.poll_seconds ?? 120) * 1000;
  const limits = dispatchCapacity(config);
  let mayStart = Boolean(limits.graph_authors && limits.graph_per_repository && ctx.planAuthority);
  if (mayStart) {
    try {
      if (ctx.localPlans?.enabled) await ctx.localPlans.refresh();
      planOperator(state.file, ctx.planAuthority, { dispatch: true });
    } catch (error) { ctx.log.warn(`Graph dispatch gated: ${error.message}`); mayStart = false; }
  }
  const tasks = new Map(), starts = [], observations = [], providerDeadlines = new Map();
  for (const plan of plans) {
    const index = dependencyIndex(plan), bindings = new Map(plan.approval.bindings.tasks);
    for (const node of plan.approval.graph.nodes) {
      if (node.type !== "task") continue;
      const runtime = planNodeRuntime(plan, node.id);
      if (["integrated", "cancelled"].includes(runtime.status)) continue;
      const key = `${plan.id}/${node.id}`, binding = bindings.get(node.id);
      const holds = state.graphHolds(plan, node);
      tasks.set(key, { plan, node, runtime, binding, holds });
      if (runtime.token && !runtime.retry) {
        if (!state.startClaim(node.taskId)?.unsent) observations.push([key, runtime.nextAt ?? 0, plan.id]);
      } else if (mayStart && dispatchablePlan(plan) && runtime.status !== "blocked" && !futureDisposition(plan, node.id) &&
          planPrerequisites(plan, node.id, index) && !holds.some(hold => hold.active)) {
        const route = binding.route;
        const scope = providerScope(route.harness, route.account);
        if (!providerDeadlines.has(scope)) {
          try { providerDeadlines.set(scope, ctx.cooldowns?.deferred(scope)?.retryAt ?? 0); }
          catch { providerDeadlines.set(scope, Infinity); }
        }
        starts.push([key, Math.max(runtime.nextAt ?? 0, providerDeadlines.get(scope)), plan.id]);
      }
    }
  }
  const observing = cycle.batch("graphObserve", observations, { byPlan: true });
  const starting = cycle.batch("graphStart", starts, { byPlan: true });
  const work = (batch, fn) => batch.ids.map(async key => {
    const item = tasks.get(key), { plan, node, runtime } = item;
    const save = (patch, proof) => {
      if (state.updateGraphNode(plan.id, node.id, runtime.generation, { ...patch, observedAt: time }, proof)) batch.progress();
    };
    batch.start(key);
    try {
      const run = batch === starting ? runAuthorPreparation : runRecoveryWork;
      await run(() => fn(item, save));
      return { plan: plan.approval.graph.name, node: node.id, ok: true };
    } catch (error) {
      const current = state.graphPlan(plan.id);
      if (!current) return null;
      const latest = planNodeRuntime(current, node.id);
      if (batch === starting && (!latest.token || latest.retry?.token === runtime.retry?.token && latest.retry) &&
          current.approval.approvalDigest === plan.approval.approvalDigest &&
          error.code !== "PLAN_START_FENCE") {
        if (error.code === "AUTHOR_CAPACITY") {
          // Save the observed wait once, without adding backoff or churning the
          // registry every time all author slots are already reserved.
          if (latest.wait !== "capacity") state.updateGraphNode(plan.id, node.id, latest.generation, { wait: "capacity", observedAt: time });
          return { plan: plan.approval.graph.name, node: node.id, ok: false, error: error.code };
        }
        const retryAt = serverRetryAt(error, time);
        const retry = coolingDown(error) || transientServiceFailure(error) ||
          ["AUTHOR_STORAGE", "RECOVERY_IO_BUDGET", "PLAN_PREREQUISITE", "PLAN_AUTHORITY", "PLAN_QUALIFICATION"].includes(error.code);
        const reason = error.code === "PLAN_PREREQUISITE" || error.code === "CHAIN_INPUT_CHANGED" || coolingDown(error)
          ? error.message : "See coordinator diagnostics for the dispatch prerequisite.";
        state.updateGraphNode(plan.id, node.id, latest.generation, { status: retry ? "queued" : "blocked",
          reason, wait: error.code === "AUTHOR_STORAGE" ? "resources" : null,
          nextAt: retry ? Math.max(time + cadence, retryAt) : null, observedAt: time });
      } else if (batch === observing) {
        save({ reason: error.message, nextAt: Math.max(time + cadence, serverRetryAt(error, time)) });
      }
      if (error.code !== "AUTHOR_CAPACITY") ctx.log.warn(`${plan.approval.graph.name}/${node.id}: ${error.message}`);
      return { plan: plan.approval.graph.name, node: node.id, ok: false, error: error.code || "dispatch-deferred" };
    }
  });
  const observe = async ({ plan, node, runtime, binding }, save) => {
    const id = node.taskId;
    await waitForEntry(id);
    const entry = state.get(id);
    const nextAt = time + cadence;
    if (!entry) { save({ status: "observing", nextAt, reason: "Waiting for the reserved start owner." }); return; }
    if (entry.start_token !== runtime.token || entry.plan?.instanceId !== plan.id || entry.plan.node !== node.id) {
      save({ status: "blocked", reason: "The registered task identity changed." }); return;
    }
    if (entry.dispatch_stopped || ["cancelled", "cancellation-requested"].includes(entry.reason) || entry.completionEvidence?.terminal?.state === "CLOSED") {
      save({ status: "blocked", reason: "The prerequisite task stopped without qualified integration.", nextAt }); return;
    }
    if (entry.initial_dispatch) { save({ status: "observing", nextAt, reason: "Waiting for the original launch to settle." }); return; }
    if (entry.state === "needs-human") { save({ status: "blocked", reason: entry.reason || "The task needs attention.", nextAt }); return; }
    if (entry.state !== "done") { save({ status: "started", reason: null, nextAt }); return; }
    const owner = { instanceId: plan.id, node: node.id, token: runtime.token, contract: new Map(plan.approval.nodeContracts).get(node.id) };
    const repo = new Map(plan.approval.bindings.repositories).get(binding.repositoryBinding);
    const receipt = qualifiedIntegration(entry, repo, owner);
    if (!receipt) { save({ status: "unverified", reason: "Waiting for qualified delivery and settled merge closeout.", nextAt }); return; }
    const runner = executionRunner(ctx, id);
    if (!authorSettled(entry, runner.current(), runner)) { save({ nextAt }); return; }
    await verifyIntegration(ctx, receipt);
    save({ status: "integrated", receipt, reason: null, nextAt: null }, { id, binding: repo, receipt });
  };
  const launch = ({ plan, node, runtime, holds }) => start(ctx, { graph: { instanceId: plan.id, node: node.id, holds,
    approval: plan.approval.approvalDigest, generation: runtime.generation, ...(runtime.retry ? { retry: runtime.retry.token } : {}) } });
  return (await Promise.all([...work(observing, observe), ...work(starting, launch)])).filter(Boolean);
}
