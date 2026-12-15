# PRD chains

**Gallivant automates delivery; humans approve integration.** A chain starts its next PRD only after the Git host confirms
that the preceding PR was merged into the planned base branch. Gallivant never merges PRs. Passing tests, an accepted
receipt, `ready-for-human`, and a finished agent session are progress toward that decision; none starts the next task.

This lets you approve a multi-hour or multi-day plan once, then review meaningful milestones as they arrive. It does
not promise uninterrupted execution while you are unavailable: a dependent chain waits for your merge. Put cohesive
implementation steps inside one PRD to keep the number of integration decisions manageable.
Research and documentation milestones work the same way when their outputs live
in the repository and have concrete verification. Natural-language task intake
can prepare individual briefs, but `chain` itself takes ready PRD paths; it does
not infer dependencies from chat or queue unfinished intake sessions. Hosted and
local implementations retain the same human merge gate, and the coordinator must
remain running to observe it.

## Queue a plan

Create each PRD in the repository it describes and mark it ready:

```sh
gallivant ready docs/prds/foundation.md
gallivant ready docs/prds/integration.md
gallivant ready docs/prds/launch.md
gallivant chain launch docs/prds/foundation.md docs/prds/integration.md docs/prds/launch.md
```

A chain requires at least two ready PRDs, all in one checkout of the same repository and targeting the same base
branch. Configure that repository's [base](config.md#the-base-branch) before queueing, or pass `--base <branch>` when
creating the chain. Every task must be new to Gallivant; existing
registered runs and IDs already reserved by another chain are refused. Do not start queued PRDs separately.

Queueing records the approved order, base, and fingerprints of the PRDs and their carried `sources` files. It brings
up the existing daemon if needed. The daemon starts the first task, uses the ordinary implementation and review loop,
then waits for the merge. Each successor starts in its own checkout from the updated base. A final merge completes
the chain; closing any milestone's PR without merging stops it.

Chain dispatch is linear, with one repository, one base and one active milestone per chain. Unrelated tasks and
other chains can run independently. Use local validation to inspect JSON or YAML dependency graphs. See
[declarative dependency plans](dependency-plans.md).

## Continue after an existing PR

If the first task already has a registered PR, keep its current run and queue only the new work:

```sh
gallivant chain launch --after https://github.com/your-org/your-repo/pull/123 docs/prds/launch.md
# A registered handle also works:
gallivant chain integration --after your-org/your-repo#123 docs/prds/integration.md docs/prds/next.md
```

`--after` accepts a PR URL from a supported Git host or a registered run handle. Register the PR first if it is not
already tracked. At least one **new** ready PRD is required, in the same repository and approved base as the PR.
The predecessor is a dependency, not a newly started milestone: its session, review policy, counters and any existing
chain ownership stay unchanged. The usual `say`, `recheck` and `resume` commands still manage that run.

The chain records the exact registered PR, repository, branch and base. It waits for the author process to finish
and the host to confirm a merge, then checks that merge commit in both the remote base and the successor's clone.
An open PR marked ready does not release the dependency. A removed or retargeted registration, a closed unmerged PR,
or missing merge ancestry stops dispatch. Retry and resnapshot cannot replace the predecessor; cancel and create a
new chain to change it. Progress counts only the newly queued milestones and displays the predecessor separately.
Keep the predecessor registered until the chain finishes. Run a version supporting `--after` on every coordinator
using this home; do not downgrade while these chains remain active.

## Review work after a future milestone

Use `--after-chain NAME` to reference a producer's current terminal boundary.
Use `--after-node NAME:NODE` for one exact task, including a qualified ID such
as `checks/unit`. Both commands take one or more ready PRDs. Run the command
without `--approve` to review, then repeat it with `--approve DIGEST` through
the qualified operator ingress. The saved request freezes the producer instance,
node contracts and authorization. A subsequent PR binds to its original start.
Work appended to the producer leaves the saved boundary unchanged.
For example, review the command below while the `foundation` chain's final
task is still queued.

```sh
gallivant chain rollout --after-chain foundation docs/prds/rollout.md
```

The consumer waits for that task's original integration and settled closeout.
A hold or unmerged closure keeps the dependency waiting, and a force-push that
removes its merge invalidates the evidence for new starts.

