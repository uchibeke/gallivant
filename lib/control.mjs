import { actorPhase } from "./actor_phase.mjs";
import { hostApi } from "./hosts.mjs";
// Local operator requests. UI and CLI enqueue; the daemon is the only consumer.
// One outstanding request per entry avoids competing resumes and needs no second runner.
import { commandFields } from "./operator_intent.mjs";
import { randomUUID } from "node:crypto";
import { needsAgentResume } from "./network_recovery.mjs";
import { resolveHandle, STATES } from "./state.mjs";
import { readDaemon, assertDaemonUsable } from "./daemon.mjs";
import { nowIso } from "./time.mjs";
import { NEEDS_LABEL, READY_LABEL } from "./host_contract.mjs";
import { adapterFor } from "./harness.mjs";
import { EXECUTION_VERSION, executionRunner, unsubmittedInitialDispatch, PROVIDER_STATES } from "./execution.mjs";
import { recoveryDispatchDeferred } from "./recovery_io.mjs";
import { coolingDown, serverRetryAt, transientServiceFailure } from "./recovery_cooldown.mjs";
import { requestRunCancellation } from "./run.mjs";
import { executionResultCheckpoint, acquirePublicationLock } from "./execution_result.mjs";
import { controlAvailability, controlPending } from "./control_contract.mjs";
export { controlAvailability, controlPending } from "./control_contract.mjs";

export const CONTROL_LABELS = { recheck: "Recheck PR", resume: "Resume agent", message: "Send message", cancel: "Cancel task" };
export const CONTROL_ACTIONS = Object.keys(CONTROL_LABELS);
export const MAX_NOTE = 4000; // resumePrompt's quote limit; never silently truncate a message.
export const validControlRequestId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const lastMessage = entry => [entry.control, ...(entry.control_history || []).slice().reverse()].find(c => c?.action === "message" && c.note) ?? null;
export const cancellationStatus = answer => answer.confirmed
  ? { reason: "cancelled", message: "Cancellation confirmed." }
  : answer.terminal
    ? { reason: "cancelled", message: "Further dispatch stopped; provider execution had already completed." }
    : { reason: "cancellation-requested", message: "Further dispatch stopped; provider cancellation is unconfirmed. Remote execution may continue." };

// Never expose subprocess output (which can contain credentials) in the tracker.
export function controlFailure(error) {
  const text = error.message || "";
  if (error.code === "AGENT_RESUME_REQUIRED") return "The agent stopped with an execution error. Use Resume agent after fixing connectivity or credentials. Recheck PR cannot resume the agent or clear this failure.";
  if (error.code === "EXECUTION_OWNERSHIP") return "The saved request no longer owns the current run. Inspect its execution identity before submitting a new request.";
  if (error.code === "EXECUTION_RESULT_BLOCKED") return "Result publication is blocked. Inspect result-application.json, result.json and any verification.json, then explicitly resume the same session for correction; PR recheck cannot retry publication.";
  if (/PR is no longer open|closed or merged/.test(text)) return "The PR is closed or merged. Start a follow-up PRD for further changes.";
  if (/resnapshot|carried files differ|brief.*(changed|missing)|snapshot/i.test(text)) return "The brief or carried sources changed. Review gallivant why, then restore them or explicitly use gallivant resume --resnapshot to accept the changes.";
  if (/already has a run|still needs settling/.test(text)) return "The previous run has not settled yet. Wait for it to stop, then retry. Your message is saved below.";
  if (/no session/.test(text)) return "No resumable session or proven unsubmitted launch is available. Inspect execution ownership and the run log before retrying. Your message is saved below.";
  if (/older than/.test(text)) return "The configured harness is too old. Run gallivant doctor --probe, update that binary, then retry.";
  if (error.code === "PACKAGE_AUTH") return "Private-package access failed before agent dispatch. Restore the repository package_auth setting, registry connectivity and package read access, then Resume agent.";
  if (error.code === "NO_CREDENTIAL") return error.reason === "configured-token-file-unavailable"
    ? "The configured github_token_file is unavailable. Restore that private token file, or set github_token_file to null and restart the daemon before retrying."
    : "GitHub authentication is unavailable. Authenticate with gh auth login, then retry.";
  if (error.code === "NO_IDENTITY") return "Git has no commit identity. Configure your Git name and email, then retry.";
  return "Could not apply the request. Inspect gallivant why and the daemon log. Your last message is saved below for editing and resending.";
}

