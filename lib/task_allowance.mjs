import { executionError } from "./execution_io.mjs";

export function preparationCost(attempts) {
  const calls = attempts.filter(attempt => attempt.startedAt && !attempt.dispatchNotSent);
  if (!calls.length) return { status: "none", usd: 0, detail: "no planning call has been made" };
  const unknown = calls.filter(attempt => attempt.cost == null);
  if (!unknown.length) return { status: "reported", usd: calls.reduce((sum, attempt) => sum + attempt.cost, 0), detail: "sum of provider-reported or usage-derived costs" };
  if (unknown.every(attempt => Number.isFinite(attempt.reservedUsd))) return { status: "bounded",
    usd: calls.reduce((sum, attempt) => sum + Math.max(attempt.cost ?? 0, attempt.reservedUsd ?? 0), 0),
    detail: `${unknown.length} call(s) reported no cost; their reservations bound the total` };
  return { status: "unknown", usd: null, detail: `${unknown.length} call(s) reported no cost and carry no reservation` };
}

export function planExecutionAllowance(limits, task) {
  const { maxIterations, maxBudgetUsd } = limits;
  const { timeoutMinutes, route } = task;
  if (!Number.isFinite(maxIterations) || maxIterations < 1 || !Number.isFinite(maxBudgetUsd) || maxBudgetUsd < 0 ||
      !Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0 || !route?.configurationDigest) {
    throw executionError("PLAN_START_FENCE", "The approved plan task has no valid execution allowance. Inspect the saved approval before dispatch.");
  }
  return { maxIterations, maxBudgetUsd, timeoutMinutes, routeDigest: route.configurationDigest };
}

export function planRunConfig(config, allowance) {
  return allowance ? { ...config, max_budget_usd: allowance.maxBudgetUsd, run_timeout_minutes: allowance.timeoutMinutes } : config;
}

export function assertPlanRounds(entry, allowance) {
  if (allowance && entry.iteration >= allowance.maxIterations) {
    throw executionError("PLAN_ITERATIONS", "The task has reached its approved plan round limit.");
  }
}

function priorOperations(execution, excludeRunId) {
  if (!execution) return [];
  const ledger = execution.state?.();
  if (!ledger && execution.current()) throw executionError("EXECUTION_ALLOWANCE", "Scoped continuation requires the durable execution ledger; inspect the original runtime binding");
  return Object.values(ledger?.operations || {}).filter(op => op.runId !== excludeRunId);
}

// Author and repair have separate money but share the task clock. Monitoring
// the active operation must never require enough money to start another one.
function remainingRuntime(allowance, execution, operations) {
  if (!Number.isFinite(allowance.runtimeMs) || allowance.runtimeMs <= 0) throw executionError("EXECUTION_ALLOWANCE", "Saved task duration is exhausted or invalid; inspect its original authorization");
  let remaining = allowance.runtimeMs;
  for (const op of operations) {
    const job = execution.read(op.runId);
    if (!job || !Number.isFinite(job.endedAt) || !Number.isFinite(job.startedAt) || job.endedAt < job.startedAt) throw executionError("EXECUTION_ALLOWANCE", "Previous execution duration is unknown; reconcile it before authorizing another run");
    remaining -= job.endedAt - job.startedAt;
  }
  return Math.max(0, remaining) / 60000;
}

export function taskRunTimeout(task, execution, runId) {
  return remainingRuntime(task.deliveryAllowance, execution, priorOperations(execution, runId));
}

// Scoped consumers pin their authorized implementation allowance in task metadata.
// Legacy/operator entries keep their existing configured behavior.
export function taskExecutionConfig(config, task, execution = null, { excludeRunId = null } = {}) {
  const allowance = task?.deliveryAllowance;
  if (!allowance) return config;
  if (!Number.isFinite(allowance.budgetUsd) || allowance.budgetUsd <= 0) throw executionError("EXECUTION_ALLOWANCE", "Saved task allowance is exhausted or invalid; inspect its original authorization");
  const operations = priorOperations(execution, excludeRunId);
  let spent = 0;
  for (const op of operations) {
    const samePhase = !task.actorBinding || (op.actorPhase ?? "author") === (allowance.phase ?? "author");
    if (samePhase && (execution.capabilities?.transport !== "remote" || task.actorBinding)) {
      if (!Number.isFinite(op.costUsd) || task.actorBinding && op.costUsd < 0) throw executionError("EXECUTION_ALLOWANCE", "Previous local cost is unknown; reconcile it before authorizing another run");
      spent += task.actorBinding ? Math.ceil(Math.max(op.costUsd, op.reservedUsd ?? 0) * 1e6) / 1e6 : op.costUsd;
    }
  }
  const minutes = remainingRuntime(allowance, execution, operations);
  if (spent >= allowance.budgetUsd || !minutes) throw executionError("EXECUTION_ALLOWANCE", "Saved task allowance is exhausted; no further run was dispatched");
  return { ...config, max_budget_usd: Math.min(config.max_budget_usd, allowance.budgetUsd - spent), run_timeout_minutes: Math.min(config.run_timeout_minutes, minutes) };
}
export function taskProviderAllowance(allowance, task) {
  if (!task?.deliveryAllowance) return allowance;
  const cap = task.deliveryAllowance.budgetUsd;
  if (!Number.isFinite(cap) || cap <= 0 || !allowance || allowance.reservedUsd > cap) throw executionError("EXECUTION_ALLOWANCE", "Provider reservation exceeds the saved task allowance; configure a smaller bounded reservation");
  return { ...allowance, remainingUsd: Math.min(allowance.remainingUsd, cap) };
}
