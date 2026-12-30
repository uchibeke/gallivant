# Delegated repository intake

The optional `./actor-bridge` export is for synthetic integration tests only.
Use an isolated delivery store, runtime and checkout with offline adapters.
Live execution, graph dispatch and the Services HTTP endpoint are unavailable.
Standalone task delivery needs no private dependency.

Call `createActorExecutorBridge({ mode: "synthetic", authorize, contextFor,
store, schedule, manifest, resolveManifest, currentGrant })`. The delivery
adapters follow [task delivery](task-delivery.md). Supply synthetic
`taskOptions.prepare`, `decideReady` and `dispatch` in the authorized context.
Authorization must bind the delegated authority, product and caller alongside
the native scope on every request. Keep operator identities separate.

Pass `execute({ action: "submit", operationId, manifestRef, inputHash }, identity)`
the authenticated identity separately. The host resolves the immutable
`delegatedIntentSchema` record and checks the claimed occurrence. Use
`actorHash` for canonical JSON hashes. The current grant owner must independently
check the exact phase input and saved review against current policy, source,
passport, assignments, limits and holds before returning the corresponding
hashes and bindings. Echoing request hashes is unsafe. Role descriptors describe
product projections only. They provide no clearance or installed registration.

Reuse the original reference and operation ID for get and reconcile.
Answer and resume require a separate phase ID and expected revision.
Retain the original namespace on unknown acceptance. To disable the adapter,
remove its registration and preserve the store for observation and recovery.
See the synthetic delegated intake test in `test/task-intake.test.mjs`.
