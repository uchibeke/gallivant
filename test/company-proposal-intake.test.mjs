import { test } from "node:test";
import assert from "node:assert/strict";
import { actorHash, createActorExecutorBridge } from "@uchibeke/gallivant/actor-bridge";

test("live and management requests fail closed before owner lookup", async () => {
  assert.throws(() => createActorExecutorBridge({ mode: "live" }), { code: "ACTOR_LIVE_UNQUALIFIED" });
  const bridge = createActorExecutorBridge({ mode: "synthetic" });
  const ref = { operationId: "one", manifestRef: "grant", inputHash: actorHash("input") };
  for (const action of ["setup", "capabilities", "budget", "revoke", "control"])
    await assert.rejects(bridge.execute({ ...ref, action }), { code: "ACTOR_INPUT" });
  await assert.rejects(bridge.execute({ ...ref, action: "submit", approval: "owner said yes" }), { code: "ACTOR_INPUT" });
  await assert.rejects(bridge.execute({ ...ref, action: "graph" }), { code: "ACTOR_GRAPH_UNSUPPORTED" });
});
