import { actorPhase } from "./actor_phase.mjs";
import { publicationPolicyOf, assertPublicationPaths, workArtifactReason } from "./work_artifacts.mjs";
import { assertAgentsCheckout } from "./openai_agents_sources.mjs";
import { recoveryHeld } from "./recovery_recipes.mjs";
import { controlWaitsForRun } from "./control_contract.mjs";
import { hostApi } from "./hosts.mjs";
// Result transport ends here. Git/gh own the one publication path; the existing
// tick still owns readiness, receipts, review rounds, conflicts and human merge.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { unlinkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { repositoryPath, repositoryRelativePath, assertRepositoryTargets, readRepositoryText, writeRepositoryText } from "./repository_files.mjs";
import { isOurBranch, runEnv } from "./git.mjs";
import { ensureDir, readJson, writeJsonAtomic } from "./fs.mjs";
import { execFileAsync } from "./process.mjs";
import { remoteMatches } from "./repository.mjs";
import { parsePrd, verifyCommands } from "./prd.mjs";
import { normalizePublicBody } from "./block.mjs";
import { assertPublicText, assertNoNul } from "./public_output.mjs";
import { executionError, ownsProviderSession, assertTerminalOutcome, redact } from "./execution_io.mjs";
import { acquireProcessLock } from "./daemon.mjs";
import { idSlug } from "./state.mjs";
import { prepareVerificationSandbox, validVerificationSandbox, verificationSandboxUnavailable } from "./verification_sandbox.mjs";
const hash = text => text === null ? null : createHash("sha256").update(text).digest("hex");

// Verification executes provider-controlled code, never coordinator credentials.
// Keep only tooling/display basics and an empty private profile for this list.
export function verificationEnvironment(root, source = process.env) {
  const basics = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI"];
  const env = Object.fromEntries(basics.filter(key => typeof source[key] === "string").map(key => [key, source[key]]));
  const git = runEnv(), count = Number(git.GIT_CONFIG_COUNT);
  const npmUser = join(root, "npm-user.conf"), npmGlobal = join(root, "npm-global.conf");
  // npm rejects one file loaded twice as both user and global configuration.
  for (const path of [npmUser, npmGlobal]) writeFileSync(path, "", { mode: 0o600 });
  return { ...env, PATH: env.PATH || "/usr/bin:/bin", ...git,
    [`GIT_CONFIG_KEY_${count}`]: "credential.helper", [`GIT_CONFIG_VALUE_${count}`]: "", GIT_CONFIG_COUNT: String(count + 1),
    HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: ensureDir(join(root, "config")), XDG_DATA_HOME: ensureDir(join(root, "data")),
    XDG_STATE_HOME: ensureDir(join(root, "state")), XDG_CACHE_HOME: ensureDir(join(root, "cache")),
    TMPDIR: ensureDir(join(root, "tmp")), TMP: join(root, "tmp"), TEMP: join(root, "tmp"),
    GH_CONFIG_DIR: ensureDir(join(root, "gh")), GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0",
    GIT_SSH_COMMAND: "false", GIT_ASKPASS: "false", SSH_ASKPASS: "false", NPM_CONFIG_USERCONFIG: npmUser, NPM_CONFIG_GLOBALCONFIG: npmGlobal };
}

// Readiness uses the same native enforcement and empty profile as publication,
// in disposable directories before a checkout exists. No repository code runs.
export async function checkVerificationSandbox({ signal, sandbox = prepareVerificationSandbox } = {}) {
  let root;
  try {
    signal?.throwIfAborted();
    root = mkdtempSync(join(tmpdir(), "verification-readiness-"));
    const worktree = ensureDir(join(root, "checkout")), home = ensureDir(join(root, "profile"));
    const result = await sandbox({ worktree, home, env: verificationEnvironment(home), signal });
    signal?.throwIfAborted();
    if (!validVerificationSandbox(result?.evidence)) throw verificationSandboxUnavailable();
    return { ok: true, detail: `${result.evidence.driver} filesystem/network enforcement passed`, evidence: result.evidence };
  } catch (error) {
    const failure = error.code === "MACOS_PRIVATE_KEYCHAIN" ? error : verificationSandboxUnavailable();
    return { ok: false, detail: failure.code, fix: failure.message };
  } finally { if (root) rmSync(root, { recursive: true, force: true }); }
}

