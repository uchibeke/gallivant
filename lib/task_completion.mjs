import { completionAdapter } from "./host_definitions.mjs";
// Portable milestones, with one currently supported observation adapter. A
// target selects what is fulfilled; it never grants merge/deployment authority.
import { ownerDeliveryEvidence, matchingDeliveryEvidence } from "./owner_delivery.mjs";
import { controlPending } from "./control_contract.mjs";
import { executionLive } from "./execution_contract.mjs";
import { learningDeliveryPending } from "./learning_contract.mjs";
import { networkRecoveryPending, networkRecoveryDetail } from "./network_recovery.mjs";
export const COMPLETION_SCHEMA = Object.freeze({ type: "object", properties: {
  target: { type: "string", enum: ["delivery_ready", "integrated"] },
}, required: ["target"], additionalProperties: false });
export const COMPLETION_CAPABILITIES = Object.freeze({ version: 1, defaultTarget: "delivery_ready", targets: [
  { id: "delivery_ready", label: "Ready for handoff", description: "The current delivery passes the existing checks, reviewer and completion gate.", adapter: completionAdapter() },
  { id: "integrated", label: "Merged", description: "Keep watching the qualified delivery until an authorized person or system merges it. This does not authorize a merge.", adapter: completionAdapter() },
] });
export function completionPolicy(value) {
  if (value === undefined) return { version: 1, target: "delivery_ready" };
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || !Object.hasOwn(value, "target") || !COMPLETION_SCHEMA.properties.target.enum.includes(value.target)) {
    throw Object.assign(new Error("completion must select a supported target: delivery_ready or integrated; it does not grant integration authority"), { code: "TASK_INPUT" });
  }
  return { version: 1, target: value.target };
}
export function completionView(policy, entry = null, ownerDelivery = null, current = null) {
  const selected = policy || entry?.task?.completion || { version: 1, target: "delivery_ready" };
  const descriptor = COMPLETION_CAPABILITIES.targets.find(target => target.id === selected.target);
  const evidence = entry?.completionEvidence || {};
  const legacy = !policy && !entry?.task?.completion;
  let status = "pending", reason = null;
  if (entry?.dispatch_stopped || ["cancelled", "cancellation-requested"].includes(entry?.reason)) { status = "cancelled"; reason = "Further dispatch is stopped; provider cancellation may still require confirmation."; }
  else if (evidence.terminal?.state === "CLOSED") { status = "blocked"; reason = "The delivery was closed without integration."; }
  else if (networkRecoveryPending(entry)) { status = "pending"; reason = networkRecoveryDetail(entry.network_retry); }
  else if (evidence.integration?.qualified === true) status = "fulfilled";
  else if (evidence.terminal?.state === "MERGED") { status = "unverified"; reason = evidence.integration?.reason || "Integration was observed without a matching qualified delivery."; }
  else if (entry?.state === "ready-for-human" && matchingDeliveryEvidence(entry)) status = selected.target === "integrated" ? "awaiting_integration" : "fulfilled";
  else if (entry?.state === "needs-human") { status = "blocked"; reason = entry.reason || "The delivery needs human attention."; }
  else if (entry && ["ready-for-human", "done"].includes(entry.state)) { status = "unverified"; reason = "No canonical completion evidence is recorded for this delivery."; }
  const ownership = ownerDelivery || entry?.task?.ownerDelivery;
  const obligations = ownerDeliveryEvidence(ownership, entry, status);
  if (obligations.some(o => o.status !== "fulfilled") && ["fulfilled", "awaiting_integration"].includes(status)) { status = "unverified"; reason = "The owner publication obligation lacks matching coordinator delivery evidence."; }
  if (["fulfilled", "awaiting_integration"].includes(status) && completionWorkPending(entry, current)) { status = "pending"; reason = "Owned execution still requires reconciliation or collection."; }
  return { ...selected, label: descriptor?.label || null, description: descriptor?.description || null, status, adapter: observedAdapter(entry), legacy, evidence, reason,
    ...(ownership ? { obligations } : {}),
    monitoring: Boolean(entry && (networkRecoveryPending(entry) || ["pr-open", "ready-for-human", "running"].includes(entry.state)) && !stopsAutomation(entry, selected, status, legacy, current)), mergeAuthorized: false };
}

export const mergeEvidenceFields = ["state", "repository", "pr", "base", "head", "mergeCommit", "mergedAt"];
export const settledCancellation = entry => entry.state === "needs-human" && entry.reason === "cancelled" &&
  Boolean(entry.dispatch_stopped) && !controlPending(entry.control) && !executionLive(entry);