export function requestControl(ctx, options) {
  commandFields(options, ["handle", "action", "note", "interrupt", "requestId", "resnapshot"]);
  const { handle, action, note = "", interrupt = false, requestId = null, resnapshot = false } = options;
  if (!CONTROL_ACTIONS.includes(action)) throw new Error("Unknown run action.");
  if (typeof note !== "string" || note.length > MAX_NOTE) throw new Error(`Messages must be at most ${MAX_NOTE} characters.`);
  if (action === "message" && !note.trim()) throw new Error("Write a message before sending it.");
  if (action !== "message" && note.trim()) throw new Error("Use Send message to deliver a message to the agent.");
  if (typeof resnapshot !== "boolean" || resnapshot && action !== "resume") throw new Error("Resnapshot requires resume.");
  if (typeof interrupt !== "boolean" || (interrupt && action !== "message")) throw new Error("Interrupt is available only when sending a message.");
  const id = resolveHandle(ctx.state.entries(), handle);
  if (requestId !== null && !validControlRequestId(requestId)) throw new Error("Invalid control request identity.");
  const saved = ctx.state.get(id);
  if (saved?.task?.actorBinding && action !== "cancel") {
    if (resnapshot) throw new Error("Delegated tasks cannot replace approved inputs");
    actorPhase(ctx, saved.task, "control", { action });
  }
  const previous = requestId && [saved?.control, ...(saved?.control_history || [])].find(c => c?.id === requestId);
  if (requestId && previous?.id === requestId) {
    if (previous.action !== action || previous.note !== note.trim() || previous.interrupt !== interrupt || Boolean(previous.resnapshot) !== resnapshot) throw new Error("Control identity belongs to different input.");
    return { entry: id, ...previous };
  }
  // UI and CLI must refuse before saving a request an old daemon cannot consume.
  assertDaemonUsable(ctx.coordinatorHealth ? ctx.coordinatorHealth() : readDaemon(ctx.home));
  const request = { id: requestId || randomUUID(), action, note: note.trim(), interrupt, ...(resnapshot ? { resnapshot } : {}), status: "queued", at: nowIso(ctx.clock) };
  const terminalCleanupRetry = saved?.state === STATES.done && action === "recheck";
  const runner = terminalCleanupRetry ? null : executionRunner(ctx, id);
  const exclusion = action === "cancel" ? acquirePublicationLock(ctx, id, { execution: runner }) : null;
  try { ctx.state.update(id, entry => {
    if (resnapshot && entry.plan) throw new Error("This admitted plan task uses its approved snapshots.");
    if (entry.state === STATES.done) {
      if (!terminalCleanupRetry) throw new Error("This task is already closed or merged.");
      if (controlPending(entry.control)) throw new Error("A request is already queued or being applied. Wait for its result.");
      if (!entry.pr || !entry.worktree || entry.workspace_cleanup?.status === "done")
        throw new Error("This task has no outstanding workspace cleanup to recheck.");
      if (entry.cleanup_reproof?.request_id) throw new Error("A workspace cleanup recheck is already scheduled.");
      const finished = nowIso(ctx.clock);
      return {
        cleanup_check_at: 0,
        cleanup_reproof: { request_id: request.id, at: finished },
        control: { ...request, status: "applied", finished_at: finished,
          message: "Scheduled terminal workspace cleanup for immediate re-proof. No agent or provider action was started." },
        control_history: [...(entry.control_history || []), ...(entry.control ? [entry.control] : [])].slice(-20),
      };
    }
    if (controlPending(entry.control)) throw new Error("A request is already queued or being applied. Wait for its result.");
    if (action === "recheck" && !entry.pr) throw new Error("This entry has no PR to recheck.");
    if (action === "recheck" && needsAgentResume(entry)) throw Object.assign(new Error(controlFailure({ code: "AGENT_RESUME_REQUIRED" })), { code: "AGENT_RESUME_REQUIRED" });
    const run = runner.current();
    const available = controlAvailability(entry, run, runner.capabilities, { resumable: Boolean(entry.session || unsubmittedInitialDispatch(entry, runner)) });
    if (["resume", "message"].includes(action) && entry.dispatch_stopped) throw new Error("Further dispatch is stopped; reconcile cancellation before authorizing another task.");
    if (action === "recheck" && executionResultCheckpoint(runner, run)?.phase === "blocked") throw Object.assign(new Error("Result publication needs an explicit corrective resume."), { code: "EXECUTION_RESULT_BLOCKED" });
    if (interrupt && runner.capabilities?.controls?.interrupt === false) throw new Error("This provider cannot safely interrupt; cancel stops further dispatch and requires remote confirmation.");
    if (interrupt && !available.interrupt) throw new Error("This task cannot currently be interrupted.");
    const active = run?.running && run.id === entry.last?.run;
    if (!["recheck", "cancel"].includes(action) && !entry.session && !active && !unsubmittedInitialDispatch(entry, runner)) throw new Error("This entry has no session to resume or proven unsubmitted launch. Inspect its execution ownership before retrying.");
    // A new fixed action must not erase a failed message. Keep a small local history.
    return { control: { ...request, ...(action === "resume" && run?.execution?.providerState === "status-unknown" ? { recoveryRun: run.id } : {}) }, ...(action === "cancel" ? { dispatch_stopped: "cancellation-requested" } : {}), control_history: [...(entry.control_history || []), ...(entry.control ? [entry.control] : [])].slice(-20) };
  }); } finally { exclusion?.release(); }
  const recorded = ctx.state.get(id)?.control || request;
  ctx.log.info(`${id}: operator ${action} ${recorded.status === "applied" ? "applied" : "queued"} (${request.id})`);
  return { entry: id, ...recorded };
}

