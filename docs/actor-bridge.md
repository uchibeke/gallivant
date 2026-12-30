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
  ...delivery, mode: "synthetic",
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
  management authorization. Setup, budget and revocation are unsupported.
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
retain both journals for observation.
