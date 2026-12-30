# Delegated repository intake

The optional `./actor-bridge` export is for synthetic integration only. Use an
isolated delivery store, runtime and checkout with offline adapters. Live and
graph execution are disabled. Standalone delivery needs no private package.

## Installed consumer

Inject the qualified Actors 0.7.0 and services-core 0.2.2 installation. Check
both archive integrities against the approved release before loading code.
The host supplies the registered service identity, configuration, journal,
authorization and immutable record lookups. No request selects a module,
provider, endpoint, checkout, token or command.

```js
import * as runtime from "@nityentertainment/actors/runtime";
import * as work from "@nityentertainment/actors/roles/work";
import { RoleCatalog } from "@nityentertainment/actors/service";

const bridge = await createActorExecutorBridge({
  ...delivery, mode: "synthetic", actorControls, budgetTarget,
  services: { work, runtime, RoleCatalog, profile, host, identity, bindings,
    resolveTask, resolveWork, readReview, manage },
});
```

Mount `bridge.handle(request)` at POST `/v1/actor-executor/commands` on the
registered HTTPS origin. Local callers use `bridge.command(command, proof,
signal)` with the same installed validator and service. The external executor
uses the host's durable journal and authorization bindings. The native owner
supports preparation resume and records a future-phase fence on cancellation.
A cancellation request does not establish provider cessation. Missing receipts
or executions leave acceptance unknown. Preserve the namespace for recovery.

- `resolveTask(task, command, verified)` authorizes the original manifest and
  returns its pinned taskHash, intent, baseCommit and authenticated identity.
  Resume also needs the authorized expectedRevision. Never generate the stored
  task hash from an incoming request.
- `resolveWork(kind, reference, identity)` resolves current product records for
  the registered planning, author or review adapter. Author and review use the
  W1 request, admission records and trusted participant bindings. Planning
  selects eligible activities from approved context. Review uses a separate
  `readReview(taskRef, identity)` lookup of saved native evidence, PR, policy,
  sessions and verdict ownership. It cannot start a second review.
- `bridge.management({ action: "capabilities" }, proof)` requires separate
  management authorization. Setup remains unavailable. Budget delivery uses
  a separate in-process binding.
- Supply the [delivery adapters](task-delivery.md), offline preparation, ready
  and dispatch ports, native review preflight and a currentGrant owner. Check
  the exact phase input and review digest against current passport, policy,
  source, assignments, limits and holds. Never echo incoming hashes as grants.

Without services, the synthetic native fixture uses `execute(command, identity)`
with `actorCommandSchema` and a trusted `resolveManifest` returning a
`delegatedIntentSchema` record. Keep this local fixture off the HTTP route.

Run the installed contract with `ACTOR_TEST_INSTALL` set to the isolated npm
consumer directory containing its lockfile and node_modules, then run
`node --test --test-name-pattern='installed W1' test/task-intake.test.mjs`.
To withdraw the mount, remove the registration, await `bridge.dispose()` and
retain the delivery, control and executor journals for observation.

## Phase ownership and assurance

Use one protected `actorJournal(root)` per authenticated account. Pass it to
`createActorBudgetTarget({ journal, resolveAllocation, observeUsage })` and
`createActorPhaseControls({ journal, resolvePlan, authorize, admitReview })`.
Install the same controls on the bridge, coordinator and review service context
before constructing those owners. Supply the native resource preflight and share
the coordinator's author slots. Preserve the journal across restarts. Restoring
only task state is insufficient to resume delegated work.

- Bind the authenticated budget owner directly to `deliver(command, signal)`
  and `query(command, signal)`. Resolve each envelope ID independently to
  `{ envelope, binding, occurrence, operationId }`. The binding is the intake
  digest of account scope key, product, caller and original operation ID.
  The registered resolver must check current install authority and retain
  historical pins for exact close and query. Only USD is supported.
- `resolvePlan` returns owner-approved `{ assurance: "estimate", ownerApproved:
  true, tickets }`. Each of preparation, author, reviewer and repair has its own
  installed envelope ID. The initial executor request includes only preparation
  and author. The planning parent accounts for Pi separately. Authoring and
  repair share a native execution ledger with separate usage attribution.
- At each protected checkpoint, `authorize({ pin, phase, detail, micros })`
  must synchronously verify current Actor, APort and product decisions against
  the pinned input, source, deployment, role and route. Only explicit true
  permits the effect. A host without this capability must refuse execution.
  Memory requires its own check. An integrated target only authorizes observation.
- `admitReview(effect)` validates the current independent reviewer and actual
  produced head, durably deduplicates by effectId and acknowledges with
  `{ effectId, effectHash: actorHash(effect) }`. A lost reply reuses that key.
  The native review ledger owns each piece, retry and synthesis.
- `observeUsage(pin, signal)` reads the original owner's cumulative evidence.
  Use `nativeUsage(pin, facts)` with a monotonic revision and preparation attempts,
  execution operations or review jobs. Include returnedMicros only after the
  owner acknowledges final settlement and unused capacity. Send later receipts
  from `budgetTarget.usage(envelopeId, signal)` to the original pool. Unknown
  observations carry a lower bound and release nothing across period changes.

| Route | Monetary assurance | Cancellation |
| --- | --- | --- |
| Local Codex author, preparation and first-party review | Estimate only. Missing USD stays unknown. Review reserves a fraction per job. | Each owned execution must confirm cessation independently. |
| Local Claude | The native per-run budget flag cannot cover independent review. The overall policy remains estimate only. | Verified local runner stop. |
| Local Gemini, OpenCode and Goose | Estimate only where native preparation is supported. Preserve any reported usage. | Verified local runner stop. |
| Hosted OpenAI Agents | Native reservations and reported usage. No qualified hard dollar ceiling. | Reconcile the original job and turn, then await provider confirmation. |
| Codex Cloud | Dispatch unavailable. | Cancellation unsupported. |

Hard-money profiles and unapproved estimates are refused. No timeout, route
switch or local process observation establishes a provider spending cap.

Management revocation takes `{ action: "revoke", binding, generation,
operationId }` with digest IDs. `manage(proof, "revoke", command)` must authorize
the complete command and return the authenticated delivery scope. Install a
higher generation before contacting owners. A barrier acknowledges future
dispatch exclusion. Each cessation observation independently reports pending,
confirmed, already-terminal or unsupported. Retry the original cancellation
to reconcile pending work. Keep live activation disabled pending installed-host
qualification.