/** Optional stop-and-resume steering, using the existing runner and session parser. */
export async function cancelControl(ctx, id) {
  const entry = ctx.state.get(id), request = entry?.control;
  if (request?.status !== "queued" || request.action !== "cancel") return false;
  const runner = executionRunner(ctx, id), run = runner.current();
  const owns = current => current.control?.id === request.id && current.control.status === "queued" && current.last?.run === entry.last?.run;
  let answer = { confirmed: false };
  try { answer = runner.cancel ? await runner.cancel() : run?.running ? requestRunCancellation(runner, run.id) : { confirmed: true }; }
  catch (error) {
    if (/already running|lock recovery/.test(error.message)) {
      ctx.state.update(id, current => owns(current) ? { control: { ...request, message: "Cancellation is queued behind provider reconciliation; further dispatch is stopped." } } : {});
      return true;
    }
    ctx.log.warn(`${id}: cancellation requested, confirmation unavailable (${error.code || "control failed"})`);
  }
  const status = cancellationStatus(answer);
  let observed;
  try { observed = runner.current(); }
  catch (error) { ctx.log.warn(`${id}: cancellation outcome retained (${error.code || "execution observation unavailable"})`); }
  ctx.state.update(id, current => owns(current) ? { state: STATES.needsHuman, reason: status.reason, network_retry: null,
    ...(observed?.execution?.version === EXECUTION_VERSION && observed.id === run?.id ? { execution: observed.execution } : {}),
    control: { ...request, status: "applied", stop_run: run?.id ?? null, message: status.message, finished_at: nowIso(ctx.clock) } } : {});
  return true;
}

function controlRetryAt(ctx, error) {
  const now = (ctx.clock ?? Date).now();
  const retryAt = serverRetryAt(error, now);
  if (coolingDown(error)) return retryAt > now ? retryAt : now + ctx.config.poll_seconds * 1000;
  return transientServiceFailure(error) && retryAt > now ? retryAt : null;
}

