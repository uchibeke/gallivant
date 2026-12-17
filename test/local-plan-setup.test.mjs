import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { mount, serve } from "../lib/commands/serve.mjs";
import { requireAccessDenied } from "../lib/access_denial.mjs";
import { queueChain } from "../lib/chains.mjs";
import { makeExecution } from "../lib/execution.mjs";
import { dispatchCapacity } from "../lib/dispatch_capacity.mjs";
import { dispatchablePlan } from "../lib/dependency_plan_runtime.mjs";
import { recoveryDigest as digest } from "../lib/recovery_digest.mjs";
import { grantPlanCheckout, localWorkerAuthorCommand, localWorkerCommand, planSocketPath } from "../lib/local_plan_boundary.mjs";
import { callLocalPlans, makeLocalPlans, setupLocalPlans } from "../lib/local_plan_service.mjs";
import { planOperator } from "../lib/operator_intent.mjs";
import { makeGit } from "../lib/git.mjs";
import { buildRun } from "../lib/harness.mjs";
import { readJson, writeJsonAtomic } from "../lib/fs.mjs";
import { writeRepositoryText } from "../lib/repository_files.mjs";
import { makeRunner } from "../lib/run.mjs";
import { makeState } from "../lib/state.mjs";
import { CONFIG, GOOD_PRD, fakeGh, harnessBin, silentLog } from "./helpers.mjs";

const REPO = "acme/widget", OTHER = "acme/other";
const cli = fileURLToPath(new URL("../bin/gallivant.mjs", import.meta.url));
const exec = promisify(execFile);
const write = (path, bytes) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes); };

test("worker qualification accepts kernel and read-only filesystem denial codes", () => {
  for (const code of ["EACCES", "EPERM", "EROFS"]) {
    assert.doesNotThrow(() => requireAccessDenied(() => { throw Object.assign(new Error(code), { code }); }, "not denied"));
  }
  assert.throws(() => requireAccessDenied(() => {}, "write was allowed"), /write was allowed/);
  assert.throws(() => requireAccessDenied(() => { throw Object.assign(new Error("I/O failure"), { code: "EIO" }); }, "unexpected failure"), /unexpected failure/);
});

test("checkout overlays prepare named access for new files and parent directories on retry", t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "lp-overlay-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const prepared = [];
  let fail = false;
  const git = makeGit({ worktreeBoundary: { overlayAccess: checkout => {
    assert.equal(checkout, root);
    return (fd, file) => {
      const item = fstatSync(fd);
      assert.equal(item.uid, process.getuid());
      if (item.isDirectory()) prepared.push(file);
      else {
        assert.ok(item.isFile());
        assert.equal(item.nlink, 1);
        if (fail) throw new Error("fixture ACL write failed");
        prepared.push(readFileSync(file, "utf8"));
      }
    };
  } } });
  const rel = "new/nested/source.md", options = git.overlayOptions?.(root);
  const parent = join(root, "new", "nested");
  // An older coordinator may already have created the first parent with a
  // restrictive mask. Both it and the missing nested directory need access.
  mkdirSync(join(root, "new"), { mode: 0o755 });
  writeRepositoryText(root, rel, "approved", options);
  assert.deepEqual(prepared, [join(root, "new"), parent, "approved"]);
  fail = true;
  assert.throws(() => writeRepositoryText(root, rel, "replacement", options), /ACL write failed/);
  assert.deepEqual(readdirSync(parent), ["source.md"]);
  assert.equal(readFileSync(join(root, rel), "utf8"), "approved");
  fail = false;
  writeRepositoryText(root, rel, "replacement", options);
  assert.equal(readFileSync(join(root, rel), "utf8"), "replacement");
  assert.equal(prepared.at(-1), "replacement");
});

