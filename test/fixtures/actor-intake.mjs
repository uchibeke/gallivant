import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { createTaskService } from "../../lib/tasks.mjs";
import { createDeliveryStore } from "../../lib/task_delivery_store.mjs";
import { CORE_VERSION } from "../../lib/task_delivery_contract.mjs";
import { migrateRuntimeState, PLAN_RUNTIME_FORMAT } from "../../lib/runtime_state.mjs";
import { ready } from "../../lib/commands/ready.mjs";
import { start } from "../../lib/commands/start.mjs";
import { makeState } from "../../lib/state.mjs";
import { draftFor } from "./task-intake.mjs";
import { tempHome, CONFIG, harnessBin, fakeCredential, fakeIdentity, silentLog, fakeRunner, makeClock } from "../helpers.mjs";

const REQUEST = "Add CSV export for the widget table.\nDo not add dependencies.";

export function world(overrides = {}) {
  const home = tempHome(), checkout = join(home, "operator");
  mkdirSync(checkout);
  writeFileSync(join(checkout, "package.json"), JSON.stringify({ packageManager: "npm@10.0.0", scripts: { test: "node --test", lint: "node --check index.mjs", "test:live-paid": "must never run" } }));
  writeFileSync(join(checkout, "AGENTS.md"), "Keep export scoped to the table. Verify with `npm test` and `npm run lint`.\n");
  const runners = new Map(), snapshots = new Map(), sources = new Map();
  const ctx = {
    home, env: { PATH: process.env.PATH, HOME: home }, config: { ...CONFIG, home, worktrees: join(home, "worktrees"), harness: { codex: { bin: harnessBin(home) } }, deliverable: { ...CONFIG.deliverable, evaluator: "local" } },
    state: makeState(home), log: silentLog, credential: fakeCredential(), identity: fakeIdentity(),
    git: { toplevel: async () => checkout, create: async ({ prdId }) => { const p = join(home, "worktrees", "acme", "widget", prdId); mkdirSync(p, { recursive: true }); return p; } },
    gh: { repoInfo: async () => ({ nameWithOwner: "acme/widget", defaultBranch: "main" }), branchExists: async () => true, ensureLabels: async () => {} },
    runnerFor: id => { if (!runners.has(id)) runners.set(id, fakeRunner(makeClock())); return runners.get(id); },
    writePrd: (id, text) => snapshots.set(id, text), readPrd: id => snapshots.get(id),
    writeSource: (id, rel, text) => sources.set(`${id}:${rel}`, text), readSource: (id, rel) => sources.get(`${id}:${rel}`),
  };
  let calls = 0, daemonCalls = 0;
  const plans = [];
  const service = createTaskService(ctx, {
    prepare: async (_ctx, task, _store, failures) => { calls++; plans.push({ task: structuredClone(task), failures }); return JSON.stringify(draftFor(task)); },
    daemon: async () => { daemonCalls++; }, ...overrides,
  });
  return { home, checkout, ctx, service, runners, snapshots, sources, plans, calls: () => calls, daemonCalls: () => daemonCalls };
}

export async function actorFixture() {
  const { actorHash, roleDescriptors } = await import("@uchibeke/gallivant/actor-bridge");
  const w = world(), store = createDeliveryStore(join(w.home, "delivery"));
  const manifest = { coreVersion: CORE_VERSION, coreSha256: "a".repeat(64), operationVersion: 1, taskVersion: 1, executionVersion: 1, ...PLAN_RUNTIME_FORMAT };
  migrateRuntimeState({ home: w.home, manifest });
  const scope = { tenant: "company", product: "work", environment: "preview", account: "a", region: "US", caller: "owner",
    authority: "delegated-policy-intent", scopes: ["task-delivery:read", "task-delivery:write"], repositories: ["widget"] };
  const actor = key => ({ actor: key, principal: key, controller: key, session: key, context: key });
  const pin = actorHash("pin");
  const intent = { authority: scope.authority, tenant: scope.tenant, product: scope.product, environment: scope.environment, caller: scope.caller,
    version: 1, home: "registry", actor: "a", role: "SoftwareEngineer", assignment: "author", deployment: "preview", instance: "worker",
    passport: pin, policy: pin, context: pin, mandate: pin, generation: 1, expiresAt: Date.now() + 60000,
    occurrence: "event", incident: "issue", purpose: "fix", recipient: "team", repositoryId: "widget", repo: "acme/widget", base: "main",
    action: "pull_request", route: "harness", harness: "codex", allowance: { budgetUsd: 1, runtimeMs: 60000 },
    bindings: { author: actor("a"), reviewer: actor("b"), contributors: [], template: "GeneralReviewer", templateRevision: pin },
    sourceHash: pin, proposalHash: actorHash(REQUEST), text: REQUEST };
  const command = { action: "submit", manifestRef: "manifest", inputHash: actorHash(intent), operationId: "one" };
  let held = true, calls = 0, wakes = 0;
  const options = { mode: "synthetic", manifest, authorize: async () => scope, store, schedule: async () => { wakes++; },
    resolveManifest: async () => intent, currentGrant: async ({ phase, phaseHash }) => ({
      claimed: true, held: phase === "start" && held, phaseHash, inputHash: actorHash(intent), generation: 1,
      sourceHash: pin, bindings: intent.bindings, capabilities: roleDescriptors().map(r => r.operation),
    }),
    contextFor: async () => ({ ctx: w.ctx, repository: { dir: w.checkout, repo: intent.repo }, taskOptions: {
      decideReady: ready, dispatch: start, prepare: async (_ctx, task) => {
        calls++;
        const data = store.read(scope), [key] = Object.keys(data.actorClaims);
        assert.equal(data.actorClaims[key].taskId, task.id);
        assert.equal(data.operations[key].status, "intent");
        return JSON.stringify(draftFor(task));
      },
    } }),
  };
  const { funded } = await import("./actor-controls.mjs");
  const funding = await funded(join(w.home, "controls"), intent, scope, command.operationId);
  w.ctx.resourcePreflight = () => {};
  options.actorControls = funding.controls;
  return { options, intent, command, w, scope, funding, release: () => { held = false; }, counts: () => [calls, wakes] };
}