function deferControl(ctx, id, entry, { status, nextAt, message }) {
  ctx.state.update(id, current => {
    const saved = current.control;
    if (saved?.id !== entry.control.id || saved.status !== status || current.state === STATES.done ||
        current.dispatch_stopped || current.last?.run !== entry.last?.run) return {};
    const { started_at: _started, ...request } = saved;
    return { control: { ...request, status: "queued", next_at: Math.max(request.next_at ?? 0, nextAt), message } };
  });
  return true;
}

// An explicit resume of an ambiguous remote launch means observing the owned
// input, not sending a second turn. Persist that meaning before recovery so a
// crash after adoption cannot turn the same request into a continuation.
export async function recoverControl(ctx, id) {
  const entry = ctx.state.get(id), request = entry?.control;
  if (request?.status !== "queued" || request.action !== "resume" || entry.dispatch_stopped) return false;
  try {
    const runner = executionRunner(ctx, id), run = runner.current();
    const canRecover = runner.recover && runner.capabilities?.transport === "remote" && run && run.id === entry.last?.run;
    if (request.recoveryRun && (!canRecover || request.recoveryRun !== run.id)) throw Object.assign(new Error("Recovery control no longer owns its saved run"), { code: "EXECUTION_OWNERSHIP" });
    if (!canRecover || !request.recoveryRun && run.execution?.providerState !== "status-unknown") return false;
    let retained;
    ctx.state.update(id, current => {
      if (current.control?.id !== request.id || current.control.status !== "queued") return {};
      if (current.dispatch_stopped || current.last?.run !== run.id) throw Object.assign(new Error("Recovery control no longer owns its saved run"), { code: "EXECUTION_OWNERSHIP" });
      retained = { ...current.control, recoveryRun: run.id };
      return { control: retained };
    });
    if (!retained || retained.next_at > (ctx.clock ?? Date).now()) return true;
    const observed = await runner.recover({ authorized: true, operationId: `control-recovery:${request.id}` });
    const ex = observed?.execution;
    // Earlier input acceptance does not prove this observation recovered access.
    const recovered = ex?.acceptance === "accepted" && PROVIDER_STATES.includes(ex.providerState) && !["status-unknown", "cancellation-requested"].includes(ex.providerState);
    ctx.state.update(id, current => current.control?.id === request.id ? { control: { ...current.control, status: recovered ? "applied" : "failed", finished_at: nowIso(ctx.clock), message: recovered ? "Recovered observation of the existing provider input; no new input was sent." : "The bounded observation retry did not resolve the existing input. Inspect its saved evidence before retrying; no new input was sent." } } : {});
  } catch (error) {
    const nextAt = error.dispatchNotSent === true && controlRetryAt(ctx, error);
    if (nextAt) return deferControl(ctx, id, entry, { status: "queued", nextAt, message: "Waiting for the shared service retry." });
    ctx.state.update(id, current => current.control?.id === request.id ? { control: { ...current.control, status: "failed", finished_at: nowIso(ctx.clock), message: controlFailure(error) } } : {});
  }
  return true;
}

export function interruptControl(ctx, id) {
  const entry = ctx.state.get(id), request = entry?.control;
  if (request?.status !== "queued" || !request.interrupt) return;
  const runner = executionRunner(ctx, id), run = runner.current();
  if (!run?.running || run.id !== entry.last?.run) return;
  if (request.stop_run && request.stop_run !== run.id) return;
  if (run.leaderOnly && run.killed) return; // The persisted stop now owns retries.
  const session = entry.session || (runner.sessionFrom ? runner.sessionFrom(run.id) : adapterFor(entry.harness).sessionFrom(runner.lines(run.id)));
  if (!session) return; // Never stop a first turn before it gives us a resumable identity.
  ctx.state.update(id, { session, control: { ...request, stop_run: run.id, message: "Stopping the active run; your files will be preserved before the same session resumes." } });
  try { runner.kill(run.id); }
  catch (error) {
    ctx.log.warn(`${id}: interrupt failed: ${error.message}`);
    if (run.leaderOnly && runner.read?.(run.id)?.killed) {
      ctx.state.update(id, { control: { ...request, stop_run: run.id, message: "Shutdown remains unverified. The queued message will wait while the daemon reconciles the stopped run." } });
      return true;
    }
    ctx.state.update(id, { state: STATES.needsHuman, reason: "run-stop-unverified", control: {
      ...request, status: "failed", finished_at: nowIso(ctx.clock),
      message: "Could not safely stop the previous run. Inspect its process group using gallivant why and the daemon log before retrying. Your message is saved below; no replacement was started.",
    } });
    return true; // The daemon completes the central needs-human labels/notification transition.
  }
}

