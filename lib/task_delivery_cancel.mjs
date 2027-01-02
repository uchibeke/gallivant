import { settlePreparationStop } from "./task_prepare.mjs";
import { entryId } from "./state.mjs";
import { taskStore } from "./task_store.mjs";
import { cancelControl, cancellationStatus } from "./control.mjs";
import { executionRunner, executionLive } from "./execution.mjs";
import { deliveryError } from "./task_delivery_contract.mjs";
import { nowIso } from "./time.mjs";

// A cancellation-scoped host may replay only this exact retained control. It
// never runs a coordinator tick, advances another task, or collects/publishes a
// late result. Provider ownership, backoff and idempotency remain in execution.
export async function reconcileDeliveryCancellation(ctx, id, requestId) {
  let entry = ctx.state.get(id);
  const request = [entry?.control, ...(entry?.control_history || [])].find(control => control?.id === requestId);
  if (request?.action !== "cancel" || !entry.dispatch_stopped) {
    throw deliveryError("DELIVERY_CONTROL", "The retained cancellation no longer owns this task control; inspect before recovery");
  }
  if (entry.control?.id === requestId) await cancelControl(ctx, id);
  entry = ctx.state.get(id);
  if (entry.control?.id === requestId && entry.control.status === "queued") return true; // another execution owner
  if (entry.reason === "cancelled") return false;
  const runner = executionRunner(ctx, id);
  // Legacy local runners retain their existing verified-stop behavior. Remote
  // execution must have its durable stop before reconcile is allowed to run.
  if (!runner.state || !runner.reconcile) return true;
  if (!runner.state().stopped) await runner.cancel();
  if (!runner.state().stopped) throw deliveryError("DELIVERY_CONTROL", "Cancellation has not durably fenced provider dispatch");
  await runner.reconcile();
  const run = runner.current();
  const pending = Boolean(run && executionLive(run));
  if (!pending) {
    const status = cancellationStatus({ confirmed: !run || run.execution?.providerState === "cancelled", terminal: Boolean(run) });
    ctx.state.update(id, { state: "needs-human", reason: status.reason,
      ...(entry.control?.id === requestId ? { control: { ...entry.control, status: "applied", message: status.message, finished_at: nowIso(ctx.clock) } } : {}) });
  }
  return pending;
}

// The execution owner recovers unknown acceptance by its saved operation key.
// A missing run, a failed RPC or an unsupported stop never proves cessation.
export async function cancelActorRunner(runner, expected) {
  try {
    const current = runner.current();
    if (!current || expected && !expected(current)) return "pending";
    if (!executionLive(current) && current.running === false && current.exit != null) return "already-terminal";
    if (!runner.cancel) return "unsupported";
    const answer = await runner.cancel("actor-fenced");
    if (answer?.unsupported) return "unsupported";
    if (answer?.terminal) return "already-terminal";
    if (answer?.confirmed) return "confirmed";
    if (runner.state?.().stopped) await runner.reconcile?.();
    const after = runner.current();
    if (after?.id === current.id && !executionLive(after) && after.execution?.acceptance === "accepted") {
      if (after.execution.providerState === "cancelled") return "confirmed";
      if (after.exit != null) return "already-terminal";
    }
  } catch { /* Keep the same operation pending for narrow reconciliation. */ }
  return "pending";
}

// The intake writer holds this lock from reservation through the intent save.
// An empty task alone cannot exclude a durable dispatch or a local runner.
async function releaseUnsentPreparation(ctx, store, pin, key, claim) {
  if (claim.task?.actorBinding !== pin.binding || claim.task.id !== pin.taskId) return "pending";
  return store.locked(pin.taskId, () => {
    const task = store.read(pin.taskId);
    if (task.actorBinding !== pin.binding || task.attempts.length || ctx.state.startClaim(key)?.token !== claim.token)
      return "pending";
    const runner = executionRunner(ctx, key, task.harness), ledger = runner.state();
    if (ledger.current || Object.keys(ledger.operations).length || runner.current()) return "pending";
    ctx.state.releaseStart(key, claim.token);
    return ctx.state.startClaim(key) ? "pending" : "already-terminal";
  });
}

async function cancelPreparation(ctx, store, task, attempt, key) {
  const runner = executionRunner(ctx, key, task.harness);
  const runId = attempt.run ?? runner.current()?.id;
  const owns = run => runId && run.id === runId && (run.execution?.transport === "remote"
    ? run.execution.operationId === attempt.name && ["providerJobId", "turnId", "sessionId"].every(k =>
      !attempt.execution?.[k] || run.execution[k] === attempt.execution[k])
    : attempt.run || run.execution?.operationId === attempt.name);
  const status = await cancelActorRunner(runner, owns);
  if (status !== "confirmed" && status !== "already-terminal") return status;

  // Stop first so an active intake can observe cancellation while holding its
  // lock. Re-read both owners before saving or releasing the original claim.
  return store.locked(task.id, () => {
    const saved = store.read(task.id), last = saved.attempts.at(-1), current = runner.current();
    if (saved.actorBinding !== task.actorBinding || last?.name !== attempt.name || !current || !owns(current) ||
        (last.run && last.run !== current.id) || current.running !== false || current.exit == null || executionLive(current))
      return "pending";
    if (!last.settled) {
      settlePreparationStop(last, current, (ctx.clock ?? Date).now());
      store.save(saved);
    }
    return status;
  });
}

export async function cancelActorOwners(ctx, pin) {
  const id = entryId(pin.repo, pin.taskId);
  const result = { preparation: "pending", author: "pending", reviewer: "pending" };
  try {
    const store = taskStore(ctx.home), task = store.read(pin.taskId);
    if (task.actorBinding !== pin.binding) return result;
    const attempt = task.attempts.at(-1);
    const key = "intake/" + task.id, claim = ctx.state.startClaim(key);
    if (!task.dispatchIntent && !task.implementation) result.author = result.reviewer = "already-terminal";
    if (!attempt) {
      result.preparation = claim ? await releaseUnsentPreparation(ctx, store, pin, key, claim) : "already-terminal";
    } else {
      result.preparation = attempt.settled ? "already-terminal" : await cancelPreparation(ctx, store, task, attempt, key);
      if (claim?.task?.actorBinding === pin.binding && ["confirmed", "already-terminal"].includes(result.preparation))
        ctx.state.releaseStart(key, claim.token);
    }
  } catch { /* A crash may precede the task save. Still check registered owners. */ }
  const entry = ctx.state.get(id);
  if (entry?.task?.actorBinding === pin.binding) {
    if (entry.state !== "done") ctx.state.update(id, current => current.task?.actorBinding === pin.binding ?
      { dispatch_stopped: current.dispatch_stopped || "actor-fenced" } : {});
    await Promise.all([
      (async () => { result.author = await cancelActorRunner(executionRunner(ctx, id)); })(),
      (async () => { result.reviewer = ctx.reviewService?.cancel ?
        await ctx.reviewService.cancel(id, "actor-fenced") ?? "pending" : "unsupported"; })(),
    ].map(promise => promise.catch(() => {})));
  }
  return result;
}
