import { cancelActorOwners } from "./task_delivery_cancel.mjs";
import { createSyntheticActorIntake as nativeBridge } from "./task_delivery.mjs";
import { actorHash, assertDelegatedIntent } from "./actor_intake.mjs";
import { registerActorWorkRoles } from "./actor_work.mjs";
import { assertReviewPolicy, needsFirstParty } from "./review_policy.mjs";
import { reviewBinding } from "./actor_roles.mjs";
import { deliveryError } from "./task_delivery_contract.mjs";

export { actorCommandSchema, delegatedIntentSchema, actorHash } from "./actor_intake.mjs";
export { roleDescriptors, reviewBinding } from "./actor_roles.mjs";
export { registerActorWorkRoles };
export { createActorBudgetTarget, nativeUsage } from "./actor_budget.mjs";
export { createActorPhaseControls, actorJournal } from "./actor_phase.mjs";

const capabilities = Object.freeze({
  durable: true, idempotentSubmission: true, status: true, reconcile: true, cancel: true, resume: true,
  cost: "bounded-usage", phases: Object.freeze(["preparation", "author"]),
});
const same = (a, b) => actorHash(a) === actorHash(b);
const refuse = () => { throw deliveryError("ACTOR_EXECUTOR", "Executor association unavailable"); };

// This owner is private to one authenticated Service invocation. ExternalExecutor
// owns the task key, operation journal, authority refresh and response validation.
function executionOwner(native, task, association, signal) {
  const { intent, identity } = association;
  const ref = {
    operationId: actorHash([task.taskKey, task.commandId]),
    manifestRef: actorHash(task.request.manifest), inputHash: actorHash(intent),
  };
  async function run(actual, action, extra = {}) {
    if (actual !== task) refuse();
    signal.throwIfAborted();
    const value = await native.execute({ ...ref, action, ...extra }, identity);
    const view = value.view ?? value;
    let state = "unknown";
    if (action === "cancel") state = "cancel-requested";
    else if (value.acceptance !== "unknown" && view.taskId) {
      if (value.cancelRequested) state = "cancel-requested";
      else if (value.result?.state === "fulfilled") state = "succeeded";
      else if (value.result?.state === "unknown" && view.status === "started") state = "unknown";
      else if (view.status === "started") state = "running";
      else if (view.status === "needs-input") state = "awaiting-approval";
      else if (["ready", "preparing", "validating"].includes(view.status)) state = "accepted";
    }
    return { taskRef: { executorId: task.profile.executorId, taskId: task.taskKey },
      commandId: task.commandId, inputHash: task.request.inputHash, state, resultRefs: [], usageRefs: (value.result?.usageRefs ?? []).map(id =>
        ({ productId: intent.product, namespace: "execution-usage", id })) };
  }
  return Object.freeze({
    capabilities,
    submit: actual => run(actual, "submit"),
    get: actual => run(actual, "get"),
    reconcile: actual => run(actual, "reconcile"),
    cancel: (actual, operationId) => run(actual, "cancel", { phaseId: actorHash(operationId) }),
    resume(actual, operationId, phase) {
      if (phase !== "preparation") refuse();
      return run(actual, "resume", { phaseId: actorHash(operationId), expectedRevision: association.expectedRevision });
    },
  });
}

// Validate the policy selected by native preflight, including repository
// overrides. Never derive a provider route from a template or display label.
function scopedContext(contextFor, intent) {
  return async (scope, repoId) => {
    const bound = await contextFor(scope, repoId);
    const service = bound.ctx.reviewService;
    const reviewService = { ...service, async preflight(repo) {
      if (repo !== intent.repo || !service?.preflight) refuse();
      const policy = assertReviewPolicy(await service.preflight(repo));
      if (!needsFirstParty(policy) || policy.specialist !== reviewBinding(intent.bindings).specialist) refuse();
      return policy;
    } };
    return { ...bound, ctx: { ...bound.ctx, reviewService } };
  };
}

