# Actor bridge for one repository task

The packaged bridge supports offline qualification for one reviewed
`delivery_ready` handoff. Graph execution, product merge, production activation
and unattended duration remain unqualified. Historical merge observations stay
unverified. An unavailable host or missing provider evidence leaves the live
lane unavailable.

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

const delivery = {
  ...adapters, mode: "synthetic", actorControls, budgetTarget,
  services: { work, runtime, RoleCatalog, profile, host, identity, bindings,
    resolveTask, resolveWork, readReview, manage },
};
```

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
- `host.management({ action: "capabilities" }, proof)` requires separate
  management authorization. Setup remains unavailable. Budget delivery uses
  a separate in-process binding.
- Supply the [delivery adapters](task-delivery.md), offline preparation, ready
  and dispatch ports, native review preflight and a currentGrant owner. Check
  the exact phase input and review digest against current passport, policy,
  source, assignments, limits and holds. Never echo incoming hashes as grants.

Without services, the synthetic native fixture uses `execute(command, identity)`
with `actorCommandSchema` and a trusted `resolveManifest` returning a
`delegatedIntentSchema` record. Keep this local fixture off the HTTP route.

## Host

Use the [task delivery runtime](task-delivery.md) on one always-on Node host
with a durable volume, its existing scheduler and a pinned runtime manifest.
The host owns TLS, service authentication, verified principal resolution and
current consumer grants. Keep the control journal, credentials, receipts and
repository mapping outside the author workspace.

```js
import { actorCommandSchema, delegatedIntentSchema } from "@uchibeke/gallivant/actor-bridge";
import { createNodeActorHost } from "@uchibeke/gallivant/actor-bridge/http";

const host = await createNodeActorHost({
  origin, allowedOrigins, delivery, ctx, durable: true, schedule,
});
tlsServer.on("request", host.listener);
scheduler.onWake(host.coordinator.wake);
```

Use a dedicated listener for the registered HTTPS origin. The Fetch equivalent
is `host.handle(request)`. Only JSON POST to `/v1/actor-executor/commands` is
accepted, with a 32 KiB limit each way. The two imported schemas describe local
intake. The installed executor client and `host.commandSchema` own the wire.
Use `host.command(command, proof, signal)` for local service calls. Supply
the same Services host, journal, authorization, identity and immutable work
resolvers through `delivery.services`. Authenticate management independently
through `services.manage` for in-process `host.management`. Keep the budget
target on its protected deliver/query port. Call `host.dispose()` on shutdown.

Use synthetic mode only with disposable fixtures. Ordinary live construction
is disabled. A separately admitted qualification owner must supply the actual
isolated runtime, current approvals, pre-action enforcement and signed evidence.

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

## Qualification

1. Run `node scripts/actor-bridge-qualification.mjs --mode fixtures` from the
   source checkout. It runs a bounded offline suite with no paid route.
2. Complete PKG1 distribution and a clean, exact, read-only private install
   before consuming the contracts. This precedes I1 and R1 independently.
   Set `ACTOR_TEST_INSTALL` to that isolated install for
   `node --test test/actor-bridge-package.test.mjs`. Check the installed S4/W1
   case actually ran. Never copy the install or its credentials into a release.
3. On the protected coordinator, bind the exact admission task, artifact,
   independent signer keys and evidence directory through its recovery profile.
   Supply the trusted context's `actorInstallRoot`, environment digest and
   disposable qualification owner to `actorQualificationCommand`. The manifest
   purpose is `disposable-actor-bridge`. Pin the native and live cases, exact
   disposable repository, approved routes, identity and mandate digests,
   expiry, turns, effects and owner-approved estimated USD micro-unit budget.
   Require current isolation, model, plugin, review and applicable capture proofs.
4. Run `--mode native` before the separately approved `--mode live`. The owner
   reconciles the original operation through handoff, barrier and restart.
   Use `--mode evidence` to check signed fixture, case and aggregate records
   without dispatch. A refusal or missing row leaves that capability unverified.

## Stop and drain

Budget prepare, validate and start plus any explicitly approved additional
mutations in the same scope. Check delivery capabilities before admission.
At 192 ordinary receipts stop commissioning if remaining slots cannot cover the
plan. At 256 only retained operations and reserved cancellation can drain.
Keep original IDs and scopes. Never rotate or evict receipts to regain space.

For rollback, disable new admissions and revoke the deployment generation.
Retain the pinned host for observation, cancellation and settlement. A barrier
fences future work. Keep outstanding capacity and unknown costs held until
their respective owners prove cessation and final usage. Preserve the journal
and evidence on rollback. R1 host rollout, canary and longer trials each need
separate approval.
