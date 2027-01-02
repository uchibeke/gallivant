import { assertReviewPolicy, needsFirstParty } from "./review_policy.mjs";
import { join } from "node:path";
import { acquireProcessLock } from "./daemon.mjs";
import { ensureDir, readJson, writeJsonAtomic } from "./fs.mjs";
import { hash } from "./learning_data.mjs";
import { deliveryError } from "./task_delivery_contract.mjs";
import { installedPhaseCapacity, nativeMicros, phaseAllowance } from "./actor_budget.mjs";

const requirePhase = ok => {
  if (!ok) throw deliveryError("ACTOR_FENCED", "Current protected phase authority is unavailable");
};

// Keep stop writes independent of delivery's potentially long preparation lock.
// The host supplies a protected directory per authenticated account.
export function actorJournal(root) {
  const file = join(ensureDir(root), "actor-controls.json");
  const read = () => readJson(file, { allocations: {}, stops: {}, generations: {}, tasks: {}, reviews: {} });
  return { read, update(fn) {
    const lock = acquireProcessLock(file + ".lock", "actor controls");
    try {
      const data = read(), value = fn(data);
      writeJsonAtomic(file, data, 0o600, { durable: true });
      return value;
    } finally { lock.release(); }
  } };
}

const target = pin => hash([pin.scope, pin.home, pin.actor, pin.deployment]);
const stopped = (data, pin) => Boolean(data.stops[pin.binding] || data.generations[target(pin)] > pin.generation);