function fixture(t) {
  // Keep the Unix pathname short on both production platforms.
  const root = mkdtempSync(join(realpathSync(tmpdir()), "lp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"), checkout = join(root, "repo"), worktrees = join(root, "work");
  for (const path of [home, checkout, worktrees]) mkdirSync(path, { mode: 0o700 });
  const git = (...args) => execFileSync("git", args, { cwd: checkout, timeout: 5000, encoding: "utf8" }).trim();
  git("init", "-q", "--initial-branch=main");
  git("remote", "add", "origin", `https://github.com/${REPO}.git`);
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Base", "--allow-empty");
  const base = git("rev-parse", "HEAD");
  const configFile = join(home, "config.json");
  const raw = { ...structuredClone(CONFIG), home, worktrees, harness: { codex: { bin: harnessBin(home) } },
    repos: [REPO, OTHER], github_token_file: join(home, "git-token"), dispatch_capacity: { authors: 1, per_repository: 3, preparations: 2 } };
  writeJsonAtomic(configFile, raw);
  write(raw.github_token_file, "fixture-secret");
  const calls = [];
  const gh = { ...fakeGh(), user: async () => { calls.push("host-user"); return "operator"; },
    repoInfo: async () => { calls.push("host-repo"); return { nameWithOwner: REPO, defaultBranch: "main", repositoryId: "fixture-stable-id" }; },
    branchExists: async () => true, refSha: async () => base, fileAtStrict: async () => null };
  let fingerprint = "fixture-artifact-v1", policy = "fixture-worker-policy-v1", failure = null, time = Date.now();
  const account = { uid: process.getuid() + 1000, home: join(root, "worker-home"), groups: [1234] };
  // This seam supplies synthetic observations. Native qualification uses the
  // fixed executable, real account and kernel-denial probe in the package.
  const boundary = {
    specFor: (_ctx, worker) => {
      if (worker !== "plan-worker") throw Object.assign(new Error("Provision a dedicated worker account first."), { code: "PLAN_QUALIFICATION" });
      return { root: home, worktrees, worker, routes: _ctx.config.harness, path: "/usr/bin:/bin", fingerprint,
        policyFingerprint: digest([policy, _ctx.config.harness]) };
    },
    probe: async (_spec, { socket }) => {
      calls.push(socket ? "worker-socket-probe" : "worker-preflight");
      if (failure) throw Object.assign(new Error(failure), { code: "PLAN_QUALIFICATION" });
      if (socket) assert.equal(socket, planSocketPath(home));
      return structuredClone(account);
    },
    harnessCheck: async provider => { calls.push(`${provider}-version-sign-in`); return { ok: true }; },
    clearCheckout: async (_spec, selected, path, proof) => {
      calls.push("worker-checkout-cleanup");
      assert.deepEqual(selected, account);
      const stat = lstatSync(path);
      assert.equal(stat.dev, proof.dev); assert.equal(stat.ino, proof.ino);
      for (const name of readdirSync(path)) rmSync(join(path, name), { recursive: true, force: true });
      return { version: 1, path, dev: proof.dev, ino: proof.ino, cleared: 1 };
    },
    clock: { now: () => time },
  };
  const context = () => ({ home, config: readJson(configFile), state: makeState(home), log: silentLog, gh, host: gh, git: makeGit({ config: raw }), planInputs: { directory: checkout } });
  const setup = options => setupLocalPlans(context(), options, boundary);
  const service = async () => {
    const ctx = context();
    ctx.localPlans = makeLocalPlans(ctx, boundary);
    ctx.planOperatorForRequest = ctx.localPlans.operatorForRequest;
    ctx.planAuthority = ctx.localPlans.dispatchAuthority;
    const close = await ctx.localPlans.listen();
    return { ctx, close };
  };
  const installedCli = (...args) => exec(process.execPath, [cli, "plan", ...args], { cwd: checkout, env: { ...process.env, GALLIVANT_HOME: home }, timeout: 12_000 });
  const manifest = (name, tasks = ["initial", "left", "right", "final"]) => {
    for (const id of tasks) write(join(checkout, `docs/prds/${id}.md`), GOOD_PRD);
    const leaf = (id, indent) => `${indent}- id: ${id}\n${indent}  type: task\n${indent}  repository: repo\n${indent}  prd: docs/prds/${id}.md\n`;
    const file = `${name}.yaml`;
    write(join(checkout, file), `version: 1\nname: ${name}\nrepositories:\n  repo: { repository: ${REPO}, checkout: ., base: main }\nnodes:\n  - id: delivery\n    type: group\n    mode: sequence\n    children:\n${leaf(tasks[0], "      ")}      - id: fan\n        type: group\n        mode: parallel\n        file: ${name}-parallel.yaml\n${leaf(tasks[3], "      ")}`);
    write(join(checkout, `${name}-parallel.yaml`), `version: 1\nchildren:\n${leaf(tasks[1], "  ")}${leaf(tasks[2], "  ")}`);
    return file;
  };
  return { home, checkout, configFile, raw, calls, boundary, context, setup, service, installedCli, manifest, account,
    changeArtifact: value => { fingerprint = value; }, changePolicy: value => { policy = value; },
    refuseProbe: value => { failure = value; }, expire: ms => { time += ms; } };
}

test("terminal cleanup uses the qualified worker for generated descendants and leaves root removal to the coordinator", async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const checkout = join(f.raw.worktrees, "acme", "widget", "settled");
  mkdirSync(join(checkout, "web", ".next", "atomic-output"), { recursive: true });
  writeFileSync(join(checkout, "web", ".next", "atomic-output", "page.js"), "generated");
  const root = realpathSync(f.raw.worktrees), rootStat = lstatSync(root), item = lstatSync(checkout);
  const proof = { root, rootIno: rootStat.ino, path: realpathSync(checkout), dev: item.dev, ino: item.ino };

  await makeLocalPlans(f.context(), f.boundary).removeWorkspaceDirectory(checkout, { recursive: true, force: true }, proof);

  assert.equal(existsSync(checkout), false);
  assert.equal(f.calls.filter(call => call === "worker-checkout-cleanup").length, 1,
    "the worker-owned cleanup path must run before coordinator root removal");
});

test("coordinator refuses a checkout root replaced after worker cleanup", async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const checkout = join(f.raw.worktrees, "acme", "widget", "replaced");
  mkdirSync(checkout, { recursive: true });
  const root = realpathSync(f.raw.worktrees), rootStat = lstatSync(root), item = lstatSync(checkout);
  const proof = { root, rootIno: rootStat.ino, path: realpathSync(checkout), dev: item.dev, ino: item.ino };
  f.boundary.clearCheckout = async () => {
    rmSync(checkout, { recursive: true, force: true });
    mkdirSync(checkout);
    writeFileSync(join(checkout, "replacement"), "preserve");
  };

  await assert.rejects(makeLocalPlans(f.context(), f.boundary).removeWorkspaceDirectory(
    checkout, { recursive: true, force: true }, proof), { code: "CLEANUP_BOUNDARY" });
  assert.equal(readFileSync(join(checkout, "replacement"), "utf8"), "preserve");
});

test("Linux checkout overlays restore the worker's effective POSIX ACL", {
  skip: process.platform !== "linux" || !existsSync("/usr/bin/setfacl") || !existsSync("/usr/bin/getfacl"),
}, async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const { worktrees } = f.raw, checkout = join(worktrees, "acme", "widget", "overlay");
  mkdirSync(dirname(checkout), { recursive: true, mode: 0o755 });
  await grantPlanCheckout({ worktrees }, f.account, checkout);
  const git = makeGit({ worktreeBoundary: makeLocalPlans(f.context(), f.boundary).gitBoundary });
  const effective = rel => {
    const acl = execFileSync("/usr/bin/getfacl", ["-acn", "--", join(checkout, rel)], { encoding: "utf8", timeout: 4000 });
    const entry = acl.split("\n").find(line => line.startsWith(`user:${f.account.uid}:`));
    assert.ok(entry, `no worker ACL on ${rel}`);
    return entry.split("#effective:")[1]?.trim() ?? entry.split(":")[2].trim();
  };
  writeRepositoryText(checkout, "old/source.md", "before enrollment fix");
  assert.equal(effective("old"), "r-x");
  assert.equal(effective("old/source.md"), "r--");
  const options = git.overlayOptions(checkout);
  writeRepositoryText(checkout, "old/source.md", "restored", options);
  writeRepositoryText(checkout, "old/new/tool.sh", "#!/bin/sh\n", { ...options, mode: 0o755 });
  assert.equal(effective("old"), "rwx");
  assert.equal(effective("old/source.md"), "rw-");
  assert.equal(effective("old/new"), "rwx");
  assert.equal(effective("old/new/tool.sh"), "rwx");
  assert.equal(git.overlayOptions(f.home).grantAccess, undefined);
});

