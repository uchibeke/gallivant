# Commands

Use `gallivant --help` (or `gallivant help`) for the installed CLI's syntax and
`gallivant --version` for its version. This reference covers the CLI; the
[task service](tasks.md), [runtime embedding](execution.md) and
[delivery integrations](task-delivery.md) expose the same core operations to hosts.

## Command index

| Intent | Command | Notes |
|---|---|---|
| Set up the current repository | `gallivant init` | Private config, this repository in `repos`, then the `doctor` report; safe to repeat. |
| Check setup/connectivity | `gallivant doctor` | `--network` tests DNS/HTTPS; `--probe` is a real Claude run. |
| Prepare a task | `gallivant task "request"` | Uses inference; implementation requires `--run` authorization. |
| Inspect/continue a prepared task | `gallivant task list`, `inspect`, `answer`, `resume`, `validate`, `start` | Task IDs and exact revisions; see [task operations](#task-operations). |
| Create a written brief | `gallivant new NAME` | Writes a draft template in the target repository. |
| Validate/record readiness | `gallivant ready PRD` | `--check` is local validation without hosted recording or file changes. |
| Start work and services | `gallivant start [PRD]` | No PRD starts/reuses services only; `--no-open` and `--no-server` are available. |
| Sequence work | `gallivant chain` | Each successor waits for the previous PR to merge; never auto-merges. |
| Inspect a dependency graph | `gallivant plan validate <file> --json` | Compiles local JSON or YAML and returns a structural preview. |
| Review graph work | `gallivant plan [NAME]`, `plan preview/request/approval`, `plan queue`, `plan attach/edit/hold/unhold/cancel/retry/requalify/migration` | Protected operator ingress for saved reviews, admission and changes. |
| Adopt/reset a PR | `gallivant register PR_URL` | Explicit registration; existing entry resets its review budget and cursor. |
| Run the coordinator | `gallivant up` | Foreground loop; `--once` performs one cycle. |
| Stop services | `gallivant down` | Leaves active agent processes running. |
| Inspect runs | `gallivant status` | `--all` includes finished rows; `--json` is available. |
| Start the dashboard | `gallivant serve` | Same service startup as `start` without a PRD; loopback only. |
| Diagnose a stop | `gallivant why HANDLE` | Shows state, failure and pending controls. |
| Continue stopped execution | `gallivant resume HANDLE` | Preserves the session; explicit changed-brief acceptance uses `--resnapshot`. |
| Re-evaluate PR gates or retry terminal cleanup | `gallivant recheck HANDLE` | No budget reset, no CI rerun, no replacement for execution recovery. |
| Qualify or change review policy | `gallivant review qualify|status|policy|dispute` | Qualification is separate and may be paid only with `--run`; policy changes preserve the task and session. |
| Send a correction | `gallivant say HANDLE --note "..."` | Queues same-session delivery; supported local runs can use `--interrupt`. |
| Stop future dispatch | `gallivant cancel HANDLE` | Requests cancellation; inspect confirmation before assuming the process stopped. |
| Forget tracking | `gallivant remove HANDLE` | Leaves the PR, branch, labels and checkout in place. |
| Collect/review lessons | `gallivant learn` | Repository-scoped collection; production application remains unqualified. See [learning commands](#learning-commands). |

A **run handle** is `<repo>#<pr>` (short name or `owner/name`), the registry ID
`<repo>/<prd-id>`, or a PRD path. Bare PR numbers are ambiguous and refused.
Task-intake commands instead use their returned **task ID and revision**; learning
commands use a **repository, candidate ID and revision digest**. These identities
are not interchangeable.

Local implementation adapters are `claude`, `codex`, `gemini`, `opencode` and
`goose`; `openai-agents` is hosted execution. Availability depends on the configured
provider/model, permissions and tested adapter capabilities, not just the command
name. `codex-cloud` is registered for recovery but refuses new dispatch. See the
[current support matrix](../README.md#harness-support), [Agents API](openai-agents.md)
and [Codex Cloud gate](codex-cloud.md). There is no separate cloud start command:
select the configured harness in the PRD or task preparation.

## `gallivant init [--harness codex|claude] [--worktrees <directory>]`

Set up the Git checkout you run it in. Published form:
`npx --yes @uchibeke/gallivant init --harness codex`.

Before writing anything it checks, in this order, that the directory is a Git
checkout whose `origin` is a github.com repository, that `gh` is signed in, that
the selected harness is installed at a supported version and signed in, and that
the resolved run credential can push to the repository. A failed check stops the
command with the exact fix (`gh auth login`, `codex login`, `claude auth login`,
or the remote or permission to correct) and leaves no state behind.
Classic credentials also need `public_repo` or `repo` scope; the account's push
role alone does not grant that scope. If the scope lookup fails, setup asks you
to retry before writing state. Fine-grained tokens have no OAuth scope header
and still require the repository permission check.

It then creates a private config from your authenticated GitHub login and the
selected installed harness (Codex by default for a new config), creates a
separate checkouts directory, disables optional notifications, records the
repository in `repos` once, and prints the `doctor` report plus the packaged
template paths. Its exit status is doctor's: `0` when every check passes, `1`
while checks remain.

Repeating it is safe. An existing config keeps every key as written; the only
change is the one `repos` entry for the current repository, never duplicated.
`--harness` adds a second supported harness without touching the first;
when both Codex and Claude are configured, pass `--harness` to choose one.
Concurrent updates use the same mutation lock as other CLI writes; if settings
change during the prerequisite checks, setup rechecks them before writing.
`--worktrees` is refused when it differs from the configured directory. `init`
does not sign in, change credentials, global harness settings, reviewer
installation or repository rules, and does not start a task. When run through
`npx` it says that nothing was installed globally and prints both the next `npx`
command and the optional `npm install -g @uchibeke/gallivant`. See
[installation](install.md). `--version` prints the installed package version.

## `gallivant doctor [--send] [--probe]`

`gallivant doctor --network <https-origin> [--json]` runs standalone, bounded
DNS/HTTPS diagnostics without loading config or credentials. Local sign-in checks
do not prove API connectivity. See [network recovery](network-recovery.md).

The install checklist and the health probe, one line per check, each failure with the exact command or file that fixes it. With no config it prints a complete config built from this machine. `--send` posts a test notification. `--probe` runs a real Claude session in a temp directory and confirms a write inside is allowed and a write outside is denied. Exit code 1 while anything fails.

`doctor` prints one line per repository in `repos` naming the base branch its pull requests will target and where that answer came from,
so a repository whose work should go to `staging` while nothing is configured is visible before a session opens a pull
request against `main`. A configured base that GitHub does not have is a failure here, with the fix. See [the base
branch](config.md#the-base-branch).


## `gallivant task [prepare] "request" [--stdin] [--run] [--json]`

Prepares an isolated canonical PRD through the shared task service. Accepts
`--dir`, `--repo`, `--base`, `--harness`, repeated `--context` files and a retry-safe
`--request-id`. Material unknowns return saved questions; `task answer` resumes
their identity using `--revision`, `--request-id` and repeated `--answer id=text`.
`task inspect`, `list`, `resume`, `validate` and `start` expose the same versioned
operations to CLI and in-process clients. Preparation uses inference but starts
implementation only with explicit `--run` authorization and exact readiness.
Configured Claude uses tool-free preparation; Codex 0.160.0+ uses its isolated
preparation profile; `openai-agents` uses a text-only session with no tools or
execution environment. All require their configured provider/model access.
Gemini, OpenCode and Goose can implement ready PRDs but cannot prepare them;
unsupported preparation returns `TASK_PREPARATION_BOUNDARY` without fallback.
Codex Cloud also refuses new implementation dispatch until its environment can be
bound to the intended repository. See [provider setup](config.md#execution-providers).

Requests can produce code, documentation, research or other repository artifacts.
A natural-language task still becomes an explicit, validated delivery contract;
it does not require the user to write a PRD first.
See [task operations](tasks.md) for examples, source delivery and stopping rules.
`--delivery pull_request` selects the typed delivery profile that alone authorizes
external actions for new tasks, `--completion-target` sets its completion
condition, and `--route harness|model` chooses the planner route. The result's
`review` object is the revision-pinned view an owner approves with `task start
--run`. See [typed delivery profiles](task-profiles.md).


### Task operations

Task state and process exit status answer different questions. The CLI exits 1
for a blocked task, daemon startup failure or an exception. Saved clarification
questions can return 0; automation must inspect `status`, `questions` and
`nextAction` in `--json` output before deciding that preparation is ready.

Use the ID and revision printed by the preceding operation; placeholders below
are not literal values. `--json` returns structured task state for automation.

| Operation | Syntax and purpose |
|---|---|
| Prepare | `gallivant task prepare "request" --dir CHECKOUT --harness NAME` creates a brief through the selected supported preparation adapter. The word `prepare` is optional. |
| Read stdin | `gallivant task --stdin` reads a complete piped request instead of a positional string. |
| List | `gallivant task list` lists saved intake tasks. |
| Inspect | `gallivant task inspect TASK_ID` shows current revision, questions and next action. |
| Answer | `gallivant task answer TASK_ID --revision N --request-id ANSWER_ID --answer 'QUESTION_ID=text'` resumes saved clarification; repeat `--answer` for multiple answers. |
| Resume preparation | `gallivant task resume TASK_ID --revision N` continues the saved preparation state; it is different from `gallivant resume HANDLE` for implementation. |
| Validate | `gallivant task validate TASK_ID --revision N` runs the shared readiness operation on the saved task. |
| Authorize/start | `gallivant task start TASK_ID --revision N --run` authorizes implementation for that exact ready revision. Prior authorization can make `--run` unnecessary. |

Preparation accepts `--repo`, `--base`, repeated `--context` files and `--verify`
commands, and a retry-safe `--request-id`. Answers may also add explicit context
and verification commands. `--completion-target delivery_ready|integrated` selects
whether the task tracks readiness or confirmed integration; neither grants merge
permission. Initial preparation returns the draft or questions for review even
when `--run` is present; approve the visible revision separately with `task start
--revision N --run`. `--no-daemon` leaves monitoring startup to an existing host
or explicit coordinator. See [task operations](tasks.md) for revision conflicts,
uncertain dispatch, evidence and authorization rules.

## `gallivant new <name> [--harness <name>] [--dir <repo>]`

Writes `docs/prds/<name>.md` into the repository you are standing in, from the template that ships with the package.
Run it from anywhere inside that repository: the root comes from git, not from the current directory, so a
subdirectory writes to the same place as the root. The name is lowercased and dashed to what the contract's `path`
rule accepts, so `gallivant new "Widget Export!"` writes `docs/prds/widget-export.md`.

The `harness:` line names whichever harness your config has, so the brief cannot ask for one you have not installed.
`--dir` is for the case where you are not inside the target repository.

It writes one file and nothing else: no registry entry, no branch, no network. The template deliberately fails the
contract, because a starting point that passed it would be a starting point nobody edits. `gallivant ready <path>
--check` prints what is still missing.

## `gallivant ready <prd.md> [--check]`

The explicit-file entry point to the shared readiness gate. `--check` validates [the contract](prd.md) using only the brief and its sources. It skips runtime config, credentials, hosted recording and file writes.

With APort configured, run the command without `--check` to record readiness for a draft or an already-ready brief.
It asks APort for a decision and atomically saves `status: ready` and the returned `aport_decision` before reporting the allow.
The command reports whether the file changed and leaves committing it to you. Hosted recording has a 15-second request
timeout. Validation, evaluator and write failures exit 1 and leave the brief unchanged. Local mode sets a draft's
status to ready, preserves any existing receipt and leaves an already-ready brief unchanged.

To reauthorize an edited brief, optionally run `--check` first, then run `ready` with APort configured. Use
`gallivant why` to inspect any in-flight contract change and `gallivant resume --resnapshot` with the task handle
when you intend to adopt it.

## `gallivant start [prd.md] [--no-daemon] [--no-server] [--no-open] [--port 8791] [--base <branch>]`

With no PRD, ensure the daemon and dashboard are running and open the dashboard.
With a PRD, submit that task first, then use exactly the same service startup.
The sequence below describes local CLI implementation. Hosted Agents execution
uses the same validation, snapshot, checkout and review ownership, but dispatches
through its transport: the coordinator verifies and publishes returned artifacts.
It sends no GitHub credential or local harness settings to the hosted sandbox.
[The execution contract](execution.md) covers durable remote dispatch and recovery.
Codex Cloud currently refuses new dispatch before starting work.

Local task submission:

1. Reads the PRD into a Request (see [the contract](prd.md)), which names the target repository: the checkout the file itself is in, so the PRD has to live inside the repo it describes. Runs the full contract on it and refuses on the first failing rule. There is no override flag.
2. Requires `status: ready`, produced by the shared readiness path (`gallivant ready` or validated task intake).
3. Checks the selected harness version and sign-in before cloning or dispatch. A failed check refuses startup with its setup remedy; no model call is made.
4. Builds the run specification: the prompt, the session id, and the argv the harness will be spawned with, including the read-only `context_paths`. This validation happens before the clone, so unsupported local permissions do not leave a new checkout. A harness that cannot grant those directories as read-only is refused here, with nothing cloned and nothing registered, so rerunning `start` after fixing the config works rather than failing on a leftover worktree.
5. Works out the base branch: the pull request this will open targets it, and the new branch is cut from it. `--base` wins, then the base configured for this repository in `repos`, then the repository's default branch, which is the fallback and what an operator who configures nothing gets. A `--base` is written into `repos` so it is typed once per repository. A base that GitHub does not have fails here, before anything is cloned: left to `gh pr create --base` it would fail after the run had implemented the brief and spent the budget. See [the base branch](config.md#the-base-branch).
6. Clones the repo into `<worktrees>/<repo>/<prd id>` (partial clone, blobs on demand) on a new branch `work/<prd id>` cut from that base, fetched first so the cut is from the current base rather than a stale local ref. Your own checkout is never touched.
7. Saves the daemon's own copy of the PRD and each carried `sources` file under `~/.gallivant/prds/`. Fix rounds and the completion gate read these snapshots, so a session cannot rewrite its own brief. Records where your copy lives, plus a fingerprint of the contract, for later comparison: see [editing the brief after the work has started](prd.md#editing-the-brief-after-the-work-has-started).
8. Copies those snapshots into the checkout at their original repository paths, creating directories as needed. The PRD is usually only in your own checkout; this copy lets the session commit it with the implementation. Copies in the session's checkout are writable and are never read back for a decision.
9. Starts the session detached with the PRD as its prompt, records the session id, and remembers the repo for recovery.

The entry is `running` until the daemon sees the run end. Then either a PR exists on the branch and the entry enters `pr-open`, or a successful worker that did not open one stops with `no-pr`. A failed or incomplete worker without a PR stops with `harness-error`; inspect its run log. Recognized terminal connection, model-capacity and service-busy failures use the bounded [provider recovery](network-recovery.md) path instead.

Workers must collect verification results before returning. Claude launches disable
native background shell/subagent execution and disallow `Monitor`, which otherwise
remains available despite that setting. This applies to both new and resumed
implementation/review runs, without changing the operator's global settings,
sandbox, APort hooks or task allowances. Temporary development servers may still
be used within a run, with their tests collected and processes cleaned up before
returning. Shell checks need explicit timeouts sufficient for the check and within
the approved limits; a timed-out check is not a pass. Tool-free preparation keeps
its existing deny-all boundary. These native controls are described in Claude's
[environment reference](https://code.claude.com/docs/en/env-vars) and
[Monitor documentation](https://code.claude.com/docs/en/tools-reference#monitor-tool).

A background-task notification's result cannot settle the main task or hide its
failure. Gallivant owns durable wakeups and review polling. It does not blindly
restart every `no-pr` or missing-result failure, which could repeat external
effects or run unchanged blocked work indefinitely. After upgrading, explicitly
resume an already stopped run once; future launches receive the lifecycle policy.
An interrupted pre-PR session becomes resumable only after its owned process tree
has stopped. Late results stay quarantined; the coordinator still discovers any
PR already opened before delivering the queued correction to the same session.
An older failed interrupt is repaired to a stopped state, preserving its message
for an explicit retry instead of replaying that failed request automatically.

It also brings the daemon up in the background if one is not already running, and waits until the daemon reports
itself before returning. That is not a convenience: `start` opens a session that will open a pull request, and the
daemon is the only thing that then reads reviews, dispatches fixes and reaches ready-for-human. Without it the PR sits
untouched and nothing says so, which is the one failure this tool exists to prevent. `--no-daemon` skips it, for the
case where you are about to run `gallivant up` in the foreground yourself.

A daemon started this way is detached, so it outlives the terminal that ran `start`, and its output goes to
`~/.gallivant/daemon.log`. A second `start` does not add a second daemon.

The dashboard also runs detached, writes `tracker.log`, and opens in the default
browser. `--no-open` leaves it running without opening a tab; `--no-server` skips
dashboard startup and opening. These flags do not stop services already running.
A headless machine prints the URL. Process identity, instance, code and port are
checked before reusing a tracker; a port owned by another app/home is refused.
To change a running tracker's port, `gallivant down`, then `gallivant start --port N`.
If service startup fails after dispatch, the command reports the partial failure
with exit code 1. Retry `gallivant start` without a PRD, not the original submission.

`gallivant down` stops the verified daemon and standalone tracker. Existing agent
processes continue; restart monitoring with `gallivant start`. Embedded trackers
are owned by their host and are not stopped by this command.

## `gallivant plan validate <file> [--dir <directory>] [--checkout <relative-directory>] [--json]`

Compile and check a local dependency plan. The command prints a summary by
default and returns the normalized graph, source digests and approval digest
with `--json`. See [the grammar and runnable examples](dependency-plans.md).

| Command | Effect |
|---|---|
| `gallivant plan setup --check [--worker USER] [--json]` | Report the selected host, worker identity and launch, approval access, configured graph ceilings and first prerequisite. Runs bounded checks without admitting work or writing config. |
| `gallivant plan setup [--worker USER]` | Enroll the qualified local worker and operator for this home and set positive graph ceilings. Reports when to reload. |
| `gallivant plan preview FILE --json` | Resolve the full approval through bounded read-only host and checkout checks. The qualified local service returns a request ID for saving the review. |
| `gallivant plan request FILE --approve REVISION [--request-id ID]` | Save a pending review and print the standalone approval path. Use the preview's request ID to retry creation after a lost response. |
| `gallivant plan approval REQUEST_ID` | Inspect one saved review or its admission receipt through the private local socket. |
| `gallivant plan approve REQUEST_ID --approve REVISION` | Resolve the exact revision. Return the saved receipt if accepted, or print the browser approval link and exit 1 when approval still needs an operator channel. Trusted tool hosts can convey consent through the protected endpoint. |
| `gallivant plan queue FILE --approve DIGEST [--request-id ID]` | Save one reviewed plan through the private local service. Returns the receipt and tracker path. Reuse the digest and request identity after a lost response. |
| `gallivant plan [inspect] [NAME]` | List or inspect admitted plans in the authenticated operator's scope. |
| `gallivant plan login --repo OWNER/REPO [--repo OWNER/REPO ...]` | Issue a revocable, repository-scoped browser login with an absolute 30-day expiry. At `/plan-session`, use `operator` as the username and the returned session as the password. |
| `gallivant plan logout SESSION_ID` | Revoke one browser login by its returned session ID. Does not stop tasks or revoke other logins. |
| `gallivant plan session --repo OWNER/REPO [--repo OWNER/REPO ...]` | Issue the existing 30-minute repository-scoped API credential. Accepted as a bearer token or Basic password; not renewed by polling. |
| `gallivant plan migration [--approve DIGEST]` | Preview or seal the exact legacy checkpoint. Legacy dispatch retains ownership. |
| `gallivant plan hold NAME [--group GROUP] --request-id ID` | Review a future-dispatch hold. Repeat with `--approve REVISION` to apply it. `unhold` and `cancel` use the same scoped review. |
| `gallivant plan retry NAME --node NODE --request-id ID` | Review rearming a blocked or provably unsubmitted node. |
| `gallivant plan requalify NAME --request-id ID` | Review renewal of an existing local plan's execution approval. Repeat with `--approve REVISION` to confirm through the private operator socket. |
| `gallivant plan edit NAME FILE --request-id ID` | Review exact changes to future work. `attach` adds a reviewed producer link using the same review and confirmation flow. |

Preview, request and queue accept the validation command's `--dir` and `--checkout`
arguments. Use the resolved preview's `approvalDigest` before its displayed
expiry. Admission, protected inspection and saved producer links require a
qualified deployment. [Dependency plan admission](dependency-plans.md#resolved-preview-and-admission)

Maintainers run `node scripts/qualify-dependency-plans.mjs --fixtures` from the
source checkout. The three protected modes use the exact admitted task,
manifest and evidence root. [Qualification commands](dependency-plan-qualification.md)

## `gallivant chain [<name> [<first.md> <next.md> ...]] [--base <branch>] [--after <pr-url|handle>]`

Queue at least two ready PRDs in order. All must be new tasks in one checkout of the same repository and on the same
resolved base. `--base` selects the base for a new chain; otherwise the repository config or default branch applies.
With `--after`, queue one or more new PRDs behind an already registered PR in that same repository and base.
The existing run is preserved; its exact PR, branch and base are pinned, and its merge must precede all queued tasks.
The daemon starts the first task and starts each successor only after the Git host confirms the preceding PR was merged
into that base. The final merge completes the chain. `ready-for-human`, a completed agent process and a local `done`
entry never satisfy the dependency; closing without merging stops the chain. Gallivant never merges for you.

With no arguments, lists chains. With only a name, shows that chain's milestones and current wait or stop. Queueing
brings the existing daemon up if needed. Independent runs continue alongside it.

| Command | Effect |
|---|---|
| `gallivant chain launch first.md next.md` | Approve the order and current brief/source fingerprints, then queue dispatch. |
| `gallivant chain launch --after your-org/repo#123 next.md` | Wait for the registered predecessor's verified merge, then start the new task. |
| `gallivant chain launch --after-chain foundation next.md` | Review a future terminal boundary and use its frozen prerequisites after approval. |
| `gallivant chain launch --after-node foundation:checks/unit next.md` | Review one future task boundary and wait for that task's integration after approval. |
| `gallivant chain launch --retry` | Recheck a stopped chain after its cause is resolved. |
| `gallivant chain launch --retry --resnapshot` | Explicitly accept updated briefs and carried sources for unstarted tasks. |
| `gallivant chain launch --cancel` | Stop future dispatch; preserve already started work and its review loop. |

Changed queued inputs require explicit reapproval. An ambiguous pending start is never cleared by retry because a
session may already have started. Recover an ordinary stopped milestone with its existing run controls; that does
not require a separate chain retry. See [PRD chains](chains.md) for the workflow, source preservation and recovery.

## `gallivant register <pr-url> [--harness <name>] [--session <id>] [--worktree <dir>]`

Puts a PR into the loop that Gallivant did not open, or resets one that stopped.

- With `--session` and `--worktree`, later fixes resume that session in that directory. A new local session attachment requires both values; an existing entry can reuse its recorded directory. The directory and provider session identity must match the original run. The id has to be one the chosen harness could have minted (a UUID for claude, codex and gemini, `ses_...` for opencode, `work-<uuid>` or legacy `gallivant-<uuid>` for goose), the same rule the PR block is held to: the value ends up in the harness's argv, where goose in particular derives its session file from it.
- Without `--session`, a compatible session recorded in the existing entry or validated PR metadata is retained. When none exists, the first fix starts a fresh session whose prompt tells it to read the PR with `gh pr view` and `gh pr diff` before changing anything.
- Without `--worktree`, the existing recorded checkout is reused, or a checkout is created from the PR branch at the standard path.
- A `--worktree` you pass is resolved to an absolute path first, so `.` means the directory you typed it in and not whatever directory the daemon happens to run in later. It is then checked before it is accepted: its `origin` must be the PR's repository and it must already be on the PR's head branch. A path that fails either check is an error, since the harness edits and pushes from that directory. It is never relocated or re-cloned for you, because a resumed session is keyed to the directory it ran in.
- On an entry that already exists: reason cleared, iteration reset to zero, a marked reset comment posted on the PR (so a count rebuilt from GitHub starts from zero too), cursor set to now, watching again. This is how you restart a `needs-human` PR after you fixed the conflict or answered the question. A fresh registration instead looks at the PR's whole history, so feedback already on it gets addressed.
- That reset comment is the reset boundary, so posting it is a precondition of the reset and not a best-effort extra. A count rebuilt from GitHub finds its marker and counts only the round comments after it; with the comment missing and `state.json` later lost, recovery reconstructs the rounds this command had just zeroed, and an entry restored at `max_iterations` stops with `iterations` on its next event having done no work in the round. If it cannot be posted, `register` refuses and changes nothing: the entry keeps its iteration, its state and its cursor, and running the same command again once GitHub answers does the whole reset in one go.
- A reset with a new `--harness` or `--session` makes two durable writes to GitHub. The reset comment goes first because it is safely repeatable: a count rebuilt from GitHub takes the LAST reset marker, so a second one counts as one. The identity block goes last, because that write is what a recovery reads the harness and the session out of. If a same-harness block write fails, the registry keeps its prior identity. For a cross-harness reset, the old entry is first fenced against dispatch; if the block write or ledger reservation is ambiguous, the fence remains and rerunning the same `register` command finishes the handoff after inspecting the last run. A failure before the identity write restores the prior entry.
- Changing `--harness` on an existing entry drops the inherited session and starts a fresh one on the next fix round. This also applies when both harnesses use UUIDs: a Claude session does not belong to Codex. An explicit `--session` can attach only without a harness change, and must have the chosen harness's format.

For a stopped PR whose local provider is exhausted, inspect `gallivant why widget#142` and confirm its last run has settled. Stop the coordinator with `gallivant down`, then run `gallivant register https://github.com/owner/widget/pull/142 --harness codex` and restart it with `gallivant up`. A cross-harness reset requires the coordinator's exclusive lock; it refuses while the daemon is running, so an old-provider dispatch cannot race the reset. The registration does not send a model request. The old execution ledger, result and run log remain under the same run tree. A new ledger is reserved for Codex before the registry changes, and recovery after `state.json` loss selects the latest ledger. A recorded handoff whose ledger is missing refuses dispatch until its matching backup is restored. The first fix prompt tells the new session to read the approved brief, local checkout, unpushed commits, PR and review threads, including after registry recovery. The former Claude conversation cannot be transferred. A reset starts the round count and feedback cursor from now, so earlier review comments do not trigger the new session. Post a **new** trusted PR comment beginning `/fix` with the work to continue; `@codex review` alone requests a reviewer, and `recheck` only reevaluates readiness. Do not repeat a successful `register`: each success posts another reset marker and restarts that cursor and count. A change between local harnesses refuses an unsettled run or any explicit `--session`: an ID's format cannot prove that the new provider owns that conversation. A PR with a saved brief keeps its original snapshot and acceptance criteria; the explicit register command records the new execution route separately from its original `harness:` field.

When the block names a PRD that exists on the PR's branch, the daemon's own snapshot of it is taken, exactly as recovery does, because the completion gate reads that snapshot and nothing else: without it the gate is skipped and the PR can be marked ready with no acceptance criterion evaluated. A snapshot already on disk is kept rather than replaced with the copy the session could have edited, and a PRD the branch does not carry is logged and the PR watched without a gate.

Fork PRs and closed PRs are refused. On managed `work/*` or legacy `gallivant/*` branches, the neutral recovery record is added or migrated to match the selected harness/session and PRD. Recovery after a lost `state.json` reads that record, so it must agree with the registry. A hand-made branch outside those conventions remains explicitly registered in local state; it receives no invalid recovery record and is still excluded from automatic recovery.

## `gallivant up [--once]`

The daemon. On boot it acquires `daemon.lock` before contacting GitHub and refuses to run if another daemon owns it. The lock records the PID, process start time and command; `ps` must be available to verify that identity. Its output uses a fixed locale and UTC, so a different terminal cannot mistake formatting differences for a replacement process. `daemon.json` reports health separately, so a failed health write cannot allow a second daemon. Background startup returns once ownership is published, while GitHub initialization may still be running. `down` verifies the recorded identity before sending SIGTERM, so a reused PID is not enough to stop a process. A live older daemon with a missing or unversioned identity is reported as `UNVERIFIED` and must be verified and stopped manually before restarting; its lock is never silently replaced.

It then reconciles with GitHub: for every repo in `repos`, every open PR of yours on a `work/*` (or legacy `gallivant/*`) branch with a valid block that is not in the registry is registered, with the iteration recovered by counting Gallivant's own round comments and the cursor set so old events are not replayed. The PRD snapshot is taken from the PR branch when the daemon has none. Missing checkouts are recreated from the PR branch.

A recovered entry is treated as newly asking, not as mid-conversation, and in two ways that `register` already worked this way:

- The reviewer clock is floored at `rereview_minutes` ago, so a PR whose last round comment is seven hours old is not stopped `reviewer-silent` on the very first tick. The silence accrued while no daemon was running to ask, and stopping for it tells you nothing you can act on while costing you a `register` to resume.
- Failing checks on the recovered head remain eligible for dispatch. Preserve the local state and run records whenever possible: recovery from PR metadata cannot reconstruct every in-flight action. A daemon exit does not discard worktree changes or necessarily stop an agent; inspect surviving runs before recovering from lost state.

The coordinator runs bounded progress and review work on separate schedules.
`poll_seconds` controls GitHub review and chain checks; provider progress and
readiness refreshes have their own bounds. A failed or pending provider/account
probe blocks dispatch for that scope, while independent scopes can continue.
Ticks do not overlap. `--once` runs a single tick and exits; normal `up` stays in
the foreground. Use `gallivant start` for background monitoring and the dashboard.

On a Mac the daemon runs `caffeinate -i` for its own lifetime.

## `gallivant down`

Stops the verified daemon and the standalone dashboard. Already-spawned agent
processes continue; the next startup recovers their recorded state. An embedded
dashboard remains owned by its host application. Use `gallivant start` to restart
services after updating the installed code. Do not start the same PRD again to
recover an existing task.

## `gallivant status [--all] [--json]`

Each task includes a read-only recovery summary. Use `--all` to include settled history and `--json` for the original incident reference, three activity clocks, retry deadline and outstanding obligations. [Recovery observations](autonomous-recovery.md)

```
gallivant  daemon up since 6h ago  last tick 40s ago  next in 80s  gh ok  claude signed-in (API unchecked)  codex signed-in (API unchecked)

NEEDS YOU
  widget#142        needs-human   base-conflict             round 2/30   -> staging   12m ago   gallivant why widget#142
  api#31            ready         green, no blocking findings, receipt accepted  round 1/3   -> main   2h ago    https://github.com/acme/api/pull/31

RUNNING
  guard#88          fixing        review 2201 by chatgpt...  round 1/3   -> staging   3m ago
  widget#150        waiting       on reviewer, nudged once   round 0/3   -> main      4m ago
  api#44            blocked       ready label write failing (3), retrying  round 1/3  -> main   6m ago
```

The `-> <branch>` is the base: the branch this pull request targets, or will target once it is opened. It is on every
row because the question has a wrong answer that costs a whole run, and before the PR exists there is nowhere else to
read it.

A `ready` row says whether the completion gate accepted the receipt or never ran at all (`RECEIPT NOT CHECKED`, with the reason), because an entry with no PRD snapshot reaches ready on the checks and the reviewer alone and that is a different thing from passing the gate.

A `brief-moved` row is an entry whose brief you have edited since it started, in a way that changes what the work is or what will be checked. It sits under NEEDS YOU whatever the entry is otherwise doing, and it outranks every other label on the row, because it is the only one that says the work itself may be aimed at the wrong target: a red check or a waiting reviewer are questions about work whose brief nobody disputes. The detail names the first difference and `gallivant why` has the rest. `status` runs the comparison itself rather than reading what the last tick found, so a brief you edited thirty seconds ago shows up now rather than after the next poll. A `done` entry is never compared: there is nothing left to certify, and tidying up your briefs afterwards is not something to be warned about.

A row whose detail names a GitHub write is an entry whose tick is declining one step until that write lands, with the failures counted; see `gallivant why` below for those writes. `blocked` is the one of those to read twice: every readiness condition has already passed and only the label that says so will not write, so the label is `blocked` rather than `fixing`. The others read `fixing` or `implementing`, which is true for them, because a fix round really does follow.

Sections are in the order needs-you, running; `--all` adds done. Exit code 0 means the daemon has a verified live process identity; it does not mean every provider is healthy or every task succeeded. Exit code 1 means no verified live daemon. `--json` prints the same model, including done rows, for scripts and UIs; inspect the rows and probes rather than using the exit code as a completion gate.

Chain progress is shown alongside runs. `gallivant chain <name>` shows the full ordered plan and explains which
milestone or merge it is waiting for. Unstarted milestones have no agent run yet.

## `gallivant serve [--port 8791] [--no-open] [--no-daemon] [--foreground]`

Uses the same service startup as `start` without a PRD: daemon, dashboard, browser.
Use `--foreground` to keep the tracker attached to this terminal; Ctrl-C stops
that tracker, while the daemon and active agent sessions continue. For an existing
supervisor that manages the daemon separately, use
`gallivant serve --foreground --no-open --no-daemon`. The exported `serve()` and
`mount()` APIs retain their server-only behavior for embedding.

A local web page showing every entry and every run, with the log of a run tailing live. One place to look instead of `status`, `why` and `tail -f` in three terminals. It is meant to sit in an iframe in a dashboard, so it assumes no viewport size and never navigates the top-level window.

Three views, each with a sidebar listing everything the view holds:

- `/` every registry entry as a row, grouped needs-you, running and done the same way `gallivant status` groups them, from the same `model()`.
- `/run?id=<entry id>` one entry: handle, state, reason, harness, round, PR link, branch, checkout, session id, and the live log below. When the brief has changed since the run started, every difference is listed above the facts, with what to do about it: the page has room for the whole list where a `status` row has one line.
- `/runs` every run folder under `~/.gallivant/runs`, newest first, with its entry, start time, exit code and duration, filterable by entry. Picking one in the sidebar opens its log in the pane beside the table. The history is already on disk; this is the index over it.

The sidebar has one filter box that searches everything on the view, including fields the row does not show in full: an entry's id, reason and harness, a run's id and start time. Groups collapse, and which ones you closed is remembered per view. A filter overrides that, so a match inside a closed group still shows. `?by=harness` groups by harness instead of by state, and the choice rides along on every link, so a grouped view is a URL you can bookmark or frame.

JSON for scripts and for a dashboard's own widgets: `/api/status` (the same model `status --json` prints), `/api/runs`, `/api/run/status?id=<entry id>`, and `/api/run/output?id=<entry id>` for the log as server-sent events. `/api/run/history?id=<entry id>` serves one 400-line window of a run's log as JSON rather than as a stream, older than what the pane is showing: `?before=<line number>` asks for the window ending just before that line, and the answer says `from`, `to`, `total` and how many lines are older still. Both log routes address a run the same way and validate it the same way, so a run id that is refused by one is refused by the other. `--port` takes anything from 1 to 65535; the default is 8791.

Two things to know about it:

- **GET is read-only; run controls require a local POST.** The run page groups Recheck PR, Resume agent and Cancel task separately from the message composer and its Send message button. These enqueue one request in the existing registry; the daemon applies it after any active run settles. The write requires a loopback peer, a loopback Host matching the serving port, an exact same-origin request and a per-server CSRF token. Mounted trackers keep the host's authentication, and remote readers do not receive controls.
- **It binds to 127.0.0.1 and has no password.** Loopback is a local-machine boundary, not account authentication or isolation from other local processes. Do not expose it through an unauthenticated tunnel or public proxy: pages show repository state, local paths and agent output.

### System health and keyboard navigation

Open **System health** at `/health` (or `/gallivant/health` when mounted).
It reads saved coordinator and selected-account observations through
`/api/system-health`. The standalone server identity endpoint `/api/health`
and existing ports are unchanged. Refresh never runs a provider probe or model.
An expired success becomes pending until the coordinator's scheduled check;
installation, configured entries, declared support, live qualification and
account readiness remain separate. Unknown model access is not a successful
inference check. Use the shown CLI remedy or the existing task controls after
repairing a prerequisite. Health reads do not change task activity timestamps.

The overview and health page retain the last good snapshot after a read failure,
retry with bounded backoff, and pause automatic retries after three failures.
Use **Refresh** to retry. Scheduled reads pause while the page is hidden or
offline and resume when visible and connected. **Apply updates** lets you keep
reading focused content before accepting a newer snapshot.

**Navigate** or **Ctrl/⌘ K** opens existing destinations and the task-list search.
**/** focuses the current view's search, or opens navigation if it has none.
Typing fields keep their shortcuts. Escape closes navigation and restores focus.
Search and filter state travels in the URL for reload, copied links and browser
history. Appearance keeps theme in the URL and density in local storage scoped
to the mount; host theme tokens remain authoritative.

Empty workspaces show copyable CLI commands for supported repository setup,
setup diagnosis and the written-brief workflow. Commands are copied only;
review them in the target repository's terminal before executing. `init` supports
GitHub with Codex or Claude; hosted providers and Bitbucket use their documented
operator configuration. Preparation and Start still enforce existing readiness
and explicit authorization.

The health previews in `docs/ui/previews/health-desktop.png` and
`docs/ui/previews/health-mobile.png` are real Chromium renders of the synthetic
observations in `test/ui/health-fixture.mjs`. Regenerate with
`node test/ui/capture.mjs health-desktop` and `node test/ui/capture.mjs health-mobile`.
They demonstrate stale, pending, quota and unsupported states, not live account
qualification. Deploy this UI by restarting the existing serving process; rollback
uses the preceding package without a state migration.

### Rechecking and updating a run

`needs-human` stops normal review and check processing. GitHub labels may trigger a repository's workflows, but they do not restart Gallivant. For a resolved review/CI blocker use **Recheck PR** on `/run?id=...`, or:

```sh
gallivant recheck agent-passport#396
gallivant say agent-passport#396 --note "The external blocker is resolved; continue within the approved brief."
```

Recheck returns the entry to watching without resetting its iteration count or check dispatch markers. The existing loop reads checks, review and the completion gate again. It does not rerun GitHub Actions or override a failed check. Unchanged failures stop again without spending another fixer round. To deliberately reset a spent round budget, use `register`.

For GitHub legacy status contexts left pending by a failed workflow, the adapter can use the linked Actions run as
failure evidence. The link must identify the same repository and run; authenticated API evidence must prove a terminal
failure and match the context's current-attempt time window. A separate workflow head is permitted because repository
workflows can report on several PRs. The normal CI fixer receives the failure, while the original pending status remains
in the record. Workflow success never substitutes for a successful current-head status. Reads are bounded and cached;
unavailable, stale or contradictory evidence leaves the check pending. Actions API read access is required for this recovery.

An agent execution failure requires **Resume agent**, not Recheck. Recognized
temporary connection and provider-capacity failures have [bounded automatic recovery](network-recovery.md);
status shows their next attempt. Recheck refuses to clear that failure or its
recovery budget. Authentication, policy and uncertain-launch failures still need
operator intervention. Existing stopped jobs require one explicit resume after upgrade.

**Resume agent** continues the same session on its current instructions. **Send message** and `say` deliver your correction to that session, including after an agent has finished and its PR is ready for human review. A closed or merged PR requires a follow-up PRD. Both use the existing resume path and preserve the approved brief, permissions and review budget. Local CLI resumes preserve uncommitted files and the index; the automatic base merge is deferred when the tree is dirty. The agent must inspect partial work, commit only its task changes, then fetch and merge the intended base into its task branch before rerunning verification and pushing. It must preserve unrelated edits and carried instructions, stopping if they prevent that merge. This never authorizes merging the PR or writing to its base. Replacing a changed brief or carried files still requires an explicit `resume --resnapshot`. Every existing replacement file, including ignored files absent from Git status, must match either the previous snapshot or the newly accepted bytes; conflicting session edits stop the resnapshot before any file or snapshot is replaced.

During a run, messages queue until it finishes by default. Select **Interrupt the active run to apply this message**, or use:

```sh
gallivant say agent-passport#396 --interrupt --note "Preserve the existing article's useful sections; improve them without turning it into a summary."
```

At the next daemon check, Gallivant records the active run's descendants, including tool helpers in separate process groups. It stops the tools and their owner, waits for the recorded live processes to exit, then resumes the same session with the message and existing files. Zombie processes cannot write and do not block delivery. Surviving process identities allow cancellation to finish after a daemon restart; if ownership cannot be verified, the request fails visibly with the message preserved and no replacement run. A descendant in a shared outside group never grants permission to stop that whole group. Partial edits may need repair. This is stop-and-resume, not live stdin streaming. A first run must emit its resumable session ID before it can be interrupted; until then the request waits safely. It never stops another entry's run.

The fixed buttons never send or discard the composer's draft. Messages are limited to 4,000 characters and one outstanding request per entry. Requests survive restarts and show queued, applying, applied or failed on the page and in `gallivant why`. The registry retains the previous 20 requests; **Last submitted message → Edit and resend** recovers a message even after another fixed action. Failed delivery restores it into an empty composer without overwriting a newer draft. A request interrupted while applying is not automatically replayed, because it might already have started a run.

A live daemon running older code is refused before a request is saved, by both the CLI and the UI. Restart it with `gallivant down && gallivant up`, then submit again; active agent runs survive that restart. The daemon must be running and its health probes must pass. CLI requests start it unless `--no-daemon` is used; the UI saves the request and waits. With the default poll interval, pickup takes up to about two minutes plus probe/GitHub response time; queued delivery also waits for the active run. After upgrading, restart the daemon and the process serving the tracker, including Command Center if mounted there, to load the new controls. No Telegram transport is implemented by these controls.

Hosted Agents uses the same task/session controls but requires a clean source
snapshot before implementation resumes. Commit intended unfinished edits on the
owned task branch first; only exact approved brief/carried-source overlays can
remain uncommitted. It refuses `AGENTS_DIRTY_SOURCE` rather than dropping or
silently uploading work. Hosted cancellation is confirmed through the provider;
Agents does not expose local-process interrupt. See [Agents recovery](openai-agents.md).

### Runs from other tools

A host can point the tracker at run folders it does not own, through `runSources` on the context it passes to
`mount`: a list of `{ label, dir }`. Command center writes the same `job.json` and `job.log` under
`<project>/.content-pipeline/runs/`, which is where Gallivant's runner came from, so those runs list and stream in
the same table with no conversion. They are listed and opened by their source label, never by a registry id, since
there is no registry outside Gallivant's own tree; a label that is not in the configured list reaches no directory.

### Running it inside another server

`gallivant serve` is one way to run the tracker, not the only one. The same router can be mounted inside a server you already start, so one process and one port serve both and there is no second thing to supervise:

```js
import { mount } from "@uchibeke/gallivant/lib/commands/serve.mjs";
import { makeContext } from "@uchibeke/gallivant/lib/context.mjs";

const tracker = mount(makeContext(), { base: "/gallivant" });

createServer((req, res) => {
  if (tracker.owns(req)) return tracker.handle(req, res);
  // ... the host's own routes
}).listen(8790, "127.0.0.1");
```

`owns(req)` is true for the prefix and anything under it; `handle(req, res)` serves it, including its own 404, its assets and the log stream. Every URL the pages emit is built from the mount path, so nothing is hardcoded to the root and the same code serves `/run?id=` standalone and `/gallivant/run?id=` mounted.

Two things become the host's responsibility, because a mounted router cannot enforce them:

- **The bind address.** Standalone, the tracker binds `127.0.0.1` itself and cannot be reached from another machine. Mounted, it answers wherever the host answers, so a host on `0.0.0.0` publishes the tracker too.
- **Auth.** Nothing in the tracker asks who is calling. A host with a sign-in should check it before handing the request over, which also gives the tracker auth it does not have on its own.

Mounting on the same origin is worth preferring for a second reason: the `--gv-*` properties below only work across the same origin, so a same-origin host can restyle the tracker to match itself.

### Embedding it in a page

`?theme=dark` or `?theme=light` on the iframe src forces the palette. Pass it from a parent that knows its own theme, because `prefers-color-scheme` inside an iframe follows the browser rather than the page that framed it, and a dark dashboard otherwise gets a light frame.

Every colour, font and spacing value in `templates/tracker/tracker.css` is a `--gv-*` custom property with a default. A page on the same origin can override them and restyle everything. A page on another origin (a host on another port is another origin) cannot reach into this document at all, whatever the properties are named, which is why the query parameter exists.

The tracker brings its own sidebar, filter and grouping, so it does not need a host's chrome around it. Give it a page or a full-height frame rather than a panel.

The log pane sends the last 400 lines when it opens and says how many earlier ones it is not showing. It reconnects on its own and resumes where it left off rather than starting again. It follows the log file rather than the harness process, so it works for a run the daemon started before its last restart, and it auto-scrolls only while you are already at the bottom.

**Reaching back.** A **load earlier lines** button above the pane fetches the previous 400 and prepends them, and keeps going back on each press until the run's first line. That is the whole run, not only what happened since you opened the page: `job.log` is written once per run and never rotated, so the file on disk holds every line between the run's start and its stop, and the button walks all of it. Your scroll position does not move when lines are inserted above it.

Why a button and not simply a bigger tail: delivering thousands of lines as individual server-sent events on open stalls the browser badly enough that it drops the connection and retries, forever. So reaching back is a plain read (`/api/run/history`) rather than a mode of the stream, one bounded window per request.

The pane keeps 2000 live rows and drops the oldest beyond that, because an unbounded stream would otherwise grow the DOM forever. Lines you loaded with the button are exempt: the budget grows by exactly what you loaded, and the rows that get dropped are the oldest **live** ones rather than the top of the pane, so a burst of new output cannot undo a press of the button. The whole log is still in the run folder either way.

### What the log pane shows

A run's `job.log` is the harness's own stream-json, one event per line, so printing it raw gave you `{"type":"assistant","message":{"content":[{"type":"tool_use",...` down the page. The pane reads each event and draws it the way command-center's runner panel draws its logs, using the same CSS class names, so the two panels look like one system:

- A tool call is the tool's name in a fixed-width column on the left and one argument beside it: whichever of `command`, `file_path`, `pattern`, `url`, `description` or `prompt` the call carried. Searches, fetches, writes, shell and subagent calls are coloured apart.
- Prose the model wrote reads as prose, with its markdown rendered. Inline: bold, italic, inline code and links. Blocks: a run of bullets or numbers becomes one list, a fenced block becomes one `<pre>` with its contents left exactly as typed, a GitHub-style pipe table becomes a table that scrolls sideways inside its own box rather than widening the pane, a run of `>` lines becomes one blockquote, and `---` on a line of its own becomes a rule. A heading is already its own row, so it renders as the row's text in bold rather than keeping its hashes. This matters most on the final summary, which in practice is a report with a table of what passed and fenced blocks of commands to run.
  - Nothing inside a fence is markdown, which is the point of a fence: the inline pass reads a `*` as emphasis and would delete the asterisks from a glob or a pointer. A language tag on the fence is kept as a label and nothing else, and only when it is a plain word; no highlighter is loaded, because the CSP is `script-src 'self'`.
  - A block the model left half-written degrades to what it holds. An unclosed fence shows the code that did arrive, marked as still open, rather than swallowing the rest of the report. A row of pipes with no `|---|` separator under it is not a table and is shown as the line it is.
  - Tool arguments are left alone, where a `*` is a glob and an `_` is part of a filename. No markdown library: the part of CommonMark it would add is the part that never appears here, and HTML passthrough is the one thing this must not have on agent output. Nesting inside a list is an indent rather than a list inside a list, which is the deliberate limit: a tree built out of agent output fails by swallowing siblings.
- A tool call your guardrails blocked gets the loudest row the stylesheet has, in the failure colour, labelled `BLOCKED`, with the policy reason on it. APort's `PreToolUse` hook denies and Claude Code returns the denial as the tool's result, so this is the row that tells you a passport stopped the run from doing something, and it is not supposed to be easy to scroll past.
- A tool result that failed is a row in the failure colour. One that succeeded is not shown: it is what the run read, not what it did, and the whole output is in the run folder.
- The run's last event closes the pane with the verdict, the cost the harness reported, and the reason when it failed.
- A call that has not returned counts up on its own row. Claude Code sends a heartbeat every 30 seconds for a tool still running, and one `npm ci` in the run tree this was built against collected fourteen of them. They are not fourteen rows: the `Bash` row you are already looking at gains `running 4m 30s` and keeps it current, so a build sitting for six minutes says so instead of showing nothing.
- Anything the reader cannot place is shown as itself, verbatim. A truncated write from a killed run, a harness spilling to stderr, a runner line: they stay on screen, escaped, in monospace and marked apart from the model's prose, because an unreadable line is still evidence. They deliberately skip the markdown pass. A `*` or an `_` pair in `Error: --add-dir *cannot* be used with __proto__` is not emphasis, and reading it as emphasis deleted the characters that mattered.

Reading events is per-harness, since each CLI's stream is its own shape, and it lives in `lib/harness_log.mjs` next to the adapters in `lib/harness.mjs` that already have to know these streams to read a run's outcome.

Claude Code and Codex were read off real captured runs, so their tool calls, prose and closing lines all render. Gemini, opencode and goose read only the events their adapter's `outcome` already proves exist (the session line, assistant prose, the closing event) and fall through to raw lines for everything else, which today means their tool calls still show as JSON. Guessing at field names nobody here has captured would put a confident row on screen with an invented argument in it and nothing to mark it as invented; a raw line at least says what the harness wrote. Capture one run each and extend `lib/harness_log.mjs`.

A run from a foreign tree (`runSources`) has no harness name, so its lines go through the prose rules, which is right for command-center's own logs.

## `gallivant why <handle>`

For a stopped or running PR: state and reason, the PR and checkout paths, the base branch, the session id and the by-hand command to open it (`claude --resume <id>` or `codex resume <id>` in the checkout), the last dispatched event, the run folder and exit code, cost when the harness reports it, permission denials, the harness's final message, and any APort audit lines from the run's time window.

It also reports every merge the daemon made into this branch, with the commit and the time, because an operator reading
a diff they did not expect needs to know where the extra commit came from. A merge that failed is reported too, with
the conflict Git gave and whether the initial abort succeeded. Current checkout cleanliness is checked separately.
For automatic repairs it also prints the exact operation, session, task head, pinned base, round and remote proof. History is only ever
added to: no rebase, no force-push. See [keeping a branch on its base](config.md#keeping-a-branch-on-its-base).

When the brief has changed since the run started it prints every difference, one line each, what the completion gate is doing about it (nothing: neither brief is judged while it is in dispute) and the command that resolves it. This is where the whole difference goes, because a `status` row has space for one line of it and five changed criteria do not fit. It prints for a running entry as well as a stopped one, since you will ask `why` before the daemon's next tick has had a chance to stop anything. It also reports whether the brief was re-readied, by comparing the `aport_decision` in the frontmatter with the one recorded at `start`: a changed id means you put the edit through `gallivant ready`, which is worth knowing and is never what decides the verdict. See [editing the brief after the work has started](prd.md#editing-the-brief-after-the-work-has-started).

An entry whose tick is waiting on one GitHub write also gets a line naming that write and how many ticks it has failed, so a PR that looks idle says why it is idle. `status` says the same thing on its row. After five consecutive failures the entry stops with reason `stuck` and `last event` carries the write and GitHub's own message, which is usually a token permission: `Resource not accessible by personal access token` on a body write means the token cannot edit PR descriptions, on a label write that it cannot edit issues, and on a comment that it cannot write to the PR conversation. Fix the token, then `gallivant register <pr-url>` to resume.

The writes that can put an entry there, and what each one is holding up:

| `retry.op` | What it is holding up |
|---|---|
| `ready label removal` | a fix round for new feedback, or judging a head that just moved, while the PR still says a human may merge |
| `PR #<n> block write` | a start run leaving `running`, so the PR is open but not yet watched |
| `ready label write` | nothing: every readiness condition passed and only the label saying so will not write |
| `round comment` | announcing a round that is already counted. The push landed and the budget was charged for it; the PR has not been told, and until it is, the re-review has not been asked and the entry judges nothing |

`ready label write` is the one worth reading twice. The work is done and the PR is finished; what is missing is the label a person looks for. `why` says so in as many words, and `status` labels that row `blocked` rather than `fixing`, because nothing is being fixed.

`round comment` is the other one. The round it announces is already counted, so the registry is one round ahead of what the PR says, and the count on the PR is what a recovery after a lost `state.json` rebuilds from. `why` prints both numbers: which round is counted, and how many a recovery would find until the comment posts. The gap is at most one round, and it closes the moment the comment lands.

## `gallivant resume <handle> [--note "..."] [--resnapshot] [--fresh-session]`

Puts a stopped entry back to work in the session that was doing it. The handle is the id, a PRD path, or `<repo>#<pr>`,
the same forms `why` takes.

This exists because of a real run. A start run spent its budget and stopped before opening a pull request, so the entry
went to `needs-human` with reason `no-pr`. The session id, the worktree and the brief were all recorded, but `register`
needs a pull request to attach to, so the one case where a run dies before its PR exists had no way back.

It resumes rather than restarts: the session holds what the last run learned, so a fresh one would pay for that work
twice and could undo half-finished edits it knows nothing about. The prompt says why the last run stopped, because the
agent's memory ends mid-task and that is the one thing it cannot know. `--note` adds a line of your own, which is where
"the budget is now higher" belongs.

An entry with no session is refused unless durable execution state proves that the
initial launch was never submitted and its approved brief is available. In that
case, resume can safely retry the initial launch after its prerequisites are fixed.
Unknown submission state must be reconciled, not bypassed by a new `start`. A run
already in flight or still awaiting daemon settlement also blocks resume, since
replacing its record would lose its outcome. A missing checkout is
recreated from the branch first; the session's memory lives in the harness, not the directory.

When the checkout is clean, the base branch is merged in before the session carries on, which is the case that needs it most: an entry stopped
hours or days ago and the base has moved since. The session is told about the merge commit so it does not try to undo a
commit that is not its own. A merge that conflicts is recorded and aborted. An eligible watched PR or explicitly resumed
stopped PR enters the same bounded base repair operation as the daemon; other entries stop with the conflict and recovery instructions. See [keeping a
branch on its base](config.md#keeping-a-branch-on-its-base).

A dirty checkout is preserved: the resumed session is explicitly told to commit only its task changes, fetch and merge the intended base into the task branch, resolve conflicts within scope, then verify and push. Unrelated edits that prevent the merge must be reported rather than discarded or committed. This exception does not authorize merging a PR, writing to the base, rebasing or force-pushing.

Resume also refuses an entry whose brief has changed. The session
holds what the last run learned, and what it learned is the OLD brief: resuming into a changed contract would put a
session that believes one thing back to work while the gate judges another, and nobody would be told. The refusal names
every difference. `--resnapshot` is the deliberate answer to it: the edited brief becomes the one the gate judges, the
replacement is logged as a warning naming the file and what moved, the brief is copied into the session's checkout, and
the prompt tells the session what changed and to reread it rather than trust its memory. A brief that no longer passes
the contract, or one that has been deleted, is refused even with the flag, because neither can become the copy the gate
judges. An edit outside the contract needs no flag at all and says nothing to the session. See [editing the brief after
the work has started](prd.md#editing-the-brief-after-the-work-has-started).

The same rule covers the bytes of every carried `sources` file and changes to the manifest. `--resnapshot` records
the accepted files, copies them into the checkout and tells the session what moved. Remove a deleted file from the
manifest before accepting that deletion. A harness change is refused even with `--resnapshot`; an existing session
cannot move between harnesses. When resuming a ready PR, removing its ready label is a precondition of spawning work.

If timeout or interruption cannot verify the owned process tree, the task becomes `needs-human` with reason `run-stop-unverified`. Its PR labels and notification identify the stop; failed label writes retry even while the process may still be running. Use `gallivant why` to identify surviving PIDs and their recorded births, or an unavailable process inspection or worker helper. Restore the indicated inspection or helper access, or wait for the listed processes to exit. The daemon continues to reconcile the saved stop after the signal budget is exhausted. An explicit resume also reconciles the saved stop before dispatch. No replacement starts over an unverified writer.

The daemon comes up if it is not already running, for the same reason `start` brings it up.

`--fresh-session` is a narrow learning-revocation recovery operation: after the
owned run settles, replace provider memory carrying retired learned advice while
preserving the approved brief, checkout, PR, review progress and allowance. It
requires recorded learned context or its revocation, and does not reset task state
or bypass cancellation. See [learning recovery](learning.md).

### Private dependency authentication

A `dependency-auth` stop means the configured package-read preflight failed
before a coding turn. Restore the selected repository credential's package read
access or registry connectivity, then use **Resume agent**. PR rechecks do not
install dependencies or change a worker's environment. See
[private package access](config.md#private-package-access) for repository-scoped
configuration. A successful provider sign-in is not proof of package access.

### Base repair troubleshooting

Before each automatic review/CI fix round, the coordinator fetches the recorded
base branch and merges its current commit into the owned task branch. It does
not run an ambiguous `git pull`, rebase, force-push, or write to the base branch.
This is the usual feature-branch integration workflow: inspect incoming changes,
preserve both applicable behaviors, and rerun verification on the combined head.
The target branch is part of the task; its commit is allowed to advance. A base
refresh does not resnapshot the PRD, grant new permissions, or retain clearance
for an older task head. Conflict repair pins the fetched base commit for that
operation; a later base advance is reconciled in a later round.

A carried document explicitly listed in the approved `publish_files` may also be
an output. Its committed content can evolve between rounds without replacing
the coordinator's saved context snapshot. Preflight requires its working copy
to match the current commit using Git's checkout conversion rules (including CRLF
line endings and expanded identifiers), rather than raw blob bytes. Staged/unfinished changes, private or unapproved
context edits, and changes to the PRD itself still stop automatic merging.
Adding an exception to the worker's PRD cannot authorize it.

Watched PRs with a qualified `git-repair` recipe continue the exact pinned merge
through the existing local author. The journal holds the two expected parents,
the index and worktree proof, and any private overlay backup references. The
coordinator verifies the resulting commit before pushing the task ref. Review
the pinned SHA and journal phase with `why`. Legacy repairs keep their existing
clean-input and recorded initial-conflict path.

Use `gallivant why <handle>` to inspect a repair stop:

| Reason | Recovery |
| --- | --- |
| `base-repair-inputs` | Restore the approved brief and carried instructions. Automatic repair cannot approve changed snapshots. |
| `base-repair-prerequisite` | Restore the named host, local continuation capability, base, credential or provider prerequisite. |
| `base-repair-ownership` | Restore the matching repository, branch, session and execution ledger. Never delete the operation to force another launch. |
| `base-repair-dirty`, `base-repair-unresolved` | Preserve the index and files. Reconcile unrelated edits explicitly; finish the owned merge, verification and commit in its task checkout. |
| `base-repair-overlay` | Preserve the exact index, private backups and working files. For an ordinary refresh, preserve `gallivant-merge-overlays` under the checkout's Git directory until the owner reconciles the original approved bytes and index. If the restored inputs revealed a code conflict, finish and verify the operator-owned merge before resuming. See [approved input handling](config.md#keeping-a-branch-on-its-base). |
| `base-repair-push`, `base-repair-no-merge` | Inspect the saved SHAs, finish the pinned merge and push the task branch. Resume after remote evidence agrees. |
| `base-repair-failed` | Inspect the owned worker log and failed verification/provider result. No second paid operation is launched automatically. |
| `base-repair-duplicate`, `base-repair-iterations` | Review the original failure and existing iteration allowance. Recheck never repeats the same input or resets the budget. |
| `base-repair-evidence` | Reconcile inconsistent host/base evidence. A repair push alone cannot release a successor. |
| `base-repair-manifest` | Preserve the exact index, private backups and working files. Restore the recorded ownership and bytes before Recheck. |
| `base-repair-verify` | Inspect the exact candidate and recorded Verify exits. Restore the supported verification sandbox or reconcile the failed candidate before publication. |
| `base-repair-review` (older versions) | Update Gallivant and recheck. A confirmed maintainer merge closes the run and releases its chain dependency; missing readiness evidence remains unverified. |

Use Recheck for a qualified journaled repair. It reconciles the same operation
and reports an unknown author or push acknowledgement without allocating a
replacement. `resume` retains its existing reconciliation behavior for legacy
operations. Holds and `recovery disable profile/ID GENERATION` fence future
effects and keep the journal and private backups. See [owned Git and CI repair](autonomous-recovery.md#owned-git-and-ci-repair).

**Resume agent** and **Send message** use this same repair path after the recorded worker has settled. A message is
retained with the repair and quoted to the continuing session; it cannot change the approved brief or weaken a guardrail.
Only the exact request currently being applied may launch that repair. Cancelling, replacing or revoking the request
still blocks dispatch. CLI notes use the same 4,000-character limit as UI messages and are rejected before Git changes
when oversized. Automatic provider recovery does not inherit this explicit operator repair approval: a new conflicting
base still requires an operator continuation, and an ambiguous or already paid failed repair cannot silently relaunch.
If an operator has already repaired and pushed a failed operation, Resume reconciles its proof and returns to watching
without starting another worker. Send message first reconciles that proof, then actually delivers the correction through
the normal continuation checks. A merged PR or superseding cancellation still prevents that follow-up.

This also applies to a recorded repair refused before dispatch: after you finish, test and push its exact pinned merge,
Resume can reconcile the existing result without another execution or round. The original operation keeps its
uncharged status and has no invented execution record. New-head CI, review and completion checks still apply.

Legacy repair workers receive exact digests for the approved brief and immutable carried inputs.
A recorded pushed repair may bring in a newer committed copy of a private carried source. Reconciliation restores its
exact approved snapshot as a private working-copy overlay only when the committed file matches the pinned base and
the index, working copy, repository and settled execution owner are proved unchanged. The newer committed document,
PRD and authority snapshots are not rewritten. Edited, staged, linked, missing or task-only changed inputs still stop
for explicit reconciliation; an ordinary base refresh does not grant permission to accept changed private authority.

If you merge a PR yourself, the daemon observes the host's merge into the approved base, closes the run and evaluates
the next chain milestone. This also works after a conflict repair or a push between polls. If an accepted author is
still running, it retires that exact execution through its cancellation ledger and waits for confirmed cessation.
Host observations keep their normal cadence; cleanup preserves local work. It records integration separately from readiness: a manual merge
does not invent passing CI, reviewer clearance or an APort completion decision. Cancelled chains stay cancelled and
changed successor briefs still require an explicit plan review and resnapshot.

### Runtime scratch directories

Local harnesses receive a private, canonical temporary directory per task. Its short path supports Unix sockets
and avoids executors rejecting symlinked writable roots. npm's cache stays in the task clone. New dispatches leave
older workers' temporary aliases intact; merged-workspace cleanup removes scratch only after execution settles
and directory ownership is verified. If an older run reports a symlinked temporary root, update and resume the
same task; do not relax its sandbox or discard the checkout.

## `gallivant recheck <handle>`

Queue a new evaluation of an existing PR's checks, review and completion gate.
This keeps the review budget and processed-check markers. It does not restart CI,
resume a failed agent or remove a cancellation fence. Execution/connectivity
failures require the existing recovery path or explicit `resume`. See
[rechecking and updating a run](#rechecking-and-updating-a-run).

For GitHub PRs with 100 or more checks, Gallivant compares the GitHub CLI's
combined results with GitHub's check count for the same head commit. If the
head changes during that read or the counts differ, Gallivant keeps the last
known state. Wait for the next poll or run `gallivant recheck <handle>` after
the checks settle. A complete list still has to pass the configured CI policy.

For a completed task with outstanding workspace cleanup, the same command
schedules immediate cleanup re-proof instead. The task remains closed. The
request does not start an agent, contact a model provider, change the delivery
decision or skip the saved merge, identity, cleanliness and ownership proofs.
It refuses a completed cleanup receipt.

If the PR merges or closes after the request is queued but before it is applied,
Gallivant records the request as applied and reconciles the observed terminal PR
without starting another agent. A merge can therefore release its chain
successor in the same coordinator pass. A closed, unmerged PR still follows the
normal terminal closeout path and does not become ready or complete.

## `gallivant say <handle> --note "..." [--interrupt]`

Queue instructions for the same session, including a correction after the PR is
ready for review. Normally delivery waits for the active run to settle.
`--interrupt` requests verified stop-and-resume where supported; it is not live
stdin streaming and hosted Agents refuses that local-process interrupt operation.
Messages cannot silently replace an approved brief; contract/source changes need
`resume --resnapshot`. Closed/merged PRs need a new task.

## `gallivant cancel <handle>`

Fence further dispatch immediately, then let the coordinator request cancellation
of the owned execution. A provider may leave cancellation unconfirmed; inspect
`why` and status before assuming work or billing has stopped. The PR, branch and
files are preserved. This differs from `down`, which stops monitoring services
while leaving active agent processes running.

Recheck, message and cancel requests are durable. Their CLI commands start the
daemon unless `--no-daemon` is passed; avoid resubmitting a saved request after a
daemon-start error. The dashboard uses the same control service and displays
queued, applying, applied or failed status.

## `gallivant remove <handle>`

Forgets an entry. The PR, its branch, its labels and the checkout are left as they are; `register` puts the PR back into the loop. Use it for an entry that was started against the wrong repo or that you have taken over by hand.

## Learning commands

**Current production status: collection only.** These commands expose the learning
workflow, but installed profiles do not qualify secure extraction or activation.
`setup`, `extract` and apply/approval paths refuse missing isolation prerequisites.
No command, hash, config switch or file mode makes candidate text trusted. Review
[learning](learning.md) for exact qualification, signing and recovery boundaries.

`learn reject` and `learn retire` require a nonempty `--reason`; `learn approve`
accepts an optional reason. Learning output is escaped JSON, with or without
`--json`. The CLI reports exit 1 for exceptions and an explicitly unqualified
`learn doctor` result. An unavailable extraction result can return exit 0 with
`status: "unavailable"` and `inference: false`; inspect the result, not only the
exit status.

All repository operations use `--repo owner/repository`. Configure `collect` before
inspecting local learning state. The collector reads eligible GitHub feedback;
it never opens embedded evidence links or runs that text as instructions.

| Command | Purpose |
|---|---|
| `gallivant learn configure --repo owner/repo --mode collect` | Enable repository-scoped collection. `off` disables it; `apply` requires qualification. |
| `gallivant learn --repo owner/repo [--since YYYY-MM-DD] [--until YYYY-MM-DD] [--dry-run]` | Collect historical feedback with durable continuation; `learn collect` is the explicit equivalent. Dry-run performs no learning writes or inference. |
| `gallivant learn doctor [--repo owner/repo]` | Report qualification and signing prerequisites. |
| `gallivant learn list --repo owner/repo [--status pending]` | List candidate revisions. |
| `gallivant learn show ID --repo owner/repo --revision SHA256` | Inspect the exact revision and evidence. |
| `gallivant learn revise ID --repo owner/repo --from reviewed-rule.json` | Validate data and create a new unapproved revision. |
| `gallivant learn reject ID --repo owner/repo --revision SHA256 --reason "..."` | Reject that exact revision. |
| `gallivant learn report --repo owner/repo` | Report coverage, limits and stored learning state. |
| `gallivant learn prune --repo owner/repo` | Remove expired retained excerpts. |
| `gallivant learn explain --repo owner/repo --run RUN_ID` | Inspect recorded learned-context selection and delivery for a run. |
| `gallivant learn setup --key-path ABSOLUTE_PATH [--ssh-keygen ABSOLUTE_PATH]` | Interactive signing-authority enrollment; requires qualified isolation. |
| `gallivant learn extract --repo owner/repo --learning-budget USD` | Request bounded paid candidate extraction; no production extractor is qualified in this release. |
| `gallivant learn approve ID --repo owner/repo --revision SHA256 [--reason "..."]` | Preview and sign an exact activation transition when qualified. No approve-all or noninteractive approval bypass exists. |
| `gallivant learn retire ID --repo owner/repo --revision SHA256 --reason "..."` | Request a signed retirement transition when qualified. |
| `gallivant learn recover --repo owner/repo` | Reconcile signed transitions and retry revocation controls; never invents or rebases approval. |

Inspection commands do not launch inference. Every candidate revision remains
unapproved until the exact protected signing workflow succeeds. Learning never
changes task permissions, budgets, acceptance gates or the human merge boundary.

## What the daemon posts on your behalf

- A round comment after every push: the text of `reviewer.rereview_comment`, `@codex review` by default, with an HTML marker so it can recognise its own comments; a marked "Completion receipt updated" comment after a round that only rewrote the receipt; a marked reset comment when `register` resets an entry.
- One nudge comment if the reviewer has not answered within `rereview_minutes`. It is the same text as the round comment, told apart only by its marker, so it never goes out on the tick that already posted a round: one push earns one asking of the reviewer.
- With `reviewer` set to null nothing asks anyone for anything: the round comment says `Pushed a fix.` and there is no nudge.
- The labels `status:ready-for-review` and `status:needs-attention`, created once per repo the first time it is watched. Ready means checks, reviewer and receipt gates passed; it does not mean merged or complete. Label writes remove legacy spellings and the opposite status before signalling the new state.
- A neutral `work-session` recovery record in the PR body. It contains a versioned base64url JSON identity, with strict decoded validation. This is transport encoding, not encryption or authorization.
- Nothing else. The harness posts its own thread replies during a fix run; those are recognised and never treated as events.


### Public formatting and compatibility

New branches use `work/<prd-id>`, receipts use a `work-attestations` JSON fence, and daemon comments use
neutral `work-round`, `work-nudge` and `work-reset` markers. Human follow-up can use `/fix`.
Legacy branches, recovery blocks, receipt fences, commands and comment markers remain readable; existing
branches and sessions are not renamed. Round/reset history still counts across formats, and changing only
a receipt's transport format or informational task ID does not constitute progress.

Recovery metadata preserves exact PRD paths, branch names and session IDs in its encoded record, including
old identifiers; decoding does not grant trust. Recovery still checks the actual same-repository head and
validated harness/session. Receipt task IDs are stable neutral tokens; the completion gate binds evaluation
to its own trusted task ID. Prose and evidence are not redacted or altered by format migration, and ambiguous
duplicate metadata or receipts must be repaired rather than silently choosing one.

Existing branch names and historical commits/comments can still expose earlier naming. Upgrading does not
rewrite history or rename live branches. Existing integrations that select the old status labels should move
to the new labels; no branded alias is written merely to keep an external label filter matching.


Managed pull requests use GitHub's regular review workflow. Start prompts require an ordinary PR; if a harness
nevertheless creates a draft, the daemon converts it to ready for review and gives the reviewer a fresh window.
Registering an existing PR explicitly adopts the same regular-PR policy. This presentation change does not mark
work complete, satisfy acceptance criteria, waive checks or review, merge the PR, or clear an unrelated stop.
Incomplete work remains accurately described with unmet attestations.

Daemon-authored title, body and comment writes reject the runner name case-insensitively. The daemon checks the
actual published PR title/body and new own-account replies before marking work ready; violations request a bounded
wording correction in the existing session. New commits are checked by the installed commit-message hook. Technical
source files, PRD basenames, local commands and existing history keep their actual names; they are not renamed or
rewritten to satisfy a public-text rule. Choose a truthful neutral description or another concrete evidence pointer
when a literal path would name the runner in PR prose.

Harnesses still invoke their own GitHub tools directly. A prompt and a later daemon check cannot promise that an
incorrect draft or branded phrase never appears briefly before correction. This implementation enforces daemon
writes and readiness, not an exclusive network publication boundary. The encoded recovery record is also not secret:
it can be decoded to inspect the precise existing branch/session identity.

## Bitbucket setup and PR commands

For an explicitly mapped GitHub review mirror, `npm run promote:bitbucket -- --github-pr URL --bitbucket-repo bitbucket.org/WORKSPACE/REPO --bitbucket-pr N` previews a commit-preserving handoff from a source checkout. It requires exact accepted source readiness, then refreshes the shared review/check policy. Apply requires the inspected plan digest. See [GitHub-to-Bitbucket promotion](bitbucket-promotion.md) for retained post-merge plans, idempotent PR updates and race handling. It never merges or deploys.

Bitbucket Cloud dispatch is available with explicit repository credentials and review policy. Its complete first-party evidence adapter and the shared bounded review service are implemented; the private/public live reviewer matrix and clean Linux installation remain separate qualifications. A prior public disposable run proved PR publication and receipt acceptance in legacy no-reviewer mode only. See the [setup, review and troubleshooting guide](bitbucket-review.md) for prerequisites and limits. Bitbucket-only setup needs no GitHub sign-in; it does not install a pipeline or alter repository settings.

`init` accepts `--host-config <json>` and `--base <branch>`. The installed `task-pr` command supports bound PR create/view/diff/edit/comment operations; `task-review` prepares and publishes independent reviewer results. These commands do not qualify a harness or authorize a model invocation.

For the independent local reviewer, configure `review.mode: "first-party-required"` and `review.route: "codex"`, then run `gallivant review qualify --repo bitbucket.org/workspace/repository --run`. Run the same command without `--run` to inspect its durable result. A new task preflight refuses before author dispatch unless this exact executable/provider fingerprint qualified. To migrate a settled existing task, use `gallivant review policy HANDLE --mode first-party-required --reason "Enable the qualified independent local reviewer"`, then `gallivant recheck HANDLE`. That audited command preserves the task, PRD snapshot, PR and implementation session; editing config alone cannot remove its legacy policy.

Review prompts remain at or below 100,000 bytes. Large changes are divided across at most `review.max_jobs` fresh restricted jobs and the reserved `review.budget_usd`; every path and criterion must be covered. A single large file is sliced or the aggregate stops explicitly as incomplete. Zero CI checks still require `review.zero_checks: true` and are never inferred from reviewer clearance.

The default review allowance is 2,048 jobs and $100 in accounting reservations,
with 60 minutes per job. Split inspections provide source-grounded reports;
a separate whole-PR synthesis must clear before readiness. Coding fix rounds
default to 60 with a $50 per-run allowance. Reviewer jobs and Git commits are
not coding rounds: the displayed round advances when a corrective coding run
settles, including a changed completion receipt. Existing task review limits
remain pinned until an explicit `review policy` command and recheck.

Reviewer qualification can use `review qualify --repo OWNER/REPO --run --wait`
to keep the launch process alive until settlement. An explicitly inspected,
owned stopped timeout/provider failure can be retried with `--retry --reason
"explanation"` on that same command. This preserves its history and reserves a
new bounded allowance; it never accepts a failed result or bypasses review.
See [first-party review](first-party-review.md#waiting-for-qualification-and-explicitly-retrying-a-stopped-probe).

Use `recovery inventory [profile-id]` for a read-only adoption proposal and `recovery preflight <handle> <decision.json>` for an admitted route. The [recovery policy reference](autonomous-recovery.md#recovery-policy-and-admission) describes profile administration, scoped holds, exact task admission and the migration format.

Apply an unchanged reviewed batch with `recovery adopt PROFILE APPROVAL.json
ABSOLUTE_BACKUP_PATH` after stopping the coordinator. Use `recovery canary
APPROVAL.json` to admit an exact set of tasks and combinations to a stage.
`recovery drain` lists unresolved work before a runtime change.
[Approval shapes and rollback](recovery-qualification.md#rollout-and-rollback)

For a stopped admitted task, `gallivant why HANDLE` shows its recovery phase, original operation reservation and confirmed paid submissions. Use `gallivant recovery hold task/ID GENERATION` to fence the next effect, or `gallivant cancel HANDLE` to request cancellation of active work. See the [recipe prerequisites and stop conditions](autonomous-recovery.md#deterministic-reconciliation).

`gallivant recovery resources [handle]` prints a read-only, redacted report of
the state, checkout and temporary mount headroom and any recorded artifact
outcome for the handle. `gallivant status --json` includes recovery cycle
percentiles and supervisor availability. [Workspace cleanup](workspace-cleanup.md)
