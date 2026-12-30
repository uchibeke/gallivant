import Ajv from "ajv";

export const closed = properties => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
export const id = { type: "string", pattern: "^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$" };
export const digest = { type: "string", pattern: "^[a-f0-9]{64}$" };
const principal = closed({ actor: id, principal: id, controller: id, session: id, context: id });
export const bindingsSchema = closed({
  author: principal, reviewer: principal,
  contributors: { type: "array", maxItems: 64, items: principal },
  template: { enum: ["GeneralReviewer", "StaffEngineer", "SecurityAuditor"] },
  templateRevision: digest,
});
const validate = new Ajv().compile(bindingsSchema);
export function reviewBinding(bindings) {
  if (!validate(bindings)) throw new Error("Invalid role associations");
  const { author, contributors, reviewer, template, templateRevision } = bindings;
  for (const writer of [author, ...contributors]) {
    if ([writer.principal, writer.controller].some(value => [reviewer.principal, reviewer.controller].includes(value)) ||
        ["actor", "session", "context"].some(key => reviewer[key] === writer[key]))
      throw new Error("Independent review required");
  }
  return Object.freeze({ correctness: true, specialist: { GeneralReviewer: null, StaffEngineer: "regression", SecurityAuditor: "security" }[template], templateRevision });
}

// Product projections only. The installed work package owns the wire schemas.
export function roleDescriptors() {
  const proposal = { type: "string", minLength: 1, maxLength: 8000 };
  const head = { type: "string", pattern: "^[a-f0-9]{40}([a-f0-9]{24})?$" };
  const work = { taskId: id, revision: { type: "integer", minimum: 1 }, briefHash: digest };
  return [
    ["work.planning.v1", "Planner", { incident: id, purpose: id }, { proposal }],
    ["work.repository-author.v1", "SoftwareEngineer", work, { head }],
    ["work.repository-review.v1", "Reviewer", { ...work, head }, { evidenceId: id, head }],
  ].map(([operation, role, input, output]) => {
    const ajv = new Ajv(), accepts = ajv.compile(closed(input)), returns = ajv.compile(closed(output));
    return Object.freeze({ operation, role, project(context, capabilities) {
      const value = Object.fromEntries(Object.keys(input).map(key => [key, context[key]]));
      if (!capabilities.includes(operation) || !accepts(value)) throw new Error("Unsupported role or context");
      return value;
    }, accepts, returns });
  });
}
