---
status: ready
harness: codex
aport_decision: bf0280b4-bc31-4c26-8a50-e21839b45003
---

# Provision isolated macOS keychain contexts

## Problem

Gallivant intentionally runs preparation, verification, and implementation work in isolated homes or dedicated non-admin accounts, but those macOS environments may have no default Keychain. A native child such as Chrome then displays “a keychain cannot be found to store Chrome,” interrupts unattended work, and tempts operators to reset or expose their personal login Keychain. The failure matches [open-design issue 9033](https://github.com/nexu-io/open-design/issues/9033) and its agent-composed browser reproduction in [issue 9582](https://github.com/nexu-io/open-design/issues/9582). Gallivant needs a launch-boundary fix that preserves its stronger credential isolation instead of relying on prompts, skills, or individual browser command lines.

## Reference implementation lessons

[Open Design PR 9835](https://github.com/nexu-io/open-design/pull/9835), merged on December 9, 2026, is the primary reference. It demonstrates that `--use-mock-keychain` instructions alone do not cover browser commands composed directly by an agent. Its general fix creates an empty session-local Keychain inside the synthetic `HOME`, uses a random non-empty password, disables idle locking, re-unlocks on every launch, serializes setup, rejects paths that could resolve to the real home, preserves an existing `com.apple.security.plist`, and validates both fresh and post-lock browser launches without changing the host default or search list.

The still-open [Open Design follow-up PR 9851](https://github.com/nexu-io/open-design/pull/9851) is also required design input, not optional future reading. It reports two P2 defects in the first implementation: setup could proceed without owning its lock, and the password was persisted only after Keychain commands completed. Gallivant must acquire the lock before mutation, persist private recovery state atomically before provisioning, and use an independent ready marker so interruption cannot strand an unreadable Keychain or mistake a pre-existing preferences file for completed setup.

Open Design deliberately lets the parent runtime continue when provisioning fails. Gallivant has a different unattended security boundary: its low-level helper must return a structured failure without partial mutation, and a launch that would otherwise inherit a macOS home with no usable default Keychain must stop with an actionable error. This difference is intentional and must be documented rather than accidentally copied.

## User stories

- As an operator running Gallivant on macOS, I want isolated jobs to have a valid private Keychain context, so that browser and native-tool checks remain unattended without changing my login Keychain.
- As a security administrator, I want every generated Keychain and secret to remain inside Gallivant-owned isolation boundaries, so that fixing the dialog cannot expose operator credentials or create a new cross-job secret channel.
- As a Gallivant maintainer, I want one reusable platform lifecycle primitive for preparation, verification, and author runs, so that future launch paths do not reintroduce the same macOS failure.
- As a Linux operator, I want the macOS behavior to be a strict platform-specific no-op, so that portable jobs retain their current behavior and dependencies.

## Acceptance criteria

- Given Gallivant is about to launch a child with a macOS `HOME` that has no usable default Keychain, when the launch environment is prepared, then a shared lifecycle helper creates, selects, and unlocks an empty Gallivant-owned Keychain inside that isolated home before any provider, verification command, browser, or native child can run.
- Given a fresh isolated macOS home lacks both `Library/Preferences` and `Library/Keychains`, when provisioning completes, then both private directories exist and a fresh `/usr/bin/security default-keychain -d user` process resolves the session Keychain, because setter exit status alone is not accepted as proof.
- Given a macOS execution home already has a valid default Keychain or a pre-existing `Library/Preferences/com.apple.security.plist`, when Gallivant prepares the environment, then it preserves that configuration byte-for-byte and does not replace, append to, or infer provisioning success from the preferences file.
- Given a local author run uses a dedicated non-admin macOS worker account whose account home has no default Keychain, when Gallivant starts or resumes the author session, then the exact child environment receives a private Gallivant-owned Keychain context in which `/usr/bin/security default-keychain -d user` succeeds without naming, copying, linking, importing, or changing the operator’s login Keychain.
- Given preparation, verification, start, resume, review-fix, and repair-verification paths construct or reuse execution environments, when each path reaches its common launch boundary, then it uses the same Keychain lifecycle primitive rather than independently implementing Keychain commands or browser-specific workarounds.
- Given an isolated-home path is outside the task-owned roots, resolves through traversal or a symlink to the operator’s real home, or uses macOS aliases such as `/tmp` and `/private/tmp`, when provisioning validates the canonical path, then it rejects every escaping or real-home target before creating directories, locks, preferences, passwords, or Keychains.
- Given two isolated runs execute concurrently or a run retries after interruption, when Keychain provisioning is attempted, then only the process that owns an atomic lock may mutate state, bounded lock exhaustion performs no mutation, stale-lock handling is explicit, and successful setup is idempotent without allowing one run to select another run’s Keychain.
- Given provisioning needs a Keychain passphrase, when setup begins, then Gallivant generates a cryptographically random non-empty value, atomically persists it with mode `0600` before the first Keychain mutation, records completion in a separate private ready marker only after every required command succeeds, and never exposes the value in logs, errors, receipts, Git, public output, or an unrelated child process.
- Given a session-local Keychain was previously provisioned and is later locked or the machine restarts, when Gallivant launches the next child, then it re-unlocks the same Keychain non-interactively, configures it not to idle-lock during the run, and does not create a second password or Keychain.
- Given Gallivant owns a headless Chrome or Chromium launch, when that browser is started, then it also receives a unique disposable user-data directory and `--use-mock-keychain` where supported, while the private Keychain lifecycle remains the general solution for arbitrary native children.
- Given `/usr/bin/security` is missing, lock ownership is unavailable, or Keychain provisioning fails on macOS, when Gallivant attempts a launch that would inherit the unusable Keychain context, then the helper leaves no partial mutation and the launch fails before the child starts with a redacted, actionable error instead of falling back to the operator’s Keychain, an interactive reset, or an unisolated browser profile.
- Given Gallivant runs on Linux or another non-macOS platform, when the same launch paths execute, then no Keychain command or macOS-only filesystem layout is used and existing environment, sandbox, and cleanup behavior remains unchanged.
- Given the change is tested, when the focused unit suite and a Darwin integration test run, then they prove fresh-home success, exact environment wiring, interrupted-setup recovery, lock ownership, stale and contended locks, canonical-path confinement, idempotence, concurrency isolation, secret redaction, owned cleanup, failure behavior, and that the operator’s default and search-list Keychains remain unchanged.
- Given a real macOS browser regression test launches at least ten consecutive agent-composed headless Chrome or Chromium screenshots without browser-skill mediation, when it runs against a fresh isolated home and again after explicitly locking the session Keychain, then every render succeeds without a Keychain dialog or `system.keychain.create.loginkc` authorization event and no operator browser profile or host Keychain setting changes.
- Given Gallivant’s Git credential isolation already disables system helpers including `osxkeychain`, when this feature ships, then those controls and their tests still pass and the documentation clearly distinguishes an empty native-app Keychain context from access to Git, provider, browser-profile, or operator credentials.

## Verify

- `node --test --test-reporter=spec test/task-intake.test.mjs test/execution-backends.test.mjs test/credential.test.mjs`
- `npm test`
- `git diff --check`

## Where to look

- `lib/task_environment.mjs`
- `lib/execution_result.mjs`
- `lib/execution_preparation.mjs`
- `lib/commands/start.mjs`
- `lib/tick.mjs`
- `lib/git.mjs`
- `lib/runtime-environment.mjs`
- `lib/process.mjs`
- `lib/fs.mjs`
- `lib/verification_sandbox.mjs`
- `lib/repair_verification.mjs`
- `test/task-intake.test.mjs`
- `test/execution-preparation.test.mjs`
- `test/execution-backends.test.mjs`
- `test/credential.test.mjs`
- `docs/config.md`
- `docs/guardrails.md`

## Out of scope

- Reading, resetting, unlocking, importing, exporting, copying, or symlinking an operator’s login Keychain or browser profile.
- Storing Git, GitHub, provider, APort, browser, or application credentials in the generated empty Keychain.
- Adding a general-purpose secret manager, changing enterprise enrollment, or weakening the dedicated worker-account boundary.
- Requiring an administrator, MDM product, Google account, or machine-specific path for ordinary installation.
