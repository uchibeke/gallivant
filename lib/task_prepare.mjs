import { actorPhase } from "./actor_phase.mjs";
// Uses the same adapter and durable runner as implementation. There is no model
// client here. A lost launch acknowledgement is reconciled, never blindly retried.
import { join } from "node:path";
import { buildPreparationRun, capabilitiesFor, isPreparationReceipt, adapterFor } from "./harness.mjs";
import { prepareLocalExecution } from "./execution_preparation.mjs";
import { taskRoot, taskError } from "./task_store.mjs";
import { draftPrompt, MAX_TURNS, MAX_PREPARATION_PROMPT_BYTES } from "./task_contract.mjs";
import { dispatchProvenUnsent, executionRunner, executionLive, maximumCost } from "./execution.mjs";
import { redact } from "./execution_io.mjs";
import { isModelRouteReceipt } from "./task_model_route.mjs";

export const PREPARATION_PENDING = Symbol("preparation-pending");
// Only known pre-submit deadline, availability or credential failures carry a recovery
// marker. A timeout after submit has uncertain ownership and must reconcile.
export const preparationPreflightRetryable = task => {
  const marker = task.preflightFailure;
  const marked = Boolean(marker && marker.code === task.errorCode && marker.attemptCount === task.attempts.length);
  const model = task.route === "model" && task.errorCode === "TASK_MODEL_ROUTE"
    && ((marked && marker.stage === "model-credential")
      // Older pre-call failures have no marker. Successful, consumed receipts
      // prove there is no provider outcome to replay or uncertain call to retry.
      || (!marker && task.attempts.every(a => a.ok && isModelRouteReceipt(a.receipt, task))));
  const implementation = marked && task.errorCode === "EXECUTION_UNAVAILABLE" && marker.stage === "implementation-availability";
  return ((marked && task.errorCode === "EXECUTION_DEADLINE") || model || implementation)
    && task.attempts.every(attempt => attempt.settled && attempt.consumed)
    && !task.dispatchIntent && !task.implementation;
};
export const preparationCancellationPending = task => {
  const attempt = task.attempts.at(-1);
  return !!attempt && ((attempt.cancellation && !["confirmed", "terminal"].includes(attempt.cancellation.status)) ||
    (attempt.execution?.transport === "remote" && attempt.execution.providerState === "cancellation-requested"));
};

// Only terminal owner facts are needed for cancellation. Never collect a draft.
export function settlePreparationStop(attempt, current, now) {
  const execution = current.execution;
  const cancellation = execution?.cancellation;
  attempt.run = current.id;
  attempt.cost = maximumCost(attempt.cost, attempt.execution?.costUsd, execution?.costUsd);
  attempt.execution = execution;
  attempt.cancellation ??= { reason: cancellation?.reason ?? "actor-fenced", requestedAt: cancellation?.requestedAt ?? now };
  attempt.cancellation.status = execution?.providerState === "cancelled" ? "confirmed" : "terminal";
  attempt.cancellation.confirmedAt = cancellation?.confirmedAt ?? now;
  attempt.endedAt = current.endedAt ?? now;
  attempt.elapsedMs = Math.max(0, attempt.endedAt - attempt.startedAt);
  attempt.recoveryAction = null;
  attempt.settled = true;
  attempt.ok = false;
  attempt.quarantined = true;
}

const hostedCompletion = execution => ["succeeded", "failed"].includes(execution.terminalState) ||
  (execution.collected && ["succeeded", "failed"].includes(execution.providerState));

