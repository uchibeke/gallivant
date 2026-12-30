import { authorRouteDigest } from "../recovery_preflight.mjs";
import { commandFields, operatorIntent, requireOperatorIntent } from "../operator_intent.mjs";
import { hosts, hostApi } from "../hosts.mjs";
import { assertRepositoryAccess, observedIdentityProblem } from "../host_contract.mjs";
// Resume a stopped session after validating its contract and preserving any unsettled run.
import { networkRecoveryDeadline } from "../network_recovery.mjs";
import { learningDelivered, learningDeliveryPatch } from "../learning_input.mjs";
import { resolveHandle, handleFor, STATES } from "../state.mjs";
import { readRepositoryText, writeRepositoryText, repositoryPath } from "../repository_files.mjs";
import { makeTick } from "../tick.mjs";
import { adapterFor, capabilitiesFor } from "../harness.mjs";
import { resumePrompt, startPrompt } from "../prompt.mjs";
import { sourceManifestDigest } from "../start_contract.mjs";
import { verifyCommands, parsePrd, prdDivergence, sourceDivergence, sourceDiff, sourcePathsOf, divergenceReason, renderDivergence, resolvePrdSnapshot, retakePrdSnapshot } from "../prd.mjs";
import { criteriaFromPrd, receiptInstructions } from "../deliverable.mjs";
import { nowIso, floorSecond } from "../time.mjs";
import { requireHarness } from "../probe.mjs";
import { executionRunner, unsubmittedInitialDispatch } from "../execution.mjs";
import { assertAgentsCheckout } from "../openai_agents_sources.mjs";
import { controlAllowsRepair } from "../control_contract.mjs";
import { MAX_NOTE } from "../control.mjs";
import { assertRepairPrerequisites } from "../base_repair.mjs";
import { privateOverlayPaths } from "../workspace_recovery.mjs";
import { actorPhase } from "../actor_phase.mjs";
import { assertPlanRounds } from "../task_allowance.mjs";

/** States worth resuming. A `done` entry is merged or closed, and a `running` one already has a live run. */
const RESUMABLE = new Set([STATES.needsHuman, STATES.prOpen, STATES.ready]);

export function resumeNetworkRecovery(ctx, options) {
  commandFields(options, ["handle", "note"]);
  return continueTask(ctx, { ...options, automaticNetworkRecovery: true }, null);
}

export async function resume(ctx, options) {
  if (options.automaticNetworkRecovery === true) {
    commandFields(options, ["handle", "automaticNetworkRecovery", "note"]);
    return resumeNetworkRecovery(ctx, { handle: options.handle, note: options.note });
  }
  commandFields(options, ["handle", "note", "resnapshot", "freshSession", "controlId"]);
  const id = resolveHandle(ctx.state.entries(), options.handle);
  const actions = ["resume", ...(options.resnapshot ? ["resnapshot"] : []), ...(options.freshSession ? ["fresh-session"] : [])];
  return continueTask(ctx, options, operatorIntent(ctx.state, id, actions));
}

