import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requestControl, applyControl, cancelControl, recoverControl, interruptControl, lastMessage, controlFailure, controlPending } from "../lib/control.mjs";
import { makeState } from "../lib/state.mjs";
import { makeTick } from "../lib/tick.mjs";
import { why } from "../lib/commands/why.mjs";
import { makePackageAuthPreflight } from "../lib/package_auth.mjs";
import { recoveryDeadline, runRecoveryWork } from "../lib/recovery_io.mjs";
import { cleanupOwed } from "../lib/recovery_schedule.mjs";
import { hostScope, makeRecoveryCooldowns, providerScope, serviceScope } from "../lib/recovery_cooldown.mjs";
import { dispatchNotSentError } from "../lib/execution_io.mjs";
import { NEEDS_LABEL, READY_LABEL, makeGh } from "../lib/gh.mjs";
import { CONFIG, seededState, makeClock, fakeGh, fakeGit, fakeNotify, fakeRunner, fakeCredential, fakeIdentity, harnessBin, GOOD_PRD, silentLog, STATES, review, at, checkRun, prFixture } from "./helpers.mjs";

function world(over = {}) {
  const { home, state, id } = seededState({ state: STATES.needsHuman, reason: "checks-red", iteration: 2, ...over });
  const worktree = join(home, "worktree"); mkdirSync(worktree);
  state.update(id, { worktree });
  const clock = makeClock();
  const runner = fakeRunner(clock);
  const gh = fakeGh();
  const ctx = { home, state, clock, runnerFor: () => runner, gh, git: fakeGit(), notify: fakeNotify(), log: silentLog,
    config: { ...CONFIG, home, harness: { ...CONFIG.harness, claude: { ...CONFIG.harness.claude, bin: harnessBin(home, "claude") } } },
    credential: fakeCredential(), identity: fakeIdentity(), readPrd: () => GOOD_PRD, ownLogin: "me" };
  return { ctx, state, id, home, runner, gh, tick: makeTick(ctx) };
}

test("request identities reconcile applied corrections and history without a second continuation", async () => {
  const w = world();
  const before = w.state.get(w.id);
  const input = { handle: w.id, action: "message", note: "Keep the approved scope.", requestId: "browser-correction" };
  const queued = requestControl(w.ctx, input);
  assert.deepEqual(requestControl(w.ctx, input), queued);
  assert.throws(() => requestControl(w.ctx, { ...input, note: "Different input" }), /different input/);
  await applyControl(w.ctx, w.id);
  const applied = requestControl(w.ctx, input);
  assert.equal(applied.status, "applied");
  assert.ok(applied.at && applied.started_at && applied.finished_at);
  assert.equal(w.runner.started.length, 1);
  assert.equal(w.state.get(w.id).session, before.session);
  assert.equal(w.state.get(w.id).iteration, before.iteration);
  requestControl(w.ctx, { handle: w.id, action: "recheck", requestId: "later-request" });
  assert.deepEqual(requestControl(w.ctx, input), applied);
  assert.equal(w.state.get(w.id).control.id, "later-request");
  assert.equal(w.runner.started.length, 1);
});

test("queued unknown recovery settles one bounded observation without turning into continuation", async () => {
  for (const result of ["accepted", "accepted-unresolved", "unknown", "denied"]) {
    const w=world(),job={id:"owned-run",running:true,execution:{providerState:"status-unknown",acceptance:"unknown"}},calls=[];
    const runner={capabilities:{transport:"remote"},current:()=>job,recover:async args=>{calls.push(args);if(result==="denied")throw Object.assign(new Error("private refusal"),{code:"AGENTS_AUTH"});job.execution.acceptance=result==="accepted-unresolved"?"accepted":result;if(result==="accepted")job.execution.providerState="running";return job;}};
    w.ctx.executionFor=()=>runner;w.state.update(w.id,{last:{run:job.id},control:{id:"same-request",action:"resume",status:"queued",note:"",interrupt:false}});
    assert.equal(await recoverControl(w.ctx,w.id),true);
    const control=w.state.get(w.id).control;
    assert.equal(control.id,"same-request");assert.equal(control.recoveryRun,job.id);
    assert.equal(control.status,result==="accepted"?"applied":"failed");assert.equal(calls.length,1);
    assert.deepEqual(calls[0],{authorized:true,operationId:"control-recovery:same-request"});
    assert.equal(await recoverControl(w.ctx,w.id),false);assert.equal(calls.length,1);
    assert.equal(JSON.stringify(control).includes("private refusal"),false);
  }
});

test("recovery controls never override a stop, another run or a non-resume action", async () => {
  for(const mode of ["stopped","foreign","message","known-running"]){
    const w=world(),job={id:"owned",running:true,execution:{providerState:mode==="known-running"?"running":"status-unknown"}};
    w.ctx.executionFor=()=>({capabilities:{transport:"remote"},current:()=>job,recover:()=>assert.fail("unauthorized recovery")});
    w.state.update(w.id,{last:{run:mode==="foreign"?"other":"owned"},dispatch_stopped:mode==="stopped"?"cancelled":null,control:{id:"r",action:mode==="message"?"message":"resume",status:"queued"}});
    const before=w.state.get(w.id);assert.equal(await recoverControl(w.ctx,w.id),false);assert.deepEqual(w.state.get(w.id),before);
  }
});