test("setup check does no writes and enrollment preserves the home, linear queue, credential and author ceilings", async t => {
  const f = fixture(t), ctx = f.context();
  const paths = ["legacy-first", "legacy-second"].map(name => join(f.checkout, `docs/prds/${name}.md`));
  for (const path of paths) write(path, GOOD_PRD);
  await queueChain(ctx, { name: "already-queued", paths });
  const registry = readFileSync(ctx.state.file), previous = readFileSync(f.configFile), files = readdirSync(f.home);
  const check = await f.setup({ check: true, worker: "plan-worker" });
  assert.deepEqual(check.host, ["github.com"]);
  assert.equal(check.worker.modelAccess, "unverified");
  assert.equal(check.approvalAccess, "unavailable");
  assert.equal(check.capacity.graph_authors, 0);
  assert.match(check.prerequisite, /enroll/);
  assert.deepEqual(readFileSync(f.configFile), previous);
  assert.deepEqual(readFileSync(ctx.state.file), registry);
  assert.deepEqual(readdirSync(f.home), files);
  const result = await f.setup({ worker: "plan-worker" });
  assert.equal(result.changed, true);
  assert.equal(result.reload, true);
  assert.equal(result.capacity.graph_authors, 1);
  assert.equal(result.capacity.graph_per_repository, 1);
  assert.deepEqual(readJson(f.configFile).dispatch_capacity, { authors: 1, per_repository: 3, preparations: 2, graph_authors: 1, graph_per_repository: 1 });
  assert.equal(readFileSync(f.raw.github_token_file, "utf8"), "fixture-secret");
  assert.deepEqual(readFileSync(ctx.state.file), registry);
  const enrolled = readFileSync(f.configFile);
  const repeat = await f.setup({});
  assert.equal(repeat.owner, result.owner);
  assert.equal(repeat.changed, false);
  assert.deepEqual(readFileSync(f.configFile), enrolled);
  assert.equal(existsSync(planSocketPath(f.home)), false);
});

test("CLI queue binds the nested YAML, expiry and durable receipt while the dashboard is closed", async t => {
  const f = fixture(t);
  assert.equal((await f.setup({ worker: "plan-worker" })).changed, true);
  const file = f.manifest("diamond");
  let server = await f.service();
  t.after(() => server.close());
  const preview = async () => JSON.parse((await f.installedCli("preview", file)).stdout);
  const view = await preview();
  assert.equal(view.graph.edges.length, 4);
  assert.equal(view.observation.canQueue, true);
  assert.equal(existsSync(server.ctx.state.file), false);
  await assert.rejects(f.installedCli("queue", file), /supply its exact approval digest/);
  f.expire(15 * 60_000);
  await assert.rejects(f.installedCli("queue", file, "--approve", view.approvalDigest), /changed/);
  const current = await preview();
  const prd = join(f.checkout, "docs/prds/left.md");
  writeFileSync(prd, `${GOOD_PRD}\nEdited after approval.\n`);
  await assert.rejects(f.installedCli("queue", file, "--approve", current.approvalDigest), /changed/);
  writeFileSync(prd, GOOD_PRD);
  const receipt = JSON.parse((await f.installedCli("queue", file, "--approve", current.approvalDigest)).stdout);
  assert.equal(receipt.planLink, `/plans?plan=${receipt.instanceId}`);
  assert.equal(receipt.status, "active");
  assert.equal(server.ctx.state.graphPlans().length, 1);
  const bytes = readFileSync(server.ctx.state.file);
  assert.throws(() => planOperator(server.ctx.state.file, server.ctx.planAuthority), { code: "PLAN_AUTHORITY" });
  const launch = readJson(f.configFile).local_plan.launch;
  assert.equal(planOperator(server.ctx.state.file, server.ctx.planAuthority, { dispatch: true }).isolation.launchDigest, launch);
  await server.close();
  server = await f.service();
  f.expire(15 * 60_000);
  const before = f.calls.filter(call => call === "host-repo").length;
  assert.deepEqual(JSON.parse((await f.installedCli("queue", "lost-source.yaml", "--approve", current.approvalDigest)).stdout), receipt);
  assert.deepEqual(readFileSync(server.ctx.state.file), bytes);
  assert.equal(f.calls.filter(call => call === "host-repo").length, before);
});

test("launch, grant and boundary drift stop admission while retaining the original approval", async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const file = f.manifest("retained"), input = { file, options: { directory: f.checkout } };
  const { ctx, close } = await f.service(); t.after(close);
  const preview = await callLocalPlans(f.home, { op: "preview", ...input });
  const approve = preview.approvalDigest;
  const command = { op: "control", action: "queue", stage: "confirm", requestId: approve, approve, input };
  f.refuseProbe("Worker can reach protected coordinator state.");
  await assert.rejects(callLocalPlans(f.home, command), { code: "PLAN_QUALIFICATION" });
  assert.equal(existsSync(ctx.state.file), false);
  f.refuseProbe(null);
  const saved = await callLocalPlans(f.home, command);
  const old = readJson(f.configFile), before = readFileSync(ctx.state.file);
  f.changeArtifact("fixture-artifact-v2");
  await assert.rejects(ctx.localPlans.refresh(), /runtime changed/);
  await assert.rejects(callLocalPlans(f.home, command), { code: "PLAN_QUALIFICATION" });
  f.changeArtifact("fixture-artifact-v1");
  writeJsonAtomic(f.configFile, { ...old, repos: [OTHER] });
  await assert.rejects(ctx.localPlans.refresh(), { code: "PLAN_QUALIFICATION" });
  assert.deepEqual(readFileSync(ctx.state.file), before);
  const { local_plan: _enrollment, ...unmanaged } = old;
  writeJsonAtomic(f.configFile, unmanaged);
  const restarted = makeLocalPlans(f.context(), f.boundary);
  assert.throws(() => restarted.authorLaunch("codex", { plan: { instanceId: saved.instanceId } }, f.raw.harness.codex.bin, [], {}), { code: "PLAN_QUALIFICATION", dispatchNotSent: true });
  writeJsonAtomic(f.configFile, old);
  assert.deepEqual(await callLocalPlans(f.home, command), saved);
});