async function continueTask(ctx, { handle, note = null, resnapshot = false, freshSession = false, automaticNetworkRecovery = false, controlId = null, afterRepair = false }, intent) {
  if (note !== null && (typeof note !== "string" || note.length > MAX_NOTE)) throw new Error(`Messages must be at most ${MAX_NOTE} characters.`);
  const { state, git, log, readPrd } = ctx;
  const id = resolveHandle(state.entries(), handle);
  let entry = state.get(id);
  if (entry.task?.actorBinding) {
    if (resnapshot || freshSession) throw new Error("Delegated tasks require the original inputs and route");
    // A recorded repair may only need proof of an existing push. Its paid
    // retry checks the repair ticket once the original operation is known.
    const repairing = entry.base_repair && entry.base_repair.status !== "verified";
    actorPhase(ctx, entry.task, repairing ? "advance" : "author", { route: entry.harness, name: "resume" });
  }
  if (entry.plan && resnapshot) throw new Error("This admitted plan task uses its approved snapshots. Restore the original inputs before continuing.");
  if (!controlAllowsRepair(entry.control, controlId)) throw Object.assign(new Error("Another operator request owns this task; wait for its result before resuming."), { code: "EXECUTION_OWNERSHIP" });
  assertRepositoryAccess(capabilitiesFor(entry.harness), (ctx.hosts ?? hosts).select(entry).repository);
  if (entry.dispatch_stopped) throw new Error(`dispatch stopped: ${entry.dispatch_stopped}; cancellation and late results must be reconciled before any new task`);

  if (!automaticNetworkRecovery) requireOperatorIntent(intent, state, id, "resume");
  if (!RESUMABLE.has(entry.state)) throw new Error(`${handleFor(id, entry)} is ${entry.state}; resume takes a stopped or watched entry`);
  const runner = executionRunner(ctx, id);
  const stopped = runner.current();
  if (!automaticNetworkRecovery && stopped?.leaderOnly && stopped.killed && stopped.id === entry.last?.run) {
    await runner.reconcile?.();
    const observed = runner.current();
    if (observed?.id === stopped.id && observed.running) {
      throw new Error(`Run ${stopped.id} still needs settling. Inspect its shutdown evidence with gallivant why ${id}.`);
    }
    if (entry.last.exit == null) {
      await makeTick({ ...ctx, ownLogin: ctx.ownLogin ?? "resume" }).tickEntry(id, entry, { settleOnly: true });
      entry = state.get(id);
    }
  }
  if (entry.base_repair && entry.base_repair.status !== "verified") {
    if (resnapshot || freshSession || automaticNetworkRecovery) throw new Error("A recorded base repair must be reconciled under its original inputs and session before changing snapshots or dispatching recovery. Preserve the checkout and inspect its operation.");
    const repaired = await makeTick({ ...ctx, ownLogin: ctx.ownLogin ?? "resume" }).resumeBaseRepair(id, entry, { intent, controlId, note });
    // Reconciliation alone sends no model input. A real operator message must
    // then use the normal continuation gates once; it is never an auto-retry.
    if (note && repaired.reconciled) return continueTask(ctx, { handle, note, controlId, afterRepair: true }, intent);
    return repaired;
  }
  if (entry.plan) assertPlanRounds(entry, state.graphAuthorAllowance(id));
  const initialDispatch = !entry.session ? unsubmittedInitialDispatch(entry, runner) : null;
  if (!entry.session && !initialDispatch) throw new Error(`${handleFor(id, entry)} has no session to resume and no proven unsubmitted initial launch. Inspect its start/execution ownership before retrying; remove the entry only if the work is no longer wanted.`);
  if (initialDispatch && !readPrd(id)) throw new Error("unsubmitted initial launch requires its saved approved brief; restore it before resume");

  const divergence = prdDivergence({ id, entry, readPrd });
  const divReason = divergenceReason(divergence);
  let briefChanged = [...(entry.brief_changes ?? [])];
  if (divReason) {
    if (divergence.verdict !== "changed" || !resnapshot) {
      throw new Error([
        `${handleFor(id, entry)}: ${divergence.why}`,
        renderDivergence(divergence),
        divergence.verdict === "changed"
          ? `Nothing was resumed. The session holds the brief this run started against, so resuming would put it back to work on one contract while the gate judges another.\nDecide: rerun with --resnapshot to make the edited brief the brief (the session is told what changed), or put the brief back the way it was.`
          : divergence.verdict === "illegal"
            ? `Nothing was resumed. ${divergence.path} would be refused by \`gallivant start\` as it stands, so it cannot become the brief the gate judges. Fix it and \`gallivant ready\` it again.`
            : `Nothing was resumed. Restore the file, or \`gallivant remove ${handleFor(id, entry)}\` if the work is no longer wanted.`,
      ].filter(Boolean).join("\n"));
    }
  }

  if (resnapshot && divergence.repo && divergence.repo.harness !== entry.harness) {
    throw new Error(`${handleFor(id, entry)}: cannot change harness from ${entry.harness} to ${divergence.repo.harness} with --resnapshot; the recorded session belongs to ${entry.harness}. Restore the harness or start a new entry.`);
  }
  const sources = sourceDivergence({ id, entry, readSource: ctx.readSource });
  const sourceChanges = sourceDiff(sources);
  if (sourceChanges.length && !resnapshot) {
    throw new Error(`${handleFor(id, entry)}: carried files differ from the snapshot:\n${sourceChanges.join("\n")}\nNothing was resumed. Restore the files or use --resnapshot to accept the edited sources; remove deleted files from the brief's sources list first.`);
  }
  if (resnapshot && sourceChanges.length && !divergence.repo) throw new Error("cannot resnapshot carried files without the operator's brief; restore the brief first");
  const acceptedSources = resnapshot && divergence.repo ? sourcePathsOf(divergence.repo) : null;
  const sourceTexts = new Map();
  for (const rel of acceptedSources ?? []) {
    const text = readRepositoryText(entry.checkout, rel);
    if (text.includes("\u0000")) throw new Error(`${rel} is not text`);
    sourceTexts.set(rel, text);
  }

  if (freshSession && (!entry.session || !entry.learning?.rules?.length && !entry.learning_revocation?.freshSessionRequired)) throw new Error("fresh-session requires recorded learned context or its revocation; no task state was reset");
  if (freshSession && !readPrd(id)) throw new Error("fresh-session requires the saved approved brief for continuity");
  const current = runner.current();
  if (current?.running) throw new Error(`${handleFor(id, entry)} already has a run in flight (${current.id}); wait for it or stop it first`);
  if (entry.last?.run && entry.last.exit == null) {
    throw new Error(`${handleFor(id, entry)}: run ${entry.last.run} still needs settling; wait for the daemon (gallivant up) before resuming`);
  }

  // Manual resume does not pass through the daemon's probes. Refuse before recreating or merging the checkout,
  // or accepting a changed brief, so upgrading and rerunning resume preserves the stopped run exactly as it was.
  if (runner.capabilities?.transport === "remote") {
    if (!runner.capabilities.available) throw new Error(`execution provider unavailable: ${runner.capabilities.reason}`);
  }
  await requireHarness(entry.harness, ctx.config, ctx.localPlans?.checkHarnessOptions(entry.harness));

  const recreated = !git.exists(entry.worktree);
  const copyingBrief = initialDispatch || divReason || recreated || briefChanged.length || sourceChanges.length;
  const displaced = privateOverlayPaths(entry);
  if (displaced.size && copyingBrief) throw new Error("Reconcile displaced private overlays explicitly before replacing the approved snapshot.");
  if (recreated) {
    log.info(`${id}: recreating the checkout at ${entry.worktree}`);
    await git.fromBranch({ nameWithOwner: entry.repo, prdId: id.split("/").pop(), branch: entry.branch, path: entry.worktree });
  }

  const tick = makeTick({ ...ctx, ownLogin: ctx.ownLogin ?? "resume" });

  // A correction must be able to recover unfinished work, including operator-carried
  // files. Leave the index and tree intact; only the automatic base merge is deferred.
  const tree = git.dirty ? await git.dirty(entry.worktree, { strict: true }) : null;
  const uncommitted = tree && (tree.modified || tree.untracked) ? tree : null;
  if (capabilitiesFor(entry.harness).transport === "remote" && uncommitted) {
    await assertAgentsCheckout({ worktree: entry.worktree, overlays: [entry.prd, ...(acceptedSources ?? entry.sources ?? [])].filter(Boolean) });
  }
  const sourcesToCopy = acceptedSources ?? ((initialDispatch || recreated || briefChanged.length) ? entry.sources ?? [] : []);
  if (copyingBrief || sourcesToCopy.length) {
    // Explicitly accepting a revised contract may replace its previous snapshot,
    // but must never overwrite session edits to that file. Unrelated unfinished
    // task files and unchanged carried instructions do not block the correction.
    const replacements = sourcesToCopy.map(rel => [rel, ctx.readSource(id, rel), sourceTexts.get(rel) ?? ctx.readSource(id, rel)]);
    if (entry.prd && (divReason || recreated || briefChanged.length)) replacements.push([entry.prd, readPrd(id), divReason ? divergence.repoText : readPrd(id)]);
    for (const [rel, before, after] of replacements) {
      let current = null;
      try { current = readRepositoryText(entry.worktree, rel); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      // Ignored files do not appear in Git status. Compare their bytes as well;
      // absent files in a clean/recreated checkout are safe to restore.
      if ((current !== null || uncommitted && !initialDispatch) && current !== before && current !== after) {
        throw new Error(`Cannot resnapshot ${rel}: local edits differ from both the previous snapshot and the accepted replacement. Preserve those edits before retrying; no files or snapshots were replaced.`);
      }
    }
  }

  // A failed fetch or merge must leave the accepted contract unchanged.
  const merged = uncommitted ? null : await tick.mergeBaseInto(id, entry);
  if (merged?.conflict) {
    if (!automaticNetworkRecovery && !resnapshot && !freshSession) {
      const result = await tick.repairBaseConflict(id, state.get(id), await hostApi(ctx).prView(entry.repo, entry.pr), merged, { intent, controlId, note });
      if (result) return result;
    }
    if (merged.journalRequired) throw new Error("The pinned conflict or context collision requires a qualified repair. Inspect its recorded stop with why, then Recheck.");
    throw new Error([
      `${handleFor(id, entry)}: ${entry.branch} cannot be merged with origin/${merged.base}: ${merged.why}`,
      merged.aborted === false ? "The initial merge could not be aborted. Preserve the index and files and reconcile this checkout explicitly." : "Nothing was resumed; the attempted merge was aborted.",
      `Resolve it in ${entry.worktree} (\`git merge origin/${merged.base}\`, fix the conflicts, commit, push), then resume again.`,
    ].join("\n"));
  }
  if (merged?.merged) entry = state.get(id) ?? entry;

  await tick.reopen(id, entry);
  const overlayOptions = copyingBrief || sourcesToCopy.length ? git.overlayOptions?.(entry.worktree) : undefined;
  const prepareParents = { ...overlayOptions, createParents: true };
  if (copyingBrief && entry.prd) repositoryPath(entry.worktree, entry.prd, prepareParents);
  for (const rel of sourcesToCopy) if (!displaced.has(rel)) repositoryPath(entry.worktree, rel, prepareParents);
  briefChanged = [...new Set([...briefChanged, ...(divReason ? divergence.diff : []), ...sourceChanges])];
  // Persist the notice before snapshots move, so a failed write or spawn cannot silently lose it.
  if (briefChanged.length) state.update(id, { brief_changes: briefChanged });

  // Source writes must succeed before accepting a new manifest in the authoritative PRD.
  if (resnapshot) requireOperatorIntent(intent, state, id, "resnapshot");
  if (acceptedSources) for (const [rel, text] of sourceTexts) ctx.writeSource(id, rel, text);

  if (divReason) {
    resolvePrdSnapshot(ctx, { id, entry, divergence, intent, by: "gallivant resume --resnapshot" });
    entry = state.get(id);
  } else if (!entry.plan && !entry.task?.actorBinding && !automaticNetworkRecovery && divergence.verdict === "same" &&
      divergence.repoText !== undefined && divergence.repoText !== readPrd(id)) {
    retakePrdSnapshot(ctx, { id, divergence });
    log.info(`${id}: the brief was edited outside its contract; snapshot re-taken from ${divergence.path} before resuming`);
    entry = state.get(id);
  }

  if (acceptedSources) {
    entry = state.update(id, { author_route_digest: authorRouteDigest(ctx.config, entry.harness, divergence.repo), sources: acceptedSources, sources_digest: sourceManifestDigest(sourceTexts) });
  }

  const text = readPrd(id);
  const parsed = text ? parsePrd(text, `${id}.md`) : null;

  if ((initialDispatch || briefChanged.length || recreated) && entry.prd && text && !displaced.has(entry.prd)) writeRepositoryText(entry.worktree, entry.prd, text, overlayOptions);
  for (const rel of sourcesToCopy) {
    if (displaced.has(rel)) continue;
    const source = ctx.readSource(id, rel);
    if (source == null) throw new Error(`${rel}: carried-file snapshot is missing; restore it before resuming`);
    writeRepositoryText(entry.worktree, rel, source, overlayOptions);
  }

  const unpushed = git.unpushed ? await git.unpushed(entry.worktree, entry.branch, entry.base ?? null) : [];
  if (unpushed.length) log.info(`${id}: ${unpushed.length} unpushed commit${unpushed.length === 1 ? "" : "s"} on ${entry.branch}; the session is told to preserve and review them before pushing`);

  let prompt = initialDispatch ? [startPrompt({ host: (ctx.hosts ?? hosts).select(entry).adapter.prompts, prd: parsed, repo: entry.repo, branch: entry.branch, base: entry.base, verify: verifyCommands(parsed), receipt: receiptInstructions(criteriaFromPrd(parsed), id), carried: entry.sources ?? [] }),
    "This is the first provider implementation; the previous launch was refused before submission. Work from the supplied current source revision and preserve its commits.", ...(note ? [`Operator clarification: ${note}`] : [])].join("\n\n") : resumePrompt({
    host: (ctx.hosts ?? hosts).select(entry).adapter.prompts,
    repo: entry.repo,
    pr: entry.pr,
    base: entry.base,
    branch: entry.branch,
    reason: entry.reason,
    note,
    verify: parsed ? verifyCommands(parsed) : [],
    receipt: parsed ? receiptInstructions(criteriaFromPrd(parsed), id) : null,
    briefChanged,
    unpushed,
    merged: merged?.merged ? merged : null,
    uncommitted,
    carried: entry.sources ?? [],
  });

  if (freshSession) {
    requireOperatorIntent(intent, state, id, "fresh-session");
    if (runner.capabilities && !runner.freshLearningSession) throw new Error("execution provider cannot establish fresh learning continuity");
    const transition = entry.learning_continuity?.status === "prepared" ? entry.learning_continuity : {
      status: "prepared", previousSession: entry.session, previousRun: entry.last?.run ?? null,
      newSession: runner.capabilities?.transport === "remote" ? null : adapterFor(entry.harness).newSession(),
    };
    // Durable intent is separate from task/review ownership; failures retain the
    // old session and retry the same newly allocated local session.
    entry = state.update(id, { learning_continuity: transition });
    if (runner.freshLearningSession) await runner.freshLearningSession({ runId: transition.previousRun, sessionId: transition.previousSession });
    prompt = `Continue this same logical task in a fresh provider session. Preserve the existing branch, checkout, PR, review cursors, iteration and budget. Previous provider memory is unavailable. Reread the approved brief and carried files before proceeding.\n\nApproved brief snapshot:\n${text}\n\n${prompt}`;
    entry = { ...entry, session: null };
  }

  // The resumed process may publish and exit before the daemon's first poll. Begin public-output observation
  // before spawning it, and preserve an earlier boundary so unresolved replies cannot disappear on resume.
  if (!entry.public_since) {
    const saved = state.update(id, { public_since: floorSecond(nowIso()) });
    entry = freshSession ? { ...saved, session: null } : saved;
  }
  const ownedContinuation = controlId !== null || afterRepair;
  // Base preparation can parse/cache the previous approved brief. After accepting
  // a replacement, dispatch gets a fresh tick-local snapshot so hooks, context
  // paths and learning input all bind the new approval without changing a tick's
  // existing per-pass cache semantics.
  const dispatchTick = copyingBrief ? makeTick({ ...ctx, ownLogin: ctx.ownLogin ?? "resume" }) : tick;
  const { job, session, managed } = await dispatchTick.startRun(id, initialDispatch ? { ...entry, initial_dispatch: initialDispatch } : entry, { name: initialDispatch ? "start" : "resume", prompt, controlId,
    dispatchDeadline: automaticNetworkRecovery ? networkRecoveryDeadline(entry.network_retry) : null,
    beforeDispatch: ownedContinuation || automaticNetworkRecovery && entry.pr ? async () => {
      const current = state.get(id);
      if (ownedContinuation && !controlAllowsRepair(current.control, controlId)) throw Object.assign(new Error("The operator request no longer owns this continuation."), { code: "EXECUTION_OWNERSHIP" });
      // A PR can merge while the previous push is being proved. Reuse the
      // strict repair identity/input proof before sending a follow-up message.
      if (afterRepair) await assertRepairPrerequisites(ctx, id, current, await hostApi(ctx).prView(current.repo, current.pr));
      if (automaticNetworkRecovery && entry.pr) {
        const observed = await hostApi(ctx).prView(entry.repo, entry.pr);
        const problem = observedIdentityProblem(entry, observed);
        if (problem) throw Object.assign(new Error(problem), { code: "NETWORK_RECOVERY_IDENTITY" });
        if (observed.state !== "OPEN") throw Object.assign(new Error("PR became terminal during automatic recovery preparation"), { code: "NETWORK_RECOVERY_TERMINAL" });
      }
      if (ownedContinuation && !controlAllowsRepair(state.get(id).control, controlId)) throw Object.assign(new Error("The operator request changed during continuation validation."), { code: "EXECUTION_OWNERSHIP" });
    } : null });

  state.update(id, current => ({
    ...learningDeliveryPatch(current, managed || {}, job),
    ...(freshSession ? { learning_continuity: { ...entry.learning_continuity, status: "accepted", run: job.id, session }, learning_revocation: null } : {}),
    state: entry.pr ? STATES.prOpen : STATES.running,
    reason: null,
    gate_skipped: null,
    labels_pending: false,
    public_fix: null,
    retry: null,
    network_retry: automaticNetworkRecovery ? { ...entry.network_retry, phase: "running", next_at: null } : null,
    brief_changes: null,
    session,
    ...(initialDispatch ? { initial_dispatch: null } : {}),
    ...(job.execution ? { execution: job.execution } : {}),
    prd_divergence: null,
    timeout: null,
    last: { at: nowIso(), run: job.id, exit: null, event: `resumed after ${entry.reason ?? entry.state}${briefChanged.length ? ", brief resnapshotted" : ""}` },
    updated_at: nowIso(),
  }));
  await learningDelivered(ctx, id);
  log.info(`${id}: resumed ${entry.harness} session ${session} (run ${job.id})${briefChanged.length ? ` against the edited brief (${briefChanged.length} change${briefChanged.length === 1 ? "" : "s"})` : ""}`);
  const attach = ctx.localPlans?.enabled || runner.capabilities?.transport === "remote" ? null : adapterFor(entry.harness).attach({ pr: entry.pr, session });
  return { id, handle: handleFor(id, entry), run: job.id, session, ...(initialDispatch ? { initialLaunch: true } : {}), worktree: entry.worktree, resnapshotted: briefChanged, attach };
}
