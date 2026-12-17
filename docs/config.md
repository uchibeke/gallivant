# Config

Learning migration defaults to off. Per-repository `off`, `collect` and `apply` modes
live in protected `$GALLIVANT_HOME/learning` state, changed only through
`gallivant learn configure --repo owner/repo --mode MODE`; task fields, branch files
and receipts cannot enable them. There is no `learning.enabled` or qualification
boolean in config.json. Current installed profiles are UNQUALIFIED: collect works,
while apply and key setup refuse before activation. Key paths are separate explicit
operator paths, and OpenSSH is pinned outside worker writes. See [learning](learning.md)
for the CLI, bounds, separate extraction allowance and backup/rotation limitations.

`~/.gallivant/config.json`, mode 600. `gallivant init`, run inside a checkout,
creates a local Codex or Claude configuration, records that repository in `repos`
and prints the `doctor` report; repeated runs preserve every key you have edited.
`gallivant doctor` prints a suggested configuration when none exists. Set `GALLIVANT_HOME` to use another directory. Hosted providers need
explicit configuration; they are not discovered from local executable paths.
See [installation](install.md) for the first-run sequence.

| Key | Default | Meaning |
|---|---|---|
| `poll_seconds` | 120 | GitHub review and chain-check cadence. Minimum 30. Provider progress and readiness use the separate `execution.progressMs` cadence; the daemon may tick more frequently. |
| `max_iterations` | 60 | Automatic fix-round allowance per PR. A pushed fix or changed completion receipt consumes a round. At the cap, further automatic work stops with `needs-human`. Explicit operator resumes can exceed the cap; their progress still counts. |
| `checks_grace_minutes` | 5 | A head younger than this with no checks reported is not green yet; GitHub shows an empty check list for the first seconds after a push. A head older than this with no checks at all counts as green. |
| `run_timeout_minutes` | 720 | Local runs exceeding this time are killed; remote execution uses provider cancellation/reconciliation where supported and preserves unknown ownership. It is a runtime allowance, not a provider billing cap. Overridable per repository; see below and [execution](execution.md). |
| `max_budget_usd` | 50 | Passed to Claude as `--max-budget-usd` and used in task preparation/authorization accounting. Other local harnesses have no equivalent enforced dollar cap. Hosted dispatch also requires its explicit provider allowance; reservations are not a billing hard cap. |
| `rereview_minutes` | 6 | If the reviewer has not reviewed this long after a request, the request is posted once more. |
| `stall_hours` | 6 | If the reviewer still has not reviewed, the PR stops with `reviewer-silent`. |
| `trusted_authors` | required | GitHub logins whose reviews and comments may start a run. Everyone else is ignored. Your own login belongs here. |
| `reviewer` | Codex | `{ login, rereview_comment, blocking_pattern }` or `null`. See below. |
| `deliverable` | policy defaults | Limits for the completion gate, in the shape of APort's `deliverable.task.complete` passport limits: `evaluator` (`aport` confirms with APort's hosted evaluator using a per-task passport, `local` uses only the built-in rules), `api_url`, `on_unreachable` (`wait`, the default: no decision until APort answers, the daemon retries next tick and stops as `needs-human` after five consecutive failures; `local`: the built-in verdict stands and the log says so), `require_summary`, `min_summary_words`, `require_tests_passing`, `scan_output`, `blocked_patterns`. `null` turns the gate off. See [prd.md](prd.md). |
| `notify` | null | `{ ntfy: "https://ntfy.sh/<topic>", email: null }`. Null means transitions are logged only. |
| `collaboration` | null | Optional, one-way Vercel Board delivery for significant task transitions. Null loads no Board package and makes no Board request. See [Board collaboration](collaboration.md). |
| `worktrees` | required | Directory for per-PRD checkouts. Must be outside the Gallivant home. |
| `github_token_file` | null | Null means the credential is resolved from the environment or from `gh`, so whichever way you are logged in already works. Set it to the path of a fine-grained PAT to narrow what a run can reach; it then wins over both of the others. See [GitHub credentials](#github-credentials). |
| `context_paths` | [] | Directories a run may READ in addition to its own checkout: a sibling repository, a folder of design notes. Absolute or `~`-prefixed, and each must exist. Writes do not widen. Your home directory, the Gallivant home, `~/.claude`, `~/.codex`, `~/.config/opencode` and `~/.aport` are refused, as is any parent of them. Claude Code renders each as `--add-dir <dir>`; Codex and Gemini CLI refuse the run rather than escalate; opencode and goose have no such flag and ignore it. Read [guardrails.md](guardrails.md#extra-read-directories-are-a-widening-not-a-feature) before setting it: whatever a run reads can leave in a commit or a PR body. |
| `harness` | local discovery | Omit it to discover local CLI harnesses on PATH. Explicit entries select the available providers and disable discovery; hosted entries always require explicit configuration. `task` and `new` default to the first configured entry. Select `--harness` or the PRD's `harness:` explicitly when several are configured. |
| `harness.claude` | | `{ bin, settings }`. `bin` is the absolute path to `claude`; `settings` is the Gallivant settings file with the APort hook and sandbox. |
| `harness.codex` | | `{ bin, model? }`. Optional `model` explicitly selects an account-supported CLI model for implementation, resume and restricted preparation. Omit it to inherit Codex's default. No automatic model/account fallback is performed; select a model available to the configured CLI account. This does not change global Codex settings or security permissions. Changing the reviewer route requires its normal requalification. |
| `harness.gemini` | | `{ bin }`. |
| `harness.opencode` | | `{ bin }`. |
| `harness.goose` | | `{ bin }`. |
| `harness.openai-agents` | absent | Explicit account, organization, project, model, API credential, hosted environment, network policy and allowance. See [Agents setup](openai-agents.md). |
| `harness.codex-cloud` | absent | Recognized for configuration/recovery, but new dispatch is unavailable. See [Cloud blocker](codex-cloud.md). |
| `execution` | bounded defaults | Transport/probe deadlines, progress cadence, concurrency, backoff and event limits. See [execution scheduling](execution.md#scheduling-and-limits). |
| `intake_model` | absent | The explicitly funded planner route for natural-language intake: `{ adapter, model, endpoint, credential_env, budget, timeout_ms }`. The key is read from the named environment variable at call time. Configurable ceilings are 12 calls, 100,000 input and 16,000 output tokens per call and a $10 allowance; configuration can lower them. Timeout defaults to two minutes, configurable up to five. Existing approved route/task budgets remain pinned. See [typed delivery profiles](task-profiles.md#configuring-the-model-route). |
| `repos` | [] | The repositories Gallivant watches, appended by `start` and `register` and read by `up` to recover from GitHub. Each entry is either `"owner/name"` or an object: `{ "repo": "owner/name", "base": "staging", "run_timeout_minutes": 90 }`. Optional fields include `package_auth` for private dependencies. See below. |

The default allows 60 rounds as an upper allowance for unattended review. It is not a target or a promise of completion:
large tasks can exhaust it, while missing external prerequisites cannot be solved by more rounds. Reaching the cap
requires an operator decision, and it never increases itself.
Existing explicit `max_iterations` settings keep their value. More rounds allow more time and model spend; they do
not resolve missing credentials, permission denials or unavailable providers. Recheck a stopped PR after changing
the setting and restarting the daemon; its session, worktree and consumed rounds are preserved.

For unattended work, keep briefs small enough to review, confirm provider access and scoped tool permissions before
launch, and keep external setup separate from implementation acceptance. Shared agent instructions require a review
of related code paths before pushing and return control to the daemon for subsequent review batches. These instructions
help reduce repeated narrow fixes; the existing tests, reviewer and completion gate still decide readiness. A run is
ready for human review only when its actual criteria pass; more allowance does not authorize fabricating evidence.

## Board collaboration

The optional Board adapter is configured in the same mode-600 private file. It
publishes a versioned, sanitized summary for selected state transitions while
the local registry, saved brief, host evidence and completion gate remain
canonical. Replies are ignored by default. Read [the setup, policy, recovery and
rollback guide](collaboration.md) before enabling it.

## Execution providers

Gallivant has five local CLI adapters (Claude Code, Codex, Gemini CLI, OpenCode,
Goose) and the hosted `openai-agents` adapter. `codex-cloud` is recognized but
unavailable for new dispatch: the pinned CLI cannot establish the selected
Cloud environment's connected repository. Local Codex and Claude are enabled;
this is a separate Cloud transport restriction, not a disabled local harness.

Natural-language preparation is available through Claude, Codex 0.160.0+ and
OpenAI Agents. Other local adapters implement ready PRDs. The capability registry
in `lib/harness.mjs` is shared by configuration, probes, task clients and the
tracker; account/model access is checked separately. Hosted setup is documented
in [openai-agents.md](openai-agents.md) and [codex-cloud.md](codex-cloud.md).

Local adapters start non-interactively, resume an exact session and emit a
machine-readable stream. Earlier session-memory round trips established that
narrow contract; they did not establish successful repository implementation.
[The live support matrix](https://github.com/uchibeke/gallivant/blob/main/docs/audit/harness-live-validation.md) records actual
provider/model cases and blocked phases. Do not infer full live qualification
from adapter or fixture coverage. A hosted harness moves agent compute to the
provider; the coordinator, local verification and GitHub publication still need
an awake machine or a continuously running Node host.

`cursor-agent` has no registered adapter. The earlier local exploration did not
qualify its event stream and unattended permissions; it is not a supported choice.
Provider/model selection for local harnesses remains in each harness's own
configuration; Gallivant does not add a general per-task local model router.
Changing the native model configuration for the same local harness does not
change Gallivant's recorded harness or session ID. A later `gallivant resume`
still asks that CLI to resume its exact session, but whether the CLI applies the
new model to that conversation is native provider behavior, not a Gallivant
continuity guarantee. Gallivant does not pass a per-run `--model` flag or route
around an exhausted provider account.

## Private package access

Private dependency access is an operator-owned repository setting,disabled by
 default. For GitHub Packages on a github.com repository:

```json
{
  "repos": [{
    "repo": "acme/widget",
    "package_auth": {
      "provider": "github-packages",
      "packages": ["@acme/content-editor", "@acme/services-core"]
    }
  }]
}
```

This reuses that repository's selected GitHub credential. It needs package read
access; no new scopes are requested automatically. Keep the repository's normal
`.npmrc` registry mapping and reference `${NODE_AUTH_TOKEN}` or
`${GITHUB_PACKAGES_TOKEN}` there, never a token literal. No token is written to
config, the checkout or a user npmrc. Do not export an account token into the
whole daemon as a package-auth workaround.

Before the first coding turn and each continuation, the coordinator checks the
exact configured packages against the fixed GitHub npm registry. The check has
the shared execution deadline, refuses redirects, never reads response bodies,
and caches successful checks for five minutes per repository, credential and
package list. Authentication, access and network failures stop before a paid
coding turn; repair access, then Resume agent. Fresh initial starts fail before
creating their checkout or start claim. Review-fix failures retain feedback and
iteration allowance with reason `dependency-auth`.

An expired recovery service budget defers the registry check to a later
scheduled poll. The original dispatch or retry allowance still applies.

Only the selected local CLI coding session receives the package credential as
`NODE_AUTH_TOKEN` and `GITHUB_PACKAGES_TOKEN`. Other repositories do not receive
it; inherited package-token variables are cleared. Preparation, independent
review and credential-free Verify execution retain their existing isolation.
Hosted routes currently refuse this setting before dispatch rather than sending
the token to a remote provider. Install dependencies in the coding checkout;
this does not grant installation credentials to isolated verification commands.

Changing this config needs a coordinator restart. Existing agent processes keep
their original environment, so explicitly resume stopped runs afterward; do not
start another worker over an active one. See [run controls](commands.md#rechecking-and-updating-a-run)
for the distinction between resuming work and rechecking a PR.

## The base branch

The branch a pull request targets. It decides three things, and all three read one value:

- the branch the fresh checkout is cut from, in `git.create`
- the `gh pr create --base <branch>` the session is told to run
- the branch the daemon merges into the branch before every round of work

Gallivant used to read the repository's default branch from `gh repo view --json defaultBranchRef` and use that for all
three. That is wrong for a repository whose pull requests go somewhere else. On one real project `gh repo view`
reported `main` while every merged pull request had `baseRefName: staging`, so a branch was cut from `main` and the
session was told to open against `main`, both wrong, and nobody found out until the pull request existed.

Three ways to set it, highest first:

1. `gallivant start <prd.md> --base staging`. Used for that start, and written into `repos` for that repository, so it
   is typed once rather than every time.
2. `{ "repo": "acme/widget", "base": "staging" }` in `repos`, written by hand or by the flag above.
3. The repository's default branch, as reported by GitHub. This is the fallback and it has not changed: an operator
   who configures nothing gets what they get today.

It is a property of the repository, not of the operator and not of one brief. A single global key would be wrong for
anyone with two repositories, and a `base:` key in a brief's frontmatter would let two briefs in one repository
disagree about where their work lands, which is a contradiction with no good way to resolve it. So it lives per
repository in `repos`, and `SPEC.md` still says `base` is not a frontmatter field.

Nothing is derived. Gallivant could guess the base from the most common `baseRefName` among recent pull requests, or
from a `CONTRIBUTING.md`, or from a branch protection rule. All three can be wrong, and a wrong base that nobody typed
is the hardest kind to find: it produces a pull request aimed at the wrong branch with no line anywhere saying why. One
value typed once, printed by `doctor`, `status` and `why`, is worth more than a clever guess.

`gallivant doctor` prints the resolved base for every repository in `repos` and says where it came from:

```
ok    base branch acme/widget       staging (configured in repos; acme/widget's default branch is main)
ok    base branch acme/other        main (acme/other's default branch; nothing configured). Pull requests will target it.
```

A base that is not on the remote fails at `gallivant start`, before anything is cloned and before a session is
spawned. Left to `gh pr create --base`, it fails after a run has implemented the brief, run the tests and spent the
budget, with the work stranded on a branch nobody asked for. `doctor` checks a configured base too, so a branch that
was deleted after it was configured is reported before the next start rather than during it.

## How long a run may take

For a local implementation run, `run_timeout_minutes` bounds its process lifetime;
expiry terminates the owned process group. Remote work has no local process to
kill: its provider capabilities determine cancellation, and unresolved ownership
remains fenced. See [execution controls](execution.md#scheduling-and-limits).
The limit resolves in this order:

1. `run_timeout_minutes` on the repository's `repos` entry: `{ "repo": "acme/big", "run_timeout_minutes": 120 }`.
2. The global `run_timeout_minutes`.

How long verification takes is a property of the codebase. A repository whose `Verify` commands are `pnpm type-check`
and `pnpm build`, at about 2m30s each, cannot do the same work in the same budget as one whose whole suite is `npm test`
in nine seconds, and an operator with both has no single number that is right for either.

**This is not a spend limit.** It catches a session that is genuinely wedged: spinning on a command that never returns,
waiting on a prompt that will never come, looping. `max_iterations` bounds automatic
rounds and Claude's `max_budget_usd` bounds that CLI's spend. Other local adapters
lack a dollar hard cap; hosted reservations bound new dispatch authorization,
not provider billing. Configure the provider's own spending controls as well.

The default was 30 and is now 720, twelve hours. Two runs are the argument. One review round was killed at 31.2 minutes
against the 30-minute limit with its work finished: it had verified four review findings against the code, created a
shared route inventory with a test pinning it, fixed a referrer bug, extracted an emitter and mutation-tested it, fixed
six contradictions on a page with a test pinning them, and run the full baseline green (846 tests, 611 type errors
matching the recorded baseline). Its last tool call wrote the commit message, and it was killed between writing that
message and running `git commit`, so none of it was committed and the entry reported `reason: timeout` as though the
session had failed. The healthy run before it took 7.3 hours and exited 0.

These observations explain the twelve-hour default; they do not guarantee every
legitimate task finishes inside it. Set a shorter or longer limit for the repository
when its verification and expected workload justify one.

The tradeoff is deliberate: a wedged session can consume time and provider usage
until stopped. Only Claude's native budget flag provides the local dollar cap
listed above; other providers need their own account controls. Raising the runtime
limit does not resolve missing access, failed verification or an exhausted budget.

The validation floor is 1, so an operator who deliberately wants a short timeout can set one, per repository or globally.

A kill reports what it interrupted. `gallivant why` names the limit that was exceeded and which of the two set it, so
the right number gets raised, and it names any work the kill left behind:

```
killed: ran 31m and exceeded its 30m timeout (the global run_timeout_minutes). SIGKILL, so the session had no
chance to finish what it was doing; the run log below is the last thing it did.
  UNCOMMITTED WORK IN THE WORKTREE: 6 modified, 4 untracked, held by no commit and in no PR.
  Do NOT delete or recreate the checkout: `gallivant resume` rebuilds a missing worktree without asking, which
  would discard this.
```

The uncommitted count is the half worth reading. A run killed before its `git commit` has nothing committed, so a
commit count says zero about the worst case there is, and `resume` recreates a missing worktree without asking. An entry
killed with a clean tree says so too, which is what makes the warning mean something when it appears.

## Keeping a branch on its base

The daemon merges the base branch into the work branch before every round of work: before each fix round the tick
dispatches, and before a `gallivant resume`. At `start` there is nothing to do, because a branch just cut from the tip
of its base is already on it; what matters there is the fetch, so the cut is from the current base rather than a stale
local ref.

It is a merge, not a rebase, and the reason is not tidiness. A rebase rewrites history, so a pushed branch could only
move with a force-push, and the rules every session is given say "Do not force-push" for good reasons that apply just
as much to the daemon. A rebase would also strand the reviewer: Gallivant clears a head only when the commit the
reviewer named is that head, so every rewrite makes every prior clearance describe a commit that no longer exists, and
the reviewer's inline comments are anchored to those same commits. And the tick reads a head it did not put there as a
person's push, resetting the reviewer clock, so a daemon force-push would look to the daemon itself like a stranger
pushing.

A merge avoids all of that. It moves the head forward, so the remote takes it without `--force`; every reviewed commit
stays an ancestor, so a clearance keeps describing something real; and the commit it adds is the daemon's own, which
is the honest record. The price is a merge commit in the history, which is the cheaper of the two.

An outstanding review does not hold it up, which is a consequence of that choice rather than a separate decision. A
rebase would have had to wait for the review to land, and waiting is a deadlock: the reviewer is waiting for a fix and
the fix is waiting for the reviewer.

The merge commit stays local until the session pushes, so nothing on GitHub moves when it happens. The head the loop
is watching is unchanged, the reviewer clock is not reset, and the round is still counted from the session's own push,
which carries the merge with it as one head move rather than two.

When a watched PR conflicts, the initial merge failure, task head and exact base SHA are recorded and that attempted
merge is aborted. A clean owned checkout with an unchanged approved brief, carried sources and recoverable local
session can then run one bounded repair through the existing runner. The same coordinator serves GitHub and qualified
Bitbucket adapters. Nonconflicting merges keep the ordinary fast path.

The repair agent fetches the base but merges the recorded SHA, even if the base moves again. It must inspect both
changes against the brief, preserve applicable base and task behavior, run the brief's Verify commands, commit the
merge and push only its task branch. Newer base changes do not always supersede task work. Removing a superseded task
edit requires an explanation and tests of the resulting behavior. Blindly taking either side is prohibited.

Each repair reserves one existing `max_iterations` round before dispatch, including an ambiguous launch. The exact
task-head/base-SHA pair is never dispatched twice automatically. Missing permissions, session, host qualification,
base identity or checkout ownership stop recovery. No credentials, context paths, guardrails, review policy, merge
authority or deployment authority are widened. Changed inputs retain the normal explicit approval requirements.

A base repair with pinned brief and source digests uses the exact approved
copies. Editing a supporting file in the operator checkout alone does not
stop Git repair. The saved snapshots and the task checkout must still match
their approvals. Adopt new instructions through explicit resnapshot before
completion can be certified.

Restart recovery reconciles only the recorded operation and session. It never aborts or resets an unfinished repair.
Dirty files, unknown ownership, unresolved merges and failed pushes stop with the worktree intact. Unchanged approved
brief/source overlays may remain untracked; recovery never stages or deletes them to make the tree clean. During
an ordinary base refresh, a tracked private input that matches its approved snapshot may temporarily use the clean
Git checkout representation of the committed file. The coordinator backs up the original bytes and permissions
under the checkout's Git directory and restores them after the merge or a successful conflict abort. The merge
commit contains the tracked Git version. Unrelated edits, staged files, links and changed ownership block this path.

If that temporary input handling reveals real code conflicts, recovery restores the inputs and stops with
`base-repair-overlay` before charging or launching a repair worker. A raw worker merge would otherwise fail on the
same approved input. An operator must own that merge, keep the approved working copies out of its commit, resolve
and verify the intended changes, then resume the same task. If an abort or restoration fails, preserve the checkout
and private `gallivant-merge-overlays` backup. Before the next merge or qualified repair, the owner must reconcile
the index and restore those exact approved bytes.

After a push, Git must prove that the observed remote head contains both the repair commit and pinned base. Old readiness and
head-bound review evidence are invalidated; new-head CI, required reviewer clearance and the completion gate still
decide readiness. See [repair troubleshooting](commands.md#base-repair-troubleshooting).

Every merge is recorded the moment it happens, not when the round finally starts, because several things after it can
decline the round. The log says what was merged into what and when, and `gallivant why` prints the same thing with the
commit, so an operator reading a diff they did not expect can see where the extra commit came from.

## Dependency plan admission

Plan previews inherit the configured repository, harness, review, completion
and resource policies. They report current recovery hold generations and any
unverified execution capability.

`dispatch_capacity` is an optional object in the coordinator config. Counts
are integers up to 64. Set both graph ceilings above zero to approve graph
dispatch in a protected deployment.

| Key | Default | Scope |
| --- | ---: | --- |
| `authors` | 8 | Live author reservations across manual, linear and graph work |
| `per_repository` | 8 | Live authors in one host repository |
| `per_plan` | 8 | Live authors in one plan or linear chain |
| `preparations` | 4 | Concurrent initial preparations, including clone work |
| `graph_authors` | 0 | Live authors admitted by graph dispatch |
| `graph_per_repository` | 0 | Live graph authors in one host repository |

Only graph ceilings accept zero. Lower limits apply to new reservations.
The approval pins the upper limits for a graph, and current configuration can
further narrow admission. Active runs retain their original task allowances.
The reviewer and reconciliation work lanes use their existing independent
limits and budgets. `execution.concurrency` governs bounded coordinator I/O.

`plan setup` writes the private `local_plan` enrollment and graph ceilings in
one config replacement. It binds the operator, listed repositories, dedicated
worker account, worktrees and installed runtime. The coordinator keeps its
private home and opens `plan.sock` there. Repeated setup keeps the operator
identity and the worker's separate Codex login. Use the setup command to
qualify each installation. Approved plans bind the worker policy, so compatible
installation updates carry their execution approval forward. [Upgrade and renew existing plans](dependency-plans.md#upgrade-a-qualified-installation)

For an embedded deployment, the trusted coordinator ingress supplies its
current principal, grants and worker-isolation proof with `bindPlanOperator`.
The proof covers the exact worker launch, registry, snapshots and privileged
routes. A mounted tracker on the local coordinator host can use the local
service for scoped sessions. [Tracker sessions](dependency-plans.md#tracker-sessions)

Start with zero graph ceilings for read-only observation. Admit the exact
disposable qualification separately from operational plans. Select an existing
protected task and pin its manifest digest, route allowances and evidence root
before requesting native or live checks. The signed evidence describes that
exact environment. Positive ceilings and each plan's protected approval govern
operational reservations. [Dependency delivery qualification](dependency-plan-qualification.md)

New plan admissions and reviewed controls use registry version 6 and dependency
plan format 2. Existing version 4 and 5 registries remain readable. A pinned
namespace requires the matching artifact manifest before accepting the new
format. [Plan controls and rollback](dependency-plans.md#references-and-rollback)

## Repository CI timing

Use `ci_timing: "immediate"` to save an explicit repository choice. The
default is immediate CI. `ci_timing: "after-review"` requires the separately
approved private GitHub setup and qualified worker boundary. See [CI timing,
activation and rollback](ci-timing.md).

## What is deliberately not a key

Two bounds the daemon enforces have no setting, and both are fixed numbers with their reasoning written at the
constant.

- **How many consecutive failures of one GitHub write stop an entry.** Five, in `lib/tick.mjs`. Five steps in the
  tick wait rather than proceed when a write will not land, and each of them stops the entry with reason `stuck` once
  that write has failed five ticks in a row. The only question the number answers is "transient or permanent": at the
  default `poll_seconds: 120` it is ten minutes, which outlasts a GitHub rate-limit window and falls far short of a
  revoked token or a missing permission. `max_iterations` is not reused for it because that counts fix rounds, which
  cost a harness run each, where these cost one API call.
- **How many entries the tick works on at once.** Four, also in `lib/tick.mjs`. Entries never block each other, and
  `gh` is the shared resource.

Sign-in checks are not equal across the five. `claude auth status` and `codex login status` report on credentials
without spending a call, and `opencode auth list` prints the stored ones. Gemini CLI and goose have no such
command, so their probe only proves the binary runs; an unauthenticated run fails at its first model call and
shows up as a failed run rather than a failed probe.

These checks do not prove access to the selected model, installed-plugin behavior or a browser/capture surface.
`doctor` compares the configured executable with the login shell's command, resolves symlinks, and prints both
versions when they differ. A newer configured CLI can work while a nested bare command starts an older one;
do not point the config back at that older CLI just to silence the mismatch. Use the configured path explicitly
or align the shell with the verified installation.

Every start and resume tells the agent which executable Gallivant actually launched and asks it to check mandatory
external prerequisites before substantial work. This is an agent instruction, not a deterministic capability gate:
the daemon cannot infer every task's required host or purchase a model call on each health poll. Required live tests
still need their actual evidence, tied to the final artifact. Missing access or a capture surface must remain an
explicit blocker; fix that prerequisite before resuming the same session, rather than raising its iteration limit.

## The reviewer object

Gallivant does not know or care which tool reviews the pull request. Three fields say who the reviewer is, how to
ask it for another look, and what counts as a finding it is blocking on. The default is Codex because that is what
Gallivant was first driven against, and it is only a default:

```json
"reviewer": {
  "login": "chatgpt-codex-connector[bot]",
  "rereview_comment": "@codex review",
  "blocking_pattern": "\\bP[01]\\b"
}
```

- `login` must be a bot account; it is matched exactly after normalising the `[bot]` suffix. A human with the same name is not the reviewer. This is the only thing that decides whether a review or an inline comment came from the reviewer.
- `rereview_comment` is the entire text Gallivant posts to ask for another look. It is posted after every push that came from a fix run, and again as a nudge if the reviewer says nothing for `rereview_minutes`. Gallivant never inspects the string, so a bot mention, a slash command or a plain sentence all work.
- `blocking_pattern` is a regex tested against each inline comment of the reviewer's newest review since the last request. A match, or a `CHANGES_REQUESTED` state, keeps the PR out of `ready-for-human`.

Pushing a commit does not automatically request Codex review for a manually
updated PR. Follow [the exact-head review procedure](codex-review.md) after each
final push; the background loop only posts its configured request after runs it
dispatches itself.

### Pointing it at a different reviewer

Nothing beyond these three fields needs to change. Two worked examples.

A different review bot, here one that labels its findings by severity instead of Codex's `P0`/`P1`:

```json
"reviewer": {
  "login": "coderabbitai[bot]",
  "rereview_comment": "@coderabbitai full review",
  "blocking_pattern": "(?:^|\\s)(?:Critical|Major):"
}
```

A human reviewer, which needs no knowledge of any vendor at all. `login` is their GitHub login and `rereview_comment`
is whatever you would have typed yourself:

```json
"reviewer": {
  "login": "alice",
  "rereview_comment": "@alice pushed a fix, ready for another look",
  "blocking_pattern": "\\bblocking\\b"
}
```

One caveat on the human case, and it is a real one: `login` is required to be a bot account, because a `[bot]`
account is what distinguishes a review tool from the trusted humans in `trusted_authors`, whose comments Gallivant
dispatches a fix run against rather than waiting on. So a human login in `reviewer.login` never matches, the verdict
stays `waiting`, and the PR waits out `stall_hours` and then stops with `reviewer-silent` for a person to look at.
That is a reasonable way to run a repo where a human gates every merge, but it is a wait, not a verdict. If you want
the human's findings to drive fix rounds, put them in `trusted_authors`. New tasks without an external actor also need a qualified first-party policy or the explicit legacy no-review exception.

### No automated reviewer

`"reviewer": null` means no external review tool is configured. For new tasks, select a qualified first-party route or set `review.legacy_no_review: true` explicitly. Legacy no-review readiness rests on checks and the configured completion gate and is labelled as absence of review, never clearance. No external re-review or nudge is requested. It still
comments after a push, because the round comment is also how a recovery rebuilds the round count off the PR, but the
comment says `Pushed a fix.` and mentions no one.

## Harness flags

Flags are not configurable; they live in `lib/harness.mjs` and are the verified working form for each CLI version:

- Claude Code: `-p --permission-mode auto --permission-prompts none --max-budget-usd <n> --settings <file> --output-format stream-json --verbose`, with `--session-id <uuid>` on start and `--resume <uuid>` on resume.
- Codex: `exec --json -c approval_policy="on-request" -c approvals_reviewer="auto_review" -c sandbox_mode="workspace-write" -c sandbox_workspace_write.network_access=true --skip-git-repo-check`, with the same overrides on `exec resume <id>`. The automatic reviewer handles Git metadata writes without an operator click; a denied escalation still stops. These are adapter defaults, not operator settings.
- Gemini CLI: `--skip-trust --output-format stream-json -p`, with `--session-id <uuid>` on start and `--resume <uuid>` on resume. `--skip-trust` is mandatory: without it a headless run in an untrusted directory refuses and the run is wasted. The help text says `--resume` takes "latest" or an index; that is incomplete, and a UUID is the only form that resumes one specific session.
- opencode: `run --format json`, with `--session <id>` on resume. Ids are minted by the server and cannot be pre-assigned, so the id is read back off the run's own JSONL, as with Codex.
- goose: `run --output-format stream-json -t`, with `--name <id>` on start and `--resume --name <id>` on resume. `--session-id` looks like the flag to use but is resume-only and refuses without `--resume`, so it cannot name a session the daemon will come back to.

## Files a brief carries: `sources`

A brief often cites documents beside it. Name them in its frontmatter and they travel into the session's checkout:

```yaml
---
status: ready
harness: codex
sources:
  - docs/research-notes.md
  - AGENTS.md
---
```

Paths are relative to the repository root, named one at a time with forward slashes. Absolute paths, `..` segments,
globs, directories, `.git` components and symlinks at any path component are refused. `gallivant ready` reads every file and refuses the brief if one is missing, unreadable or
not text, so a mistyped path costs a second at your terminal rather than thirty minutes inside a paid run.

Each file is snapshotted beside the brief's own snapshot and written into the checkout from that snapshot, not from your
tree. That is the same rule the brief follows: the daemon judges what it recorded, so a session cannot widen what it was
given by editing a document it was handed. Editing one in your own tree afterwards is reported by `gallivant why` the
same way an edited brief is, and the list itself is part of the contract, so adding or removing a file is a contract
change even though no criterion moved. Changes to either the manifest or file bytes block readiness and resume until
accepted with `resume --resnapshot`; accepted snapshots are also restored when a checkout is recreated. Carried inputs
remain local and untracked unless explicitly requested as output in the approved brief's [`publish_files`](prd.md) list.
Keep those local copies when removing accidental commits; the task still reads them.

`sources` and `context_paths` answer different questions and neither replaces the other. `sources` puts named files
INSIDE the checkout, so it works on every harness because it needs no flag at all. `context_paths` grants a session read
access to directories OUTSIDE its checkout, which only some harnesses can express:

`context_paths` renders per harness, and only Claude Code has a flag that grants read without also granting write:

- Claude Code: `--add-dir <dir>` once per path, placed before the prompt. Writes stay bounded by the sandbox in the file `--settings` points at.
- Codex: refused. `--add-dir` is documented by Codex itself as making directories *writable*, and `sandbox_permissions=["disk-full-read-access"]` is the whole disk. Checked against 0.157.0: a per-path spelling and `sandbox_workspace_write.readable_roots` are both reported as ignored settings, so the read would silently not happen.
- Gemini CLI: refused. `--include-directories` adds to the workspace, which is Gemini's write boundary as well as its read boundary.
- opencode and goose: no directory flag exists. The list is ignored and `doctor` reports that it has no effect on those runs, rather than failing a run over a setting the CLI cannot honour.

An empty list renders nothing at all, so a run without extras has the argv it had before the setting existed.

The path validator rejects the named control directories and grants that contain
them, resolving existing symlinks before checking. It does not reject every
descendant of those directories or discover secrets in otherwise allowed folders.
Do not grant a sensitive subdirectory such as a harness's session or credential
folder. This validation is a narrow configuration check; the selected harness's
permissions remain the access boundary.

Any `--dangerously-*` flag is refused by the adapter, and so is each harness's own equivalent: `-y`/`--yolo` and
`--approval-mode yolo` for Gemini CLI, `--auto` for opencode, and a `sandbox_mode` override whose value contains
`danger` for Codex. goose has no such flag at all; it is bounded by the `GOOSE_MODE` environment variable, which
the adapter pins to `smart_approve` and the same check refuses to loosen. Gallivant never edits
`~/.claude/settings.json`, `~/.codex/config.toml` or `~/.config/goose/config.yaml`.

## GitHub credentials

A run is sandboxed. It cannot read your keychain, your Linux secret service, `~/.git-credentials`, or `~/.config/gh`. The daemon is not sandboxed, so it resolves a credential and passes it to the run in the environment as `GH_TOKEN`, where a git credential helper carried in the same environment reads it.

Resolution order, first answer wins:

| Order | Source | When it applies |
|---|---|---|
| 1 | `github_token_file` | You set one. Explicit and scoped, so it is never overridden by anything below. |
| 2 | `GH_TOKEN` or `GITHUB_TOKEN` in the daemon's environment | CI, and anyone who exports a token in a shell profile. `GH_TOKEN` is read first. |
| 3 | `gh auth token` | Everything else. `gh` answers for whichever store it used, so a keyring, a secret service and a plain `hosts.yml` all work without extra setup. |

Gallivant asks `gh` rather than reading `~/.config/gh/hosts.yml` itself. Parsing that file would reimplement `gh`'s own resolution and drift from it as `gh` changes.

If nothing answers, `gallivant start` refuses and names all three, and the daemon stops the entry with reason `no-credential`. Neither spends a run that could not push.

Each run resolves its credential at launch rather than using a token cached at daemon boot. Coordinator Git/GitHub operations also resolve credentials when invoked. Resolution costs a subprocess only when neither a selected file nor the environment answered. A daemon can run for days; re-authentication can therefore take effect on its next operation without restarting it.

The coordinator passes the token to a local child through its environment, not
argv or `cmd.json`. Credential-resolution diagnostics print its source and length,
not the secret. Raw child output goes to private `provider.log`; recognized
credentials and supplied secret values are redacted before projection into the
tracker's `job.log`. A child can print its environment or other sensitive data, so
raw diagnostics can contain secrets and redaction does not cover every form of
sensitive content. Keep logs private and inspect/redact them before sharing.
Token scope and repository protections remain essential.

The credential resolver can select a host from an existing checkout's `origin`
and ask `gh auth token --hostname` for it. That is not end-to-end GitHub Enterprise
support: new-task repository resolution, clone URLs and learning identity currently
use github.com. An enterprise token alone does not make those workflows supported.

A configured token file that is missing, unreadable or empty fails closed with
`NO_CREDENTIAL`. It never falls back to a broader environment token or saved login.
Restore the file, or deliberately set `github_token_file` to `null` if fallback
is the intended policy. Restart an already-running daemon after changing that
setting; it keeps the configuration loaded at startup. The coordinator resolves
the selected credential per operation, so removing a selected file blocks later
Git/GitHub operations even while the daemon runs.

## Environment for runs

Every run gets the resolved credential as `GH_TOKEN`, the git settings below, and per harness: `APORT_CLAUDE_CODE_CONFIG_DIR=<dir of the settings file>` for Claude, `GEMINI_CLI_TRUST_WORKSPACE=true` for Gemini CLI, and `GOOSE_MODE=smart_approve` for goose. Runs are spawned with the checkout as the working directory and binaries by absolute path, so shell functions and aliases around `claude` or `codex` are bypassed.

### Git settings for a run

No file. Git's own `GIT_CONFIG_COUNT` with numbered `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` pairs carries the following settings:

| Key | Value |
|---|---|
| `user.name` | Your Git-configured name, resolved by the coordinator for each run |
| `user.email` | Your Git-configured email, resolved by the coordinator for each run |
| `push.default` | `current` |
| `credential.helper` | an empty entry resets inherited helpers, followed by a helper that answers only for the bound HTTPS host and repository |
| `credential.useHttpPath` | `true` |
| `http.followRedirects` | `false` |

Plus `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null`.

Nothing in that list is a path outside the worktree, and that is the point. Until v0.1 the helper lived in `~/.gallivant/gitconfig` with `GIT_CONFIG_GLOBAL` pointing at it. A sandboxed run cannot read outside its worktree, so every git command failed with `unable to access '/Users/you/.gallivant/gitconfig': Operation not permitted`, including `git status`. The token was in the environment the whole time and unusable, because the file that would have read it could not itself be read. A test asserts that no value `runEnv` returns is an absolute path other than `/dev/null`, so adding a config file back fails the suite.

Both isolating variables are load-bearing, and `GIT_CONFIG_NOSYSTEM` is not decoration. `GIT_CONFIG_GLOBAL` replaces only git's global file; the system one still applies, and on a Mac with the Xcode command line tools `/Library/Developer/CommandLineTools/usr/share/git-core/gitconfig` sets `credential.helper = osxkeychain`. Without `GIT_CONFIG_NOSYSTEM` a run had a path to your keychain whatever else was set. With it, `git config --get-all credential.helper` in a run's environment returns nothing but the snippet above.

The helper resets repository-local credential helpers and refuses other hosts, repository paths and redirects. Runs clear inherited API tokens and SSH transport settings. A run can read its own environment, so token scope and repository rulesets remain essential. See the [Git host contract](git-hosts.md) for identity, compatibility and provider binding.

## Bitbucket repository policy

Set `reviewer` (or explicit `null`), stable UUID `trusted_authors`, and
`required_checks` under `git_hosts["bitbucket.org"]`. A host repository entry can
override these settings, and a `repos` object takes precedence over both.
GitHub's top-level reviewer defaults are never inherited by Bitbucket.
See [configuration examples and credential scope](bitbucket-review.md).
For a deliberate no-reviewer task, set `reviewer: null` and
`review.legacy_no_review: true` on the repository entry. Readiness then reports
that no independent review was performed; it still requires configured checks
and the completion receipt.

## Versioned review policy

`review.mode` selects `external-required`, `first-party-required`, or `both-required` for new tasks. `review.route: "codex"` requires a successful isolated live qualification. `review.specialist` allows at most one of `security` or `regression`. Defaults and bounds, per-repository settings, separate review allowances, explicit zero-check CI policy and the `legacy_no_review` exception are documented in [First-party review](first-party-review.md). A config edit cannot change an existing task policy; use `review policy <handle> --mode <mode> --reason "..."` to revoke readiness and explicitly re-evaluate. `reviewer: null` alone no longer authorizes an unattended new start.

Recovery profiles are revisioned coordinator registry records. A new start selects a profile by exact digest. A global default cannot enroll an existing task. See the [profile fields, route tuple and generation rules](autonomous-recovery.md#recovery-policy-and-admission).

Canary admissions pin an exact profile, task bindings, owner/recipe
combinations and evidence expiry. Profile revision or a scoped disable fences
queued recovery. Keep the disposable qualification profile separate from
profiles used for canaries. Model, credential and capture capabilities require
proof from the selected launch. [Qualification and rollout](recovery-qualification.md)

## Recovery scheduling and headroom

`recovery_scan_seconds` defaults to 60 and accepts integers from 10 to 600.
It controls structural eligibility checks inside the existing loop. Review
polling and execution progress continue to use their existing cadences.

`resource_headroom` is optional. It accepts the following keys.

| Key | Default | Meaning |
| --- | ---: | --- |
| `minimum_free_bytes` | 67,108,864 | Free bytes required per state, checkout, Git metadata and temporary mount |
| `minimum_free_inodes` | 128 | Free inodes on each target mount |
| `minimum_memory_bytes` | 33,554,432 | Minimum OS and process-available memory |
| `maximum_load_per_cpu` | 4 | Maximum one-minute load per available CPU. Zero disables the load check |
| `warm_cache_hours` | 12 | Warm period for the coordinator-created task-local npm cache |
| `cleanup` | `observe` | `qualified` enables new cleanup only with a matching protected recipe, scope and qualification |
| `journal_reserve` | `null` | A filesystem qualification pin with numeric `device` and `fs_type` when separately approved |

The reserve is a preallocated 4 MiB file on the coordinator journal volume.
Keep it disabled until the exact platform and volume are qualified. Restore
`cleanup: "observe"` and `journal_reserve: null` to disable new resource
mutations. Preserve receipts, pending intents and execution state when changing
these settings. [Workspace retention and inspection](workspace-cleanup.md)

### macOS isolated launches

Isolated macOS launch homes need the system `/usr/bin/security` tool and a worker
session that can create and unlock an empty file-based Keychain. A setup error
stops the launch. Check the dedicated worker's Security session and write
access to its private temporary storage before retrying. The native Keychain
context and scoped Git credentials have separate lifecycles. See
[Native macOS Keychain contexts](guardrails.md#native-macos-keychain-contexts).

The Chromium UI checks and capture command use Playwright's headless launcher,
which supplies a fresh temporary user-data directory and `--use-mock-keychain`.