async function installedBridge(options) {
  const { services, ...delivery } = options;
  const { runtime, work, host, identity, bindings, resolveTask, manage } = services;
  if (!bindings?.journal || !bindings.aport || typeof bindings.authorize !== "function" ||
      typeof resolveTask !== "function" || typeof manage !== "function" ||
      typeof identity?.authenticateHost !== "function" || typeof identity.resolveContext !== "function") refuse();
  const roles = await registerActorWorkRoles(options.services);
  const commandSchema = runtime.actorExecutorCommandSchema;
  const profile = runtime.actorExecutionProfileSchema.parse(options.services.profile);
  if (profile.kind !== "external-executor" || profile.assurance !== "bounded-usage" || !same(profile.capabilities, capabilities) ||
      !same(profile.operations, [work.WORK_TASK_OPERATIONS.requestChange.id]) || profile.limits.currency !== "USD") refuse();
  const executor = {
    async execute(input, context, control) {
      let owner, admittedHash;
      const external = new runtime.ActorExternalExecutor({
        journal: bindings.journal, aport: bindings.aport,
        profile: ref => same(ref, profile.ref) ? profile : undefined,
        owner: (id, route) => id === profile.executorId && route === profile.routeId ? owner : undefined,
        async authorize(task, command, verified, check) {
          const permission = await bindings.authorize(task, command, verified, check);
          if (!permission || !same(task.profile, profile)) return;
          const association = await resolveTask(structuredClone(task), command, verified);
          if (!association || association.taskHash !== actorHash(task)) return;
          const intent = structuredClone(association.intent);
          assertDelegatedIntent(intent);
          const pin = actorHash([intent, association.expectedRevision ?? null, association.baseCommit]);
          if (admittedHash && admittedHash !== pin) return;
          admittedHash = pin;
          const request = task.request;
          const scope = { productId: intent.product, tenantId: intent.tenant, environment: intent.environment };
          if (!verified.resourceRef || !same(scope, verified.scope) || verified.actorRef !== intent.caller || !same(verified.resourceRef, request.manifest) ||
              request.deploymentId !== intent.deployment || request.generation !== intent.generation ||
              request.deadlineAt > intent.expiresAt || !same(request.operationSchema, work.WORK_SCHEMA_IDS.repositoryAuthorCommand)) return;
          let author;
          if (["submit", "resume"].includes(command.action)) {
            if (permission.authority?.actor?.actorId !== intent.actor || permission.authority.actor.registryId !== intent.home ||
                permission.authority.instanceId !== intent.instance || request.deadlineAt <= Date.now() ||
                command.action === "resume" && (command.phase !== "preparation" || !Number.isSafeInteger(association.expectedRevision) || association.expectedRevision < 1)) return;
            author = await roles.author(request.manifest, association.identity);
            if (author.completionTarget !== (intent.completionTarget ?? "delivery_ready") || author.instance !== intent.instance || author.command.input.base !== association.baseCommit ||
                author.limits.money.currency !== "USD" || intent.allowance.budgetUsd * 1e6 > author.limits.money.micros ||
                intent.allowance.runtimeMs > author.limits.durationMs || author.inputHash !== request.inputHash || !same(author.bindings, intent.bindings) || !same(author.scope, scope) ||
                author.command.contextHash !== intent.context || author.command.roleRef.assignmentId !== intent.assignment ||
                author.command.roleRef.actorRef.registryId !== intent.home || author.command.deploymentRef.deploymentId !== intent.deployment ||
                author.command.generation !== intent.generation || author.command.input.repository.id !== intent.repositoryId ||
                author.command.input.requirements.sha256 !== intent.proposalHash ||
                !capabilities.phases.every(phase => request.allocations.some(a => a.phase === phase)) ||
                request.reviewHead || request.allocations.length !== 2 || request.allocations.some(a => a.currency !== "USD")) return;
          }
          const native = nativeBridge({ ...delivery, parent: { ...request, taskKey: task.taskKey }, contextFor: scopedContext(options.contextFor, intent), resolveManifest: async () => intent,
            currentGrant: async args => {
              check.checkpoint();
              if (!author || !same(author, await roles.author(request.manifest, association.identity))) refuse();
              const grant = await options.currentGrant(args);
              check.checkpoint();
              if (request.deadlineAt <= Date.now()) refuse();
              return grant;
            } });
          owner = executionOwner(native, task, { ...association, intent }, check.signal);
          return permission;
        },
      });
      return external.execute(input, context, control);
    },
  };
  const service = new runtime.ActorExecutorService(host, executor);
  const handle = runtime.createActorExecutorHttpHandler(service, identity);
  return Object.freeze({
    roles, commandSchema, handle,
    command: (input, proof, signal) => service.command(commandSchema.parse(input), proof, signal),
    dispose: () => service.dispose(),
    async management(input, proof) {
      if (input?.action === "revoke") {
        if (!options.actorControls || Object.keys(input).sort().join() !== "action,binding,generation,operationId" ||
            !/^[a-f0-9]{64}$/.test(input.binding) || !/^[a-f0-9]{64}$/.test(input.operationId)) refuse();
        const command = structuredClone(input);
        const scope = await manage(proof, "revoke", structuredClone(command));
        if (!scope?.repositories || !Number.isSafeInteger(command.generation)) refuse();
        const { affected, ...barrier } = options.actorControls.fence(command.binding, command.operationId, command.generation, scope);
        const cessation = [];
        for (const pin of affected) {
          try {
            const { ctx } = await options.contextFor(scope, pin.repositoryId);
            cessation.push({ taskId: pin.taskId, owners: await cancelActorOwners(ctx, pin) });
          } catch { cessation.push({ taskId: pin.taskId, status: "pending" }); }
        }
        return { barrier, cessation };
      }
      if (!input || Object.keys(input).length !== 1 || !Object.hasOwn(input, "action") ||
          input.action !== "capabilities" || await manage(proof, "capabilities") !== true) refuse();
      return { ...capabilities, graph: false, live: false, revocation: Boolean(options.actorControls), budget: Boolean(options.budgetTarget), setup: false };
    },
  });
}

export function createActorExecutorBridge(options) {
  if (options?.mode !== "synthetic") throw deliveryError("ACTOR_LIVE_UNQUALIFIED", "Live Actor execution is unavailable");
  return options.services === undefined ? nativeBridge(options) : installedBridge(options);
}