These commands require the protected operator boundary. An approval with
positive graph capacity can dispatch once the exact producer receipts qualify.
The ordinary PRD-path and `--after` commands use the shared author limits and
retain their linear progression. [Dependency plan dispatch](dependency-plans.md#dispatch-and-integration)

`plan migration` previews a legacy checkpoint. In a qualified namespace,
`plan migration --approve DIGEST` seals the reviewed version and references
while keeping original chain approvals, pending claims and execution ownership.
Review again if the checkpoint moved. The coordinator reads the legacy
checkpoint through the linear graph adapter and retains the original claim
and run identities.

## Inspect progress

```sh
gallivant chain                 # list chains
gallivant chain launch          # milestones and the current wait or stop
gallivant status                # run status and chain progress
gallivant why your-repo#123     # details for a started milestone
```

Merge the current PR when you accept it. There is no separate close or next-step command. The daemon checks the
actual PR state and intended base, then verifies that the successor's base contains the merge commit. A local
`done` entry alone is insufficient because it can also describe a closed, unmerged PR.

If the current task needs a correction, use the existing `say`, `recheck` or `resume` commands for that run. Its
session, checkout and review budget belong to the normal run lifecycle. Recovering that task does not require a
second chain retry; the chain continues watching its current milestone.

A new base commit, including a merged predecessor, can trigger a bounded conflict repair in the current task's own
session and checkout. The repair pins that base SHA and consumes the existing iteration allowance. Newer base code
does not automatically supersede task work: the combined behavior must satisfy the approved brief and current
security requirements. Both sides must be inspected, any superseded task edit explained, and the result verified.

Repairing or pushing a conflict never starts a successor. Remote ancestry, new-head CI, required reviewer clearance
and the completion gate must pass before readiness; the host must then prove integration into the planned base.
Qualified repair journals keep their pinned base through later commits to the
base branch. A later repair needs separate eligibility within the same task
budget. A paused journal protects the checkout and private backups even when an
operator has already merged the PR.
A maintainer can merge before Gallivant records readiness. Once the owned author has settled and the host proves
that exact PR merged into the planned base, Gallivant closes the run and releases its successor, including after
a conflict repair. Missing CI, review or APort completion evidence remains unverified; observing your merge never
creates an approval or changes failed attestations. Cleanup uses the usual ownership checks and retains local work.
If its accepted author is still running, the coordinator observes the merge at the existing host polling cadence,
retires that exact execution through its cancellation ledger, and waits for confirmed cessation before cleanup
or successor dispatch. An unavailable host or unproved identity cannot terminate work; an unconfirmed remote
cancellation stays pending without sending another accepted cancellation or publishing late results.
Dirty recovery, ambiguous ownership,
failed pushes, changed inputs and exhausted or duplicate repair attempts retain the checkout and stop with the
[named repair reason](commands.md#base-repair-troubleshooting). Fix the current task's evidence before retrying the
chain; a chain retry cannot resnapshot an active repair or grant another worker authority.

## Change the remaining plan

Changing a queued PRD or a carried source pauses dispatch rather than silently accepting new instructions. Review
the changes, run `ready` for any updated brief, then explicitly approve the unstarted portion again:

```sh
gallivant chain launch --retry --resnapshot
```

This only reapproves briefs and sources for tasks that have not started. To update an active task, use
`gallivant resume <handle> --resnapshot` instead. The chain's order, task identities and base stay fixed; cancel and
queue a new plan if those need to change.

Keep `sources` for planning inputs that the successor should carry unchanged. Read predecessor implementations and
generated artifacts from the newly merged base. Gallivant refuses to overwrite a base file changed since queueing
with an older carried copy; reconcile the planning input before retrying. Keep the checkout containing the approved
briefs available until they have started.

## Recover or cancel

After fixing a chain-level problem, retry its checks:

```sh
gallivant chain launch --retry
```

Retry does not approve edited briefs, reset iteration counts, or turn an unmerged PR into a satisfied dependency.
It applies only to a stopped chain. If you reopen a closed PR and want Gallivant to continue its review loop, register
that PR again before retrying the chain; a locally `done` run is not resumed merely by reopening its GitHub PR.
Chain and approved YAML plan launches use Git and host operation timeouts. The standalone coordinator keeps polling existing tasks
during checkout and revalidates the chain's approval and predecessor merges before launching the author.
If a daemon stopped during dispatch and cannot prove whether a session started, the chain stops for inspection.
Check the chain detail, `gallivant why <handle>` when an entry exists, the run logs and `~/.gallivant/daemon.log`.
Retry never clears an ambiguous pending-start claim. Do not delete claims or worktrees merely to force another
start: an earlier process may still be working there.

To stop future dispatch:

```sh
gallivant chain launch --cancel
```

Cancellation preserves already started sessions, branches, PRs and checkouts. An active milestone remains under
the ordinary review loop. It does not cancel or undo work that has already started.

Chain approval and unstarted milestones live in local `state.json`; unlike an open PR's identity, they cannot be
reconstructed from GitHub. Preserve your Gallivant home when moving the daemon to another machine.

Repository identity, credential transport and PR evidence are defined by the
[Git host contract](git-hosts.md). GitHub and Bitbucket Cloud can dispatch;
Bitbucket's live no-reviewer path has been qualified on a disposable public
repository. Independent Bitbucket review remains unvalidated. Existing IDs and
chain ownership are retained without a state migration.

## Browser workspace

The [chain workspace](ui-chains.md) provides an ordered dependency list, saved
merge evidence, task and PR links, and explicit review/confirmation for future
retry, changed-input approval and cancellation. It uses the same chain services
and merge gates as the CLI. New chains are still created with CLI intake.

A maintainer can merge a predecessor while it is stopped. The coordinator checks the exact PR and base ancestry, waits for owned authors to cease and records a cleanup receipt before claiming a successor. A pending filesystem retry remains visible and scheduled; it does not delay a qualified successor. A retained checkout can contain dirty work or a later milestone's inputs. Inspect the predecessor with `gallivant why HANDLE` and the chain with `gallivant chain NAME`. A closed, unmerged PR leaves its successful-integration successor unclaimed.

An operator `recheck` that observes a terminal merge wakes the affected chain
without waiting for its normal host polling interval. The merge receipt releases
the predecessor on that bounded coordinator wake; the already released successor
starts on the next wake. This changes scheduling latency only. It does not grant
merge authority, skip ancestry checks or erase the cleanup obligation.

Chain and repository holds fence new successor claims, including claims that
were already preparing when the hold changed. A running child keeps its
independent lifecycle. Disposable overnight qualification also requires a
separate authority-gated case that stays stopped. [Recovery qualification](recovery-qualification.md)
