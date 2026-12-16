import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, lstatSync, symlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupMergedWorkspace, removeOwnedDirectory } from "../lib/workspace_cleanup.mjs";
import { OWNED_ARTIFACT_LIMITS, TASK_WORKSPACE_INVENTORY_BOUNDS, inventoryOwnedDirectory } from "../lib/owned_artifacts.mjs";
import { makeGit } from "../lib/git.mjs";
import { createReviewService } from "../lib/first_party_review.mjs";
import { reviewDigest } from "../lib/review_policy.mjs";
import { makeTick } from "../lib/tick.mjs";
import { runtimeEnvironment, prepareRuntimeCache } from "../lib/runtime-environment.mjs";
import { ownRuntimeFixture } from "./owned-fixtures.mjs";
import { CONFIG, T0, at, fakeGh, fakeGit, fakeRunner, fakeNotify, makeClock, prFixture, seededState, silentLog, STATES } from "./helpers.mjs";

function fixture(t, repo = "acme/widget") {
  const home = mkdtempSync(join(tmpdir(), "workspace-cleanup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktrees = join(home, "worktrees"), path = join(worktrees, repo, "task");
  mkdirSync(path, { recursive: true });
  const git = (...args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
    cwd: path, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" }, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-b", "main");
  writeFileSync(join(path, ".gitignore"), "node_modules/\n");
  writeFileSync(join(path, "app.txt"), "base\n");
  git("add", "."); git("commit", "-m", "Base"); git("checkout", "-b", "work/task");
  writeFileSync(join(path, "app.txt"), "feature\n"); git("add", "."); git("commit", "-m", "Feature");
  const origin = repo.startsWith("bitbucket.org/") ? `https://${repo}.git` : `https://github.com/${repo}.git`;
  git("remote", "add", "origin", origin);
  const head = git("rev-parse", "HEAD"), id = `${repo}/task`;
  const entry = { repo, worktree: path, branch: "work/task", base: "main", pr: 1, state: STATES.ready };
  const pr = { state: "MERGED", headRefOid: head };
  const config = { ...CONFIG, home, worktrees };
  let reviewCalls = 0;
  const ctx = { config, state: { entries: () => [[id, entry]], chains: () => [], update: (_id, patch) => Object.assign(entry, patch) },
    git: makeGit({ config }), runnerFor: () => ({ current: () => null }),
    reviewService: { cleanup: async () => { reviewCalls++; return { status: "done" }; } } };
  return { ctx, entry, pr, id, path, home, git, reviewCalls: () => reviewCalls };
}

test("confirmed merged clones are removed for both hosts; durable evidence survives and cleanup is idempotent", async t => {
  for (const repo of ["acme/widget", "bitbucket.org/acme/widget"]) {
    const w = fixture(t, repo), evidence = join(w.home, "evidence.json");
    writeFileSync(evidence, "immutable receipt");
    mkdirSync(join(w.path, "node_modules", "large-package"), { recursive: true });
    writeFileSync(join(w.path, "node_modules", "large-package", "generated"), "cache");
    const shared = join(w.home, "shared-package");
    writeFileSync(shared, "pnpm store content");
    linkSync(shared, join(w.path, "node_modules", "large-package", "shared"));
    const env = runtimeEnvironment(process.env, process.execPath, w.path); prepareRuntimeCache(w.path, env); ownRuntimeFixture(t, w.path);
    const scratch = execFileSync(process.execPath, ["-e", "const fs=require('fs'),os=require('os'),path=require('path');const p=fs.mkdtempSync(path.join(os.tmpdir(),'fixture-'));fs.writeFileSync(path.join(p,'output'),'scratch');process.stdout.write(p)"], { env: { ...process.env, ...env }, encoding: "utf8" });
    assert.ok(existsSync(scratch));
    assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "done");
    assert.equal(existsSync(w.path), false);
    assert.equal(existsSync(scratch), false);
    assert.throws(() => lstatSync(env.TMPDIR), { code: "ENOENT" });
    assert.equal(readFileSync(shared, "utf8"), "pnpm store content", "clone cleanup only unlinks its own shared-file name");
    assert.equal(readFileSync(evidence, "utf8"), "immutable receipt");
    assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "done");
  }
});

