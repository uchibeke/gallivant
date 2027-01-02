import { controlPending } from "./control_contract.mjs";
import { executionOwed } from "./recovery_schedule.mjs";
import { entryId } from "./state.mjs";
import { assertAuthorCapacity, authorCapacityWait, dispatchCapacity } from "./dispatch_capacity.mjs";
import { cancelActorOwners } from "./task_delivery_cancel.mjs";
import { assertBranchName } from "./repository.mjs";
import { reviewSettings } from "./review_policy.mjs";
import Ajv from "ajv";
import { createHash } from "node:crypto";
import { canonical } from "./learning_data.mjs";
import { scopeKey } from "./task_delivery_store.mjs";
import { deliveryError, REPOSITORY_ID_SCHEMA, TASK_OPERATIONS } from "./task_delivery_contract.mjs";
import { bindingsSchema, closed, digest, id, reviewBinding, roleDescriptors } from "./actor_roles.mjs";

export const actorHash = value => createHash("sha256").update(canonical(value)).digest("hex");
const integer = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const authority = "delegated-policy-intent";
const prepare = TASK_OPERATIONS.find(op => op.name === "prepare").inputSchema.properties;
export const delegatedIntentSchema = closed({
  authority: { const: authority }, version: { const: 1 },
  tenant: id, product: id, environment: id, caller: id, home: id, actor: id, role: { const: "SoftwareEngineer" },
  deployment: id, instance: id, assignment: id, passport: digest, policy: digest, context: digest,
  mandate: digest, generation: integer, expiresAt: integer, occurrence: id, incident: id, recipient: id, purpose: id,
  repositoryId: REPOSITORY_ID_SCHEMA, repo: REPOSITORY_ID_SCHEMA, base: { type: "string", minLength: 1, maxLength: 255 }, action: { const: "pull_request" },
  route: { const: "harness" }, harness: id, allowance: prepare.allowance, bindings: bindingsSchema,
  sourceHash: digest, proposalHash: digest, text: { type: "string", minLength: 1, maxLength: 8000 },
});
delegatedIntentSchema.properties.completionTarget = { enum: ["delivery_ready", "integrated"] };
// Local product commands are deliberately separate from the Services transport.
const ref = { operationId: id, manifestRef: id, inputHash: digest };
export const actorCommandSchema = { oneOf: [
  closed({ ...ref, action: { enum: ["submit", "get", "reconcile", "graph"] } }),
  closed({ ...ref, action: { const: "cancel" }, phaseId: id }),
  ...["answer", "resume"].map(action => closed({ ...ref, action: { const: action }, phaseId: id, expectedRevision: integer,
    ...(action === "answer" ? { answers: TASK_OPERATIONS.find(op => op.name === "answer").inputSchema.properties.answers } : {}) })),
] };
const ajv = new Ajv({ ownProperties: true });
const commandValid = ajv.compile(actorCommandSchema), intentValid = ajv.compile(delegatedIntentSchema);
const grantValid = ajv.compile(closed({
  held: { type: "boolean" }, claimed: { type: "boolean" }, inputHash: digest, phaseHash: digest,
  sourceHash: digest, generation: integer, bindings: bindingsSchema,
  capabilities: { type: "array", items: id, maxItems: 32, uniqueItems: true },
}));
const refuse = code => { throw deliveryError(code, code); };

export function assertDelegatedIntent(intent) {
  if (!intentValid(intent) || actorHash(intent.text) !== intent.proposalHash ||
      intent.actor !== intent.bindings.author.actor) refuse("ACTOR_MANIFEST");
  try { assertBranchName(intent.base); } catch { refuse("ACTOR_MANIFEST"); }
  return reviewBinding(intent.bindings);
}

const admissions = new WeakMap();
export function admittedBinding(admission, owner, taskId) {
  const pin = admissions.get(admission);
  return Boolean(pin && pin.owner === owner && pin.taskId === taskId);
}

