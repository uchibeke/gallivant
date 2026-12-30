import { hash } from "./learning_data.mjs";
import { deliveryError } from "./task_delivery_contract.mjs";

const requireBudget = ok => {
  if (!ok) throw deliveryError("ACTOR_BUDGET", "Missing or conflicting allocation authority");
};
const positive = n => Number.isSafeInteger(n) && n > 0;
const maxMicros = 1_000_000_000_000_000;
const phases = ["preparation", "author", "reviewer", "repair"];

export function nativeMicros(usd, cost = true) {
  requireBudget(Number.isFinite(usd) && usd >= 0);
  const value = (cost ? Math.ceil : Math.floor)(usd * 1e6);
  requireBudget(Number.isSafeInteger(value) && value <= maxMicros);
  return value;
}

// The registered owner resolves the complete approved envelope independently
// of the wire command. No product-local period, price or portfolio arithmetic.
export function createActorBudgetTarget({ journal, resolveAllocation, observeUsage, clock = Date }) {
  function validate(input, signal) {
    signal?.throwIfAborted();
    const { schemaVersion, commandId, kind, envelope } = structuredClone(input);
    requireBudget(schemaVersion === 1 && ["install", "close"].includes(kind) &&
      hash(input) === hash({ schemaVersion, commandId, kind, envelope }) &&
      commandId === hash(["actor-budget-command-v1", envelope.id, envelope.generation, kind]));
    const pin = structuredClone(resolveAllocation(envelope.id, kind));
    requireBudget(pin?.operationId && pin.occurrence && pin.binding && hash(pin.envelope) === hash(envelope) &&
      envelope.pool.currency === "USD" && envelope.pool.owner && envelope.periodId &&
      envelope.actor.registryId === envelope.pool.registryId && phases.includes(envelope.phase) &&
      positive(envelope.generation) && positive(envelope.deploymentGeneration) &&
      positive(envelope.capacity) && envelope.capacity <= maxMicros && positive(envelope.expiresAt) && envelope.expiresAt <= 8_640_000_000_000_000 &&
      envelope.id === "env_" + hash([envelope.actor, envelope.scope, envelope.deploymentId,
        envelope.executorId, envelope.taskKey, envelope.phase]));
    return { pin, commandId, kind, commandHash: hash(input) };
  }
  function lookup(data, { pin, kind, commandHash }) {
    const row = data.allocations[pin.envelope.id];
    if (!row) return;
    requireBudget(hash(row.pin) === hash(pin));
    const ack = row[kind];
    if (ack) requireBudget(ack.commandHash === commandHash);
    return ack;
  }
  async function query(input, signal) {
    return lookup(journal.read(), validate(input, signal));
  }
  async function usage(id, signal) {
    const row = journal.read().allocations[id];
    requireBudget(row?.install || row?.closing);
    const report = structuredClone(await observeUsage(structuredClone(row.pin), signal));
    signal?.throwIfAborted();
    return journal.update(data => {
      const target = data.allocations[id], e = target.pin.envelope;
      const prior = target.usage;
      requireBudget(positive(report.revision) && typeof report.final === "boolean" && (!report.final || target.closing));
      const evidenceHash = hash(report);
      if (prior?.observationRevision === report.revision) {
        requireBudget(prior.evidenceHash === evidenceHash);
        return prior;
      }
      const reported = report.consumedMicros ?? (report.consumedUsd == null ? null : nativeMicros(report.consumedUsd));
      const consumed = reported ?? prior?.consumed ?? 0;
      requireBudget(Number.isSafeInteger(consumed) && consumed <= maxMicros && (!report.final || reported !== null));
      requireBudget(report.revision > (prior?.observationRevision ?? 0) && consumed >= (prior?.consumed ?? 0));
      const returned = report.final ? report.returnedMicros : prior?.returned ?? 0;
      requireBudget(Number.isSafeInteger(returned) && returned >= (prior?.returned ?? 0) &&
        returned <= e.capacity && (!report.final ||
          returned === Math.max(0, e.capacity - consumed) || prior?.state === "closed" && returned === prior.returned));
      requireBudget(prior?.state !== "closed" || report.final);
      return target.usage = { receiptId: hash([id, report.revision]), envelopeId: id, executorId: e.executorId,
        observationRevision: report.revision, consumed, returned, evidenceHash,
        state: report.final ? "closed" : "unknown", ...(consumed > e.capacity - returned && { overrun: true }) };
    });
  }
  async function deliver(input, signal) {
    const cmd = validate(input, signal);
    const { pin, commandId, commandHash, kind } = cmd;
    const e = pin.envelope;
    const ack = { commandId, commandHash, envelopeId: e.id, executorId: e.executorId,
      generation: e.generation, enforcedCapacity: kind === "install" ? e.capacity : 0 };
    const result = journal.update(data => {
      const prior = lookup(data, cmd);
      if (prior) return prior;
      const row = data.allocations[e.id] ??= { pin };
      if (kind === "close") {
        row.closing = true; // Durable before asking the native owner for final usage.
        return;
      }
      requireBudget(!row.closing && e.expiresAt > clock.now() && !data.stops[pin.binding]);
      return row.install = ack;
    });
    if (result) return result;
    await usage(e.id, signal);
    return journal.update(data => {
      const row = data.allocations[e.id];
      return row.close ??= { ...ack, usage: row.usage };
    });
  }
  return Object.freeze({ deliver, query, usage });
}