// Called under the intake lock. A maintenance wake can observe only the
// original remote operation. Never collect a result or re-enter dispatch here.
export async function maintainActorPreparation(ctx, task, store, observeOnly = false) {
  const attempt = task.attempts.at(-1);
  if (!task.actorBinding || !attempt || task.implementation || task.dispatchIntent) return false;
  const key = "intake/" + task.id, claim = ctx.state.startClaim(key);
  if (attempt.settled) {
    if (!attempt.quarantined || !attempt.cancellation) return false;
    // A crash may separate the settlement save from the claim release.
    if (claim?.task?.actorBinding === task.actorBinding && claim.task.id === task.id &&
        attempt.execution?.operationId === attempt.name && ["confirmed", "terminal"].includes(attempt.cancellation.status) &&
        !executionLive({ execution: attempt.execution })) ctx.state.releaseStart(key, claim.token);
    return true;
  }
  const runner = executionRunner(ctx, key, task.harness);
  if (runner.capabilities?.transport !== "remote" && attempt.execution?.transport !== "remote") return false;
  const ownership = () => {
    const run = runner.current();
    if (!claim || claim.task?.actorBinding !== task.actorBinding || claim.task.id !== task.id ||
        ctx.state.startClaim(key)?.token !== claim.token || !run?.id || run.execution?.transport !== "remote" ||
        run.execution.operationId !== attempt.name || (attempt.run && run.id !== attempt.run) ||
        ["providerJobId", "turnId", "sessionId"].some(k => attempt.execution?.[k] && run.execution[k] !== attempt.execution[k]))
      throw taskError("TASK_PREPARATION_UNKNOWN", "Restore the original hosted preparation owner");
    return run;
  };
  const { fenced } = ctx.actorControls.maintenance(task, attempt.name);
  let current = ownership();
  const now = () => (ctx.clock ?? Date).now();
  const expired = () => !Number.isFinite(attempt.deadline) || now() >= attempt.deadline;
  const recoverable = () => !fenced && !attempt.cancellation && !runner.state().stopped &&
    !current.execution.quarantined && Number.isFinite(attempt.deadline);
  if (!observeOnly && recoverable() && (!expired() || hostedCompletion(current.execution))) return false;
  attempt.run ??= current.id;
  const stop = async reason => {
    attempt.cancellation ??= { reason, requestedAt: now(), status: "intent" };
    task.readiness = null;
    store.save(task);
    if (!runner.state().stopped) await runner.cancel(attempt.cancellation.reason);
    attempt.cancellation.status = "pending";
    return ownership();
  };
  if ((attempt.cancellation || expired() && !recoverable()) && !runner.state().stopped)
    current = await stop("preparation-timeout");
  else {
    // The owner can have finished before the deadline while this host was
    // down. Observe once at timeout, even if the next regular poll is later.
    if (!hostedCompletion(current.execution) || !recoverable()) {
      await runner.reconcile({ force: expired() && recoverable() });
      current = ownership();
    }
    // Collection may supply the authoritative completion time. Only a
    // freshly authorized prepareTurn may collect and apply that deadline.
    if (recoverable() && hostedCompletion(current.execution)) {
      if (!observeOnly) return false;
    } else if (!runner.state().stopped && (expired() || fenced && current.execution.terminalState))
      current = await stop(expired() ? "preparation-timeout" : "actor-fenced");
  }
  attempt.cost = maximumCost(attempt.cost, attempt.execution?.costUsd, current.execution.costUsd);
  attempt.execution = structuredClone(current.execution);
  if ((fenced || attempt.cancellation || runner.state().stopped) && current.running === false &&
      current.exit != null && !executionLive(current)) {
    settlePreparationStop(attempt, current, now());
    task.status = "blocked";
    task.errorCode = "ACTOR_FENCED";
    task.readiness = null;
  }
  store.save(task);
  if (attempt.settled) ctx.state.releaseStart(key, claim.token);
  return true;
}

const overDeadline = attempt => {
  const endedAt = attempt.endedAt ?? (Number.isFinite(attempt.elapsedMs) ? attempt.startedAt + attempt.elapsedMs : null);
  return Number.isFinite(endedAt) && endedAt > attempt.deadline;
};
const exhausted = (task, store, attempt) => {
  attempt.settled = true;
  attempt.ok = false;
  attempt.errorCode = "TASK_ALLOWANCE";
  attempt.error = "preparation runtime allowance exhausted";
  store.save(task);
  throw taskError(attempt.errorCode, attempt.error);
};
const failed = attempt => {
  const reason = attempt.error || "saved preparation failed";
  return taskError(attempt.errorCode || "TASK_PREPARATION_FAILED", attempt.errorCode ? reason : `preparation failed: ${reason}; inspect ${attempt.log || "the saved run log"}`);
};

const boundaryFailure = () => taskError("TASK_PREPARATION_BOUNDARY", "saved preparation used an unverified tool boundary; its output cannot authorize readiness or dispatch; use a hand-authored PRD with ready/start until an isolated preparation adapter is supported");
// Model-route attempts carry their own text-only receipt; they never borrow a
// harness boundary, and a harness attempt never qualifies through the route.
const safeAttempt = (task, attempt, capabilities, account) => attempt.route === "model"
  ? isModelRouteReceipt(attempt.receipt, task)
  : isPreparationReceipt(task.harness, attempt.receipt ?? attempt.boundary, capabilities, account)
  && (!attempt.receipt?.taskId || attempt.receipt.taskId === `intake/${task.id}`);