function authorLaunch(f, service, instanceId, cwd, session = "saved-thread") {
  return service.ctx.localPlans.authorLaunch("codex", { plan: { instanceId } }, f.raw.harness.codex.bin,
    ["exec", "resume", session], { cwd, env: {} });
}

test("a qualified package upgrade preserves admitted plans and invalidates unconfirmed reviews", async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const initial = readJson(f.configFile).local_plan;
  let server = await f.service();
  t.after(() => server.close());
  const queue = async (name, args) => {
    const { approvalDigest } = await callLocalPlans(f.home, { op: "preview", ...args });
    return { op: "control", action: "queue", requestId: name, stage: "confirm", approve: approvalDigest, input: args };
  };
  const command = await queue("preserved", { file: f.manifest("preserved"), options: { directory: f.checkout } });
  const admitted = await callLocalPlans(f.home, command);
  const pending = await queue("pending", { file: f.manifest("pending", ["one", "two", "three", "four"]),
    options: { directory: f.checkout } });
  const cwd = join(f.raw.worktrees, REPO, "initial");
  mkdirSync(cwd, { recursive: true });
  const launch = await authorLaunch(f, server, admitted.instanceId, cwd);
  const registry = readFileSync(server.ctx.state.file);
  f.changeArtifact("fixture-artifact-v2");
  await assert.rejects(authorLaunch(f, server, admitted.instanceId, cwd), { code: "PLAN_QUALIFICATION", dispatchNotSent: true });
  await server.close();
  await f.setup({});
  const upgraded = readJson(f.configFile).local_plan;
  assert.notEqual(upgraded.launch, initial.launch);
  assert.equal(upgraded.planPolicy, initial.planPolicy);
  server = await f.service();
  assert.deepEqual(await authorLaunch(f, server, admitted.instanceId, cwd), launch);
  assert.deepEqual(await callLocalPlans(f.home, command), admitted);
  await assert.rejects(callLocalPlans(f.home, pending), { code: "PLAN_STALE" });
  assert.deepEqual(readFileSync(server.ctx.state.file), registry);

  await server.close();
  f.changePolicy("fixture-worker-policy-v2");
  f.changeArtifact("fixture-artifact-v3");
  await f.setup({});
  server = await f.service();
  await assert.rejects(authorLaunch(f, server, admitted.instanceId, cwd), /plan requalify/);
  assert.deepEqual(readFileSync(server.ctx.state.file), registry);
});

test("a reviewed legacy requalification preserves the admitted task, hold and future cancellation", async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const saved = readJson(f.configFile);
  const { planPolicy: _policy, ...legacy } = saved.local_plan;
  writeJsonAtomic(f.configFile, { ...saved, local_plan: legacy });
  let server = await f.service();
  t.after(() => server.close());
  const input = { file: f.manifest("legacy-author"), options: { directory: f.checkout } };
  const { approvalDigest } = await callLocalPlans(f.home, { op: "preview", ...input });
  const { instanceId } = await callLocalPlans(f.home, { op: "control", action: "queue", stage: "confirm",
    requestId: "legacy-queue", approve: approvalDigest, input });
  const { ctx } = server, plan = ctx.state.graphPlan(instanceId);
  assert.equal(plan.approval.bindings.operator.launch, legacy.launch);
  const leaf = plan.approval.graph.nodes.find(node => node.id === "delivery/initial");
  const cwd = join(f.raw.worktrees, REPO, "initial"), session = "original-codex-session";
  mkdirSync(cwd, { recursive: true });
  const claim = ctx.state.claimStart(leaf.taskId, null, null, { repo: REPO, limits: dispatchCapacity(ctx.config),
    graph: { instanceId, node: leaf.id, approval: approvalDigest, generation: 0, authority: ctx.planAuthority,
      holds: ctx.state.graphHolds(plan, leaf), dependencies: digest([]) } });
  ctx.state.putStarted(leaf.taskId, { repo: REPO, base: "main", branch: "work/initial", state: "needs-human", reason: "no-pr",
    harness: "codex", worktree: cwd, session, plan: claim.plan, iteration: 2, last: { run: "original-run", exit: 0 } }, claim.token);
  const hold = { op: "control", action: "hold", stage: "review", plan: instanceId, group: "delivery/fan", requestId: "keep-hold" };
  const held = await callLocalPlans(f.home, hold);
  await callLocalPlans(f.home, { ...hold, stage: "confirm", approve: held.revision });
  const previous = ctx.state.load();
  await server.close();
  f.changeArtifact("fixture-artifact-v2");
  await f.setup({});
  server = await f.service();
  await assert.rejects(authorLaunch(f, server, instanceId, cwd, session), /plan requalify/);

  const enrollment = readJson(f.configFile);
  const request = ["requalify", instanceId, "--request-id", "renew-legacy"];
  await server.close();
  writeJsonAtomic(f.configFile, { ...enrollment, local_plan: { ...enrollment.local_plan, key: "7".repeat(64) } });
  server = await f.service();
  await assert.rejects(f.installedCli(...request), /control is unavailable or access is not authorized/);
  assert.deepEqual(server.ctx.state.load(), previous);
  await server.close();
  writeJsonAtomic(f.configFile, enrollment);
  server = await f.service();

  const review = async () => JSON.parse((await f.installedCli(...request)).stdout);
  const first = await review();
  assert.deepEqual(first.scope.repositories, [REPO]);
  assert.equal(first.scope.approval.before, approvalDigest);
  assert.equal(first.scope.policy.before, legacy.launch);
  assert.equal(first.scope.policy.after, enrollment.local_plan.planPolicy);
  const sessionToken = JSON.parse((await f.installedCli("session", "--repo", REPO)).stdout).session;
  const fromTracker = server.ctx.localPlans.operatorForRequest({ headers: { authorization: `Bearer ${sessionToken}` } });
  assert.equal(planOperator(server.ctx.state.file, fromTracker).grant({ action: "requalify", scope: plan.scope }), null);
  const cancel = { op: "control", action: "cancel", plan: instanceId, requestId: "cancel-future", stage: "review" };
  const cancelled = await callLocalPlans(f.home, cancel);
  assert.deepEqual(cancelled.scope.admitted, [leaf.id]);
  await callLocalPlans(f.home, { ...cancel, stage: "confirm", approve: cancelled.revision });
  const cancelledRegistry = server.ctx.state.load();
  const beforeRenewal = server.ctx.state.graphPlan(instanceId);
  assert.equal(beforeRenewal.control.status, "cancelled");
  assert.equal(beforeRenewal.control.future.status, "cancelled");
  await assert.rejects(f.installedCli(...request, "--approve", first.revision), /changed/);
  const expiring = await review();
  f.expire(15 * 60_000);
  await assert.rejects(f.installedCli(...request, "--approve", expiring.revision), /changed/);
  assert.deepEqual(server.ctx.state.load(), cancelledRegistry);
  const fresh = await review();
  const confirm = async () => JSON.parse((await f.installedCli(...request, "--approve", fresh.revision)).stdout);
  const applied = await confirm();
  assert.deepEqual(await confirm(), applied);
  assert.equal(applied.approvalDigest, fresh.scope.approval.after);
  assert.equal(applied.instanceId, instanceId);
  const after = server.ctx.state.load(), renewed = server.ctx.state.graphPlan(instanceId);
  assert.deepEqual(after.entries, cancelledRegistry.entries);
  assert.deepEqual(after.starts, cancelledRegistry.starts);
  assert.deepEqual(after.dispatch, cancelledRegistry.dispatch);
  assert.deepEqual(after.plans.blobs, cancelledRegistry.plans.blobs);
  assert.deepEqual(renewed.approval.sources, plan.approval.sources);
  assert.deepEqual(renewed.approval.nodeContracts, plan.approval.nodeContracts);
  assert.deepEqual(renewed.approval.bindings.limits, plan.approval.bindings.limits);
  assert.deepEqual(renewed.runtime, beforeRenewal.runtime);
  assert.deepEqual(renewed.control, { ...beforeRenewal.control, generation: beforeRenewal.control.generation + 1 });
  assert.equal(dispatchablePlan(renewed), false);
  assert.ok((await authorLaunch(f, server, instanceId, cwd, session)).args.includes(session));
});

