# Workspace cleanup

Gallivant removes disposable task workspaces after the Git host confirms that a
PR was merged. It attempts cleanup as part of terminal closeout and records the
exact merge identity with the cleanup result. A pending filesystem retry remains
an owned maintenance debt, but it does not hide the terminal `done` transition
or hold a dependency chain after the merge and delivery evidence qualify. The
same coordinator path serves GitHub and Bitbucket; it does not merge PRs, waive
review or satisfy an acceptance criterion.

Eligible directories are the private task clone beneath the configured
`worktrees` root and recorded, settled local-review preparation directories.
Removing a clone also removes its installed dependencies, build outputs and
private per-task credential configuration. No separate cleanup command or
provider-specific setting is needed.

Local implementation harnesses receive a private, short task-scoped directory
through `TMPDIR`, `TMP` and `TEMP`. The path keeps Unix socket names within
platform limits. The launch records its exact directory identity outside the
checkout. The private npm cache lives under `.cache/gallivant/npm`. The
coordinator checks both kinds of ownership before removing them, including
any legacy temporary alias that is part of a merged workspace's cleanup.
Explicit absolute paths such as
`/private/tmp/custom-test-output` remain the task author's responsibility.

The coordinator preserves:

- Operator checkouts and directories still referenced by another task or chain.
- Open PRs and PRs closed without merging.
- Local changes, untracked files, stashes, unpublished branches, changed origins
  or heads, linked worktrees, submodules, hidden index flags and in-progress Git operations.
- Live author/reviewer processes, uncollected results and ambiguous cancellations.
- Task/PRD snapshots, registry and chain records, execution logs, receipts,
  review metadata and immutable review history.

A retained checkout is recorded with its reason. A transient filesystem failure
or unsettled execution leaves cleanup pending for a subsequent coordinator poll;
it does not start another agent or consume a review round. Before deletion starts,
the coordinator saves the exact directory identity. After a crash, cleanup can
finish deleting that same directory even if `.git` was already removed. A
replacement directory does not inherit that permission.

Permission failures receive a six-hour retry receipt instead of running on every
coordinator poll. The durable deletion intent and terminal task evidence remain
in place during that delay. The completed task continues to report pending
cleanup, and the bounded maintenance lane owns the retry. After fixing the
reported cause, `gallivant recheck owner/repository/task-id` can schedule that
closed task's cleanup for immediate re-proof. It does not reopen the task, start
an agent, contact a model provider or reset a budget. A later attempt must
prove the same directory identity and every ordinary cleanup boundary again.
Only a pending receipt written after the author and every recorded reviewer
settled and the task owner stayed unchanged can accompany terminal closeout.
Pending author, reviewer or ownership settlement remains blocking. Older
pending receipts without this proof are rechecked once under the current
cleanup owner before their saved backoff is trusted. If that recheck still
cannot prove author or reviewer settlement, its exact PR/head receipt remains
blocking and its new retry cadence is preserved; the coordinator does not
repeat the same failed proof on every host poll.

Inventory admission remains bounded before any recursive deletion. A proved
whole task clone allows 64 GiB, 250,000 entries, 64 directory levels and 30
seconds. The entry and time ceilings include headroom over an approximately
173,000-entry pnpm checkout that took 18.6 seconds through the same Node
inventory path on macOS. A hard link in that clone is admitted because removal
only unlinks the name beneath the proved task root; the shared inode and every
external name remain untouched. Scratch, cache and review artifacts retain the
stricter 150,000-entry, one-second and no-shared-link defaults. Crossing any
applicable ceiling retains the whole workspace. A `path-boundary` retention
records the specific failed proof and is eligible for another ordinary cleanup
attempt after six hours. Older retained records for any currently retryable
proof that lack that schedule are checked once and then receive the same bounded
retry receipt. This lets a stronger cleanup implementation remove an old false
retention without turning legacy records into a polling loop. These retries do
not relax Git cleanliness, ownership, path, hard-link, mount or special-file
checks.

Gallivant's private clone can contain the exact approved PRD and carried source
snapshots that it placed there for the task. Those exact working copies, whether
untracked or deliberately different from the committed blob, are
coordinator-owned inputs and do not by themselves retain an otherwise settled
merged workspace. Cleanup compares their current bytes with the saved snapshots
before excluding their exact paths from the Git cleanliness proof. Changed,
staged or missing inputs, published outputs, and any unrelated local file still
retain the entire checkout for inspection.

Cleanup Git probes use a credential-free environment, disable filesystem-monitor
and other execution hooks, and disable configured clean/process filters and
network transports. Repository-local configuration cannot authorize a callback in
the coordinator. Reviewer cleanup collects already-exited recorded jobs without
dispatching another review, and pending learning-audit deliveries remain retryable
after workspace cleanup settles.

Inspect the result with:

```sh
gallivant why owner/repository/task-id
```

If the task is already closed and still reports pending or retained workspace
cleanup, the same handle can be passed to `gallivant recheck` to wake only the
bounded maintenance lane. A settled `done` cleanup receipt refuses the request.

Tasks whose policy stops implementation at PR readiness remain eligible for a
bounded, host-only merge observation for cleanup. Completed entries with remaining closeout use the bounded maintenance lane.
An exact pending cleanup receipt and a proved retain outcome both preserve the
chain's cleanup obligation without turning local filesystem availability into a
delivery gate. A separately scheduled maintenance attempt can retry pending or
changed proof without reopening a completed task. Optional archives have
independent retention.

Cleanup is scoped to Gallivant's own directories. It does not prune arbitrary
`/tmp` files, global npm/pnpm caches, Docker images or user data. Keep adequate disk
headroom for concurrent dependency installs and tests. A local harness's `ENOSPC`
can refer to the host disk shared by its sandbox, temporary files and session logs.

Run and review archives remain available for recovery and audit. Their long-term
retention is separate from disposable workspace cleanup; do not delete private
review history independently of its registry references.

## Headroom and qualified maintenance

New work checks the actual target mounts for available bytes and inodes before
clone, preparation or launch. Memory and load can also defer heavy dispatch.
The coordinator keeps existing authors and safe observation eligible. Package
installs remain on demand.

Run `gallivant recovery resources [handle]` for a redacted dry run. The report
shows mount roles, available capacity, artifact class, reason code and next
observation. Ownership requires an exact settled owner and artifact identity. Qualified maintenance can
retire settled scratch, compact coordinator-created npm caches after their warm
period and revisit explicitly retryable checkout proofs after six hours. The
protected recipe limits roots, retention, mutation count and bytes. Dirty
source, active or uncollected work, approved inputs, UI logs, backup files and
unresolved Git recovery journals remain protected. A replaced directory or
shared mount is retained.

When an approved reserve is available, the coordinator can release its exact
inode to make space for the journal. The deletion intent includes the canonical
root and directory identity. It is synced before removal. Recovery can re-sync
an existing intent without allocating a new state file and reconcile the same
directory after interruption. If recording remains unavailable, cleanup pauses.
Leave the reserve receipt and pending intents in place when investigating space
pressure. [Configuration and disable controls](config.md#recovery-scheduling-and-headroom)