test("task workspace inventory admits a measured pnpm clone while other artifacts retain strict defaults", () => {
  assert.ok(TASK_WORKSPACE_INVENTORY_BOUNDS.entries >= 200_000, "the 173,037-entry APort pnpm checkout needs bounded headroom");
  assert.ok(TASK_WORKSPACE_INVENTORY_BOUNDS.milliseconds >= 25_000, "the measured 18.6-second APort inventory needs bounded headroom");
  assert.equal(TASK_WORKSPACE_INVENTORY_BOUNDS.allowHardlinks, true);
  assert.deepEqual(OWNED_ARTIFACT_LIMITS, { bytes: 64 * 1024 ** 3, entries: 150_000, milliseconds: 1000 });

  let remaining = 173_038;
  const proof = { path: "/virtual/worktree", dev: 1 };
  const inventory = inventoryOwnedDirectory(proof, TASK_WORKSPACE_INVENTORY_BOUNDS, {
    now: () => 0,
    opendirSync: () => ({
      readSync: () => remaining-- > 0 ? { name: `file-${remaining}` } : null,
      closeSync: () => {},
    }),
    lstatSync: () => ({
      dev: 1,
      isDirectory: () => false,
      isFile: () => true,
      isSymbolicLink: () => false,
      nlink: 1,
      size: 0,
      blocks: 0,
    }),
  });
  assert.equal(inventory.entries, 173_038);

  let excess = 3;
  assert.throws(() => inventoryOwnedDirectory(proof, { ...TASK_WORKSPACE_INVENTORY_BOUNDS, entries: 2 }, {
    now: () => 0,
    opendirSync: () => ({ readSync: () => excess-- > 0 ? { name: `excess-${excess}` } : null, closeSync: () => {} }),
    lstatSync: () => ({ dev: 1, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false, nlink: 1, size: 0, blocks: 0 }),
  }), /inventory exceeds cleanup limit/);

  let elapsed = 0, one = true;
  assert.throws(() => inventoryOwnedDirectory(proof, { ...TASK_WORKSPACE_INVENTORY_BOUNDS, milliseconds: 5_000 }, {
    now: () => elapsed += 6_000,
    opendirSync: () => ({ readSync: () => one ? (one = false, { name: "slow" }) : null, closeSync: () => {} }),
    lstatSync: () => assert.fail("elapsed-time admission must fail before reading file metadata"),
  }), /inventory exceeds cleanup limit/);
});

test("only qualified worker cleanup may inventory inaccessible generated descendants", async t => {
  const w = fixture(t), generated = join(w.path, "node_modules", "worker-private");
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, "output"), "worker-owned");
  chmodSync(generated, 0o000);
  t.after(() => { if (existsSync(generated)) chmodSync(generated, 0o700); });
  let delegated = 0;
  w.ctx.removeWorkspaceDirectory = (path, options, proof) => {
    delegated++;
    chmodSync(generated, 0o700);
    inventoryOwnedDirectory(proof, TASK_WORKSPACE_INVENTORY_BOUNDS);
    rmSync(path, options);
  };

  const denied = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
  assert.equal(denied.status, "pending");
  assert.equal(delegated, 0, "an unqualified custom remover cannot bypass coordinator inventory");
  assert.equal(existsSync(w.path), true);

  w.ctx.workspaceCleanupOwnsInventory = true;
  assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "done");
  assert.equal(delegated, 1, "the qualified worker inventories before removing the proved checkout");
  assert.equal(existsSync(w.path), false);
});

test("local edits, untracked files, unpublished branches, stashes and Git locks preserve the whole clone", async t => {
  for (const change of [
    w => writeFileSync(join(w.path, "app.txt"), "unfinished fix"),
    w => writeFileSync(join(w.path, "notes.md"), "unpublished notes"),
    w => { w.git("update-index", "--assume-unchanged", "app.txt"); writeFileSync(join(w.path, "app.txt"), "hidden local work"); },
    w => { w.git("checkout", "-b", "unfinished"); writeFileSync(join(w.path, "extra"), "work"); w.git("add", "."); w.git("commit", "-m", "Unpublished"); w.git("checkout", "work/task"); },
    w => { writeFileSync(join(w.path, "app.txt"), "stashed"); w.git("stash", "push"); },
    w => writeFileSync(join(w.path, ".git", "index.lock"), "locked"),
    w => { w.git("commit", "--allow-empty", "-m", "Later head"); },
    w => w.git("remote", "set-url", "origin", "https://github.com/other/repository.git"),
  ]) {
    const w = fixture(t); change(w);
    assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "retained");
    assert.equal(existsSync(w.path), true); assert.equal(w.reviewCalls(), 0);
  }
});

