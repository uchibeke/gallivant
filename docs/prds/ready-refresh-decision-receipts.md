---
status: ready
harness: codex
aport_decision: 2900bf32-3396-49ee-a5e3-e28c6af803bf
---

# Refresh ready brief decision receipts

## Problem

`gallivant ready` sends an already-ready but edited brief through the configured APort gate and can print a newly allowed decision, yet it returns before writing that decision into the brief. The command therefore reports successful reauthorization while retaining the stale `aport_decision`, and `gallivant why` later says the edit was not re-readied. Operators must discover and work around this by manually reverting the brief to draft, which makes the readiness contract misleading at exactly the point where an in-flight task needs an auditable scope change.

## User stories

- As an operator revising an approved brief, I want a successful `gallivant ready` call to persist the decision it reports, so that the file and command output describe the same authorization.
- As a task reviewer, I want revised readiness receipts to bind visibly to the current brief, so that `why` can distinguish a reviewed scope change from an unreviewed edit.
- As a Gallivant maintainer, I want readiness writes to be atomic and thoroughly tested, so that a crash cannot leave status and decision metadata disagreeing.

## Acceptance criteria

- Given a locally valid brief already has `status: ready` and an older `aport_decision`, when the configured APort evaluator returns a new allow decision, then `gallivant ready` atomically replaces the old decision with the returned decision before reporting success and reports that the file changed.
- Given an already-ready brief is byte-for-byte unchanged, when APort returns a new allow decision for an explicitly requested readiness recording, then Gallivant either persists that exact returned decision or clearly skips the hosted request; it never calls APort, prints a new allow, and retains a different receipt.
- Given an already-ready brief is evaluated locally without a hosted decision identifier, when readiness succeeds, then Gallivant does not fabricate an APort identifier or falsely report that a hosted receipt was refreshed, and the documented local behavior is deterministic.
- Given APort denies, is unreachable, times out, or returns an unusable decision identifier, when `gallivant ready` evaluates either a draft or ready brief, then it exits nonzero and leaves the file byte-for-byte unchanged without printing an allow or claiming the revised brief was recorded.
- Given a readiness write is interrupted or the destination cannot be replaced, when Gallivant attempts to update status and decision metadata, then the original file remains readable and unchanged, no partial frontmatter is visible, and the error identifies the failed write without exposing credentials or response bodies.
- Given the brief contains supported frontmatter keys, CRLF or LF line endings, and unrelated prose, when the decision is refreshed, then only the readiness fields change and all unrelated bytes and file permissions are preserved according to the existing PRD contract.
- Given `gallivant ready --check` is used on a draft or ready brief, when validation runs, then it performs no hosted request and no write, preserving its current read-only contract.
- Given an in-flight task’s edited brief receives a refreshed decision, when `gallivant why` compares it with the task snapshot, then it accurately reports that the edit was re-readied; an unchanged receipt continues to mean no new readiness decision was persisted.
- Given the change ships, when users read the PRD and command documentation, then it no longer states or implies that retaining a stale decision after a new hosted allow is expected behavior and it explains the safe workflow for reauthorizing edited briefs.

## Verify

- `node --test --test-reporter=spec test/deliverable.test.mjs test/divergence.test.mjs test/units.test.mjs`
- `npm test`
- `git diff --check`

## Where to look

- `lib/commands/ready.mjs`
- `lib/prd.mjs`
- `lib/fs.mjs`
- `lib/commands/why.mjs`
- `test/deliverable.test.mjs`
- `test/divergence.test.mjs`
- `test/units.test.mjs`
- `docs/prd.md`
- `docs/commands.md`

## Out of scope

- Changing APort policy semantics, decision API schemas, completion evaluation, or organization credentials.
- Automatically resnapshotting an in-flight task or treating a readiness receipt as permission to change its execution contract.
- Reauthorizing a brief without an explicit `gallivant ready` command.