test("recovery preflight failures settle the retained request without dispatching another run", async () => {
  for (const mode of ["advanced", "registry-moved", "missing", "constructor", "current"]) {
    const w = world(), request = { id: "old-request", action: "resume", status: "queued", recoveryRun: "old-run" };
    const job = { id: mode === "advanced" ? "new-run" : "old-run", running: true, execution: { version: 1, provider: "openai-agents", transport: "remote", providerState: "status-unknown" } };
    w.state.update(w.id, { last: { run: mode === "registry-moved" ? "new-run" : job.id }, control: request });
    const fail = () => { throw new Error("Bearer private-recovery-failure"); };
    w.ctx.executionFor = mode === "constructor" ? fail : () => ({
      capabilities: { transport: "remote" },
      current: mode === "current" ? fail : () => mode === "missing" ? null : job,
      recover: () => assert.fail("preflight failure must not observe or submit provider work"),
    });
    await makeTick(w.ctx).tick();
    const saved = makeState(w.home).get(w.id).control;
    assert.equal(saved.id, request.id, mode); assert.equal(saved.recoveryRun, request.recoveryRun, mode);
    assert.equal(saved.status, "failed", mode); assert.ok(saved.finished_at, mode);
    assert.equal(controlPending(saved), false, mode);
    assert.doesNotMatch(JSON.stringify(saved), /private-recovery-failure/);
    assert.equal(await recoverControl(w.ctx, w.id), false, "the failed request is not replayed");
    assert.equal(w.runner.started.length, 0, mode);
  }
});

test("recovery preflight failure cannot overwrite a newer control", async () => {
  const w = world(), replacement = { id: "new-request", action: "cancel", status: "queued" };
  w.state.update(w.id, { control: { id: "old-request", action: "resume", status: "queued", recoveryRun: "old-run" } });
  w.ctx.executionFor = () => { w.state.update(w.id, { control: replacement }); throw new Error("private error"); };
  assert.equal(await recoverControl(w.ctx, w.id), true);
  assert.deepEqual(w.state.get(w.id).control, replacement);
});

test("recovery preflight cannot adopt a replaced request or a changed run", async () => {
  for (const change of ["control", "run", "stop"]) {
    const w = world(), replacement = { id: "new-request", action: "cancel", status: "queued" };
    w.state.update(w.id, { last: { run: "owned" }, control: { id: "old-request", action: "resume", status: "queued", recoveryRun: "owned" } });
    w.ctx.executionFor = () => ({ capabilities: { transport: "remote" }, current: () => {
      w.state.update(w.id, change === "control" ? { control: replacement } : change === "run" ? { last: { run: "new-run" } } : { dispatch_stopped: "cancelled" });
      return { id: "owned", execution: { providerState: "status-unknown" } };
    }, recover: () => assert.fail("changed ownership must not reach the provider") });
    assert.equal(await recoverControl(w.ctx, w.id), true);
    if (change === "control") assert.deepEqual(w.state.get(w.id).control, replacement);
    else assert.equal(w.state.get(w.id).control.status, "failed");
  }
});

test("legacy control cancellation verifies cessation instead of trusting the kill return", async () => {
  for (const remaining of ["running", "missing", "different", "stopped"]) {
    const w = world(), run = w.runner.start("legacy", "codex", [], {});
    const current = w.runner.current;
    w.runner.kill = id => {
      assert.equal(id, run.id);
      w.runner.current = () => remaining === "missing" ? null : remaining === "different" ? { id: "another", running: false }
        : { ...current(), running: remaining === "running" };
      return true;
    };
    requestControl(w.ctx, { handle: w.id, action: "cancel" });
    assert.equal(await cancelControl(w.ctx, w.id), true);
    assert.equal(w.state.get(w.id).dispatch_stopped, "cancellation-requested");
    assert.equal(w.state.get(w.id).reason, remaining === "stopped" ? "cancelled" : "cancellation-requested");
    assert.equal(w.state.get(w.id).control.message === "Cancellation confirmed.", remaining === "stopped");
  }
});

test("cancellation retains the confirmed control outcome if the follow-up execution read fails", async () => {
  const w = world(), run = w.runner.start("fix", "claude", [], {});
  const saved = { version: 1, providerState: "running" };
  w.state.update(w.id, { last: { run: run.id, exit: null }, execution: saved });
  w.runner.cancel = async () => {
    w.runner.current = () => { throw new Error("fixture observation unavailable"); };
    return { confirmed: true };
  };
  requestControl(w.ctx, { handle: w.id, action: "cancel" });
  assert.equal(await cancelControl(w.ctx, w.id), true);
  const entry = w.state.get(w.id);
  assert.equal(entry.control.status, "applied");
  assert.equal(entry.reason, "cancelled");
  assert.deepEqual(entry.execution, saved);
  assert.equal(await cancelControl(w.ctx, w.id), false);
});

test("host identity outages cannot delay local or hosted cancellation", async () => {
  for (const failure of ["host unreachable", "HTTP 429", "HTTP 401"]) {
    for (const transport of ["local", "remote-confirmed", "remote-unconfirmed"]) {
      const w = world({ state: STATES.prOpen, reason: null });
      const run = w.runner.start("fix", "claude", [], {});
      w.state.update(w.id, { last: { run: run.id, exit: null } });
      let identityReads = 0, cancellations = 0;
      w.gh.userFor = async () => { identityReads++; throw new Error(failure); };
      if (transport !== "local") {
        w.runner.capabilities = { transport: "remote" };
        w.runner.cancel = async () => {
          cancellations++;
          if (transport === "remote-confirmed") w.runner.kill(run.id);
          return { confirmed: transport === "remote-confirmed" };
        };
        w.ctx.executionFor = () => w.runner;
      }
      requestControl(w.ctx, { handle: w.id, action: "cancel" });
      await makeTick(w.ctx).tickEntry(w.id, w.state.get(w.id));
      const saved = w.state.get(w.id);
      assert.equal(saved.control.status, "applied", `${transport}: ${failure}`);
      assert.equal(saved.reason, transport === "remote-unconfirmed" ? "cancellation-requested" : "cancelled");
      assert.equal(saved.dispatch_stopped, "cancellation-requested");
      assert.equal(w.runner.current().running, transport === "remote-unconfirmed");
      assert.equal(cancellations, transport === "local" ? 0 : 1);
      assert.equal(identityReads, 0);
      assert.equal(w.gh.calls.length, 0);
      assert.equal(w.runner.started.length, 1);
    }
  }
});