export async function requireVerificationSandbox(options) {
  const result = await checkVerificationSandbox(options);
  if (!result.ok) throw executionError(result.detail, result.fix);
  return result.evidence;
}

export function executionResultCheckpoint(execution, run = execution?.current?.()) {
  return run && execution?.dirOf ? readJson(join(execution.dirOf(run.id), "result-application.json")) : null;
}

export function executionPublicationHeld(ctx, id, entry) {
  const recovery = ctx.state?.recoverySettings?.() ?? ctx.state?.load?.()?.recovery;
  // A non-interrupting request waits for the accepted turn to settle.
  return recoveryHeld({ recovery }, id, controlWaitsForRun(entry?.control) ? { ...entry, control: null } : entry);
}

// Queueing a stop and starting publication have one order across processes.
// Progress holds only execution.lock, so it cannot prevent queueing cancellation.
// Publication takes publication.lock first, then the existing execution lock to
// exclude direct stop/dispatch controls until its external writes are finished.
export function acquirePublicationLock(ctx, id, { execution, dir, ownsExecution = false } = {}) {
  const boundary = typeof execution?.state === "function" && typeof execution.root === "string";
  const root = boundary ? execution.root : ctx.home ? join(ctx.home, "runs", idSlug(id)) : dir;
  let publication, owned;
  try {
    publication = acquireProcessLock(join(ensureDir(root), "publication.lock"), "publication");
    if (ownsExecution && boundary) owned = acquireProcessLock(join(root, "execution.lock"), "execution");
    return { release: () => { try { owned?.release(); } finally { publication.release(); } } };
  } catch (error) {
    publication?.release();
    if (/already running|startup already in progress|lock recovery is in progress/.test(error.message)) {
      throw executionError("EXECUTION_PUBLICATION_BUSY", "Publication or execution is in progress; retry cancellation or publication after it finishes. No cancellation was queued.");
    }
    throw error;
  }
}

export async function reconcileExecutionResult(ctx, input) {
  const checkpoint = join(input.dir, "result-application.json");
  if (readJson(checkpoint)?.phase === "blocked") throw executionError("EXECUTION_RESULT_BLOCKED", "result publication is blocked; inspect result-application.json, result.json and any verification.json, then explicitly resume for correction");
  let application;
  try {
    application = acquireProcessLock(join(ensureDir(input.dir), "application.lock"), "result application");
  } catch (error) {
    if (/already running|startup already in progress|lock recovery is in progress/.test(error.message))
      throw executionError("EXECUTION_PUBLICATION_BUSY", "The original result application is still in progress.");
    throw error;
  }
  try { return await applyExecutionResult(ctx, input); }
  catch (error) {
    if (error.code === "EXECUTION_RESULT" && error.publicationValidation) {
      const prior = readJson(checkpoint, {});
      writeJsonAtomic(checkpoint, { ...prior, fingerprint: prior.fingerprint ?? hash(JSON.stringify(input.result)),
        phase: "blocked", reason: "result-validation", blockedAt: new Date().toISOString() });
    }
    throw error;
  } finally { application.release(); }
}