export function assertPreparationBoundary(task, ctx = {}) {
  const capabilities = ctx.capabilitiesFor?.(task.harness) || capabilitiesFor(task.harness);
  const account = ctx.config?.harness[task.harness]?.account || "operator";
  if (task.attempts.some(a => a.ok && !safeAttempt(task, a, capabilities, account))) throw boundaryFailure();
}

// The builder injection is for offline runner fixtures, just like the service's
// existing prepare injection. Configuration cannot override the native boundary.
export async function prepareTurn(ctx, task, store, failures, build = buildPreparationRun) {
  const runner = executionRunner(ctx, `intake/${task.id}`, task.harness);
  const capabilities = runner.capabilities || ctx.capabilitiesFor?.(task.harness) || capabilitiesFor(task.harness);
  const account = runner.account || ctx.config.harness[task.harness]?.account || "operator";
  const remote = capabilities.transport === "remote";
  const adapter = remote ? null : adapterFor(task.harness);
  let attempt = task.attempts.at(-1);
  const stopping = preparationCancellationPending(task);
  // A crash after recording output but before rendering its draft must replay
  // those bytes, not purchase another planning turn.
  if (attempt?.settled && !attempt.consumed && !stopping) {
    if (overDeadline(attempt)) exhausted(task, store, attempt);
    if (!attempt.ok) throw failed(attempt);
    assertPreparationBoundary(task, ctx);
    return attempt.message;
  }
  if ((!attempt || attempt.settled) && !stopping) {
    if (task.attempts.length >= MAX_TURNS) throw taskError("TASK_ALLOWANCE", `preparation stopped after ${MAX_TURNS} turns; inspect the unresolved requirements`);
    const usedMs = task.attempts.reduce((n, a) => n + (a.elapsedMs || 0), 0);
    const remainingMs = task.allowance.runtimeMs - usedMs;
    if (task.actorBinding && task.attempts.some(a => a.cost == null && !Number.isFinite(a.reservedUsd)))
      throw taskError("TASK_ALLOWANCE", "Previous preparation cost remains unknown");
    const knownCost = task.attempts.reduce((n, a) => {
      const usd = Math.max(a.cost ?? 0, a.reservedUsd ?? 0);
      return n + (task.actorBinding ? Math.ceil(usd * 1e6) / 1e6 : usd);
    }, 0);
    if (remainingMs <= 0 || knownCost >= task.allowance.budgetUsd) throw taskError("TASK_ALLOWANCE", "preparation allowance exhausted; inspect the saved evidence before granting further work");
    const cwd = join(taskRoot(ctx.home, task.id), "preparation", `turn-${task.attempts.length + 1}`);
    const config = { ...ctx.config, max_budget_usd: task.allowance.budgetUsd - knownCost };
    // Selected documents are already in the prompt. Global implementation read
    // grants do not belong to preparation, even when the operator configured them.
    // Older version-1 records did not save the invocation directory. Their
    // checkout is the durable fallback, never the directory of a later resume.
    task.callerCwd ??= task.checkout;
    const prompt = draftPrompt(task, failures);
    if (Buffer.byteLength(prompt) > MAX_PREPARATION_PROMPT_BYTES) throw taskError("TASK_INPUT", `serialized preparation prompt exceeds ${MAX_PREPARATION_PROMPT_BYTES} bytes; select fewer or smaller context files, or prepare a smaller task; saved requirements were retained`);
    const environment = remote ? capabilities.preparation?.environment : "isolated-checkout";
    const reservedUsd = remote ? Math.min(config.max_budget_usd, task.allowance.budgetUsd / MAX_TURNS) : null;
    const allowance = remote ? { remainingUsd: config.max_budget_usd, reservedUsd } : null;
    const input = { kind: "intake", environment, prompt, ...(remote ? { allowance } : { config, cwd, sourceEnv: ctx.env, callerCwd: task.callerCwd }) };
    const turn = task.attempts.length + 1;
    const guard = () => {
      ctx.preparationGuard?.();
      actorPhase(ctx, task, "preparation", { route: task.harness, turn });
    };
    guard();
    let prepared;
    delete task.preflightFailure;
    try {
      prepared = runner.prepare ? await runner.prepare(input, { build }) : await prepareLocalExecution(task.harness, capabilities, account, input, build);
    } catch (error) {
      if (remote && error.code === "EXECUTION_DEADLINE") {
        // block() records the transport failure separately. Keep the invalid
        // draft's feedback for this already-counted repair across every retry.
        task.preflightFailure = { code: error.code, attemptCount: task.attempts.length, validationFailures: [...failures] };
        store.save(task);
      }
      throw error;
    }
    guard();
    if (!isPreparationReceipt(task.harness, prepared.receipt, capabilities, account)) throw boundaryFailure();
    attempt = { name: `prepare-${task.attempts.length + 1}`, boundary: prepared.receipt.boundary, receipt: prepared.receipt, reservedUsd, startedAt: Date.now(), deadline: Date.now() + remainingMs, cwd, run: null, settled: false, cost: null, usage: null };
    task.attempts.push(attempt);
    task.status = "preparing";
    store.save(task); // Intent precedes spawn; unknown acceptance never authorizes a second call.
    const dispatch = { kind: "intake", preparation: prepared.receipt, operationId: attempt.name, name: attempt.name, environment };
    try {
      const job = runner.submit ? await runner.submit({ ...dispatch, ...(remote ? { prompt, prepared, allowance } : { spec: prepared.spec }) }, guard)
        : await runner.start(attempt.name, prepared.spec.cmd, prepared.spec.args, { ...prepared.spec.options, execution: dispatch }, guard);
      attempt.run = job.id;
    } catch (error) {
      if (dispatchProvenUnsent(error, runner, attempt.name)) {
        // Keep the failed intent for replay. The boundary proved no work
        // started, so the matching preparation claim can now be released.
        Object.assign(attempt, { settled: true, ok: false, dispatchNotSent: true,
          endedAt: Date.now(), elapsedMs: 0, cost: 0, reservedUsd: 0,
          errorCode: error.code || "TASK_PREPARATION_FAILED", error: "Preparation dispatch was refused before launch" });
        store.save(task);
        throw error;
      }
      const owned = runner.current();
      if (!remote || owned?.name !== attempt.name || owned.execution?.acceptance !== "unknown") throw error;
      attempt.run = owned.id; // Lost acknowledgement remains unresolved, never retried.
    }
    store.save(task);
  }
  let current = runner.current();
  if (remote) {
    await runner.reconcile(); // One bounded, persisted-cadence mutation; inspect/list never poll.
    current = runner.current();
  }
  if (!attempt.run) {
    if (!current || current.name !== attempt.name) throw taskError("TASK_PREPARATION_UNKNOWN", "preparation launch acceptance is unknown; inspect the intake run directory before retrying; no new model call was made");
    attempt.run = current.id;
    store.save(task);
  }
  if (!current || current.id !== attempt.run) throw taskError("TASK_PREPARATION_UNKNOWN", "recorded preparation run is missing or has changed; inspect its artifacts; no new model call was made");
  const unsafe = !safeAttempt(task, attempt, capabilities, account);
  if (remote) {
    attempt.execution = current.execution;
    const completed = hostedCompletion(current.execution);
    if (stopping || unsafe || (!completed && Date.now() >= attempt.deadline)) {
      attempt.cancellation ??= { reason: current.execution.cancellation?.reason || (unsafe ? "unsafe-preparation" : "preparation-timeout"), requestedAt: Date.now(), status: "intent" };
      attempt.settled = false; task.status = "preparing"; task.readiness = null;
      store.save(task);
      // Once fenced, only the boundary's persisted cadence retries cancellation.
      // An intent whose fence was not saved may retry the same owned control.
      if (!runner.state().stopped) {
        try { await runner.cancel(attempt.cancellation.reason); }
        catch (error) { attempt.recoveryAction = runner.sanitize ? runner.sanitize(error.message, attempt.run) : redact(error.message); }
      }
      current = runner.current();
      if (!current || current.id !== attempt.run) throw taskError("TASK_PREPARATION_UNKNOWN", "cancellation ownership changed; restore the recorded intake run before reconciliation");
      attempt.execution = current.execution;
      attempt.cancellation.status = "pending";
      if (current.running) {
        attempt.recoveryAction = current.execution.recoveryAction || "resume owned preparation cancellation; no new turn is authorized";
        task.failures = [attempt.recoveryAction]; store.save(task); return PREPARATION_PENDING;
      }
      settlePreparationStop(attempt, current, Date.now());
      if (attempt.cancellation.reason === "unsafe-preparation") { store.save(task); throw boundaryFailure(); }
      exhausted(task, store, attempt);
    }
    if (current.execution.providerState === "retrieving-results" || completed) {
      try { await runner.collect(); } catch (error) {
        if (error.code !== "EXECUTION_RESULT" && error.code !== "EXECUTION_DEADLINE") throw error;
        attempt.recoveryAction = error.message;
        attempt.execution = runner.current().execution; store.save(task); return PREPARATION_PENDING;
      }
      current = runner.current();
    }
    attempt.execution = current.execution;
    store.save(task);
    if (current.running) return PREPARATION_PENDING; // Authoritative completion/results are still pending.
    if (current.execution.quarantined || current.execution.providerState === "cancelled") {
      settlePreparationStop(attempt, current, Date.now());
      store.save(task);
      throw taskError("TASK_PREPARATION_FAILED", "preparation cancelled; late output cannot authorize readiness");
    }
  }
  if (unsafe && current.running) {
    runner.kill(attempt.run);
    await runner.waitForKill?.(attempt.run);
    current = runner.current();
    if (!current || current.id !== attempt.run || current.running) throw taskError("TASK_PREPARATION_UNKNOWN", "unsafe preparation could not be stopped; inspect the owned run before any further work");
  }
  while (current.running) {
    if (Date.now() >= attempt.deadline) {
      runner.kill(attempt.run);
      await runner.waitForKill?.(attempt.run);
      attempt.endedAt = Date.now();
      attempt.elapsedMs = Math.max(0, attempt.endedAt - attempt.startedAt);
      exhausted(task, store, attempt);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    current = runner.current();
    if (!current || current.id !== attempt.run) throw taskError("TASK_PREPARATION_UNKNOWN", "preparation run ownership changed; inspect saved run artifacts");
  }
  const lines = remote ? [] : runner.lines(attempt.run);
  let outcome = remote ? runner.outcome(attempt.run) : adapter.outcome(lines);
  const job = remote ? current : runner.settle(attempt.run, () => outcome.ok ? 0 : 1);
  if (!job || job.id !== attempt.run || job.running) throw taskError("TASK_PREPARATION_UNKNOWN", "preparation completion ownership changed; inspect its saved run; no output was accepted");
  outcome = runner.outcome?.(attempt.run) || outcome; // Reuse the boundary's redacted result.
  attempt.settled = true;
  // A detached child may finish while the coordinator is gone. Use the recorded
  // completion time; if unavailable, settlement time is a conservative bound.
  attempt.endedAt = Number.isFinite(job.endedAt) ? job.endedAt : Date.now();
  attempt.completionInferred = job.completionInferred === true || job.inferred === true || !Number.isFinite(job.endedAt);
  attempt.elapsedMs = Math.max(0, attempt.endedAt - attempt.startedAt);
  attempt.session = remote ? current.execution.sessionId : runner.sessionFrom ? runner.sessionFrom(attempt.run) : adapter.sessionFrom(lines);
  attempt.cost = outcome.cost;
  const usage = remote ? runner.result(attempt.run)?.usage ?? null : lines.flatMap(line => { try { const event = JSON.parse(line); return event.usage ? [event.usage] : []; } catch { return []; } });
  attempt.usage = runner.sanitize ? runner.sanitize(usage, attempt.run) : redact(usage);
  attempt.log = join(runner.dirOf(attempt.run), "job.log");
  if (task.actorBinding) {
    try { actorPhase(ctx, task, "preparation", { route: task.harness, operationId: attempt.name }); }
    catch (error) {
      attempt.ok = false;
      attempt.quarantined = true;
      store.save(task);
      throw error;
    }
  }
  attempt.message = outcome.lastMessage;
  attempt.ok = job.exit === 0 && outcome.ok && !outcome.denials?.length;
  // Adapter denials are already display strings, including any recorded
  // guardrail reason. Persist them before blocking so settled replay says the
  // same thing as the original failure, even when the process exited zero.
  attempt.error = [outcome.error, ...(outcome.denials || [])].filter(Boolean).join("; ") || (attempt.ok ? null : `exit ${job.exit}`);
  // Preserve usage/log evidence even when a completed/recovered run ran late.
  // Such output cannot authorize readiness, implementation or another repair.
  if (overDeadline(attempt)) exhausted(task, store, attempt);
  if (unsafe && !outcome.denials?.length) {
    attempt.ok = false;
    attempt.errorCode = "TASK_PREPARATION_BOUNDARY";
    attempt.error = [attempt.error, boundaryFailure().message].filter(Boolean).join("; ");
  }
  store.save(task);
  if (!attempt.ok) throw failed(attempt);
  return outcome.lastMessage;
}