test("host outages cannot delay an operator interrupt or its local settlement", async () => {
  const w = world({ state: STATES.prOpen, reason: null });
  const run = w.runner.start("fix", "claude", [], {});
  w.state.update(w.id, { last: { run: run.id, exit: null } });
  let identityReads = 0;
  w.gh.userFor = async () => { identityReads++; throw new Error("HTTP 401"); };
  w.gh.prView = async () => { throw new Error("host unreachable"); };
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Preserve the work.", interrupt: true });
  await w.tick.tick();
  const saved = w.state.get(w.id);
  assert.equal(w.runner.current().killed, true);
  assert.equal(saved.last.exit, 137);
  assert.equal(saved.reason, "operator-interrupted");
  assert.equal(saved.control.status, "failed", "unavailable PR data still refuses the replacement run");
  assert.equal(saved.control.note, "Preserve the work.");
  assert.equal(identityReads, 0);
  assert.equal(w.runner.started.length, 1);
});

test("requests survive a new context, refuse duplicates, and never silently truncate", () => {
  const w = world();
  const before = w.state.get(w.id);
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Keep the approved scope." });
  assert.equal(makeState(w.home).get(w.id).control.note, "Keep the approved scope.");
  assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "recheck" }), /already queued/);
  assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "message", note: "x".repeat(4001) }), /4000/);
  assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "shell" }), /Unknown/);
  assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "recheck", note: "Do not lose me" }), /Use Send message/);
  assert.equal(w.state.get(w.id).iteration, before.iteration);
  assert.equal(w.runner.started.length, 0);
});

test("messages require text and a session; fixed actions never accept a draft", async () => {
  const w = world();
  assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "message", note: "   " }), /Write a message/);
  for (const action of ["resume", "recheck"]) {
    assert.throws(() => requestControl(w.ctx, { handle: w.id, action, note: "unsent draft" }), /Use Send message/);
  }
  assert.equal(w.state.get(w.id).control, undefined);
  requestControl(w.ctx, { handle: w.id, action: "resume" });
  await applyControl(w.ctx, w.id);
  assert.equal(w.runner.started.length, 1);
  assert.equal(w.state.get(w.id).control.note, "");
  assert.equal(w.state.get(w.id).control.message, "Resumed the same agent session.");
  w.runner.finish([], { exit: 0 });
  w.state.update(w.id, { session: null });
  assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "message", note: "Hello" }), /no session/);
});

test("a stopped PR rechecks without spending a run, resetting budgets or changing its contract", async () => {
  const w = world();
  w.state.update(w.id, { review_next_at: Number.MAX_SAFE_INTEGER });
  const before = w.state.get(w.id);
  requestControl(w.ctx, { handle: w.id, action: "recheck" });
  await applyControl(w.ctx, w.id);
  const after = w.state.get(w.id);
  assert.equal(after.control.status, "applied");
  assert.equal(after.state, STATES.prOpen);
  assert.equal(after.reason, null);
  assert.equal(after.review_next_at, 0, "explicit recheck wakes the host lane immediately");
  assert.equal(after.iteration, before.iteration);
  assert.deepEqual(after.cursor, before.cursor);
  assert.equal(after.prd_fingerprint, before.prd_fingerprint);
  assert.equal(w.runner.started.length, 0);
  assert.ok(w.gh.calls.some(c => c[0] === "removeLabel" && c[2] === NEEDS_LABEL));
});

test("a closed task can schedule only its outstanding workspace cleanup for immediate re-proof", () => {
  for (const status of ["pending", "retained", undefined]) {
    const w = world({ state: STATES.done, workspace_cleanup: status ? {
      status, reason: "permission debt", retry_at: Number.MAX_SAFE_INTEGER,
    } : undefined, cleanup_check_at: Number.MAX_SAFE_INTEGER });
    const before = w.state.get(w.id), result = requestControl(w.ctx, {
      handle: w.id, action: "recheck", requestId: `cleanup-${status || "legacy"}`,
    });
    const after = w.state.get(w.id);
    assert.equal(result.status, "applied");
    assert.equal(after.control.status, "applied");
    assert.match(after.control.message, /workspace cleanup.*immediate re-proof/i);
    assert.equal(after.cleanup_check_at, 0);
    assert.equal(after.cleanup_reproof.request_id, `cleanup-${status || "legacy"}`);
    assert.equal(cleanupOwed(after, false), true, `${status || "legacy"} debt is due in the maintenance lane`);
    assert.equal(after.state, STATES.done);
    assert.equal(after.iteration, before.iteration);
    assert.equal(w.runner.started.length, 0);
    assert.equal(w.gh.calls.length, 0, "requesting maintenance performs no host or provider action");
    assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "recheck" }), /already scheduled/i);
  }

  const settled = world({ state: STATES.done, workspace_cleanup: { status: "done" } });
  assert.throws(() => requestControl(settled.ctx, { handle: settled.id, action: "recheck" }), /no outstanding workspace cleanup/i);
  assert.throws(() => requestControl(settled.ctx, { handle: settled.id, action: "resume" }), /already closed or merged/i);
});

test("a closed-task recheck crosses terminal backoff guards and performs one cleanup re-proof", async () => {
  for (const status of ["pending", "retained"]) {
    const terminal = { state: "MERGED", head: "a1b2c3d" };
    const w = world({ state: STATES.done, completionEvidence: { terminal }, workspace_cleanup: {
      status, terminal_safe: true, pr: 142, head: terminal.head,
      reason: "permission debt", retry_at: Number.MAX_SAFE_INTEGER,
    }, cleanup_check_at: Number.MAX_SAFE_INTEGER });
    w.gh.data.pr = prFixture({ state: "MERGED", headRefOid: terminal.head,
      mergeCommit: { oid: "f".repeat(40) }, mergedAt: at(3) });
    w.gh.containsCommit = async () => true;
    let cleanups = 0;
    w.ctx.cleanupMergedWorkspace = async () => {
      cleanups++;
      return { status: "done", state: "MERGED", head: terminal.head, pr: 142 };
    };

    requestControl(w.ctx, { handle: w.id, action: "recheck", requestId: `run-cleanup-${status}` });
    await makeTick(w.ctx).tick();

    const after = w.state.get(w.id);
    assert.equal(cleanups, 1, `${status} backoff is bypassed exactly once by explicit operator intent`);
    assert.equal(after.workspace_cleanup.status, "done");
    assert.equal(after.cleanup_reproof, null);
    assert.equal(after.cleanup_check_at, null);
    assert.equal(after.state, STATES.done);
    assert.equal(w.runner.started.length, 0);
  }
});