export function actorIntake({ mode, authorize, resolveManifest, currentGrant, store, actorControls, contextFor, parent }, delivery) {
  if (mode !== "synthetic") refuse("ACTOR_LIVE_UNQUALIFIED");
  async function execute(request, identity) {
    const command = structuredClone(request);
    if (!commandValid(command)) refuse("ACTOR_INPUT");
    const { action, operationId, manifestRef, inputHash } = command;
    if (action === "graph") refuse("ACTOR_GRAPH_UNSUPPORTED");
    const observe = ["get", "reconcile"].includes(action);
    const requiredScope = action === "get" ? "task-delivery:read" : "task-delivery:write";
    const scope = await authorize({ identity, operation: action, requiredScope });
    const namespace = scopeKey(scope);
    if (scope.authority !== authority || !scope.scopes?.includes(requiredScope)) refuse("ACTOR_SCOPE");
    const intent = structuredClone(await resolveManifest({ scope, manifestRef, inputHash, operationId }));
    const review = assertDelegatedIntent(intent);
    if (actorHash(intent) !== inputHash || !scope.repositories.includes(intent.repositoryId) ||
        ["tenant", "product", "environment", "caller"].some(key => intent[key] !== scope[key])) refuse("ACTOR_MANIFEST");
    const binding = actorHash([namespace, intent.product, intent.caller, operationId]);
    const commandHash = actorHash([binding, manifestRef, inputHash]);
    const phase = action === "submit" ? "prepare" : action;
    const phaseKey = name => actorHash([binding, command.phaseId ?? null, name]);
    const initial = actorHash([binding, null, "prepare"]);
    let saved = await store.read(scope);
    const claim = saved.actorClaims?.[initial];
    if (claim && claim.commandHash !== commandHash) refuse("ACTOR_CONFLICT");
    const native = delivery({ binding, actorControls, base: intent.base, assertScope(actual) {
      if (scopeKey(actual) !== namespace || actual.caller !== intent.caller || actual.product !== intent.product) refuse("ACTOR_SCOPE");
    }, async check({ ctx, runtimeOwner, config, data, repository, taskOptions, task, taskId, previous, scope: actual, name, input }) {
      if (repository.repo !== intent.repo || !taskOptions?.prepare || !taskOptions?.dispatch || !taskOptions?.decideReady)
        refuse("ACTOR_CONTEXT");
      const claims = data.actorClaims ??= {};
      const original = claims[initial];
      if (original && (original.commandHash !== commandHash || original.taskId !== taskId)) refuse("ACTOR_CONFLICT");
      if (!original && (name !== "prepare" || previous)) refuse("ACTOR_UNKNOWN");
      const target = [intent.product, intent.repo, intent.recipient, intent.purpose];
      const incident = actorHash([...target, intent.incident]), source = actorHash([...target, intent.occurrence]);
      if (!original && Object.values(claims).some(c => c.incident === incident || c.source === source)) refuse("ACTOR_DUPLICATE");
      const key = input.operationId;
      if (previous) {
        if (claims[key]?.commandHash !== commandHash || previous.status !== "acknowledged") refuse("ACTOR_UNKNOWN");
        return;
      }
      if (original?.cancelRequested || original && actorControls?.stopped(binding)) refuse("ACTOR_CANCELLED");
      if (reviewSettings(config, intent.repo).specialist !== review.specialist) refuse("ACTOR_REVIEW_UNSUPPORTED");
      if (task && (task.implementation || task.approval)) refuse("ACTOR_ALREADY_AUTHORIZED");
      const brief = task?.review?.digest ?? null;
      if (name === "start" && (!brief || task.status !== "ready" || !task.readiness?.allow ||
          task.questions.length || task.original !== intent.text || task.repo !== intent.repo || task.base !== intent.base ||
          task.harness !== intent.harness || task.route !== intent.route || task.review.digest !== expectedDigest ||
          claims[phaseKey("validate")]?.brief !== brief))
        refuse("ACTOR_BRIEF_CHANGED");
      const phaseHash = actorHash([inputHash, name, input, brief]);
      const grant = await currentGrant({ scope: actual, manifestRef, operationId, phase: name, phaseHash,
        input: structuredClone(input), task: structuredClone(task), review });
      if (!grantValid(grant) || actorHash(grant.bindings) !== actorHash(intent.bindings)) refuse("ACTOR_ASSOCIATION");
      if (grant.held) refuse("ACTOR_HELD");
      if (intent.expiresAt <= Date.now() || grant.claimed !== true || grant.inputHash !== inputHash ||
          grant.sourceHash !== intent.sourceHash || grant.phaseHash !== phaseHash || grant.generation !== intent.generation)
        refuse("ACTOR_STALE_GRANT");
      if (!roleDescriptors().every(role => grant.capabilities?.includes(role.operation))) refuse("ACTOR_UNSUPPORTED");
      if (!actorControls) refuse("ACTOR_FENCED");
      if (name === "prepare" || name === "start") {
        // Leave delivery intent unspent while the coordinator owes priority work.
        if (ctx.state.entries().some(([, entry]) => controlPending(entry.control) ||
            executionOwed(entry) && entry.execution?.collected)) throw authorCapacityWait();
        const slotId = name === "prepare" ? "intake/" + taskId : entryId(intent.repo, taskId);
        assertAuthorCapacity(ctx.state.load(), slotId, { repo: intent.repo, preparing: true, limits: dispatchCapacity(config) });
        if (!ctx.resourcePreflight) refuse("ACTOR_CONTEXT");
        ctx.resourcePreflight(repository.dir);
      }
      actorControls.bind({ binding, taskId, intent, operationId, inputHash, parent });
      admissions.set(this, { owner: runtimeOwner, taskId });
      claims[key] = { commandHash, taskId, phaseHash, brief, expectedRevision: input.expectedRevision,
        ...(name === "prepare" ? { incident, source, manifestRef, inputHash, binding } : {}) };
    } });
    if (action === "cancel") {
      if (!claim || !actorControls) refuse("ACTOR_UNKNOWN");
      const { affected, ...barrier } = actorControls.fence(binding, command.phaseId);
      let cessation = { preparation: "pending", author: "pending", reviewer: "pending" };
      try {
        const { ctx } = await contextFor(scope, intent.repositoryId);
        cessation = await cancelActorOwners(ctx, affected[0]);
      } catch { /* The barrier still stands when an owner cannot be reached. */ }
      return { cancelRequested: true, barrier, cessation };
    }
    if (claim && (action === "reconcile" || action === "resume" && !saved.operations[phaseKey("resume")])) {
      if (claim.binding !== binding || claim.inputHash !== inputHash) refuse("ACTOR_CONFLICT");
      let maintained;
      try {
        maintained = await native.maintain(scope, intent.repositoryId, claim.taskId, command.expectedRevision, initial, intent.allowance);
        saved = await store.read(scope);
      } catch (error) {
        if (action === "reconcile" && ["TASK_NOT_FOUND", "ACTOR_UNKNOWN"].includes(error.code))
          return { observedAt: new Date().toISOString(), acceptance: "unknown" };
        throw error;
      }
      if (maintained && action === "resume") return native.dispatch("inspect", { taskId: claim.taskId }, identity);
    }
    if (observe) {
      const receipt = saved.operations[initial];
      const observedAt = new Date().toISOString();
      if (!claim || receipt?.status !== "acknowledged" || receipt.taskId !== claim.taskId || receipt.rejection)
        return { observedAt, acceptance: "unknown" };
      try {
        const view = await native.dispatch("inspect", { taskId: claim.taskId }, identity);
        const unresolved = Object.entries(saved.actorClaims).some(([key, pin]) => pin.taskId === claim.taskId &&
          saved.operations[key]?.status !== "acknowledged");
        const cancelRequested = Boolean(claim.cancelRequested || !actorControls || actorControls.stopped(binding));
        const start = Object.entries(saved.operations).find(([, op]) => op.taskId === claim.taskId && op.name === "start");
        const revision = start && saved.actorClaims[start[0]]?.expectedRevision;
        const result = projectActorResult(view, { ...actorControls?.projection(binding, inputHash), taskId: claim.taskId, inputHash, revision,
          target: intent.completionTarget ?? "delivery_ready", observedAt, uncertain: unresolved || cancelRequested });
        return { observedAt, cancelRequested, acceptance: unresolved ? "unknown" : "accepted",
          view: { taskId: view.taskId, revision: view.revision, status: view.status }, result };
      } catch (error) {
        if (!["ACTOR_UNKNOWN", "TASK_NOT_FOUND", "DELIVERY_NOT_FOUND"].includes(error.code)) throw error;
        return { observedAt, acceptance: "unknown" };
      }
    }
    if (phase !== "prepare" && !claim) refuse("ACTOR_UNKNOWN");
    let expectedDigest;
    const input = phase === "prepare" ? {
      repositoryId: intent.repositoryId, text: intent.text, allowance: intent.allowance, harness: intent.harness,
      delivery: { action: intent.action, completion: intent.completionTarget ?? "delivery_ready" }, route: intent.route, expectedRevision: 0,
    } : { taskId: claim.taskId, expectedRevision: command.expectedRevision, ...(command.answers && { answers: command.answers }) };
    let view = await native.dispatch(phase, { ...input, operationId: phaseKey(phase) }, identity);
    for (const name of ["validate", "start"]) {
      if (view.status !== "ready") break;
      expectedDigest = view.review.digest;
      const key = phaseKey(name);
      const pin = (await store.read(scope)).actorClaims?.[key];
      view = await native.dispatch(name, { taskId: view.taskId, expectedRevision: pin?.expectedRevision ?? view.revision,
        operationId: key, ...(name === "start" && { run: true }) }, identity);
    }
    return view;
  }
  return Object.freeze({ execute });
}

// Only pass selected native completion facts across the work boundary.
export function projectActorResult(view, { taskId, inputHash, revision, target, observedAt, uncertain,
  usageRefs = [], memoryAuthorized = false }) {
  const pinned = view.taskId === taskId && view.approval?.revision === revision &&
    Number.isSafeInteger(revision) && view.completion?.target === target &&
    ["delivery_ready", "integrated"].includes(target);
  const status = pinned && !uncertain ? view.completion.status : "unverified";
  const state = status === "fulfilled" ? "fulfilled" :
    ["pending", "awaiting_integration"].includes(status) ? "pending" : "unknown";
  const result = { taskId, inputHash, revision, target, observedAt, state,
    effectUncertain: Boolean(uncertain || !pinned), usageRefs: usageRefs.filter(ref => typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref)) };
  if (memoryAuthorized && state === "fulfilled") result.memory = { taskId, target, state, observedAt };
  return result;
}
