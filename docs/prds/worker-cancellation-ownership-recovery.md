---
status: ready
harness: codex
aport_decision: 807f3ace-91ab-4022-92e5-4fdb506f93df
---

# Reconcile isolated worker cancellation ownership

## Problem

An interrupted Gallivant run under the dedicated worker can spawn rapidly changing nested and detached tool process groups. Gallivant correctly refuses to signal a process whose identity it cannot prove, but a child appearing between process capture and delegated signalling can leave the run permanently marked `run-stop-unverified`. Even after the leader exits and all owned descendants finish, the stale member snapshot can keep `resume --resnapshot` blocked, forcing unsafe manual process and state repair. Cancellation needs bounded, durable reconciliation without ever signalling concurrent sibling jobs or reused PIDs.

## User stories

- As an operator interrupting a worker task, I want Gallivant to stop and reconcile only that task’s verified process tree, so that I can safely resume without editing internal run files.
- As a security administrator, I want changing process trees, concurrent sibling jobs, and PID reuse to fail safely, so that cancellation never crosses a task or OS-user boundary.
- As a Gallivant maintainer, I want cancellation evidence and recovery to survive coordinator restarts, so that one transient inspection race cannot strand a task forever.

## Acceptance criteria

- Given a dedicated-worker run owns a verified launcher, worker, nested tools, and detached child groups, when interruption begins, then Gallivant derives ownership from the persisted root identity and verified descendant lineage rather than treating every process of the worker account as owned.
- Given the owned process tree changes between capture and signal delivery, when a new descendant appears or an earlier member exits, then Gallivant performs a bounded rescan-and-signal reconciliation that only targets birth-verified owned descendants and never converts process churn into authority over an unverified PID or group.
- Given multiple Gallivant tasks run concurrently under the same dedicated OS account, when one task is interrupted, then sibling launchers, process groups, tools, tests, and browser helpers remain running and absent from the interrupted task’s persisted ownership set.
- Given a recorded PID is reused, its birth identity changes, process inspection is unavailable, or the delegated worker helper returns an unexpected receipt, when cancellation reconciles, then Gallivant signals nothing unverified, keeps the dispatch fence, and reports bounded actionable evidence rather than claiming cessation.
- Given the leader has exited and every birth-verified owned descendant is gone, when the coordinator next reconciles or the operator invokes resume, then the run automatically becomes settled, preserves its exit and quarantine history, and no manual edit of `job.json`, `execution.json`, or registry state is required.
- Given verified descendants ignore `SIGTERM`, when the persisted fallback deadline arrives, then the worker-side helper sends `SIGKILL` only to the still-matching owned identities, rescans to prove cessation, and records the final member evidence before allowing another writer.
- Given cancellation is interrupted by a coordinator restart, when the daemon recovers the task, then it resumes the same stop intent, deadline, root identity, and bounded reconciliation without minting a new run or losing newly observed owned descendants.
- Given an operator queues an interrupting message or a PRD resnapshot, when the original run settles, then Gallivant applies the queued control exactly once, adopts the approved snapshot when requested, and resumes the same provider session without duplicating work.
- Given the cancellation cannot settle within its bounded policy, when Gallivant stops with `run-stop-unverified`, then `why` identifies the exact surviving or uninspectable ownership evidence and a supported reconciliation action; it does not require killing every process for the worker account or editing private JSON.
- Given the implementation is tested, when process-tree fixtures cover nested groups, rapidly appearing and exiting children, TERM-resistant tools, concurrent sibling tasks, worker-helper refusal, restart recovery, PID reuse, unreadable `ps`, and eventual natural exit, then every safety refusal and successful recovery is deterministic on macOS and Linux.

## Verify

- `node --test --test-reporter=spec test/run_stop.test.mjs test/execution-backends.test.mjs test/control.test.mjs`
- `npm test`
- `git diff --check`

## Where to look

- `lib/run.mjs`
- `lib/execution.mjs`
- `lib/control.mjs`
- `lib/tick.mjs`
- `lib/local_plan_boundary.mjs`
- `bin/local-plan-worker-signal.mjs`
- `test/run_stop.test.mjs`
- `test/execution-backends.test.mjs`
- `test/control.test.mjs`
- `docs/execution.md`
- `docs/commands.md`

## Out of scope

- Weakening PID-birth checks, signalling an entire worker account, or treating an OS process group alone as sufficient ownership.
- Restarting the Gallivant daemon, changing worker enrollment, or replacing the dedicated non-admin account model.
- Cleaning unrelated historical run data or changing remote-provider cancellation semantics.