export function installedPhaseCapacity(data, pin, phase) {
  const id = pin.tickets[phase];
  const row = data.allocations[id];
  requireBudget(row?.install && row.pin.binding === pin.binding &&
    row.pin.operationId === pin.operationId && row.pin.occurrence === pin.occurrence);
  const e = row.pin.envelope;
  requireBudget(e.id === id && row.install.envelopeId === id && row.install.enforcedCapacity === e.capacity &&
    row.install.generation === e.generation && row.install.executorId === e.executorId);
  requireBudget(e.phase === phase && e.deploymentGeneration === pin.generation &&
    e.deploymentId === pin.deployment && e.pool.currency === "USD" &&
    e.actor.actorId === (phase === "reviewer" ? pin.reviewer.actor : pin.actor) &&
    e.actor.registryId === pin.home && hash(e.scope) === hash(pin.scope));
  return e.capacity;
}

export function phaseAllowance(data, pin, phase, now) {
  const capacity = installedPhaseCapacity(data, pin, phase);
  const row = data.allocations[pin.tickets[phase]];
  requireBudget(!row.closing && !row.usage?.overrun && (row.usage?.consumed ?? 0) < capacity &&
    row.pin.envelope.expiresAt > now);
  return capacity;
}

// Read the native owners' cumulative facts. Callers provide the owner's
// monotonic observation revision and explicit close acknowledgement. A
// reservation, empty ledger or terminal process alone cannot return capacity.
export function nativeUsage(pin, { revision, operations, attempts, jobs, returnedMicros }) {
  const { phase } = pin.envelope;
  let rows;
  if (phase === "preparation") rows = attempts.map(a => [a.cost, a.settled]);
  else if (phase === "reviewer") rows = Object.values(jobs).map(job => [job.costUsd,
    !job.cancellationUnresolved && ["completed", "failed", "incomplete"].includes(job.status)]);
  else {
    requireBudget(phase === "author" || phase === "repair");
    rows = Object.values(operations).filter(op => (op.actorPhase ?? "author") === phase)
      .map(op => [op.costUsd, op.acceptance === "accepted"]);
  }
  const known = rows.filter(([cost]) => cost != null);
  const consumedMicros = known.reduce((sum, [cost]) => sum + nativeMicros(cost), 0);
  requireBudget(Number.isSafeInteger(consumedMicros));
  const final = returnedMicros !== undefined && known.length === rows.length && rows.every(([, settled]) => settled);
  return { revision, consumedMicros, final, ...(final && { returnedMicros }) };
}
