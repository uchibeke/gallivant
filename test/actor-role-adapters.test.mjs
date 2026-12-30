import { test } from "node:test";
import assert from "node:assert/strict";
import { roleDescriptors, reviewBinding } from "@uchibeke/gallivant/actor-bridge";

test("synthetic role projections negotiate and omit private context", () => {
  const [planner, author, reviewer] = roleDescriptors();
  const context = { incident: "bug", purpose: "fix", memory: "private" };
  assert.throws(() => planner.project(context, []));
  assert.deepEqual(planner.project(context, [planner.operation]), { incident: "bug", purpose: "fix" });
  assert.equal(planner.returns({ proposal: "a".repeat(8001) }), false);
  assert.equal(author.accepts({ ...context, command: "run" }), false);
  assert.equal(reviewer.returns({ clearance: true }), false);
});

test("review conflicts follow contributors and controllers across role names", () => {
  const actor = key => ({ actor: key, principal: key, controller: key, session: key, context: key });
  const roles = { author: actor("a"), reviewer: actor("b"), contributors: [actor("c")], templateRevision: "a".repeat(64), template: "StaffEngineer" };
  assert.equal(reviewBinding(roles).specialist, "regression");
  for (const key of Object.keys(roles.author)) {
    assert.throws(() => reviewBinding({ ...roles, reviewer: { ...roles.reviewer, [key]: "c" } }));
  }
  assert.throws(() => reviewBinding({ ...roles, clearance: true }));
  assert.equal(reviewBinding({ ...roles, author: actor("d"), reviewer: actor("a"), template: "SecurityAuditor" }).specialist, "security");
});