async function applyExecutionResult(ctx, { id, entry, result, dir, verify = execFileAsync, sandbox = prepareVerificationSandbox }) {
  // Collection and unavailable I/O remain retryable; rejected owned publication
  // input requires an explicit corrective run, with no repeated application.
  const fail = (message, retryable = false) => { throw Object.assign(executionError("EXECUTION_RESULT", message), { publicationValidation: !retryable }); };
  const validate = fn => { try { return fn(); } catch (error) { if (error.code) throw error; fail(error.message); } };
  const approvedBrief = ctx.readPrd(id) || "";
  const publicationPolicy = validate(() => publicationPolicyOf(parsePrd(approvedBrief, `${id}.md`), { sources: entry.sources || [] }));
  const execution = ctx.executionFor?.(id, entry.harness);
  const assertNotStopped = () => {
    actorPhase(ctx, entry.task, "publication", { run: result?.runId });
    const current = ctx.state?.get(id) || entry;
    const owned = execution?.state?.();
    if (current.dispatch_stopped || current.execution?.quarantined || owned?.stopped || owned?.current?.execution.quarantined) fail("late results are quarantined after a concurrent stop", true);
    if (executionPublicationHeld(ctx, id, current)) fail("publication paused by task control or recovery hold", true);
  };
  assertNotStopped();
  const ex = entry.execution;
  if (!result || typeof result !== "object" || Array.isArray(result)) fail("result requires a bounded object manifest");
  if (!ex || result.taskId !== id || result.runId !== ex.runId || result.providerJobId !== ex.providerJobId || result.turnId !== ex.turnId || result.inputHead !== ex.inputHead || !ownsProviderSession(ex.sessionId, result.sessionId)) fail("result does not belong to this task/run/root turn/input head/session");
  try { assertTerminalOutcome(ex, result.outcome); } catch (error) { fail(error.message); }
  if (result.outcome?.ok === false) fail("failed root-turn results cannot authorize publication; preserve diagnostics and explicitly resume for correction");
  if (entry.dispatch_stopped || ex.quarantined || ["cancelled", "cancellation-requested"].includes(ex.providerState)) fail("late results are quarantined", true);
  if (!isOurBranch(entry.branch) || entry.branch === entry.base || result.repo !== entry.repo || result.branch !== entry.branch) fail("result branch is not owned by the task");
  if (await ctx.git.currentBranch(entry.worktree) !== entry.branch || !remoteMatches(await ctx.git.originOf(entry.worktree), entry.repo)) fail("checkout repository/branch differs from recorded ownership");
  if (!/^[a-f0-9]{40,64}$/.test(result.inputHead || "")) fail("result requires an exact input revision");
  if (!result.pr || typeof result.pr.title !== "string" || typeof result.pr.body !== "string") fail("result requires a reviewable PR title and receipt body");
  validate(() => assertPublicText(result.pr.title, "PR title"));
  validate(() => assertNoNul(result.pr.body, "PR body"));
  const body = validate(() => normalizePublicBody(result.pr.body, { identity: { prd: entry.prd, harness: entry.harness, session: entry.session || result.sessionId, branch: entry.branch }, taskId: id }));
  validate(() => assertPublicText(body, "PR body"));
  const checkpoint = join(dir, "result-application.json");
  const prior = readJson(checkpoint, {});
  const fingerprint = hash(JSON.stringify(result));
  if (prior.fingerprint && prior.fingerprint !== fingerprint) fail("run already owns a different result; inspect the application checkpoint");
  const block = (reason, message, appliedHead = prior.appliedHead) => {
    writeJsonAtomic(checkpoint, { ...readJson(checkpoint, {}), fingerprint, phase: "blocked", appliedHead, reason, blockedAt: new Date().toISOString() });
    throw executionError("EXECUTION_RESULT_BLOCKED", `${message}; preserve the checkout and verification.json, then explicitly resume the same session for a corrective run`);
  };
  if (prior.phase === "blocked") throw executionError("EXECUTION_RESULT_BLOCKED", "result publication is blocked; inspect verification.json and explicitly resume the same session for a corrective run");
  // Commands can have side effects. A lost verification acknowledgement cannot
  // be repaired by replaying the command list on the next coordinator poll.
  if (prior.phase === "verifying") block("verification-interrupted", "verification acknowledgement is unresolved; commands will not be replayed");
  if (prior.phase === "published") return { head: prior.appliedHead, pr: { number: prior.pr, url: prior.url }, evidence: readJson(join(dir, "verification.json"), {}).evidence || [] };
  const pushed = ["pushed", "publishing"].includes(prior.phase);
  const verified = prior.phase === "verified" || pushed;
  const head = await ctx.git.head(entry.worktree);
  const validateTargets = async paths => {
    let tracked;
    try { tracked = await ctx.git.trackedPaths(entry.worktree); }
    catch { fail("tracked repository paths unavailable; preserve the checkout and retrieve complete Git path metadata before publication", true); }
    try { assertRepositoryTargets([], tracked); }
    catch (error) { fail(error.message, true); }
    try { assertRepositoryTargets(paths ?? tracked, tracked); }
    catch (error) { fail(error.message); }
  };
  if (result.pushedHead) {
    if (result.files?.length || await hostApi(ctx).refSha(entry.repo, entry.branch) !== result.pushedHead || !await hostApi(ctx).containsCommit(entry.repo, entry.branch, result.inputHead)) fail("pushed result revision or input ancestry cannot be verified");
    if (head !== result.pushedHead) fail("reconcile the exact pushed provider branch into its isolated checkout before collection");
    await validateTargets();
  } else {
    if (!Array.isArray(result.files) || !result.files.length || result.files.length > 100 || Buffer.byteLength(JSON.stringify(result.files)) > 1_048_576) fail("missing, truncated or oversized artifact manifest; use bounded verified artifacts");
    const paths = new Set(), changes = [];
    for (const file of result.files) {
      if (!file || (file.text !== null && typeof file.text !== "string") || file.text?.includes("\0")) fail("duplicate or invalid result file");
      const path = validate(() => repositoryRelativePath(entry.worktree, file.path, { allowMissingParents: true }));
      paths.add(path);
      changes.push({ ...file, path });
    }
    validate(() => assertPublicationPaths(changes.filter(file => file.text !== null).map(file => file.path), publicationPolicy));
    await validateTargets(changes.map(file => file.path));
    let modesMatch;
    try { modesMatch = await ctx.git.resultModesMatch(entry.worktree, result.inputHead, [...paths]); }
    catch { fail("artifact mode metadata unavailable; retrieve complete input, HEAD, index and filesystem modes before publication", true); }
    if (typeof modesMatch !== "boolean") fail("artifact mode metadata unavailable; retrieve complete input, HEAD, index and filesystem modes before publication", true);
    if (modesMatch !== true) fail("artifact target mode differs from its input revision; text artifacts cannot authorize mode changes");
    if (!verified) {
      // Resolve the entire manifest before reading content or applying any file.
      // Commit/recovery ownership uses these same canonical repository targets.
      for (const file of changes) {
        let current = null;
        try { current = validate(() => readRepositoryText(entry.worktree, file.path)); } catch (e) { if (e.code !== "ENOENT") throw e; }
        if (file.afterHash !== hash(file.text)) fail("artifact content hash differs; result may be truncated");
        if (hash(current) !== file.beforeHash && hash(current) !== file.afterHash) fail("artifact base differs from owned checkout");
        file.current = current;
      }
      if (head !== result.inputHead && head !== prior.appliedHead) {
        const applied = changes.every(file => hash(file.current) === file.afterHash);
        if (!applied || !ctx.git.resultHeadMatches || !await ctx.git.resultHeadMatches(entry.worktree, result.inputHead, [...paths])) fail("input head changed; reconcile before applying a result");
      }
      assertNotStopped();
      writeJsonAtomic(checkpoint, { ...prior, fingerprint, phase: "applying", paths: [...paths] });
      for (const file of changes) if (hash(file.current) !== file.afterHash) {
        if (file.text === null) unlinkSync(validate(() => repositoryPath(entry.worktree, file.path)));
        else validate(() => writeRepositoryText(entry.worktree, file.path, file.text));
      }
      await ctx.git.commitResult(entry.worktree, [...paths]);
    }
  }
  const appliedHead = verified ? prior.appliedHead : await ctx.git.head(entry.worktree);
  // A provider may return an already-pushed branch or a resumed publication may
  // contain earlier commits. Check the full branch, not only this turn's manifest.
  let publicationPaths;
  try { publicationPaths = await ctx.git.publicationPaths(entry.worktree, entry.base); }
  catch { fail("complete branch publication paths unavailable; retrieve Git base metadata before publication", true); }
  validate(() => assertPublicationPaths(publicationPaths, publicationPolicy));
  const privateInputPaths = [...new Set([...publicationPolicy.inputFiles, ...(entry.prd ? [entry.prd] : [])])]
    .filter(path => workArtifactReason(path, publicationPolicy));
  const privateInputs = privateInputPaths.map(path => ({ path, text: path === entry.prd ? approvedBrief : ctx.readSource?.(id, path) }));
  const assertVerifiedTree = async () => {
    let revision, tree;
    try {
      revision = await ctx.git.head(entry.worktree);
      tree = await ctx.git.dirty(entry.worktree, { strict: true });
    } catch { block("verification-state-unavailable", "cannot verify the checkout revision and clean index/worktree", appliedHead); }
    if (revision !== appliedHead) block("verification-head-changed", "verification changed the input head; review that change before publishing", appliedHead);
    if (!tree || ![tree.modified, tree.untracked].every(count => Number.isInteger(count) && count >= 0)) block("verification-state-unavailable", "cannot verify clean index/worktree status", appliedHead);
    if (privateInputs.length) {
      try {
        await assertAgentsCheckout({ worktree: entry.worktree, overlays: privateInputs, immutableOverlays: true });
        if (await ctx.git.resultModesMatch(entry.worktree, result.inputHead, privateInputPaths) !== true) throw new Error("private input modes changed");
      } catch { block("verification-dirty", "verification requires a clean index/worktree apart from unchanged approved private inputs; preserve uncommitted files before correction", appliedHead); }
    } else if (tree.modified || tree.untracked) block("verification-dirty", "verification requires a clean index/worktree; preserve uncommitted files before correction", appliedHead);
  };
  await assertVerifiedTree();
  const evidenceFile = join(dir, "verification.json");
  const savedEvidence = readJson(evidenceFile, {});
  let commands;
  try { commands = verifyCommands(parsePrd(ctx.readPrd(id), `${id}.md`)); }
  catch { block("verification-brief-unavailable", "cannot read the approved verification commands", appliedHead); }
  const evidence = verified ? savedEvidence.evidence : [];
  if (verified && (savedEvidence.head !== appliedHead || !Array.isArray(evidence) || evidence.length !== commands.length || evidence.some((item, i) => item.command !== commands[i] || item.head !== appliedHead || item.exit !== 0 || item.source !== "coordinator-executed" || !validVerificationSandbox(item.sandbox)))) {
    block("verification-evidence-unavailable", "saved verification evidence does not cover this revision, approved command list and enforced OS sandbox", appliedHead);
  }
  const saveEvidence = () => writeJsonAtomic(evidenceFile, { version: 1, head: appliedHead, evidence });
  const secrets = Object.entries(process.env).filter(([key]) => /token|password|secret|api.?key/i.test(key)).map(([, value]) => value);
  const cleanOutput = output => execution?.sanitize ? execution.sanitize(output, ex.runId, secrets) : redact(output, secrets);
  if (!verified) {
    writeJsonAtomic(checkpoint, { fingerprint, phase: "verifying", appliedHead });
    saveEvidence();
  }
  let verificationHome;
  try {
    const env = !verified && commands.length ? verificationEnvironment(verificationHome = mkdtempSync(join(dir, "verification-"))) : null;
    let isolation;
    if (env) {
      try {
        isolation = await sandbox({ worktree: entry.worktree, home: verificationHome, env });
        if (!validVerificationSandbox(isolation?.evidence)) throw executionError("EXECUTION_VERIFICATION_SANDBOX", "verification sandbox did not supply enforcement evidence");
      } catch (error) {
        block("verification-sandbox-unavailable", cleanOutput(error.message), appliedHead);
      }
      assertNotStopped();
    }
    for (const command of verified ? [] : commands) {
      assertNotStopped();
      const startedAt = new Date().toISOString();
      try {
        const observed = await verify(isolation.cmd, [...isolation.args, "/bin/sh", "-c", command], { cwd: entry.worktree, timeout: 120_000, maxBuffer: 262_144, env });
        evidence.push({ command, head: appliedHead, startedAt, finishedAt: new Date().toISOString(), exit: 0, source: "coordinator-executed", sandbox: isolation.evidence, output: cleanOutput(`${observed.stdout || ""}${observed.stderr || ""}`) });
      } catch (e) {
        evidence.push({ command, head: appliedHead, startedAt, finishedAt: new Date().toISOString(), exit: typeof e.code === "number" ? e.code : null, source: "coordinator-executed", sandbox: isolation.evidence, output: cleanOutput(`${e.stdout || ""}${e.stderr || ""}`) });
        saveEvidence();
        block("verification-failed", "approved verification failed", appliedHead);
      }
      saveEvidence();
      await assertVerifiedTree();
    }
  } finally {
    if (verificationHome) rmSync(verificationHome, { recursive: true, force: true });
  }
  // Empty checks remain empty evidence, never a claim that tests passed.
  saveEvidence();
  await assertVerifiedTree();
  if (!verified) writeJsonAtomic(checkpoint, { fingerprint, phase: "verified", appliedHead });
  const exclusion = acquirePublicationLock(ctx, id, { execution, dir, ownsExecution: true });
  try {
    const assertPublicationOwner = () => {
      assertNotStopped();
      if (execution?.current && execution.current()?.id !== result.runId) fail("publication root changed; reconcile the exact owned result before publishing", true);
    };
    assertPublicationOwner();
    if (!pushed) {
      await ctx.git.pushResult(entry.worktree, entry.branch, entry.repo);
      writeJsonAtomic(checkpoint, { fingerprint, phase: "pushed", appliedHead });
    }
    await assertVerifiedTree();
    assertPublicationOwner();
    const saved = readJson(checkpoint);
    if (saved.phase === "published") return { head: saved.appliedHead, pr: { number: saved.pr, url: saved.url }, evidence };
    const observeOnly = saved.phase === "publishing";
    const beforeWrite = () => {
      assertPublicationOwner();
      if (readJson(checkpoint)?.phase !== "pushed") fail("PR write acceptance unresolved; inspect the original publication", true);
      writeJsonAtomic(checkpoint, { fingerprint, phase: "publishing", appliedHead });
    };
    const host = hostApi(ctx);
    const supportsFence = host.supportsPublicationWriteFence === true;
    // Older injected adapters keep the conservative pre-call journal boundary.
    if (!observeOnly && !supportsFence) beforeWrite();
    const pr = await host.publishResultPr({ repo: entry.repo, branch: entry.branch, base: entry.base, title: result.pr.title, body,
      expectedNumber: entry.pr ?? null, expectedHead: appliedHead, observeOnly, ...(supportsFence ? { beforeWrite } : {}) });
    writeJsonAtomic(checkpoint, { fingerprint, phase: "published", appliedHead, pr: pr.number, url: pr.url });
    return { head: appliedHead, pr, evidence };
  } finally { exclusion.release(); }
}