// authorize is the synchronous protected host checkpoint. A Promise, an old
// intake grant or an absent adapter cannot authorize the final spawn callback.
export function createActorPhaseControls({ journal, resolvePlan, authorize, admitReview, clock = Date }) {
  const pendingReviews = new Map();
  function check(task, phase, detail = {}) {
    const data = journal.read(), pin = data.tasks[task.actorBinding];
    requirePhase(pin && pin.taskId === task.id && !stopped(data, pin) && pin.expiresAt > clock.now());
    const paid = ["preparation", "author", "reviewer", "repair"].includes(phase);
    const micros = paid ? phaseAllowance(data, pin, phase, clock.now()) : null;
    if (detail.route) requirePhase(detail.route === (phase === "reviewer" ? "codex" : pin.harness));
    requirePhase(authorize(structuredClone({ pin, phase, detail, micros })) === true);
    const fresh = journal.read();
    requirePhase(!stopped(fresh, pin) && pin.expiresAt > clock.now());
    if (paid) requirePhase(phaseAllowance(fresh, pin, phase, clock.now()) === micros);
    return { micros, assurance: pin.assurance };
  }
  function bind({ binding, taskId, intent, operationId, inputHash, parent }) {
    const plan = structuredClone(resolvePlan(structuredClone({ binding, taskId, operationId, inputHash, parent })));
    // None of the native execution/review routes implements a hard USD ceiling.
    requirePhase(plan?.assurance === "estimate" && plan.ownerApproved === true);
    const pin = { binding, taskId, operationId, inputHash, occurrence: intent.occurrence,
      workInputHash: parent?.inputHash ?? inputHash, generation: intent.generation, deployment: intent.deployment, actor: intent.actor, home: intent.home,
      reviewer: intent.bindings.reviewer, reviewRevision: intent.bindings.templateRevision,
      scope: { productId: intent.product, tenantId: intent.tenant, environment: intent.environment },
      expiresAt: Math.min(intent.expiresAt, parent?.deadlineAt ?? intent.expiresAt),
      repo: intent.repo, repositoryId: intent.repositoryId, harness: intent.harness, tickets: plan.tickets, assurance: plan.assurance };
    journal.update(data => {
      requirePhase(!stopped(data, pin) && pin.expiresAt > clock.now());
      const old = data.tasks[binding];
      requirePhase(!Object.values(data.tasks).some(p => p.taskId === taskId && p.binding !== binding));
      requirePhase(!old || hash(old) === hash(pin));
      const phases = ["preparation", "author", "reviewer", "repair"];
      requirePhase(Object.keys(pin.tickets).length === phases.length && new Set(Object.values(pin.tickets)).size === phases.length);
      const owner = data.allocations[pin.tickets.author]?.pin.envelope.pool;
      requirePhase(owner && phases.every(phase => {
        const envelope = data.allocations[pin.tickets[phase]]?.pin.envelope;
        return envelope && hash(envelope.pool) === hash(owner);
      }));
      // Completed tickets still count toward the original cap. Each paid
      // checkpoint separately verifies spendability of its own ticket.
      const total = phases.reduce((sum, phase) => sum + (old
        ? installedPhaseCapacity(data, pin, phase) : phaseAllowance(data, pin, phase, clock.now())), 0);
      requirePhase(total <= nativeMicros(intent.allowance.budgetUsd, false));
      if (parent) {
        requirePhase(!parent.reviewHead && parent.allocations.length === 2);
        for (const phase of ["preparation", "author"]) {
          const e = data.allocations[pin.tickets[phase]].pin.envelope;
          const a = parent.allocations.find(item => item.phase === phase);
          requirePhase(a?.ticketId === e.id && a.capacity === e.capacity && a.currency === "USD" &&
            a.executorId === e.executorId && e.taskKey === parent.taskKey);
        }
      }
      data.tasks[binding] = pin;
    });
    check({ id: taskId, actorBinding: binding }, "admission");
  }
  function reviewEffect(pin, task, head, route) {
    const effectId = hash([pin.binding, head, pin.workInputHash, route, pin.reviewRevision]);
    return { effectId, taskId: task.id, reviewHead: head, route, reviewer: pin.reviewer,
      ticketId: pin.tickets.reviewer, inputHash: pin.workInputHash, generation: pin.generation };
  }
  // Read only the original authorization and native review. Never create a
  // review effect to fill in missing handoff evidence during observation.
  function reviewed(entry) {
    const data = journal.read(), task = entry.task, pin = data.tasks[task.actorBinding];
    const head = entry.completionEvidence?.delivery?.head, record = entry.firstPartyReview;
    if (!pin || pin.taskId !== task.id || !head || head !== entry.reviewHead ||
        !entry.reviewBinding || record?.status !== "completed" || record.binding !== entry.reviewBinding ||
        record.evidence?.binding !== record.binding || record.evidence.head !== head ||
        record.evidence.repository !== entry.repo || record.evidence.pr !== entry.pr ||
        record.result?.reviewedHead !== head || record.result.verdict !== "clear" ||
        !Array.isArray(record.result.findings) || record.result.findings.length ||
        !Array.isArray(record.result.unresolvedScope) || record.result.unresolvedScope.length ||
        !record.evidence.digest || record.result.inputDigest !== record.evidence.digest) return false;
    if (!needsFirstParty(assertReviewPolicy(entry.reviewPolicy))) return false;
    const effect = reviewEffect(pin, task, head, entry.reviewPolicy.route.fingerprint);
    return data.reviews[effect.effectId] === hash(effect);
  }
  async function review(task, head, route) {
    requirePhase(/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(head) && route);
    const pin = journal.read().tasks[task.actorBinding];
    const effect = reviewEffect(pin, task, head, route), { effectId } = effect;
    const verify = () => check(task, "reviewer", { route: "codex", effect });
    verify();
    const admit = async () => {
      const receipt = await admitReview(structuredClone(effect));
      requirePhase(receipt?.effectId === effectId && receipt.effectHash === hash(effect));
      verify();
      journal.update(data => { data.reviews[effectId] ??= hash(effect); });
    };
    const saved = journal.read().reviews[effectId];
    if (!saved) {
      if (!pendingReviews.has(effectId)) pendingReviews.set(effectId, admit().finally(() => pendingReviews.delete(effectId)));
      await pendingReviews.get(effectId);
    }
    requirePhase(journal.read().reviews[effectId] === hash(effect));
    verify();
    return effect;
  }
  function fence(binding, operationId, generation, scope) {
    return journal.update(data => {
      const pin = data.tasks[binding];
      requirePhase(pin && operationId);
      const key = target(pin);
      if (generation !== undefined) {
        requirePhase(Number.isSafeInteger(generation) && generation > pin.generation);
        data.generations[key] = Math.max(data.generations[key] ?? 0, generation);
      }
      data.stops[binding] ??= operationId;
      const affected = Object.values(data.tasks).filter(p => p.binding === binding ||
        generation !== undefined && target(p) === key && p.generation < data.generations[key]);
      if (scope) requirePhase(affected.every(p => p.scope.tenantId === scope.tenant && p.scope.productId === scope.product &&
        p.scope.environment === scope.environment && scope.repositories.includes(p.repositoryId)));
      return { operationId: data.stops[binding], generation: data.generations[key] ?? pin.generation, futureFenced: true, affected };
    });
  }
  function projection(binding, inputHash) {
    const data = journal.read(), pin = data.tasks[binding];
    requirePhase(pin?.inputHash === inputHash);
    const usageRefs = Object.values(pin.tickets).flatMap(id => {
      const usage = data.allocations[id]?.usage;
      return usage ? [usage.receiptId] : [];
    });
    let memoryAuthorized = false;
    try {
      memoryAuthorized = !stopped(data, pin) && pin.expiresAt > clock.now() &&
        authorize({ pin: structuredClone(pin), phase: "memory", detail: {}, micros: null }) === true;
    } catch { /* Observation remains available without memory authority. */ }
    return { usageRefs, memoryAuthorized };
  }
  // A closed ticket can still owe observation and cessation. This checkpoint
  // supplies no allowance and cannot be used by a launch guard.
  function maintenance(task, operationId) {
    const data = journal.read(), pin = data.tasks[task.actorBinding];
    requirePhase(pin && pin.taskId === task.id && task.repo === pin.repo && task.harness === pin.harness);
    requirePhase(authorize(structuredClone({ pin, phase: "maintenance", detail: { operationId }, micros: null })) === true);
    installedPhaseCapacity(data, pin, "preparation");
    if (stopped(data, pin) || pin.expiresAt <= clock.now()) return { fenced: true };
    try { phaseAllowance(data, pin, "preparation", clock.now()); }
    catch (error) {
      if (error.code !== "ACTOR_BUDGET") throw error;
      return { fenced: true };
    }
    return { fenced: false };
  }
  return Object.freeze({ bind, check, review, reviewed, fence, projection, maintenance, stopped(binding) {
    const data = journal.read(), pin = data.tasks[binding];
    return !pin || stopped(data, pin) || pin.expiresAt <= clock.now();
  } });
}

export function actorPhase(ctx, task, phase, detail) {
  if (!task?.actorBinding) {
    requirePhase(!task?.deliveryAllowance?.assurance);
    return;
  }
  requirePhase(ctx.actorControls?.check);
  return ctx.actorControls.check(task, phase, detail);
}
