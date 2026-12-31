import { actorHash } from "./actor_intake.mjs";
import { reviewBinding, roleDescriptors } from "./actor_roles.mjs";
import { reviewBinding as nativeBinding, assertReviewPolicy, needsFirstParty } from "./review_policy.mjs";
import { deliveryError } from "./task_delivery_contract.mjs";

const same = (a, b) => actorHash(a) === actorHash(b);
const requireMatch = condition => {
  if (!condition) throw deliveryError("ACTOR_ASSOCIATION", "Current work association does not match the authorized task");
};

// Trusted package injection keeps the private dependency off the standalone CLI path.
export async function registerActorWorkRoles({ work, RoleCatalog, resolveWork, readReview }) {
  requireMatch(typeof resolveWork === "function" && typeof readReview === "function");
  const ids = work.WORK_SCHEMA_IDS;
  const definitions = [ids.planning, ids.repositoryAuthor, ids.repositoryReview];
  const descriptors = roleDescriptors();
  const adapters = definitions.map(({ protocol }, i) => {
    requireMatch(protocol === descriptors[i].operation);
    return work.createWorkRoleAdapter(protocol);
  });
  const catalog = new RoleCatalog({ id: "repository-work", revision: "1" }, work.actorWorkSchemas, adapters);
  const templates = new Map();
  for (const name of ["CompanyPlanner", "SoftwareEngineer", "GeneralReviewer", "StaffEngineer", "SecurityAuditor"]) {
    const template = work.WORK_TEMPLATES[name];
    const descriptor = catalog.requireDescriptor(template.descriptorRef);
    templates.set(name, await work.validateWorkRoleTemplate(template, descriptor));
  }
  const schema = ref => work.actorWorkSchemas.find(s => same(s.reference, ref)).schema;
  function project(index, resolved) {
    const definition = definitions[index], adapter = adapters[index];
    requireMatch(same(resolved.descriptor, adapter.descriptor) &&
      same(resolved.contextInput.schema, definition.contextSchemaRef));
    const approved = { schema: definition.projectionSchemaRef, data: adapter.project(resolved.configuration.data) };
    const projection = adapter.selectContext(definition.contextSelectorRef, approved, resolved.contextInput);
    return schema(definition.contextSchemaRef).parse(projection.task.data);
  }
  async function planning(reference, identity) {
    const resolved = structuredClone(await resolveWork("planning", reference, identity));
    const template = templates.get("CompanyPlanner");
    const { templateRef, requestedPins, ...pins } = resolved.configuration.data;
    requireMatch(same(pins, template.configuration.data) && same(resolved.configuration.schema, template.configuration.schema) &&
      same(templateRef, { id: template.id, revision: template.revision, sha256: template.contentHash }) &&
      same(requestedPins, { behaviorRef: template.behaviorRef, skillRefs: template.skillRefs }));
    requireMatch(resolved.availableMethods.includes("prepareContext") && resolved.availableMethods.includes("proposeActivity"));
    const context = project(0, resolved);
    return schema(ids.planningSelection).parse(work.rankPlanningActivities(context));
  }
  async function admit(kind, reference, identity) {
    const { request, resolved, bindings } = structuredClone(await resolveWork(kind, reference, identity));
    const review = kind === "review";
    const method = await work.verifyWorkTaskAdmission(request, resolved, Date.now());
    requireMatch(method === (review ? "requestReview" : "requestChange"));
    const input = project(review ? 2 : 1, resolved);
    const rubric = reviewBinding(bindings);
    const template = templates.get(bindings.template);
    requireMatch(template.contentHash === bindings.templateRevision);
    const selected = review ? template : templates.get("SoftwareEngineer");
    const { templateRef, requestedPins, ...configuration } = resolved.configuration.data;
    requireMatch(same(templateRef, { id: selected.id, revision: selected.revision, sha256: selected.contentHash }) &&
      same(configuration, selected.configuration.data) && same(requestedPins, { skillRefs: selected.skillRefs }));
    const scope = resolved.deployment.consumerScope;
    requireMatch(input.repository.productId === scope.productId);
    if (!review) {
      requireMatch(resolved.deployment.actorRef.actorId === bindings.author.actor && ["delivery_ready", "integrated"].includes(input.completionTarget));
      return { completionTarget: input.completionTarget, command: request.input.payload.data, limits: request.input.limits, instance: resolved.deployment.instanceRef.instanceId,
        inputHash: resolved.inputHash, bindings, scope };
    }
    const proof = resolved.review;
    const participant = (person, pin) => person.actorRef.actorId === pin.actor &&
      person.principalRef.id === pin.principal && person.contextHash === pin.context;
    const writers = [bindings.author, ...bindings.contributors];
    requireMatch(proof.contributors.length === writers.length &&
      writers.every((pin, i) => participant(proof.contributors[i], pin)) &&
      participant(proof.reviewer.association, bindings.reviewer) &&
      same(proof.verdictOwnerRef, proof.reviewer.association.principalRef));
    const controllers = [...proof.contextControllers, ...proof.verdictControllers, proof.verdictOwnerRef];
    requireMatch(!writers.some(pin => controllers.some(ref => [pin.controller, pin.principal].includes(ref.id))));
    const compiled = work.compileReviewRubric(input.rubric);
    requireMatch(compiled.general === "correctness" && (compiled.specialist ?? null) === rubric.specialist);
    const native = structuredClone(await readReview(input.taskRef, identity));
    requireMatch(native.reviewerSession === bindings.reviewer.session &&
      same(native.writerSessions, writers.map(writer => writer.session)) &&
      same(native.verdictOwner, proof.verdictOwnerRef));
    return { input, native, scope, rubric };
  }
  // Only the product owner can resolve the saved first-party record. Never accept
  // a verdict, prompt or reviewer identity from the requesting author.
  async function review(reference, identity) {
    const { input, native, scope, rubric } = await admit("review", reference, identity);
    const { entry, pr, receipt, commandId, taskRef } = native;
    const record = entry.firstPartyReview;
    requireMatch(same(taskRef, input.taskRef) && same(native.repository, input.repository) &&
      pr.headRefOid === input.head && pr.baseRefOid === input.base &&
      needsFirstParty(assertReviewPolicy(entry.reviewPolicy)) && entry.reviewPolicy.specialist === rubric.specialist &&
      native.templateRevision === rubric.templateRevision && native.inputHash === input.inputHash);
    const result = { taskRef, commandId, inputHash: input.inputHash, head: input.head, items: [], nextCursor: null };
    let verdict = { kind: "unknown" };
    if (record?.status === "completed") {
      requireMatch(record.binding === nativeBinding(pr, entry.reviewPolicy) && record.evidence.binding === record.binding &&
        record.evidence.head === input.head && record.evidence.base === input.base &&
        record.evidence.repository === entry.repo && record.evidence.pr === entry.pr &&
        Array.isArray(record.result.unresolvedScope) && !record.result.unresolvedScope.length &&
        Array.isArray(record.result.findings) && (record.result.findings.length === 0) === (record.result.verdict === "clear") &&
        record.result.reviewedHead === input.head && record.result.inputDigest === input.aggregate.sha256 &&
        record.evidence.digest === record.result.inputDigest && same(receipt.producerScope, scope) &&
        receipt.sha256 === actorHash(record) && ["findings", "clear"].includes(record.result.verdict));
      verdict = { kind: record.result.verdict === "clear" ? "clear" : "changes-required", evidence: receipt };
    }
    return schema(ids.reviewFindings).parse({ ...result, verdict });
  }
  return Object.freeze({ catalog, planning, review, author: (ref, identity) => admit("author", ref, identity) });
}