test("a recheck racing with a terminal PR reconciles the merge instead of failing the request", async () => {
  const w = world({ state: STATES.prOpen, reason: null });
  w.gh.data.pr = prFixture({
    state: "MERGED",
    headRefOid: w.state.get(w.id).cursor.fixed_sha,
    mergeCommit: { oid: "f".repeat(40) },
    mergedAt: at(3),
  });
  w.gh.containsCommit = async () => true;
  requestControl(w.ctx, { handle: w.id, action: "recheck" });
  w.state.update(w.id, { state: STATES.needsHuman, reason: "harness-error", dispatch_stopped: "harness-error" });

  assert.equal(await applyControl(w.ctx, w.id), false, "terminal observation must continue through the host lane");
  const applied = w.state.get(w.id);
  assert.equal(applied.control.status, "applied");
  assert.match(applied.control.message, /terminal|merged|reconcil/i);
  assert.equal(applied.review_next_at, 0);
  assert.equal(w.runner.started.length, 0);

  await w.tick.tickEntry(w.id, applied);
  const reconciled = w.state.get(w.id);
  assert.equal(reconciled.state, STATES.done);
  assert.equal(reconciled.last.event, "PR merged");
});

test("rechecking unchanged red checks stops again; it does not bypass CI or spend another fixer", async () => {
  const w = world();
  w.ctx.readPrd = () => null;
  w.state.update(w.id, { cursor: { ...w.state.get(w.id).cursor, checks_sha: "a1b2c3d" } });
  w.gh.data.pr.statusCheckRollup = [checkRun({ name: "guard", conclusion: "FAILURE" })];
  w.gh.data.reviews = [review({ id: 1, by: "chatgpt-codex-connector[bot]", bot: true, at: at(1), body: "**Reviewed commit:** `a1b2c3d`" })];
  requestControl(w.ctx, { handle: w.id, action: "recheck" });
  await w.tick.tick(); await w.tick.tick();
  assert.equal(w.state.get(w.id).reason, "checks-red");
  assert.equal(w.runner.started.length, 0);
});

test("the same recheck can reach ready after the external check passes", async () => {
  const w = world();
  w.ctx.readPrd = () => null;
  w.gh.data.pr.statusCheckRollup = [checkRun({ name: "guard", conclusion: "SUCCESS" })];
  w.gh.data.reviews = [review({ id: 1, by: "chatgpt-codex-connector[bot]", bot: true, at: at(1), body: "**Reviewed commit:** `a1b2c3d`" })];
  const tick = makeTick(w.ctx);
  requestControl(w.ctx, { handle: w.id, action: "recheck" });
  await tick.tick(); await tick.tick();
  assert.equal(w.state.get(w.id).state, STATES.ready);
  assert.equal(w.runner.started.length, 0);
});