test("unproved temporary ownership retains the checkout instead of blocking terminal closeout forever", async t => {
  const w = fixture(t), env = runtimeEnvironment(process.env, process.execPath, w.path);
  prepareRuntimeCache(w.path, env);
  ownRuntimeFixture(t, w.path);
  writeFileSync(join(env.TMPDIR, ".runtime-owner.json"), "unproved ownership");
  const result = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
  assert.equal(result.status, "retained"); assert.match(result.reason, /temporary directory ownership changed/);
  assert.ok(result.retry_at > Date.now(), "a retained boundary gets a delayed retry receipt");
  assert.equal(existsSync(w.path), true); assert.equal(existsSync(env.TMPDIR), true);
});

test("cleanup Git probes never execute worker-defined fsmonitor hooks or clean/process filters", async t => {
  const w = fixture(t), marker = join(w.home, "callback-executed"), script = join(w.path, ".git", "worker-callback");
  writeFileSync(join(w.path, ".gitattributes"), "app.txt filter=probe\n");
  w.git("add", ".gitattributes"); w.git("commit", "-m", "Attributes");
  writeFileSync(script, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(marker)},'executed');process.stdin.pipe(process.stdout);\n`, { mode: 0o755 });
  for (const key of ["core.fsmonitor", "filter.probe.clean", "filter.probe.process"]) w.git("config", key, script);
  const later = new Date(Date.now() + 2000); utimesSync(join(w.path, "app.txt"), later, later);
  const proof = await w.ctx.git.cleanupProof(w.path);
  assert.equal(proof.dirty, false); assert.equal(existsSync(marker), false);
});

test("an unsubmitted checkout proof allows approved overlays but detects staged and unrelated work", async t => {
  const w = fixture(t), options = { approvedInputs: ["brief.md"] };
  writeFileSync(join(w.path, "brief.md"), "approved brief\n");
  assert.equal((await w.ctx.git.cleanupProof(w.path)).dirty, true);
  assert.equal((await w.ctx.git.cleanupProof(w.path, options)).dirty, false);
  writeFileSync(join(w.path, "unrelated.txt"), "preserve me\n");
  assert.equal((await w.ctx.git.cleanupProof(w.path, options)).dirty, true);
  rmSync(join(w.path, "unrelated.txt"));
  w.git("add", "brief.md");
  assert.equal((await w.ctx.git.cleanupProof(w.path, options)).dirty, true);
});

test("merged cleanup removes exact carried inputs but preserves changed, staged or missing carried input", async t => {
  for (const variant of ["exact", "changed", "staged", "missing"]) {
    const w = fixture(t), brief = "approved brief\n", context = "approved context\n";
    w.entry.prd = "brief.md";
    w.entry.sources = ["context.md"];
    w.ctx.readPrd = () => brief;
    w.ctx.readSource = (_id, path) => path === "context.md" ? context : null;
    writeFileSync(join(w.path, "brief.md"), brief);
    if (variant !== "missing") writeFileSync(join(w.path, "context.md"), variant === "changed" ? "operator changed context\n" : context);
    if (variant === "staged") w.git("add", "context.md");

    const result = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
    assert.equal(result.status, variant === "exact" ? "done" : "retained");
    assert.equal(existsSync(w.path), variant !== "exact");
    if (variant === "changed") assert.equal(readFileSync(join(w.path, "context.md"), "utf8"), "operator changed context\n");
  }
});

test("operator paths, shared task inputs, chain inputs, linked worktrees and symlink ancestors are preserved", async t => {
  for (const change of [
    w => { w.entry.checkout = w.path; },
    w => { w.ctx.state.entries = () => [[w.id, w.entry], ["other/task", { checkout: w.path }]]; },
    w => { w.ctx.state.chains = () => [["chain", { steps: [{ path: join(w.path, "next.md") }] }]]; },
    w => { w.entry.worktree = w.home; },
    w => { rmSync(join(w.path, ".git"), { recursive: true }); writeFileSync(join(w.path, ".git"), "gitdir: elsewhere"); },
    w => { const outside = join(w.home, "outside"); mkdirSync(outside); rmSync(w.path, { recursive: true }); symlinkSync(outside, w.path, "dir"); },
  ]) {
    const w = fixture(t); change(w);
    const result = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
    assert.notEqual(result.status, "done"); assert.equal(existsSync(w.path), true);
  }
  const w = fixture(t), outside = join(w.home, "outside"); mkdirSync(outside);
  symlinkSync(outside, join(w.home, "link"), "dir");
  await assert.rejects(removeOwnedDirectory(w.home, "link/anything"), /owned regular directory/);
  await assert.rejects(removeOwnedDirectory(w.home, "../outside"), /unsafe cleanup/);
});

test("live, uncollected and ambiguously ended author/reviewer work defers cleanup; failed I/O can retry", async t => {
  const w = fixture(t);
  for (const run of [{ running: true }, { running: false, exit: null }, { exit: 0, execution: { providerState: "succeeded", collected: false } }]) {
    w.ctx.runnerFor = () => ({ current: () => run });
    assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "pending");
  }
  w.ctx.runnerFor = () => ({ current: () => null });
  w.ctx.reviewService.cleanup = async () => ({ status: "pending", reason: "reviewer still running" });
  assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "pending");
  w.ctx.reviewService.cleanup = async () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
  assert.match((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).reason, /ENOSPC/);
  assert.equal(existsSync(w.path), true);
  w.ctx.reviewService.cleanup = async () => { throw Object.assign(new Error("permission"), { code: "EACCES" }); };
  const reviewerDenied = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
  assert.equal(reviewerDenied.status, "pending");
  assert.equal(reviewerDenied.terminal_safe, undefined, "unproved reviewer settlement keeps terminal closeout blocked");
  let authorErrorReviewCalls = 0;
  w.ctx.reviewService.cleanup = async () => { authorErrorReviewCalls++; return { status: "done" }; };
  w.ctx.runnerFor = () => ({ current: () => { throw Object.assign(new Error("permission"), { code: "EACCES" }); } });
  const authorDenied = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
  assert.equal(authorDenied.status, "pending");
  assert.equal(authorDenied.terminal_safe, undefined, "unproved author settlement keeps terminal closeout blocked");
  assert.equal(authorErrorReviewCalls, 0, "reviewer settlement cannot substitute for failed author proof");
  w.ctx.runnerFor = () => ({ current: () => null });
  const originOf = w.ctx.git.originOf;
  w.ctx.reviewService.cleanup = async () => ({ status: "done" });
  w.ctx.git.originOf = async () => { throw Object.assign(new Error("permission"), { code: "EACCES" }); };
  const workspaceDenied = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
  assert.equal(workspaceDenied.status, "pending");
  assert.equal(workspaceDenied.terminal_safe, true,
    "settled author and reviewer ownership distinguishes filesystem maintenance debt from blocked closeout");
  w.ctx.git.originOf = originOf;
  assert.ok(workspaceDenied.retry_at > Date.now(), "a persistent permission failure receives backoff instead of a poll loop");
  w.ctx.git.originOf = async () => { throw Object.assign(new Error("worker enrollment changed"), { code: "PLAN_QUALIFICATION" }); };
  const qualificationDenied = await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr);
  assert.ok(qualificationDenied.retry_at > Date.now(), "changed worker qualification receives the same bounded retry cadence");
  w.ctx.git.originOf = originOf;
  assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "done");
});

test("open and closed-without-merge PRs never delete a checkout", async t => {
  const w = fixture(t);
  for (const state of ["OPEN", "CLOSED"]) {
    assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, { ...w.pr, state })).status, "retained");
    assert.equal(existsSync(w.path), true); assert.equal(w.reviewCalls(), 0);
  }
});

test("interrupted deletion retries only its approved directory inode", async t => {
  const w = fixture(t), path = realpathSync(w.path), stat = lstatSync(path);
  w.entry.workspace_cleanup = { head: w.pr.headRefOid, pr: w.entry.pr, removal: { path, dev: stat.dev, ino: stat.ino } };
  rmSync(join(path, ".git"), { recursive: true });
  assert.equal((await cleanupMergedWorkspace(w.ctx, w.id, w.entry, w.pr)).status, "done");
  const changed = fixture(t), actual = realpathSync(changed.path), original = lstatSync(actual);
  changed.entry.workspace_cleanup = { head: changed.pr.headRefOid, pr: changed.entry.pr, removal: { path: actual, dev: original.dev, ino: original.ino + 1 } };
  writeFileSync(join(actual, "app.txt"), "new local work");
  assert.equal((await cleanupMergedWorkspace(changed.ctx, changed.id, changed.entry, changed.pr)).status, "retained");
  assert.equal(existsSync(actual), true);
});

test("review cleanup removes only recorded settled preparation directories, retaining metadata and unknown work", async t => {
  const home = mkdtempSync(join(tmpdir(), "workspace-cleanup-review-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = "acme/widget/task", digest = reviewDigest(id), key = "a".repeat(64), root = join(home, "reviews");
  const path = join(root, digest, key), unknown = join(root, digest, "unknown"), file = join(root, `${digest}.json`);
  mkdirSync(path, { recursive: true }); mkdirSync(unknown); writeFileSync(join(path, "generated"), "large workspace");
  const job = { key, status: "completed", run: "run-1" };
  writeFileSync(file, JSON.stringify({ id, jobs: { [key]: job } }));
  let current = { id: "run-1", running: true, exit: null };
  const service = createReviewService({ home, config: CONFIG, executionFor: () => ({ current: () => current }) });
  assert.equal((await service.cleanup(id)).status, "pending"); assert.equal(existsSync(path), true);
  current = { id: "run-1", running: false, exit: 0 };
  assert.equal((await service.cleanup(id)).status, "done"); assert.equal(existsSync(path), false);
  assert.equal(existsSync(unknown), true); assert.equal(JSON.parse(readFileSync(file)).jobs[key].status, "completed");
  assert.equal((await service.cleanup(id)).status, "done");
  job.run = null; job.status = "failed"; writeFileSync(file, JSON.stringify({ id, jobs: { [key]: job } }));
  current = { id: "ambiguous-launch", running: true, exit: null };
  assert.equal((await service.cleanup(id)).status, "pending");
});

test("terminal cleanup collects exited running and launch-intent reviewers without dispatching replacements", async t => {
  for (const status of ["running", "launch-intent"]) {
    const home = mkdtempSync(join(tmpdir(), "workspace-cleanup-review-settle-")); t.after(() => rmSync(home, { recursive: true, force: true }));
    const id = "acme/widget/task", key = "a".repeat(64), root = join(home, "reviews"), file = join(root, `${reviewDigest(id)}.json`);
    const path = join(root, reviewDigest(id), key); mkdirSync(path, { recursive: true });
    const clock = makeClock(), now = clock.now();
    writeFileSync(file, JSON.stringify({ id, jobs: { [key]: { key, status, run: status === "running" ? "run-1" : null, startedAt: now, deadline: now + 60_000, evidence: {} } } }));
    const current = { id: "run-1", name: `review-${key}`, running: false, exit: 0, endedAt: now + 100 };
    const runner = { current: () => current, settle: () => current, lines: () => [], outcome: () => ({ ok: true, lastMessage: "invalid report remains a failed review" }),
      start: () => assert.fail("no replacement"), submit: () => assert.fail("no replacement"), cancel: () => assert.fail("exited process must not be cancelled") };
    const service = createReviewService({ home, config: CONFIG, executionFor: () => runner }, { clock });
    assert.equal((await service.cleanup(id)).status, "done"); assert.equal(existsSync(path), false);
    const saved = JSON.parse(readFileSync(file)).jobs[key]; assert.equal(saved.status, "incomplete"); assert.equal(saved.run, "run-1");
  }
});

test("the terminal tick records completion while cleanup retries without an agent", async () => {
  const { state, id } = seededState(); const gh = fakeGh({ pr: prFixture({ state: "MERGED" }) });
  const clock = makeClock(), runner = fakeRunner(clock); let calls = 0;
  const tick = makeTick({ config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    ownLogin: "me", runnerFor: () => runner, readPrd: () => null,
    cleanupMergedWorkspace: async () => { calls++; return { status: calls === 1 ? "pending" : "done", terminal_safe: true, reason: "transient I/O" }; } });
  await tick.tick(); assert.equal(state.get(id).state, STATES.done); assert.equal(state.get(id).workspace_cleanup.status, "pending");
  clock.advance(CONFIG.poll_seconds / 60);
  await tick.tick(); assert.equal(state.get(id).state, STATES.done); assert.equal(state.get(id).workspace_cleanup.status, "done");
  await tick.tick(); assert.equal(calls, 2); assert.equal(runner.started.length, 0);
});

test("permission-denied cleanup waits for its recorded retry instead of polling continuously", async () => {
  const { state, id } = seededState(); const gh = fakeGh({ pr: prFixture({ state: "MERGED" }) });
  const clock = makeClock(), runner = fakeRunner(clock); let calls = 0;
  const tick = makeTick({ config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    ownLogin: "me", runnerFor: () => runner, readPrd: () => null,
    cleanupMergedWorkspace: async () => {
      calls++;
      return calls === 1
        ? { status: "pending", terminal_safe: true, reason: "permission", retry_at: clock.now() + 6 * 3_600_000 }
        : { status: "done" };
    } });
  await tick.tick(); assert.equal(calls, 1); assert.equal(state.get(id).state, STATES.done); assert.equal(state.get(id).workspace_cleanup.status, "pending");
  await tick.tick(); assert.equal(calls, 1);
  clock.advance(359); await tick.tick(); assert.equal(calls, 1);
  clock.advance(1); await tick.tick(); assert.equal(calls, 2); assert.equal(state.get(id).state, STATES.done);
  assert.equal(runner.started.length, 0);
});

test("a legacy pending permission receipt is re-proved once before its old backoff and then closes safely", async () => {
  const head = "a1b2c3d", clock = makeClock(), retryAt = clock.now() + 6 * 3_600_000;
  const { state, id } = seededState({ workspace_cleanup: { status: "pending", state: "MERGED", head, pr: 142,
    reason: "workspace cleanup failed (EACCES)", retry_at: retryAt }, cleanup_check_at: retryAt });
  let calls = 0;
  const tick = makeTick({ config: CONFIG, state,
    gh: fakeGh({ pr: prFixture({ state: "MERGED", headRefOid: head }) }),
    git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => fakeRunner(clock), readPrd: () => null,
    cleanupMergedWorkspace: async () => { calls++; return { status: "pending", terminal_safe: true, state: "MERGED", head, pr: 142,
      reason: "workspace cleanup failed (EACCES)", retry_at: retryAt }; } });
  await tick.tick();
  assert.equal(calls, 1, "an unknown legacy receipt is not trusted through its old six-hour delay");
  assert.equal(state.get(id).state, STATES.done);
  assert.equal(state.get(id).workspace_cleanup.terminal_safe, true);
  await tick.tick(); assert.equal(calls, 1, "the re-proved receipt keeps its bounded retry cadence");
});

test("an unsuccessful legacy settlement reproof preserves its new retry cadence", async () => {
  const head = "a1b2c3d", clock = makeClock(), retryAt = clock.now() + 6 * 3_600_000;
  const { state, id } = seededState({ workspace_cleanup: { status: "pending", state: "MERGED", head, pr: 142,
    reason: "workspace cleanup failed (EACCES)", retry_at: retryAt }, cleanup_check_at: retryAt });
  let calls = 0;
  const tick = makeTick({ config: CONFIG, state,
    gh: fakeGh({ pr: prFixture({ state: "MERGED", headRefOid: head }) }),
    git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => fakeRunner(clock), readPrd: () => null,
    cleanupMergedWorkspace: async () => { calls++; return { status: "pending", state: "MERGED", head, pr: 142,
      reason: "author execution ledger remains unreadable", retry_at: retryAt }; } });
  await tick.tick();
  assert.equal(calls, 1, "the legacy receipt receives one immediate settlement reproof");
  assert.equal(state.get(id).state, STATES.prOpen, "an unsuccessful proof remains fail-closed");
  await tick.tick();
  assert.equal(calls, 1, "the newly attempted proof keeps its six-hour backoff");
});

test("a done task retries permission-denied cleanup when the receipt expires", async () => {
  const terminal = { state: "MERGED", head: "a1b2c3d" };
  const clock = makeClock(), retryAt = clock.now() + 6 * 3_600_000;
  const { state, id } = seededState({ state: STATES.done, completionEvidence: { terminal },
    workspace_cleanup: { status: "pending", state: "MERGED", head: terminal.head, pr: 142, retry_at: retryAt },
    cleanup_check_at: retryAt });
  let calls = 0;
  const tick = makeTick({ config: CONFIG, state,
    gh: fakeGh({ pr: prFixture({ state: "MERGED", headRefOid: terminal.head }) }),
    git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => fakeRunner(clock), readPrd: () => null,
    cleanupMergedWorkspace: async () => { calls++; return { status: "done", state: "MERGED", head: terminal.head, pr: 142 }; } });
  await tick.tick(); assert.equal(calls, 0);
  clock.advance(360); await tick.tick();
  assert.equal(calls, 1);
  assert.equal(state.get(id).workspace_cleanup.status, "done");
});

test("backfill observes at most four old tasks per tick, without provider reconciliation", async () => {
  const { state, id } = seededState({ state: STATES.done }); const initial = state.get(id);
  for (let i = 1; i < 7; i++) state.put(`${id}-${i}`, { ...initial, pr: 142 + i });
  const gh = fakeGh({ pr: prFixture({ state: "MERGED" }) }), clock = makeClock(); let cleaned = 0;
  const tick = makeTick({ config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => { throw new Error("terminal cleanup must not reconcile providers"); }, readPrd: () => null,
    cleanupMergedWorkspace: async () => { cleaned++; return { status: "done" }; } });
  await tick.tick(); assert.equal(cleaned, 4);
  await tick.tick(); assert.equal(cleaned, 7);
  await tick.tick(); assert.equal(cleaned, 7);
});

test("cleanup backfill preserves the original integration decision and meaningful activity time", async () => {
  const proof = { integration: { qualified: true, head: "a1b2c3d", reason: null } };
  const { state, id } = seededState({ state: STATES.done, activity_at: T0, completionEvidence: proof });
  const clock = makeClock(at(20)), gh = fakeGh({ pr: prFixture({ state: "MERGED" }) });
  const tick = makeTick({ config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => fakeRunner(clock), readPrd: () => null, cleanupMergedWorkspace: async () => ({ status: "done" }) });
  await tick.tick(); assert.deepEqual(state.get(id).completionEvidence, proof); assert.equal(state.get(id).activity_at, T0);
});

test("cleanup backfill retries a retained path-boundary after cleanup capability improves", async () => {
  const terminal = { state: "MERGED", head: "a1b2c3d" };
  const { state, id } = seededState({ state: STATES.done, completionEvidence: { terminal },
    workspace_cleanup: { status: "retained", code: "path-boundary", state: "MERGED", head: terminal.head, pr: 142 } });
  const clock = makeClock(); let calls = 0;
  const tick = makeTick({ config: CONFIG, state, gh: fakeGh({ pr: prFixture({ state: "MERGED", headRefOid: terminal.head }) }),
    git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => fakeRunner(clock), readPrd: () => null,
    cleanupMergedWorkspace: async () => { calls++; return { status: "done", state: "MERGED", head: terminal.head, pr: 142 }; } });
  await tick.tick();
  assert.equal(calls, 1);
  assert.equal(state.get(id).workspace_cleanup.status, "done");
});

test("cleanup backfill re-proves one legacy retryable retention after cleanup capability improves", async () => {
  const terminal = { state: "MERGED", head: "a1b2c3d" };
  const { state, id } = seededState({ state: STATES.done, completionEvidence: { terminal },
    workspace_cleanup: { status: "retained", code: "local-work", state: "MERGED", head: terminal.head, pr: 142 } });
  const clock = makeClock(); let calls = 0;
  const tick = makeTick({ config: CONFIG, state, gh: fakeGh({ pr: prFixture({ state: "MERGED", headRefOid: terminal.head }) }),
    git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => fakeRunner(clock), readPrd: () => null,
    cleanupMergedWorkspace: async () => { calls++; return { status: "done", state: "MERGED", head: terminal.head, pr: 142 }; } });
  await tick.tick();
  assert.equal(calls, 1);
  assert.equal(state.get(id).workspace_cleanup.status, "done");
});

test("settled cleanup still drains the accepted-run learning outbox after a transient store failure", async () => {
  const delivery = { repo: "acme/widget", key: "advice", runId: "accepted-run" };
  const { state, id } = seededState({ state: STATES.done, workspace_cleanup: { status: "done" }, learning_deliveries: { audit: delivery } });
  const clock = makeClock(); let locked = true, calls = 0;
  const learning = { identityFor: () => null, delivered: async () => { calls++; if (locked) throw new Error("store locked"); return { delivered: true }; } };
  const tick = makeTick({ config: CONFIG, state, gh: fakeGh(), git: fakeGit(), notify: fakeNotify(), log: silentLog, clock, learning,
    runnerFor: () => assert.fail("no provider work for a settled task"), readPrd: () => null, cleanupMergedWorkspace: async () => assert.fail("already cleaned") });
  await tick.tick(); assert.deepEqual(state.get(id).learning_deliveries.audit, delivery);
  locked = false; await tick.tick(); assert.deepEqual(state.get(id).learning_deliveries, {}); assert.equal(calls, 2);
});

test("delivery-ready tasks can observe a later merge for cleanup without restarting implementation", async () => {
  const { state, id } = seededState({ state: STATES.ready, task: { completion: { version: 1, target: "delivery_ready" } },
    completionEvidence: { delivery: { repository: "acme/widget", pr: 142, head: "a1b2c3d", base: "main", gate: { allow: true } } } });
  const gh = fakeGh(), clock = makeClock(), runner = fakeRunner(clock); let calls = 0;
  const tick = makeTick({ config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => runner, readPrd: () => null, cleanupMergedWorkspace: async () => { calls++; return { status: "done" }; } });
  await tick.tick(); assert.equal(calls, 0); assert.equal(gh.calls.filter(c => c[0] === "prView").length, 1);
  await tick.tick(); assert.equal(gh.calls.filter(c => c[0] === "prView").length, 1);
  gh.data.pr.state = "MERGED"; clock.advance(CONFIG.poll_seconds / 60);
  await tick.tick(); assert.equal(calls, 1); assert.equal(state.get(id).state, STATES.done); assert.equal(runner.started.length, 0);
});

test("an unproved merge into the approved base cannot authorize cleanup", async () => {
  const head = "a".repeat(40);
  const { state, id } = seededState({ cursor: { fixed_sha: head, since: T0 } });
  const gh = fakeGh({ pr: prFixture({ state: "MERGED", strictIdentity: true, headRefOid: head, isCrossRepository: false, mergedAt: at(2), mergeCommit: { oid: "f".repeat(40) } }) });
  gh.containsCommit = async () => false;
  const clock = makeClock(); let calls = 0;
  const tick = makeTick({ config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => fakeRunner(clock), readPrd: () => null, cleanupMergedWorkspace: async () => { calls++; return { status: "done" }; } });
  await tick.tick(); assert.equal(calls, 0); assert.equal(state.get(id).reason, "pr-identity");
});

test("a maintainer push and merge between polls closes the task with the observed head", async () => {
  const head = "b".repeat(40), merge = "f".repeat(40);
  const { state, id } = seededState({ state: STATES.needsHuman, reason: "base-repair-review",
    base_repair: { status: "blocked" }, cursor: { fixed_sha: "a".repeat(40), since: T0 } });
  const gh = fakeGh({ pr: prFixture({ state: "MERGED", strictIdentity: true, headRefOid: head,
    isCrossRepository: false, mergedAt: at(2), mergeCommit: { oid: merge } }) });
  let calls = 0, ancestry = 0;
  gh.containsCommit = async (_repo, _base, sha) => { ancestry++; assert.equal(sha, merge); return true; };
  const clock = makeClock(), runner = fakeRunner(clock);
  const tick = makeTick({ config: CONFIG, state, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog, clock,
    runnerFor: () => runner, readPrd: () => null,
    cleanupMergedWorkspace: async () => { calls++; return { status: "retained", reason: "unpublished work" }; } });
  await tick.tick();
  const entry = state.get(id);
  assert.equal(entry.state, STATES.done); assert.equal(entry.reason, null);
  assert.equal(entry.completionEvidence.terminal.head, head);
  assert.equal(entry.completionEvidence.integration.qualified, false);
  assert.equal(entry.cursor.fixed_sha, "a".repeat(40), "observing a merge must not rewrite the author cursor");
  assert.equal(entry.workspace_cleanup.status, "retained");
  assert.equal(calls, 1); assert.equal(ancestry, 1); assert.equal(runner.started.length, 0);
});