test("a cancelled plan without an admitted task cannot renew execution approval", async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const { ctx, close } = await f.service();
  t.after(close);
  const input = { file: f.manifest("cancelled-empty"), options: { directory: f.checkout } };
  const { approvalDigest } = await callLocalPlans(f.home, { op: "preview", ...input });
  const { instanceId } = await callLocalPlans(f.home, { op: "control", action: "queue", stage: "confirm",
    requestId: "queue-empty", approve: approvalDigest, input });
  const plan = ctx.state.graphPlan(instanceId);
  const leaf = plan.approval.graph.nodes.find(node => node.id === "delivery/initial");
  ctx.state.claimStart(leaf.taskId, null, null, { repo: REPO, limits: dispatchCapacity(ctx.config),
    graph: { instanceId, node: leaf.id, approval: approvalDigest, generation: 0, authority: ctx.planAuthority,
      holds: ctx.state.graphHolds(plan, leaf), dependencies: digest([]) } });
  const cancel = { op: "control", action: "cancel", plan: instanceId, requestId: "cancel-empty", stage: "review" };
  const review = await callLocalPlans(f.home, cancel);
  assert.deepEqual(review.scope.admitted, []);
  await callLocalPlans(f.home, { ...cancel, stage: "confirm", approve: review.revision });
  const before = ctx.state.load();
  await assert.rejects(callLocalPlans(f.home, { ...cancel, action: "requalify", requestId: "renew-empty" }), {
    code: "PLAN_CONTROL", message: /active plan or a cancelled plan with admitted tasks/,
  });
  assert.deepEqual(ctx.state.load(), before);
});