test("a message waits for a live run, then uses the existing resume with the same session and worktree", async () => {
  const w = world();
  w.runner.start("old", "claude", [], {});
  const before = w.state.get(w.id);
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Use the revised fixture. ``` keep literal" });
  assert.equal(await applyControl(w.ctx, w.id), false);
  assert.equal(w.state.get(w.id).control.status, "queued");
  assert.equal(w.runner.started.length, 1);
  w.runner.finish([], { exit: 0 });
  await applyControl(w.ctx, w.id);
  const run = w.runner.started[1];
  assert.ok(run.args.includes(before.session));
  assert.equal(run.opts.cwd, before.worktree);
  assert.match(run.args.at(-1), /Use the revised fixture/);
  assert.match(w.state.get(w.id).control.message, /with your message/);
  assert.match(run.args.at(-1), /does not change the approved brief/);
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.equal(w.state.get(w.id).iteration, before.iteration);
});

test("messages retain their exact request while provider readiness is pending, including a preparation race", async () => {
  for(const phase of ["already-pending","becomes-pending"]) {
    const w=world();let calls=0,ready=false;
    w.ctx.providerHealth={get:()=>ready?{ok:true}:phase==="becomes-pending"&&calls++===0?{ok:true}:{ok:false,pending:true,detail:"provider/account check pending"}};
    const request=requestControl(w.ctx,{handle:w.id,action:"message",note:"Correct the resend issue."});
    await applyControl(w.ctx,w.id);
    const waiting=w.state.get(w.id).control;assert.equal(waiting.id,request.id);assert.equal(waiting.status,"queued");assert.match(waiting.message,/readiness/);assert.equal(w.runner.started.length,0);
    ready=true;await applyControl(w.ctx,w.id);assert.equal(w.state.get(w.id).control.status,"applied");assert.equal(w.runner.started.length,1);
    assert.match(w.runner.started[0].args.at(-1),/Correct the resend issue/);
  }
});

test("a failed provider health check still fails the message without automatic replay", async () => {
  const w=world();w.ctx.providerHealth={get:()=>({ok:false,pending:false,detail:"authentication unavailable"})};
  requestControl(w.ctx,{handle:w.id,action:"message",note:"One correction."});await applyControl(w.ctx,w.id);
  assert.equal(w.state.get(w.id).control.status,"failed");assert.equal(w.runner.started.length,0);
});

test("message delivery preserves dirty work; later fixed actions retain the message", async () => {
  const w = world();
  w.ctx.git.dirty = async () => ({ modified: 2, untracked: 0 });
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Finish the docs." });
  await applyControl(w.ctx, w.id);
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.equal(w.state.get(w.id).control.note, "Finish the docs.");
  assert.equal(w.runner.started.length, 1);
  assert.doesNotThrow(() => requestControl(w.ctx, { handle: w.id, action: "recheck" }));
  assert.equal(lastMessage(w.state.get(w.id)).note, "Finish the docs.");
});

test("interrupted delivery is not replayed, and closed PRs cannot be resumed", async () => {
  const w = world();
  const request = requestControl(w.ctx, { handle: w.id, action: "message", note: "one update" });
  w.state.update(w.id, { control: { ...request, status: "applying" } });
  await applyControl(w.ctx, w.id);
  assert.equal(w.state.get(w.id).control.status, "failed");
  assert.match(w.state.get(w.id).control.message, /interrupted/);
  requestControl(w.ctx, { handle: w.id, action: "resume" });
  w.gh.data.pr = prFixture({ state: "MERGED" });
  w.ctx.providerHealth = { get: () => ({ ok: false, pending: true }) };
  await applyControl(w.ctx, w.id);
  assert.equal(w.state.get(w.id).control.status, "failed");
  assert.equal(w.runner.started.length, 0);
});


test("first-run messages queue before the session id is known", () => {
  const w = world({ state: STATES.running, session: null, pr: null });
  const job = w.runner.start("start", "codex", [], {});
  w.state.update(w.id, { last: { run: job.id, exit: null } });
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Preserve the article." });
  assert.equal(w.state.get(w.id).control.status, "queued");
  assert.equal(w.runner.started.length, 1);
});

test("interrupt stops only the owned run then resumes the same session with dirty work", async () => {
  const w = world({ state: STATES.prOpen });
  const job = w.runner.start("fix", "claude", [], {});
  w.state.update(w.id, { last: { run: job.id, exit: null } });
  w.ctx.git.dirty = async () => ({ modified: 1, untracked: 2 });
  const session = w.state.get(w.id).session;
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Keep the original detail.", interrupt: true });
  await w.tick.tick();
  assert.equal(w.runner.started.length, 2);
  assert.equal(w.state.get(w.id).session, session);
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.match(w.runner.started[1].args.at(-1), /Keep the original detail/);
  assert.match(w.runner.started[1].args.at(-1), /1 modified and 2 untracked/);
});

test("interrupt waits for a first session and never stops an unrelated run", () => {
  const w = world({ state: STATES.running, session: null, pr: null });
  const job = w.runner.start("start", "codex", [], {});
  w.state.update(w.id, { harness: "codex", last: { run: job.id, exit: null } });
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Correction", interrupt: true });
  interruptControl(w.ctx, w.id);
  assert.equal(w.runner.current().running, true);
  w.runner.current().lines.push(JSON.stringify({ type: "thread.started", thread_id: "01a0f4b3-85e5-7c52-856a-57d14aadaa89" }));
  w.state.update(w.id, { last: { run: "someone-else", exit: null } });
  interruptControl(w.ctx, w.id);
  assert.equal(w.runner.current().running, true);
  assert.throws(() => requestControl(w.ctx, { handle: w.id, action: "resume", interrupt: true }), /only when sending/);
});

test("interrupt discovers a PR opened during the first turn before resuming it", async () => {
  const w = world({ state: STATES.running, pr: null });
  const job = w.runner.start("start", "claude", [], {});
  w.state.update(w.id, { last: { run: job.id, exit: null } });
  const pr = prFixture({ number: 42 });
  w.gh.prListByHead = async () => [pr];
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Keep the original article.", interrupt: true });
  await w.tick.tick();
  assert.equal(w.state.get(w.id).pr, 42);
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.match(w.runner.started[1].args.at(-1), /pull request #42/);
  assert.ok(w.gh.calls.some(c => c[0] === "setBody"));
});

test("actionable failures do not echo subprocess credentials", () => {
  assert.match(controlFailure(new Error("carried files differ from the snapshot: private text")), /resnapshot/);
  assert.match(controlFailure(new Error("The PR is no longer open.")), /follow-up PRD/);
  assert.doesNotMatch(controlFailure(new Error("fetch failed https://secret@github.com")), /secret/);
});

test("control failures preserve the selected token-file remedy without exposing error details", async () => {
  const w = world();
  const failure = Object.assign(new Error("private token path: /secret/location"), {
    code: "NO_CREDENTIAL", reason: "configured-token-file-unavailable",
  });
  w.gh.prView = async () => { throw failure; };
  requestControl(w.ctx, { handle: w.id, action: "recheck" });
  await applyControl(w.ctx, w.id);
  const saved = w.state.get(w.id).control;
  assert.equal(saved.status, "failed");
  assert.match(saved.message, /Restore that private token file/);
  assert.match(saved.message, /set github_token_file to null and restart the daemon/);
  assert.doesNotMatch(saved.message, /gh auth login|\/secret\/location/);
  assert.match(controlFailure({ code: "NO_CREDENTIAL" }), /gh auth login/);
});

test("an unverifiable interrupt fails visibly and retains the message without starting a replacement", () => {
  const w = world({ state: STATES.prOpen });
  const job = w.runner.start("fix", "claude", [], {});
  w.state.update(w.id, { last: { run: job.id, exit: null } });
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Keep the detail.", interrupt: true });
  w.runner.kill = () => { throw Object.assign(new Error("unverified group"), { code: "RUN_STOP_UNVERIFIED" }); };
  interruptControl(w.ctx, w.id);
  assert.equal(w.state.get(w.id).control.status, "failed");
  assert.equal(w.state.get(w.id).control.note, "Keep the detail.");
  assert.equal(w.state.get(w.id).reason, "run-stop-unverified");
  assert.match(w.state.get(w.id).control.message, /process group/);
  assert.equal(w.runner.started.length, 1);
});

test("the daemon notifies and retries stop labels when an operator interrupt cannot inspect the process", async () => {
  const w = world({ state: STATES.prOpen });
  const job = w.runner.start("fix", "claude", [], {});
  w.state.update(w.id, { last: { run: job.id, exit: null } });
  requestControl(w.ctx, { handle: w.id, action: "message", note: "Preserve the detail.", interrupt: true });
  w.runner.kill = () => { throw Object.assign(new Error("ps unavailable"), { code: "RUN_STOP_UNVERIFIED" }); };
  const addLabel = w.gh.addLabel;
  w.gh.addLabel = async () => { throw new Error("GitHub unavailable"); };
  await w.tick.tick();
  assert.equal(w.state.get(w.id).control.status, "failed");
  assert.equal(w.state.get(w.id).labels_pending, true);
  assert.deepEqual(w.ctx.notify.sent, [["needs", 142, "run-stop-unverified"]]);
  w.gh.addLabel = addLabel;
  await w.tick.tick();
  assert.equal(w.state.get(w.id).labels_pending, false);
  assert.equal(w.ctx.notify.sent.length, 1);
  assert.equal(w.runner.started.length, 1);
});

 test("package preflight failure preserves resume context and gives an actionable stop", async () => {
  const w = world();
  w.ctx.packageAuthPreflight = async () => { throw Object.assign(new Error("Private-package access failed before dispatch"), { code: "PACKAGE_AUTH" }); };
  const before = w.state.get(w.id);
  w.state.update(w.id, { control: { id: "package-resume", action: "resume", status: "queued", note: "" } });
  await applyControl(w.ctx, w.id);
  const after = w.state.get(w.id);
  assert.equal(w.runner.started.length, 0); assert.equal(after.reason, "dependency-auth");
  assert.equal(after.session, before.session); assert.equal(after.iteration, before.iteration);
  assert.equal(after.control.status, "failed"); assert.match(after.control.message, /Private-package access/);
});

test("registry budget deferral retains the same approved queued message", async () => {
  const w = world();
  const before = w.state.get(w.id);
  w.ctx.config.repos = [{ repo: before.repo, package_auth: { provider: "github-packages", packages: ["@acme/editor"] } }];
  let expire = true, probes = 0;
  const preflight = makePackageAuthPreflight({ fetch: async () => {
    probes++;
    return { status: 200, body: { cancel: async () => {} } };
  } });
  w.ctx.packageAuthPreflight = input => expire ? runRecoveryWork(() => preflight(input), 0) : preflight(input);
  const request = requestControl(w.ctx, { handle: w.id, action: "message", note: "Keep the approved scope.", requestId: "package-message" });
  await w.tick.tick();
  const waiting = w.state.get(w.id);
  assert.equal(waiting.control.status, "queued");
  assert.equal(waiting.control.id, request.id);
  assert.equal(waiting.control.note, request.note);
  assert.equal(waiting.control.next_at, w.ctx.clock.now() + CONFIG.poll_seconds * 1000);
  assert.equal(waiting.reason, before.reason);
  assert.equal(waiting.session, before.session);
  assert.equal(waiting.iteration, before.iteration);
  assert.equal(probes, 0);
  assert.equal(w.runner.started.length, 0);

  expire = false;
  await w.tick.tick();
  assert.equal(probes, 0);
  w.ctx.clock.advance(CONFIG.poll_seconds / 60);
  await w.tick.tick();
  assert.equal(probes, 1);
  assert.equal(w.runner.started.length, 1);
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.match(w.runner.started[0].args.at(-1), /Keep the approved scope/);
});

test("shared host cooldowns retain queued controls and their deadline across restart", async t => {
  for (const action of ["message", "resume", "recheck"]) await t.test(action, async () => {
    const w = world(), { clock } = w.ctx;
    const before = w.state.get(w.id);
    const token = "control-host-fixture", scope = hostScope("github.com", token);
    const firstDeadline = clock.now() + 48 * 3600_000;
    let calls = 0;
    const attach = () => {
      const cooldowns = makeRecoveryCooldowns({ home: w.home, clock });
      const gh = makeGh({ clock, cooldowns, credential: fakeCredential(token),
        exec: async () => { calls++; return { stdout: JSON.stringify(await w.gh.prView()) }; } });
      w.ctx.host = { ...w.gh, prView: gh.prView };
      return cooldowns;
    };
    const cooldowns = attach();
    cooldowns.record(scope, { status: 429, retryAt: firstDeadline });
    const note = action === "message" ? "Keep the approved scope." : "";
    const request = requestControl(w.ctx, { handle: w.id, action, note, requestId: "cooldown-" + action });
    await makeTick(w.ctx).tick();
    let waiting = w.state.get(w.id);
    assert.deepEqual([waiting.control.id, waiting.control.note, waiting.control.status], [request.id, note, "queued"]);
    assert.equal(waiting.control.next_at, firstDeadline);
    assert.equal(waiting.control.started_at, undefined);
    assert.equal(waiting.control.finished_at, undefined);
    assert.deepEqual(waiting.last, before.last);
    assert.equal(waiting.iteration, before.iteration);
    assert.equal(calls, 0);
    assert.equal(w.runner.started.length, 0);

    w.ctx.state = makeState(w.home);
    const later = attach();
    const ticker = makeTick(w.ctx);
    clock.set(new Date(firstDeadline - 1).toISOString());
    await ticker.tick();
    assert.equal(ticker.metrics.lanes.control.selected, 0);
    assert.equal(await applyControl(w.ctx, w.id), true);
    assert.equal(calls, 0);
    assert.equal(w.ctx.state.get(w.id).control.next_at, firstDeadline);

    const finalDeadline = firstDeadline + 24 * 3600_000;
    later.record(scope, { status: 429, retryAt: finalDeadline });
    clock.set(new Date(firstDeadline).toISOString());
    await ticker.tick();
    waiting = w.ctx.state.get(w.id);
    assert.equal(waiting.control.next_at, finalDeadline);
    assert.equal(waiting.control.status, "queued");
    assert.equal(calls, 0);

    clock.set(new Date(finalDeadline).toISOString());
    await ticker.tick();
    const applied = w.ctx.state.get(w.id).control;
    assert.equal(applied.id, request.id);
    assert.equal(applied.note, note);
    assert.equal(applied.status, "applied");
    assert.ok(calls > 0);
    assert.equal(w.runner.started.length, action === "recheck" ? 0 : 1);
    if (note) assert.match(w.runner.started[0].args.at(-1), /Keep the approved scope/);
    await ticker.tick();
    assert.equal(w.runner.started.length, action === "recheck" ? 0 : 1);
  });
});

test("a queued control distinguishes a host retry deadline from a permission refusal", async t => {
  for (const status of [429, 403]) await t.test(String(status), async () => {
    const w = world(), { clock } = w.ctx;
    let requests = 0;
    const gh = makeGh({ clock, credential: fakeCredential(), exec: async () => {
      requests++;
      const header = status === 429 ? "Retry-After: 172800" : "X-RateLimit-Remaining: 42";
      throw Object.assign(new Error(`HTTP ${status}`), { stdout: `HTTP/2.0 ${status}\r\n${header}\r\n\r\n{}` });
    } });
    w.ctx.host = { ...w.gh, prView: gh.prView };
    requestControl(w.ctx, { handle: w.id, action: "recheck" });
    await applyControl(w.ctx, w.id);
    const control = w.state.get(w.id).control;
    assert.equal(requests, 1);
    assert.equal(control.status, status === 429 ? "queued" : "failed");
    assert.equal(control.next_at, status === 429 ? clock.now() + 172800_000 : undefined);
    assert.equal(control.started_at, undefined);
    assert.equal(w.runner.started.length, 0);
  });
});

test("budget exhaustion before claiming a control keeps it scheduled", async () => {
  const w = world();
  w.gh.prView = async () => recoveryDeadline();
  const request = requestControl(w.ctx, { handle: w.id, action: "resume" });
  await runRecoveryWork(() => applyControl(w.ctx, w.id), 0);
  const waiting = w.state.get(w.id).control;
  assert.equal(waiting.id, request.id);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.next_at, w.ctx.clock.now() + CONFIG.poll_seconds * 1000);
  assert.equal(waiting.started_at, undefined);
  assert.equal(w.runner.started.length, 0);
});

test("a recheck survives a shared cooldown between idempotent label removals", async () => {
  const w = world(), { clock } = w.ctx;
  const scope = hostScope("github.com", "label-fixture");
  const cooldowns = makeRecoveryCooldowns({ clock });
  const deadline = clock.now() + 172800_000;
  const labels = new Set([READY_LABEL, NEEDS_LABEL]);
  w.gh.removeLabel = async (_repo, _pr, label) => cooldowns.call(scope, () => {
    if (labels.delete(label) && label === READY_LABEL) cooldowns.record(scope, { status: 429, retryAt: deadline });
  });
  requestControl(w.ctx, { handle: w.id, action: "recheck" });
  await applyControl(w.ctx, w.id);
  const waiting = w.state.get(w.id).control;
  assert.deepEqual([...labels], [NEEDS_LABEL]);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.next_at, deadline);

  clock.set(new Date(deadline).toISOString());
  await applyControl(w.ctx, w.id);
  assert.equal(labels.size, 0);
  assert.equal(w.state.get(w.id).control.id, waiting.id);
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.equal(w.runner.started.length, 0);
});

test("a registry cooldown after claiming a message preserves a proven unsubmitted turn", async () => {
  const w = world(), { clock } = w.ctx;
  const repo = w.state.get(w.id).repo;
  const cooldowns = makeRecoveryCooldowns({ clock });
  const deadline = clock.now() + 72 * 3600_000;
  cooldowns.record(serviceScope("registry", "https://npm.pkg.github.com", "registry-fixture"), { status: 429, retryAt: deadline });
  w.ctx.credential = fakeCredential("registry-fixture");
  w.ctx.config.repos = [{ repo, package_auth: { provider: "github-packages", packages: ["@acme/editor"] } }];
  let probes = 0;
  w.ctx.packageAuthPreflight = makePackageAuthPreflight({ clock, cooldowns, fetch: async () => {
    probes++;
    return { status: 200, body: { cancel: async () => {} } };
  } });
  const request = requestControl(w.ctx, { handle: w.id, action: "message", note: "Owned input." });
  await w.tick.tick();
  const queued = w.state.get(w.id).control;
  assert.equal(queued.id, request.id);
  assert.equal(queued.note, request.note);
  assert.equal(queued.status, "queued");
  assert.equal(queued.started_at, undefined);
  assert.equal(queued.next_at, deadline);
  assert.equal(probes, 0);
  assert.equal(w.runner.started.length, 0);

  clock.set(new Date(deadline).toISOString());
  await w.tick.tick();
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.equal(probes, 1);
  assert.equal(w.runner.started.length, 1);
});

test("a cooldown without non-submission proof cannot replay a claimed dispatch", async () => {
  const w = world();
  const cooldowns = makeRecoveryCooldowns({ clock: w.ctx.clock });
  const scope = providerScope("claude", "fixture");
  cooldowns.record(scope, { status: 429, retryAt: w.ctx.clock.now() + 3600_000 });
  const start = w.runner.start;
  w.runner.start = (...args) => { start(...args); throw cooldowns.deferred(scope); };
  requestControl(w.ctx, { handle: w.id, action: "resume" });
  await applyControl(w.ctx, w.id);
  assert.equal(w.state.get(w.id).control.status, "failed");
  assert.equal(w.state.get(w.id).control.next_at, undefined);
  assert.equal(w.runner.started.length, 1);
});

test("a cooldown preserves an observation-only resume of the original uncertain run", async () => {
  const w = world(), { clock } = w.ctx;
  const cooldowns = makeRecoveryCooldowns({ clock });
  const scope = providerScope("openai-agents", "fixture");
  const deadline = clock.now() + 48 * 3600_000;
  cooldowns.record(scope, { status: 429, retryAt: deadline });
  const job = { id: "original", running: true, execution: { acceptance: "unknown", providerState: "status-unknown" } };
  const calls = [];
  w.ctx.executionFor = () => ({
    capabilities: { transport: "remote" }, current: () => job,
    recover: async input => {
      const deferred = cooldowns.deferred(scope);
      if (deferred) throw dispatchNotSentError(deferred);
      calls.push(input);
      job.execution = { acceptance: "accepted", providerState: "running" };
      return job;
    },
  });
  w.state.update(w.id, { last: { run: job.id }, control: { id: "recover-original", action: "resume", status: "queued" } });
  assert.equal(await recoverControl(w.ctx, w.id), true);
  const saved = w.state.get(w.id).control;
  assert.equal(saved.status, "queued");
  assert.equal(saved.recoveryRun, job.id);
  assert.equal(saved.next_at, deadline);
  assert.deepEqual(calls, []);
  assert.equal(await recoverControl(w.ctx, w.id), true);
  assert.deepEqual(w.state.get(w.id).control, saved);

  clock.set(new Date(deadline).toISOString());
  assert.equal(await recoverControl(w.ctx, w.id), true);
  assert.deepEqual(calls, [{ authorized: true, operationId: "control-recovery:recover-original" }]);
  assert.equal(w.state.get(w.id).control.status, "applied");
  assert.equal(w.runner.started.length, 0);
});

test("isolated helper refusal keeps the message queued through settlement and resumes once", async () => {
  const w = world();
  const session = w.state.get(w.id).session;
  const job = w.runner.start("fix", "claude", [], {});
  const original = w.runner.started[0];
  original.leaderOnly = true;
  w.state.update(w.id, { last: { run: job.id, exit: null } });
  const input = { handle: w.id, action: "message", note: "Preserve this correction.", interrupt: true, requestId: "isolated-interrupt" };
  requestControl(w.ctx, input);
  w.runner.kill = () => {
    original.killed = true;
    throw Object.assign(new Error("helper refused"), { code: "RUN_STOP_UNVERIFIED" });
  };
  assert.equal(interruptControl(w.ctx, w.id), true);
  assert.equal(requestControl(w.ctx, input).status, "queued");
  assert.equal(w.state.get(w.id).control.stop_run, job.id);
  assert.equal(await applyControl(w.ctx, w.id), false);
  w.runner.finish([], { exit: 137 });
  w.state.update(w.id, { reason: "operator-interrupted", last: { run: job.id, exit: 137 } });
  await applyControl(w.ctx, w.id);
  await applyControl(w.ctx, w.id);
  assert.equal(requestControl(w.ctx, input).status, "applied");
  assert.equal(w.runner.started.length, 2);
  assert.ok(w.runner.started[1].args.includes(session));
  assert.match(w.runner.started[1].args.at(-1), /Preserve this correction/);
});

test("queued resnapshot adopts the edited contract and continues the same session once", async () => {
  const w = world();
  const { prd, session } = w.state.get(w.id);
  const checkout = join(w.home, "operator");
  const filename = join(checkout, prd);
  mkdirSync(dirname(filename), { recursive: true });
  const original = GOOD_PRD.replace("harness: codex", "harness: claude");
  const edited = original.replace("npm test", "npm test -- --changed");
  assert.notEqual(edited, original);
  writeFileSync(filename, edited);
  let snapshot = original, writes = 0;
  w.ctx.readPrd = () => snapshot;
  w.ctx.writePrd = (_, text) => { snapshot = text; writes++; };
  const job = w.runner.start("fix", "claude", [], {});
  w.state.update(w.id, { checkout, last: { run: job.id, exit: null } });
  const input = { handle: w.id, action: "resume", resnapshot: true, requestId: "snapshot-after-stop" };
  requestControl(w.ctx, input);
  assert.equal(await applyControl(w.ctx, w.id), false);
  assert.equal(writes, 0);
  w.runner.finish([], { exit: 137 });
  w.state.update(w.id, { last: { run: job.id, exit: 137 } });
  await applyControl(w.ctx, w.id);
  await applyControl(w.ctx, w.id);
  assert.equal(requestControl(w.ctx, input).status, "applied");
  assert.equal(snapshot, edited);
  assert.equal(writes, 1);
  assert.equal(w.runner.started.length, 2);
  assert.ok(w.runner.started[1].args.includes(session));
});

test("why reports exact isolated shutdown evidence and the supported resume action", () => {
  const w = world({ reason: "run-stop-unverified" });
  const { id } = w.runner.start("fix", "claude", [], {});
  Object.assign(w.runner.started[0], {
    pid: 100, birth: "Wed Sep 30 20:00:40 2026", leaderOnly: true, killed: true, exit: 137,
    stopError: "Process inspection unavailable for root PID 100",
    stopRemaining: [{ pid: 105, group: 105, started: "Wed Sep 30 20:00:45 2026" }],
    stopOrphans: [{ pid: 107, group: 105, started: "Wed Sep 30 20:00:47 2026" }],
  });
  w.state.update(w.id, { last: { run: id, exit: null } });
  const output = why(w.ctx, { handle: w.id });
  assert.match(output, /root PID 100 .* fenced/);
  assert.match(output, /Process inspection unavailable for root PID 100/);
  assert.match(output, /PID 105 \(birth Wed Sep 30 20:00:45 2026, group 105\)/);
  assert.match(output, /unresolved group members: PID 107 \(birth Wed Sep 30 20:00:47 2026, group 105\)/);
  assert.match(output, /gallivant resume widget\/widget-export/);
});