/** Run only after the previous harness process has settled. */
export async function applyControl(ctx, id) {
  const entry = ctx.state.get(id);
  const request = entry?.control;
  if (!controlPending(request)) return false;
  const finish = patch => ctx.state.update(id, current => current.control?.id === request.id
    ? { control: { ...current.control, ...patch, finished_at: nowIso(ctx.clock) } } : {});
  // A crash after spawning is indistinguishable from one just before it. Never auto-replay it.
  if (request.status === "applying") {
    finish({ status: "failed", message: "Request interrupted. Check the latest run before trying again." });
    return true;
  }
  if (entry.state !== STATES.done && request.next_at > (ctx.clock ?? Date).now()) return true;
  const runner = executionRunner(ctx, id);
  if (runner.current()?.running) return false;
  let claimed = false;
  try {
    if (entry.state === STATES.done) throw new Error("The task was closed or merged before this request ran.");
    let terminalPr = null;
    if (entry.pr) {
      const pr = await hostApi(ctx).prView(entry.repo, entry.pr);
      if (pr.state !== "OPEN") {
        if (request.action === "recheck" && ["MERGED", "CLOSED"].includes(pr.state)) terminalPr = pr;
        else throw new Error("The PR is no longer open.");
      }
    }
    // A provider probe cannot hold a terminal PR behind a queued message or
    // resume. Observe host state first, then mark applying only before mutation.
    if (["message", "resume"].includes(request.action)) {
      const health = ctx.providerHealth?.get(entry.harness, ctx.config.harness[entry.harness]?.account || "operator");
      if (health?.pending) {
        if (request.message !== "Waiting for the provider readiness check.") ctx.state.update(id, current => current.control?.id === request.id ? { control: { ...request, message: "Waiting for the provider readiness check." } } : {});
        return true;
      }
    }
    ctx.state.update(id, current => {
      if (current.control?.id !== request.id || current.control.status !== "queued" ||
          current.control.next_at > (ctx.clock ?? Date).now() || current.state === STATES.done ||
          (current.dispatch_stopped && !terminalPr) || current.last?.run !== entry.last?.run) return {};
      claimed = true;
      return { control: { ...request, status: "applying", started_at: nowIso(ctx.clock) } };
    });
    if (!claimed) return true;
    let run = null, initialLaunch = false;
    if (request.action === "recheck") {
      if (!terminalPr && needsAgentResume(entry)) throw Object.assign(new Error("The agent failure requires resume, not PR recheck."), { code: "AGENT_RESUME_REQUIRED" });
      if (!terminalPr && executionResultCheckpoint(runner)?.phase === "blocked") throw Object.assign(new Error("Result publication needs an explicit corrective resume."), { code: "EXECUTION_RESULT_BLOCKED" });
      const ownsRecheck = current => current?.control?.id === request.id && current.control.status === "applying" &&
        (!current.dispatch_stopped || Boolean(terminalPr)) && current.last?.run === entry.last?.run;
      if (terminalPr) {
        ctx.state.update(id, current => ownsRecheck(current) ? {
          review_next_at: 0,
          last: { ...entry.last, event: `operator requested terminal PR reconciliation (${terminalPr.state.toLowerCase()})` },
          updated_at: nowIso(ctx.clock),
        } : {});
      } else {
        actorPhase(ctx, entry.task, "removeLabel");
        await hostApi(ctx).removeLabel(entry.repo, entry.pr, READY_LABEL);
        if (!ownsRecheck(ctx.state.get(id))) return true;
        actorPhase(ctx, entry.task, "removeLabel");
        await hostApi(ctx).removeLabel(entry.repo, entry.pr, NEEDS_LABEL);
        ctx.state.update(id, current => ownsRecheck(current) ? {
          state: STATES.prOpen, reason: null, retry: null, labels_pending: false, public_fix: null, review_next_at: 0,
          last: { ...entry.last, event: "operator requested PR recheck" }, updated_at: nowIso(ctx.clock),
        } : {});
      }
      // Preserve budgets, dispatch markers and the brief. Only the normal tick judges readiness.
    } else {
      const { resume } = await import("./commands/resume.mjs");
      const result = await resume(ctx, { handle: id, note: request.note || null, resnapshot: request.resnapshot === true, controlId: request.id });
      run = result.reconciled ? null : result.run;
      initialLaunch = result.initialLaunch === true;
      // A cosmetic label failure after spawning must not invite another resume.
      if (entry.pr) actorPhase(ctx, entry.task, "removeLabel");
      if (entry.pr) await hostApi(ctx).removeLabel(entry.repo, entry.pr, NEEDS_LABEL).catch(e => ctx.log.warn(`${id}: could not remove stopped label: ${e.message}`));
    }
    finish({ status: "applied", run, message: terminalPr ? `The PR is ${terminalPr.state.toLowerCase()}; reconciling its terminal state without another agent run.` : initialLaunch ? "Started the initial run after repairing launch prerequisites." : request.action === "message"
      ? "Started the next run in the same session with your message."
      : run ? "Resumed the same agent session." : "Watching PR checks and review again." });
    return request.action !== "recheck"; // A recheck continues through normal judgement in this same tick.
  } catch (e) {
    const status = claimed ? "applying" : "queued";
    // Recheck only removes labels idempotently. A claimed author turn needs
    // explicit non-submission proof before it can go back in the queue.
    const nextAt = controlRetryAt(ctx, e);
    if (nextAt && (!claimed || request.action === "recheck" || e.dispatchNotSent === true))
      return deferControl(ctx, id, entry, { status, nextAt, message: "Waiting for the shared service retry." });
    const budgetDeferred = recoveryDispatchDeferred(e) || !claimed && e.code === "RECOVERY_IO_BUDGET";
    if (budgetDeferred || ["AUTHOR_STORAGE", "AUTHOR_CAPACITY"].includes(e.code) && ["message", "resume"].includes(request.action)) {
      const nextAt = (ctx.clock ?? Date).now() + ctx.config.poll_seconds * 1000;
      const message = budgetDeferred ? "Waiting for the next dispatch check." :
        e.code === "AUTHOR_CAPACITY" ? "Waiting for author capacity." : "Waiting for dispatch resource headroom.";
      return deferControl(ctx, id, entry, { status, nextAt, message });
    }
    // PROVIDER_UNAVAILABLE is raised only before launch. Preserve the exact
    // request when a due probe races with preparation; do not replay an
    // ambiguous dispatch or turn a failed/auth check into automatic retries.
    if (e.code === "PROVIDER_UNAVAILABLE" && e.retryableProviderPending === true) {
      ctx.state.update(id, current => current.control?.id === request.id ? { control: { ...request, status: "queued", message: "Waiting for the provider readiness check." } } : {});
      return true;
    }
    ctx.log.warn(`${id}: operator ${request.action} failed: ${e.message}`);
    // Subprocess errors can carry credentials. Details stay in the local daemon log.
    if (e.code === "PACKAGE_AUTH") ctx.state.update(id, current => current.last?.run === entry.last?.run
      ? { state: STATES.needsHuman, reason: "dependency-auth", labels_pending: true, last: { ...current.last, event: e.message } } : {});
    finish({ status: "failed", message: controlFailure(e) });
  }
  return true;
}