test("qualification changes during worker launch preparation refuse dispatch before spawn", async t => {
  const root = mkdtempSync(join(tmpdir(), "lp-launch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let qualified = true;
  const runner = makeRunner(root, { launch: async (cmd, args, { cwd, executionKind }) => {
    assert.equal(executionKind, "implementation");
    qualified = false;
    return { cmd, args, options: { cwd } };
  } });
  const service = makeExecution({ root, taskId: REPO + "/launch-guard", provider: "codex", runner });
  const operationId = "approved-start";
  const start = service.submit({ operationId, kind: "implementation", name: "fixture",
    spec: { cmd: process.execPath, args: ["-e", "process.exit(0)"], options: { cwd: root } },
    allowance: { remainingUsd: 1, reservedUsd: 0.1 } }, () => {
    if (!qualified) throw Object.assign(new Error("Qualification changed."), { code: "PLAN_QUALIFICATION" });
  });
  await assert.rejects(start, { code: "PLAN_QUALIFICATION", dispatchNotSent: true });
  const ledger = service.state();
  assert.equal(ledger.current, null);
  assert.deepEqual(ledger.operations, {});
  assert.equal(ledger.allowance, undefined);
  assert.equal(ledger.dispatchRefusals.length, 1);
  const [refusal] = ledger.dispatchRefusals;
  assert.equal(refusal.operationId, operationId);
  assert.equal(existsSync(runner.dirOf(refusal.runId)), false);
  assert.equal(existsSync(join(root, "latest-run")), false);
});

test("standalone and mounted trackers require a scoped session issued by the local service", async t => {
  const f = fixture(t);
  await f.setup({ worker: "plan-worker" });
  const service = await f.service(); t.after(service.close);
  const file = f.manifest("shared"), input = { file, options: { directory: f.checkout } };
  const { approvalDigest: approve } = await callLocalPlans(f.home, { op: "preview", ...input });
  const admission = await callLocalPlans(f.home, { op: "control", action: "queue", stage: "confirm", requestId: approve, approve, input });
  const pendingFile = f.manifest("pending-shared", ["prepare", "check", "build", "release"]);
  const preview = JSON.parse((await f.installedCli("preview", pendingFile)).stdout);
  const pending = JSON.parse((await f.installedCli("request", pendingFile, "--approve", preview.approvalDigest,
    "--request-id", preview.requestId)).stdout);
  assert.equal(pending.status, "pending");
  assert.equal(service.ctx.state.graphPlans().length, 1);
  const approvalCommand = { action: "queue", stage: "approve", requestId: pending.requestId, approve: pending.revision };
  await assert.rejects(callLocalPlans(f.home, { op: "control", ...approvalCommand }), { code: "PLAN_CONSENT" });
  await assert.rejects(f.installedCli("approve", pending.requestId, "--approve", pending.revision), error =>
    error.code === 1 && JSON.parse(error.stdout).approvalLink === pending.approvalLink);
  const ctx = f.context();
  ctx.localPlans = makeLocalPlans(ctx, f.boundary);
  ctx.planOperatorForRequest = ctx.localPlans.operatorForRequest;
  const mounted = mount(ctx, { base: "/work" });
  const server = createServer((req, res) => mounted.handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const standalone = await serve(ctx, { port: 0 });
  t.after(async () => {
    for (const s of [standalone, server]) { s.closeAllConnections(); await new Promise(resolve => s.close(resolve)); }
  });
  const session = async repo => {
    const { stdout } = await f.installedCli("session", "--repo", repo);
    const report = JSON.parse(stdout);
    assert.deepEqual(report.repositories, [repo]);
    assert.equal(stdout, `${JSON.stringify(report)}\n`);
    return report.session;
  };
  const valid = await session(REPO), outside = await session(OTHER);
  let receipt;
  for (const [instance, prefix] of [[server, "/work"], [standalone, ""]]) {
    const origin = `http://127.0.0.1:${instance.address().port}`, url = origin + prefix;
    const auth = session => ({ authorization: `Bearer ${session}` });
    const post = (command, headers) => fetch(`${url}/api/plan/control`, { method: "POST", headers: { origin, "content-type": "application/json", ...headers }, body: JSON.stringify(command) });
    const command = { plan: admission.instanceId, action: prefix ? "hold" : "unhold", stage: "review", requestId: prefix ? "from-mount" : "from-standalone" };
    assert.equal((await post(command, { "x-gallivant-token": "copied", "x-plan-qualified": "true" })).status, 403);
    assert.equal((await fetch(`${url}/api/plan?plan=${admission.instanceId}`, { headers: auth(outside) })).status, 403);
    const challenge = await fetch(`${url}/plan-session`);
    assert.equal(challenge.status, 401);
    assert.match(challenge.headers.get("www-authenticate"), /^Basic realm=/);
    const headers = { authorization: `Basic ${Buffer.from(`operator:${valid}`).toString("base64")}` };
    const signIn = await fetch(`${url}/plan-session?approval=${pending.requestId}`, { redirect: "manual", headers });
    assert.equal(signIn.status, 303);
    assert.equal(signIn.headers.get("set-cookie"), null);
    assert.equal(signIn.headers.get("location"), prefix + pending.approvalLink);
    const page = await (await fetch(`${url}/plans?plan=${admission.instanceId}`, { headers })).text();
    headers["x-gallivant-token"] = page.match(/data-token="([a-f0-9]+)"/)?.[1];
    assert.ok(headers["x-gallivant-token"], prefix);
    const review = await post(command, headers);
    assert.equal(review.status, 200, await review.clone().text());
    const confirm = await post({ ...command, stage: "confirm", approve: (await review.json()).revision }, headers);
    assert.equal(confirm.status, 200, await confirm.clone().text());
    assert.equal((await confirm.json()).status, "applied");
    const accepted = await post(approvalCommand, headers);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    const result = await accepted.json();
    receipt ??= result.receipt;
    assert.deepEqual(result.receipt, receipt);
    assert.equal(result.planLink, `${prefix}/plans?plan=${receipt.instanceId}`);
  }
  assert.deepEqual(JSON.parse((await f.installedCli("approve", pending.requestId, "--approve", pending.revision)).stdout).receipt, receipt);
  f.expire(31 * 60_000);
  const expired = await fetch(`http://127.0.0.1:${standalone.address().port}/api/plan?plan=${admission.instanceId}`, { headers: { authorization: `Bearer ${valid}` } });
  assert.equal(expired.status, 403);
});

test("persistent browser login survives API expiry and reload, but not logout; dispatch and approval windows stay separate", async t => {
  const f = fixture(t); await f.setup({ worker: "plan-worker" });
  const service = await f.service(); t.after(service.close);
  const input = { file: f.manifest("persistent"), options: { directory: f.checkout } };
  const preview = await callLocalPlans(f.home, { op: "preview", ...input });
  const browser = JSON.parse((await f.installedCli("login", "--repo", REPO)).stdout);
  const other = JSON.parse((await f.installedCli("login", "--repo", OTHER)).stdout);
  const api = JSON.parse((await f.installedCli("session", "--repo", REPO)).stdout);
  const headers = { authorization: `Basic ${Buffer.from(`operator:${browser.session}`).toString("base64")}` };
  const start = async () => {
    const ctx = f.context(); ctx.localPlans = makeLocalPlans(ctx, f.boundary);
    ctx.planOperatorForRequest = ctx.localPlans.operatorForRequest;
    const server = await serve(ctx, { port: 0 });
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    return { ctx, origin: `http://127.0.0.1:${server.address().port}` };
  };
  let web = await start();
  assert.equal((await fetch(web.origin + "/tasks")).status, 401);
  assert.equal((await fetch(web.origin + "/api/session", { headers: { authorization: `Bearer ${browser.session}` } })).status, 401);
  const first = await (await fetch(web.origin + "/api/session", { headers })).json();
  assert.equal(first.kind, "browser"); assert.equal(first.canSignOut, true);
  assert.equal(first.expiresAt, browser.expiresAt);
  f.expire(31 * 60_000);
  web = await start();
  const status = await fetch(web.origin + "/api/session", { headers }); assert.equal(status.status, 200);
  const active = await status.json();
  assert.equal(active.expiresAt, browser.expiresAt);
  assert.equal((await fetch(web.origin + "/api/session", { headers: { authorization: `Bearer ${api.session}` } })).status, 401);
  await assert.rejects(callLocalPlans(f.home, { op: "control", action: "queue", stage: "confirm", requestId: preview.approvalDigest,
    approve: preview.approvalDigest, input }), { code: "PLAN_STALE" });
  const current = await callLocalPlans(f.home, { op: "preview", ...input });
  const admitted = await callLocalPlans(f.home, { op: "control", action: "queue", stage: "confirm", requestId: current.approvalDigest,
    approve: current.approvalDigest, input });
  const before = readFileSync(service.ctx.state.file);
  const scopedOther = { authorization: `Basic ${Buffer.from(`operator:${other.session}`).toString("base64")}` };
  assert.equal((await fetch(web.origin + `/api/plan?plan=${admitted.instanceId}`, { headers: scopedOther })).status, 403);
  const bound = web.ctx.localPlans.operatorForRequest({ headers });
  assert.ok(planOperator(web.ctx.state.file, bound));
  const post = (origin, body = {}) => fetch(web.origin + "/api/session/logout", { method: "POST",
    headers: { ...headers, origin, "content-type": "application/json", "x-gallivant-token": active.token }, body: JSON.stringify(body) });
  assert.equal((await post("https://elsewhere.example")).status, 403);
  assert.equal((await post(web.origin, { sessionId: other.sessionId })).status, 400);
  assert.equal((await post(web.origin)).status, 200);
  assert.throws(() => planOperator(web.ctx.state.file, bound), { code: "PLAN_AUTHORITY" });
  assert.equal((await fetch(web.origin + "/api/session", { headers })).status, 401);
  assert.equal((await fetch(web.origin + "/api/session", { headers: scopedOther })).status, 200);
  assert.ok(planOperator(service.ctx.state.file, service.ctx.planAuthority, { dispatch: true }));
  assert.deepEqual(readFileSync(service.ctx.state.file), before);
  await f.installedCli("logout", other.sessionId);
  assert.equal((await fetch(web.origin + "/api/session", { headers: scopedOther })).status, 401);
});

test("mounted host identity is explicit, scoped, rechecked and durably revocable without stopping dispatch", async t => {
  const f = fixture(t); await f.setup({ worker: "plan-worker" });
  const service = await f.service(); t.after(service.close);
  let identity = { verified: true, id: "c".repeat(64), principal: "owner@example.test", repositories: [REPO],
    expiresAt: f.boundary.clock.now() + 86400000 };
  const localPlans = service.ctx.localPlans.forHostSession(() => identity);
  const request = { headers: {} };
  assert.equal(service.ctx.localPlans.sessionForRequest({ headers: { "x-user": identity.principal } }), null);
  assert.equal(localPlans.sessionForRequest(request)?.kind, "host");
  f.expire(31 * 60_000); await localPlans.refresh();
  const bound = localPlans.operatorForRequest(request);
  assert.ok(planOperator(service.ctx.state.file, bound));
  const originalScope = identity.repositories;
  identity = { ...identity, repositories: [REPO, OTHER] };
  assert.equal(planOperator(service.ctx.state.file, bound).grant({ action: "read", scope: { tenant: "local", repositories: [OTHER] } }), null);
  identity = { ...identity, repositories: originalScope };
  for (const invalid of [{ verified: false }, { expiresAt: f.boundary.clock.now() - 1 }, { repositories: ["outside/project"] }]) {
    const saved = identity; identity = { ...identity, ...invalid };
    assert.equal(localPlans.sessionForRequest(request), null);
    assert.throws(() => planOperator(service.ctx.state.file, bound), { code: "PLAN_AUTHORITY" });
    identity = saved;
  }
  const browser = JSON.parse((await f.installedCli("login", "--repo", OTHER)).stdout);
  const combined = { headers: { authorization: `Basic ${Buffer.from(`operator:${browser.session}`).toString("base64")}` } };
  const combinedBound = localPlans.operatorForRequest(combined);
  const mounted = mount(service.ctx, { base: "/work", hostSessionForRequest: () => identity, hostLoginPath: "/login" });
  const server = createServer((req, res) => {
    if (req.headers["x-fixture-host-sign-in"] && mounted.hostSignInRequired(req, res)) return;
    return mounted.handle(req, res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const bare = await fetch(origin + "/work?theme=dark", { redirect: "manual" });
  assert.equal(bare.status, 302);
  assert.equal(bare.headers.get("location"), "/work/?theme=dark");
  assert.equal((await fetch(origin + "/work/tasks")).status, 200);
  assert.equal(mounted.revokeHostSession(combined), true);
  assert.equal(localPlans.sessionForRequest(combined)?.kind, "browser");
  assert.throws(() => planOperator(service.ctx.state.file, combinedBound), { code: "PLAN_AUTHORITY" });
  const denied = await fetch(origin + "/work/tasks");
  assert.equal(denied.status, 401);
  assert.match(await denied.text(), /href="\/login\?returnTo=%2Fwork%2Ftasks"/);
  const poll = await fetch(origin + "/work/api/tasks", { headers: { "x-fixture-host-sign-in": "1" } });
  assert.equal(poll.status, 401);
  const signedOut = await poll.json();
  assert.equal(signedOut.code, "TRACKER_SIGN_IN_REQUIRED");
  assert.match(signedOut.content, /href="\/login\?returnTo=%2Fwork%2Ftasks"/);
  const reloaded = makeLocalPlans(f.context(), f.boundary).forHostSession(() => identity);
  assert.equal(reloaded.sessionForRequest(request), null);
  assert.throws(() => planOperator(service.ctx.state.file, bound), { code: "PLAN_AUTHORITY" });
  assert.ok(planOperator(service.ctx.state.file, service.ctx.planAuthority, { dispatch: true }));
  identity = { ...identity, id: "d".repeat(64) };
  assert.equal(reloaded.sessionForRequest(request)?.kind, "host");
});

test("the launcher uses the configured route and retains only delegated Git and package credentials", () => {
  const launch = localWorkerCommand({ path: "/cli/bin:/usr/bin:/bin" }, { uid: 833 }, "/cli/bin/exact codex", ["exec", "resume", "saved-thread", "--json"], {
    cwd: "/work/acme/widget/approved", env: { GALLIVANT_HOME: "/private", CODEX_HOME: "/operator/.codex", SSH_AUTH_SOCK: "/operator/agent.sock",
      OPENAI_API_KEY: "operator-only", GH_TOKEN: "bound-repository", NODE_AUTH_TOKEN: "bound-package", GIT_CONFIG_COUNT: "0" },
  });
  assert.equal(launch.cmd, "/usr/bin/sudo");
  assert.deepEqual(launch.args.slice(0, 4), ["-n", "-H", "-u", "#833"]);
  assert.deepEqual(launch.args.slice(5), ["--", "/cli/bin/exact codex", "exec", "resume", "saved-thread", "--json"]);
  assert.deepEqual(launch.options.env, { GH_TOKEN: "bound-repository", NODE_AUTH_TOKEN: "bound-package", GIT_CONFIG_COUNT: "0", PATH: "/cli/bin:/usr/bin:/bin", LC_ALL: "C", LANG: "C" });
});

test("the author route wraps the pinned command only on Darwin", () => {
  const cmd = "/cli/bin/exact codex";
  const args = ["exec", "resume", "saved-thread", "--json"];
  const spec = { path: "/cli/bin:/usr/bin:/bin" }, account = { uid: 833 };
  const options = { cwd: "/work/acme/widget/approved", env: { CODEX_HOME: "/operator/.codex" } };
  const direct = localWorkerCommand(spec, account, cmd, args, options);
  const author = localWorkerAuthorCommand(spec, account, "codex", cmd, args, options);
  const prefix = process.platform === "darwin"
    ? [process.execPath, fileURLToPath(new URL("../bin/local-plan-worker-author.mjs", import.meta.url)), "codex"]
    : [];
  assert.deepEqual(author, { ...direct, args: [...direct.args.slice(0, 6), ...prefix, cmd, ...args] });
});

test("enrolling Claude keeps the operator and existing state and uses the pinned worker route", async t => {
  const f = fixture(t);
  const paths = ["pending-first", "pending-second"].map(name => join(f.checkout, `docs/prds/${name}.md`));
  for (const path of paths) write(path, GOOD_PRD);
  await queueChain(f.context(), { name: "keep-progress", paths });
  await f.setup({ worker: "plan-worker" });
  const previous = readJson(f.configFile), registry = readFileSync(f.context().state.file);
  const claude = { bin: "/installed/claude", settings: "/installed/claude-policy.json", model: "claude-fable-5-1[1m]" };
  writeJsonAtomic(f.configFile, { ...previous, harness: { ...previous.harness, claude } });
  f.changeArtifact("fixture-artifact-with-claude");
  const setup = await f.setup({});
  assert.equal(setup.changed, true);
  assert.equal(setup.worker.executables.claude, claude.bin);
  assert.ok(f.calls.includes("claude-version-sign-in"));
  const config = readJson(f.configFile);
  assert.equal(config.local_plan.owner, previous.local_plan.owner);
  assert.equal(config.local_plan.key, previous.local_plan.key);
  assert.deepEqual(config.local_plan.account, previous.local_plan.account);
  assert.deepEqual(readFileSync(f.context().state.file), registry);

  const checkout = join(f.raw.worktrees, "acme", "widget", "approved");
  mkdirSync(checkout, { recursive: true });
  const local = makeLocalPlans(f.context(), f.boundary);
  const input = { cwd: checkout, env: { GH_TOKEN: "repo-credential", ANTHROPIC_API_KEY: "operator-only",
    CLAUDE_CODE_OAUTH_TOKEN: "operator-only", APORT_CLAUDE_CODE_CONFIG_DIR: "/operator/private", CP_RUN_DIR: "/operator/run" } };
  for (const mode of ["start", "resume"]) {
    const session = "50c861da-6bcb-4570-bb2a-09d6ba019a2f";
    const run = buildRun({ harness: "claude", config, mode, session, prompt: "Perform the approved work.", cwd: checkout });
    const launch = await local.authorLaunch("claude", null, run.cmd, run.args, input);
    assert.equal(launch.cmd, "/usr/bin/sudo");
    const authorPrefix = process.platform === "darwin"
      ? [process.execPath, fileURLToPath(new URL("../bin/local-plan-worker-author.mjs", import.meta.url)), "claude"]
      : [];
    const entry = [...authorPrefix, claude.bin, mode === "start" ? "--session-id" : "--resume", session];
    assert.deepEqual(launch.args.slice(6, 6 + entry.length), entry);
    assert.equal(run.args[run.args.indexOf("--settings") + 1], claude.settings);
    assert.equal(run.args[run.args.indexOf("--model") + 1], claude.model);
    assert.equal(run.runtimeSettings, undefined);
    assert.deepEqual(launch.args.slice(-7), ["--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--", run.args.at(-1)]);
    assert.equal(launch.options.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
    assert.equal(launch.options.env.GH_TOKEN, "repo-credential");
    for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "APORT_CLAUDE_CODE_CONFIG_DIR", "CP_RUN_DIR"]) {
      assert.equal(launch.options.env[name], undefined, name);
    }
  }
  assert.throws(() => local.checkHarnessOptions("claude").launcher("/different/claude", ["auth", "status"]), /unavailable/);
  assert.equal(local.checkHarnessOptions("claude").minimumVersion, "2.1.285");
  await assert.rejects(local.authorLaunch("claude", null, claude.bin, ["--settings", "/different/policy", "Example"], input),
    { code: "PLAN_QUALIFICATION", dispatchNotSent: true });
});
