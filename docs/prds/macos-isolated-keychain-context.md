---
status: ready
harness: codex
aport_decision: 900e48f1-1190-4a13-ba2f-850fed937afe
---

# Provision isolated macOS keychain contexts

## Problem

Gallivant intentionally runs preparation, verification, and implementation work in isolated homes or dedicated non-admin accounts, but those macOS environments may have no default Keychain. A native child such as Chrome then displays “a keychain cannot be found to store Chrome,” interrupts unattended work, and tempts operators to reset or expose their personal login Keychain. The failure matches [open-design issue 9033](https://github.com/nexu-io/open-design/issues/9033) and must be fixed without weakening Gallivant’s credential boundary. The merged upstream design in [open-design PR 9835](https://github.com/nexu-io/open-design/pull/9835) is a reference, not code that may be copied without review.

## User stories

- As an operator running Gallivant on macOS, I want isolated jobs to have a valid private Keychain context, so that browser and native-tool checks remain unattended without changing my login Keychain.
- As a security administrator, I want every generated Keychain and secret to remain inside Gallivant-owned isolation boundaries, so that fixing the dialog cannot expose operator credentials or create a new cross-job secret channel.
- As a Gallivant maintainer, I want one reusable platform lifecycle primitive for preparation, verification, and author runs, so that future launch paths do not reintroduce the same macOS failure.
- As a Linux operator, I want the macOS behavior to be a strict platform-specific no-op, so that portable jobs retain their current behavior and dependencies.

## Acceptance criteria

- Given Gallivant is about to launch a child with a macOS `HOME` that has no default Keychain, when the launch environment is prepared, then a shared lifecycle helper creates, selects, and unlocks an empty Gallivant-owned Keychain inside that isolated home before any provider, verification command, browser, or native child can run.
- Given a local author run uses a dedicated non-admin macOS worker account whose account home has no default Keychain, when Gallivant starts or resumes the author session, then the exact child environment receives a private Gallivant-owned Keychain context in which `/usr/bin/security default-keychain -d user` succeeds without naming, copying, linking, importing, or changing the operator’s login Keychain.
- Given preparation, verification, start, resume, review-fix, and repair-verification paths construct or reuse execution environments, when each path reaches its common launch boundary, then it uses the same Keychain lifecycle primitive rather than independently implementing Keychain commands or browser-specific workarounds.
- Given two isolated runs execute concurrently or a run retries after partial setup, when Keychain provisioning is repeated, then setup is idempotent and race-safe, each run remains unable to select another run’s Keychain, and cleanup removes only artifacts owned by the completed isolation scope.
- Given provisioning needs a Keychain passphrase, when the passphrase is generated, stored, used, logged, or cleaned up, then it is cryptographically random and non-empty, never appears in process arguments visible beyond the intended child invocation, logs, errors, receipts, Git, or public output, and any necessary on-disk secret has mode `0600` inside private task-owned storage.
- Given Gallivant owns a headless Chrome or Chromium launch, when that browser is started, then it also receives a unique disposable user-data directory and `--use-mock-keychain` where supported, while the private Keychain lifecycle remains the general solution for arbitrary native children.
- Given `/usr/bin/security` is missing or Keychain provisioning fails on macOS, when Gallivant attempts the affected launch, then it fails before the child starts with a redacted, actionable error and never falls back to the operator’s Keychain, an interactive reset, or an unisolated browser profile.
- Given Gallivant runs on Linux or another non-macOS platform, when the same launch paths execute, then no Keychain command or macOS-only filesystem layout is used and existing environment, sandbox, and cleanup behavior remains unchanged.
- Given the change is tested, when the focused unit suite and a Darwin integration test run, then they prove fresh-home success, exact environment wiring, idempotence, concurrency isolation, secret redaction, owned cleanup, failure behavior, and that the operator’s default/search-list Keychains remain byte-for-byte and path-for-path unchanged.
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
- `lib/verification_sandbox.mjs`
- `test/task-intake.test.mjs`
- `test/execution-backends.test.mjs`
- `test/credential.test.mjs`
- `docs/config.md`
- `docs/guardrails.md`

## Out of scope

- Reading, resetting, unlocking, importing, exporting, copying, or symlinking an operator’s login Keychain or browser profile.
- Storing Git, GitHub, provider, APort, browser, or application credentials in the generated empty Keychain.
- Adding a general-purpose secret manager, changing enterprise enrollment, or weakening the dedicated worker-account boundary.
- Requiring an administrator, MDM product, Google account, or machine-specific path for ordinary installation.