export function mergeCleanupSettled(entry, { pr, head }) {
  const cleanup = entry.workspace_cleanup;
  return ["done", "retained"].includes(cleanup?.status) && cleanup.pr === pr && cleanup.head === head;
}

// Cleanup is maintenance, not delivery evidence. A pending receipt with the
// exact merge identity is enough to prove that the debt is durably owned and
// scheduled; only the cleanup lane may later turn it into retained or done.
export function mergeCleanupRecorded(entry, { pr, head }) {
  const cleanup = entry.workspace_cleanup;
  return (["done", "retained"].includes(cleanup?.status) || cleanup?.status === "pending" && cleanup.terminal_safe === true) &&
    cleanup.pr === pr && cleanup.head === head;
}

// The terminal closeout owner supplies qualification. A dependency may carry
// its evidence forward, but cannot infer clearance from a host merge.
export function integrationSettlement(entry, merged) {
  const { terminal, integration } = entry.completionEvidence ?? {};
  if (entry.state !== "done" || merged.state !== "MERGED" || !terminal ||
      !mergeEvidenceFields.every(key => terminal[key] === merged[key]) || !mergeCleanupRecorded(entry, merged)) return null;
  return { cleanup: entry.workspace_cleanup.status,
    delivery: integration?.qualified === true && mergeEvidenceFields.every(key => integration[key] === terminal[key]) &&
      completionView({ version: 1, target: "integrated" }, entry).status === "fulfilled" ? "verified" : "unverified" };
}

const completionWorkPending = (entry, current) => Boolean(executionLive(entry) || executionLive(current) || current?.running ||
  current && current.id === entry?.last?.run && entry.last.exit == null);
const stopsAutomation = (entry, selected, status, legacy, current) => Boolean(entry?.state === "ready-for-human" && !legacy &&
  entry.reviewPolicy?.version !== 1 &&
  selected.version === 1 && selected.target === "delivery_ready" && status === "fulfilled" && matchingDeliveryEvidence(entry) && !controlPending(entry.control) && !completionWorkPending(entry, current));
export function completionStopsAutomation(entry, current = null) {
  // Malformed saved ownership remains unqualified and is handled per entry by
  // the normal tick. It must neither suppress work nor abort the entire sweep.
  try {
    const view = completionView(null, entry, null, current);
    return stopsAutomation(entry, view, view.status, view.legacy, current);
  } catch { return false; }
}
// Hosts consume the engine's decision, rather than interpreting ready as active
// forever. Other terminal/paused states retain the existing scheduling contract.
// A retained, genuinely qualified pre-merge handoff may be observed once more.
// This cannot synthesize readiness for an early merge or a failed completion gate.
export function mergeReconciliationPending(entry) {
  const { terminal, integration, delivery } = entry?.completionEvidence ?? {};
  return Boolean(entry?.state === "done" && !entry.dispatch_stopped &&
    terminal?.state === "MERGED" && integration?.qualified === false && !integration.reconciledAt &&
    matchingDeliveryEvidence(entry) && delivery.checks?.settled === true &&
    ["clear", "none"].includes(delivery.reviewer?.verdict) &&
    delivery.head === terminal.head && delivery.base === terminal.base &&
    Number.isFinite(Date.parse(delivery.observedAt)) && Number.isFinite(Date.parse(terminal.mergedAt)) &&
    Date.parse(delivery.observedAt) <= Date.parse(terminal.mergedAt));
}

export function coordinatorEntryActive(entry, current = null) {
  const stoppedObservation = entry?.state === "needs-human" && !entry.dispatch_stopped &&
    (entry.recovery_profile?.version === 1 || entry.pr && !entry.completionEvidence?.terminal &&
      (entry.chain || entry.plan || entry.task?.completion || ["merge-decision", "release-decision", "physical-evidence", "reviewer-silent"].includes(entry.reason)));
  const cleanup = entry?.workspace_cleanup?.status === "pending";
  return Boolean(entry && (stoppedObservation || cleanup || mergeReconciliationPending(entry) || learningDeliveryPending(entry) || networkRecoveryPending(entry) || !["done", "needs-human"].includes(entry.state) && !completionStopsAutomation(entry, current)));
}

function observedAdapter(entry) { try { return completionAdapter(entry?.repo); } catch { return null; } }
