import { artifactLink, chainFilesRef, planFilesRef, planNodeFilesRef } from "./artifact_links.mjs";
import { chainRevision } from "../chains.mjs";
import { linearNodeId } from "../dependency_plan_linear.mjs";
import { redact } from "../execution_io.mjs";
import { factoryRecords, factoryAccess, factoryObservations } from "./factory_access.mjs";
import { planHref } from "./factory_links.mjs";
import { factoryCatalog, factoryNote, planWindow, PLAN_PAGE_SIZE, NODE_PAGE_SIZE, PREREQUISITE_PAGE_SIZE } from "./factory_projection.mjs";
import { planNodeId as nodeId } from "./plan_neighborhood.mjs";
import { authoringBindings, authoringChoices } from "./plan_authoring.mjs";
import { futurePlanActions, groupLabel, newPlanButton, planAuthoring, planDiagram, planStatusLabel, retryPlanAction } from "./plan_workspace.mjs";
import { OUTCOMES } from "./presentation.mjs";
import { chainControlAvailability } from "./chain_controls.mjs";
import { externalLink } from "./links.mjs";
import { esc, badge, button, emptyState, icon, notice, select } from "./primitives.mjs";
import { cooldown, decisionCard, fact, phaseBadge, requestStatus, reviewConfirmPanel } from "./presentation_html.mjs";
import { page, header, at } from "./shell.mjs";
import { workspaceQuery } from "./query.mjs";

export { PLAN_PAGE_SIZE as CHAIN_PAGE_SIZE, NODE_PAGE_SIZE as MILESTONE_PAGE_SIZE };
export { chainQuery } from "./query.mjs";
const unknown = value => esc(value ?? "unknown");

function milestoneLabel(c, row) {
  if (row.status === "integrated") return ["merged", "Merged dependency", "The merge receipt is recorded."];
  if (row.status === "closed-unmerged") return ["closed-unmerged", "Closed without merge", row.attention.nextAction];
  // The reason can qualify the legacy label only. Controls still come from the
  // existing owner, and plain reason text cannot certify terminal outcomes.
  if (c.status === "stopped" && row.index === c.index) {
    const changed = /changed|fingerprint|snapshot|sources/i.test(row.gateReason || "");
    return [changed ? "changed-brief" : "stopped", changed ? "Approval changed · review required" : "Chain stopped",
      row.gateReason || "Inspect the saved prerequisite."];
  }
  if (row.status === "cancelled") return ["cancelled", "Future dispatch cancelled", row.attention.nextAction];
  if (row.status === "ready") return ["delivery-ready", "Delivery ready · merge required", `Wait for PR #${row.delivery.pr ?? "unknown"} to merge into ${c.base}.`];
  if (row.registered || c.steps[row.index]?.dispatch) {
    return ["active", row.workerEnded ? "Worker ended · merge required" : "Started · merge required", row.attention.nextAction];
  }
  const next = row.index > c.index ? `Wait for milestone ${row.index} to merge into ${c.base}.` : row.attention.nextAction;
  return ["queued", "Queued", next];
}

// Historical callers keep the display vocabulary. Status is sourced from the
// same canonical plan projection used by both routes.
export function milestoneProjection(c, step, index, entry = null) {
  const chain = { ...c, steps: c.steps.map((s, i) => i === index ? step : s) };
  const access = factoryAccess({ chains: { [chain.name]: chain }, entries: entry ? { [step.id]: entry } : {} });
  const row = factoryCatalog(access).plans[0]?.rows[index];
  if (!row) return null;
  const [status, label, next] = milestoneLabel(chain, row);
  return { ...row, status, label, next, source: row.phase.source, task: row.registered,
    url: row.delivery.url, observedAt: row.times.observed.at, target: row.delivery.target, taskPhase: row.phase.label };
}

const pager = (offset, total, size, href, earlier, later, label) => `<nav class="chain-pagination" aria-label="${esc(label)}">${offset > 0 ? `<a href="${esc(href(Math.max(0, offset - size)))}">${esc(earlier)}</a>` : ""}
<span>${offset < total ? `${offset + 1}–${Math.min(offset + size, total)} of ${total}` : `0 shown · ${total} total`}
${total > size ? ` · ${total - Math.max(0, Math.min(size, total - offset))} omitted` : ""}</span>${offset + size < total ? `<a href="${esc(href(offset + size))}">${esc(later)}</a>` : ""}</nav>`;

export function dependencyList(nodes, { offset = 0, selected, href, chain }) {
  return `<ol class="milestone-list${chain ? "" : " plan-nodes"}"${chain ? "" : ' data-plan-list'} start="${offset + 1}">${nodes.map((node, i) => {
    const id = nodeId(node), current = selected && id === nodeId(selected);
    const legacy = chain && node.type === "task" ? milestoneLabel(chain, node) : null;
    const detail = id.split("/").slice(0, -1).join("/");
    return `<li data-key="node:${esc(id)}" data-milestone="${esc(chain ? node.id : id)}" data-type="${node.type}" data-depth="${Math.min(3, id.split("/").length - 1)}"${current ? ' class="selected"' : ""}>
${chain ? `<div class="milestone-order" aria-hidden="true">${offset + i + 1}</div>` : ""}
<div>${detail ? `<span class="dim plan-parent">${esc(detail)}</span>` : ""}
<a class="milestone-select" href="${esc(href(node))}"${current ? ' aria-current="step"' : ""}>${esc(node.title ?? id)}</a>
${legacy ? badge(legacy[1], node.status === "blocked" ? "attention" : "") : node.type === "task" ? phaseBadge(node)
    : node.type === "group" ? badge(groupLabel(node.mode)) : badge(node.status === "unavailable" ? "Producer unavailable" : `Anchor · ${planStatusLabel(node.status)}`)}
${node.type === "task" ? `<p>${esc(legacy?.[2] ?? node.attention.nextAction)}${node.blockerCount ? ` · ${node.blockerCount} missing prerequisite${node.blockerCount === 1 ? "" : "s"}` : ""}</p>`
    : node.type === "group" ? `<p>${node.entryCount} entry · ${node.exitCount} exit${node.status === "open" ? "" : ` · ${planStatusLabel(node.status)}`}</p>` : ""}</div></li>`;
  }).join("")}</ol>`;
}

function prerequisiteList(node, href, choose, legacy) {
  if (!node.dependencyCount) return emptyState(node.type === "anchor" ? "Producer evidence is unavailable." : "No prerequisites recorded.");
  return `<ul class="prerequisite-list">${node.dependencies.map(d => {
    const label = esc(d.taskId ?? d.id ?? "Prerequisite"), pr = d.receipt?.url ?? d.url;
    const link = d.id && node.type === "task" && d.status !== "unavailable" ? `<a href="${esc(choose(d.id))}">${label}</a>` : label;
    return `<li data-receipt-status="${esc(d.status)}">${link}${d.target ? ` / ${esc(d.target)}` : ""} · ${legacy ? badge(d.status) : badge(planStatusLabel(d.status), d.status !== "integrated" ? "attention" : "")}
${d.contract ? `<details data-key="contract:${esc(d.id)}:${esc(d.target ?? "")}"><summary>Frozen contract</summary><code>${esc(d.contract)}</code></details>` : ""}
${d.receipt?.merge ? ` <code>${esc(d.receipt.merge)}</code>` : ""}${pr ? ` · ${externalLink(pr, d.pr ? `PR #${d.pr}` : "PR evidence")}` : ""}</li>`;
  }).join("")}</ul>
${node.dependencyCount > PREREQUISITE_PAGE_SIZE || node.dependencyOffset ? pager(node.dependencyOffset, node.dependencyCount, PREREQUISITE_PAGE_SIZE, href,
    "Earlier prerequisites", "Later prerequisites", "Prerequisite pages") : ""}`;
}

function nodeDetail(node, { plan, chain, base, query, choose, href, access, authorized, fileLink }) {
  const offsetHref = offset => href({ po: String(offset) });
  if (node.type === "group") return `<section class="milestone-detail" id="selected-plan-node" tabindex="-1" data-key="node-detail:${esc(node.id)}" aria-labelledby="milestone-title">
<p class="eyebrow">${groupLabel(node.mode)}</p><h3 id="milestone-title">${esc(node.id)}</h3><h4>Group boundaries</h4>
<p>${node.entryCount} entry · ${node.exitCount} exit. A dependency on this group requires every exit receipt.</p>
<ul class="prerequisite-list">${node.boundaries.map(({ id, boundary }) => `<li>${esc(boundary)} · <a href="${esc(choose(id))}">${esc(id)}</a></li>`).join("")}</ul>
${node.dependencyCount > PREREQUISITE_PAGE_SIZE || node.dependencyOffset ? pager(node.dependencyOffset, node.dependencyCount, PREREQUISITE_PAGE_SIZE, offsetHref,
    "Earlier boundaries", "Later boundaries", "Group boundary pages") : ""}
${futurePlanActions(plan, { access, authorized, group: node })}
<a class="plan-detail-jump" href="#milestones-heading">Back to dependencies</a></section>`;
  const isTask = node.type === "task", legacy = chain && isTask ? milestoneLabel(chain, node) : null;
  const predecessor = !isTask && node.taskId;
  const link = isTask && node.registered ? at(base, "/run", query, { id: node.id, ...(chain && !query.plan
    ? { chain: chain.name, milestone: node.id } : { plan: plan.id, node: node.plan.node }) }) : null;
  const pr = node.delivery?.url ?? node.receipt?.url ?? node.url;
  const prerequisites = predecessor ? "" : `<h4>${isTask ? legacy ? "Prerequisites" : "Prerequisite receipts" : "Frozen scope"}</h4>${prerequisiteList(node, offsetHref, choose, legacy)}`;
  return `<section class="milestone-detail" id="selected-plan-node" tabindex="-1" data-key="node-detail:${esc(nodeId(node))}" aria-labelledby="milestone-title">
${legacy ? `<p class="eyebrow">Selected milestone ${node.index + 1} / ${plan.total}</p>` : ""}<h3 id="milestone-title">${esc(node.title ?? node.id)}</h3>
${legacy ? badge(legacy[1], node.status === "blocked" ? "attention" : "") + `<p>${esc(legacy[2])}</p>` : isTask ? decisionCard(node.attention) : badge(planStatusLabel(node.status))}
<div class="chain-links">${link ? `<a href="${esc(link)}">Open task</a>` : isTask ? '<span>Task link available after registration</span>' : ""}
${fileLink}${pr ? externalLink(pr, "Open PR") : ""}${node.producer?.linkable ? `<a href="${esc(at(base, "/plans", query, { plan: node.producer.id, node: "", mo: "", po: "", dp: "" }))}">Open producer plan</a>` : ""}</div>
${isTask && !legacy ? prerequisites : ""}
${isTask ? `<dl class="chain-facts">
${fact("Repository / approved base", `${unknown(node.repository)} / ${unknown(node.base)}`)}
${fact("Dispatch observation", unknown(node.dispatch))}
${fact("Last meaningful activity", unknown(node.times.meaningful.at))}
${fact("Last observation", `${unknown(node.times.observed.at)} · ${esc(node.times.freshness)}`)}
${fact("Last recovery activity", unknown(node.times.recovery.at))}
${node.recovery.original ? fact("Original cause", unknown(node.recovery.original.detail)) : ""}
${fact("Next retry", cooldown(node.recovery.retryAt))}
${node.recovery.nextAt && node.recovery.nextAt !== node.recovery.retryAt ? fact("Next observation", cooldown(node.recovery.nextAt)) : ""}
${fact("Rounds / limit", `${unknown(node.budget.rounds.used)} / ${unknown(node.budget.rounds.limit)}`)}
${fact("Recorded recovery attempts", unknown(node.budget.cumulativeRecoveryAttempts))}
${fact("Cumulative cost", node.budget.costUsd == null ? "unknown" : `USD ${unknown(node.budget.costUsd)} · ${unknown(node.budget.costStatus)}`)}
${fact("Capability", `${unknown(node.capability.harness)} · ${esc(node.capability.dispatch)}`)}
</dl>${requestStatus(node.request, "Last task request")}
<details data-key="node-evidence"><summary>Delivery evidence &amp; timeline</summary><dl class="chain-facts">
${fact("Target / readiness", `${unknown(node.delivery.target)} / ${unknown(node.delivery.status)}`)}
${fact("Checks / acceptance", `${unknown(node.evidence.checks.status)} / ${unknown(node.evidence.acceptance.status)}`)}
${fact("Review / head", `${unknown(node.evidence.review.status)} / ${unknown(node.evidence.review.head)}`)}
${fact("Recorded merge", unknown(node.evidence.integration?.merge))}
${fact("Capability source", unknown(node.capability.source))}
${node.brief ? fact("Brief / approved fingerprint", `${unknown(node.brief)} · <code>${unknown(node.fingerprint)}</code>`) : ""}
</dl></details>` : predecessor ? `<dl class="chain-facts">${fact("Predecessor task", `<code>${esc(predecessor)}</code>`)}
${node.receipt?.merge ? fact("Recorded merge", `<code>${esc(node.receipt.merge)}</code>`) : ""}</dl>`
    : node.producer ? `<dl class="chain-facts">
${fact("Read-only producer", unknown(node.producer.name))}
${fact("Frozen boundary", node.producer.boundary === "terminal" ? "Terminal tasks" : "Exact task")}
${fact("Producer instance", `<code>${unknown(node.producer.id)}</code>`)}
${fact("Frozen approval revision", `<code>${unknown(node.producer.revision)}</code>`)}</dl>`
    : node.status === "unavailable" ? notice("Producer unavailable or access is outside this workspace’s scope.", "warning") : ""}
${!isTask || legacy ? prerequisites : ""}
${isTask && plan.kind === "graph" ? retryPlanAction(plan, node, access, authorized) : ""}
<a class="plan-detail-jump" href="#milestones-heading">Back to dependencies</a></section>`;
}

function chainRecovery(ctx, chain, authorized, access) {
  const controls = chainControlAvailability(ctx, chain, authorized);
  for (const [action, control] of Object.entries(controls)) {
    if (control.available && !access.chainControl(chain, action)) {
      controls[action] = { available: false, reason: "This workspace identity has no grant for this control." };
    }
  }
  return `<section class="chain-recovery" aria-labelledby="chain-recovery-title"><h3 id="chain-recovery-title">Recovery for future milestones</h3><p>Repair the recorded blocker, review the scope, then confirm.</p>
<div class="chain-actions">${Object.entries(controls).map(([action, control]) => `<div>${button(action === "resnapshot" ? "Review changed inputs" : action === "retry" ? "Review retry" : "Review cancellation", { "data-chain-action": action, disabled: !control.available, "aria-describedby": `chain-${action}-help` })}<p id="chain-${action}-help">${esc(control.reason || control.scope)}</p></div>`).join("")}</div>
${requestStatus(chain.control, "Last chain request")}</section>`;
}

export function chainsSnapshot(ctx, { query = {}, base = "", authorized = true, legacy = true, access = factoryAccess(factoryRecords(ctx.state)) } = {}) {
  const q = workspaceQuery(query), path = legacy ? "/chains" : "/plans";
  const filters = { ...q, plan: legacy ? q.chain : q.plan ?? (q.chain !== "none" ? q.chain : null),
    node: legacy ? null : q.node,
    pq: legacy ? q.cq : q.pq ?? q.cq, ps: legacy ? q.cs : q.ps ?? (q.cs ? `lifecycle:${q.cs}` : null) };
  const factory = planWindow(factoryCatalog(access, factoryObservations(ctx, access)), filters, { legacyOnly: legacy });
  const detail = factory.detail;
  const authoring = !legacy && authorized && authoringBindings(ctx, access.operator).size > 0;
  const chain = detail?.kind === "legacy" ? access.chains.get(detail.name) : null;
  const milestoneView = legacy && chain;
  const href = extra => at(base, path, q, extra);
  const selectPlan = p => legacy ? { chain: p.name, milestone: "", mo: "", po: "" } : { plan: p.id, node: "", mo: "", po: "", dp: "", milestone: "" };
  const choose = id => {
    const step = milestoneView && chain.steps.find(s => linearNodeId(s.id) === id);
    return step ? href({ chain: detail.name, milestone: step.id, mo: "", po: "" })
      : planHref(base, { ...q, milestone: "" }, { id: detail.id, node: id });
  };
  const counts = detail ? (legacy ? OUTCOMES.map(([key, label]) => [detail.counts[key], label.toLowerCase()]) : [
    ...OUTCOMES.filter(([key]) => key !== "planned").map(([key, label]) => [detail.counts[key], label.toLowerCase()]),
    [detail.counts.planned - detail.waiting, "queued"], [detail.waiting, "waiting"],
  ]).filter(([count]) => count).map(([count, label]) => `${count} ${label}`).join(" · ") : "";
  const selection = detail?.selected;
  const selectedHref = extra => href({ ...(legacy ? { chain: detail.name, milestone: selection.id } : { plan: detail.id, node: nodeId(selection) }), ...extra });
  const savedPlan = detail?.kind === "graph" ? access.plans.find(plan => plan.id === detail.id) : null;
  const leafRef = selection?.type === "task" && (chain
    ? chainFilesRef(chain, chain.steps[selection.index])
    : planNodeFilesRef(savedPlan, nodeId(selection)));
  const fileSelection = detail && (legacy ? { chain: detail.name, milestone: selection?.id, plan: "", node: "" }
    : { plan: detail.id, node: selection && nodeId(selection), chain: "", milestone: "" });
  const leafLink = artifactLink(base, path, q, leafRef, "View plan PRD", fileSelection);
  const manifestLink = artifactLink(base, path, q, planFilesRef(savedPlan), "View manifest", fileSelection);
  const content = `<div id="chains-results" data-key="plan-results"${authoring ? ' data-plan-authoring' : ""}><div class="chain-index"><h2>${legacy ? "Chains" : "Plans"} <span class="dim">${factory.matched}</span></h2>
${factory.partial ? notice("Some saved records could not be projected.", "warning") : ""}
${factory.rows.length ? `<ul class="chain-index-list">${factory.rows.map(p => `<li data-key="plan:${esc(p.id)}"><a href="${esc(href(selectPlan(p)))}"${p.id === detail?.id ? ' aria-current="page"' : ""}><strong>${esc(p.name)}</strong><span>${esc(p.repositories.join(", "))} · ${esc(p.lifecycle)} · ${p.counts.integrated}/${p.total} integrated</span></a></li>`).join("")}</ul>`
    : emptyState(factory.total ? "No plans match this page and filters." : legacy ? "No chains queued. Create a chain with approved briefs through CLI intake." : "No plans are visible in this workspace.")}
${pager(factory.offset, factory.matched, PLAN_PAGE_SIZE, offset => href({ co: String(offset) }), legacy ? "Previous chains" : "Previous plans", legacy ? "Next chains" : "Next plans", "Plan pages")}</div>
${detail ? `<section class="chain-workspace" aria-labelledby="chain-title" data-key="plan:${esc(detail.id)}" data-selected-plan="${esc(detail.id)}" data-selected-node="${esc(selection ? nodeId(selection) : "")}" data-approval-revision="${esc(detail.revision)}" data-control-generation="${esc(detail.controlGeneration)}" data-runtime-generation="${esc(detail.generation)}"${chain ? ` data-chain="${esc(chain.name)}" data-revision="${chainRevision(chain)}" data-selected-milestone="${esc(selection?.id || "")}"` : ""}>
${detail.outsideFilters ? notice("The selected plan is outside the current filters.") : ""}
<div class="chain-title"><div><h2 id="chain-title" tabindex="-1">${esc(detail.name)}</h2><p>${esc(detail.repositories.join(", "))}</p></div>${badge(detail.lifecycle)}</div>
${manifestLink}
<div class="chain-progress"><strong>${detail.counts.integrated} of ${detail.total} ${milestoneView ? "dependencies merged" : "tasks integrated"}</strong><span>${esc(counts)}</span></div>
${detail.activeCount ? `<p class="plan-active">Parallel activity · ${detail.activeCount} active ${detail.activeCount === 1 ? "task" : "tasks"}${detail.active.length ? ` · ${detail.active.map(id => `<a href="${esc(choose(id))}">${esc(id)}</a>`).join(", ")}` : ""}${detail.activeCount > detail.active.length ? ` · ${detail.activeCount - detail.active.length} more` : ""}</p>` : ""}
${detail.times.freshness === "stale" ? notice(`Saved plan observations are stale. Last recorded ${detail.times.observed.at}.`, "warning") : ""}
${chain?.reason && (!chain.after || access.localAnchor(chain.after)) ? notice(factoryNote(chain.reason), chain.status === "stopped" ? "warning" : "info") : ""}
${detail.missingNode ? notice("The linked node is unavailable. Select another node to inspect its evidence.", "warning") : ""}
${!legacy && selection ? detail.diagram ? planDiagram(detail.diagram, { choose, href: selectedHref })
    : `<a class="plan-diagram-toggle" href="${esc(selectedHref({ diagram: "1" }))}">${icon("chain")}Show diagram</a>` : ""}
<div class="chain-columns"><section aria-labelledby="milestones-heading"><h3 id="milestones-heading" tabindex="-1">${milestoneView ? "Milestones in dependency order" : "Dependencies"}</h3>
${selection ? `<a class="plan-detail-jump" href="#selected-plan-node">Selected ${esc(selection.title ?? selection.id)}</a>` : ""}
${dependencyList(milestoneView ? detail.nodes.filter(n => n.type === "task") : detail.nodes, { offset: detail.offset, selected: selection, href: n => choose(nodeId(n)), chain: milestoneView })}
${pager(detail.offset, milestoneView ? detail.total : detail.nodeCount, NODE_PAGE_SIZE, offset => href({ mo: String(offset) }), legacy ? "Earlier milestones" : "Earlier nodes", legacy ? "Later milestones" : "Later nodes", "Dependency pages")}</section>
${selection ? nodeDetail(selection, { plan: detail, chain: milestoneView, base, query: { ...q, ...(legacy ? {} : { plan: detail.id }) }, choose,
      href: selectedHref, access, authorized, fileLink: leafLink }) : ""}</div>
${chain ? chainRecovery(ctx, chain, authorized && (!chain.after || access.localAnchor(chain.after)), access)
    : `<p class="note">Approved parallel authors ${unknown(detail.capacity.approvedParallel)} · per repository ${unknown(detail.capacity.approvedPerRepository)}</p>
${futurePlanActions(detail, { access, authorized, authoring })}`}</section>`
    : emptyState(factory.missingPlan ? "This plan is unavailable or access is outside this workspace’s scope." : "Choose a plan to inspect its saved dependencies.")}</div>`;
  return { factory, content: redact(content), observedAt: factory.snapshotAt };
}

export function chainsPage(ctx, { query = {}, base = "", theme = null, home = null, controlToken = null, legacy = true, access, accountToken } = {}) {
  const q = workspaceQuery(query), path = legacy ? "/chains" : "/plans", name = legacy ? "Chains" : "Plans";
  const snapshot = chainsSnapshot(ctx, { query: q, base, authorized: !!controlToken, legacy, access });
  const choices = !legacy && controlToken ? authoringChoices(ctx, access?.operator) : [];
  const search = legacy ? "cq" : "pq", status = legacy ? "cs" : "ps";
  const searchValue = q[search] || (!legacy ? q.cq : "") || "";
  const statusValue = q[status] || (!legacy && q.cs ? `lifecycle:${q.cs}` : "");
  const statuses = legacy ? ["active", "stopped", "cancelled", "done"].map(s => [s, s])
    : [["lifecycle:active", "Active plan"], ["lifecycle:observation-only", "Observation only"],
      ["lifecycle:stopped", "Stopped plan"], ["lifecycle:done", "Ended plan"], ["lifecycle:cancelled", "Cancelled plan"],
      ["queued", "Queued tasks"], ["waiting", "Waiting tasks"], ...OUTCOMES];
  return page({ title: name, theme, base, body: `${header(base, name, legacy ? "chains" : "plans", q, home, choices.length ? newPlanButton() : "", accountToken)}
<main id="main" class="main chains" tabindex="-1" data-chains data-path="${path}" data-token="${esc(controlToken || "")}">
<div class="chain-connection"><p id="chains-status" role="status">Saved snapshot · ${snapshot.observedAt}</p>${button(legacy ? "Refresh chains" : "Refresh plans", { id: "chains-refresh" })}${button(legacy ? "Apply chain updates" : "Apply plan updates", { id: "chains-apply", hidden: true })}
${legacy ? "" : button("Check outstanding request", { id: "plan-resume-receipt", hidden: true })}</div>
${choices.length ? planAuthoring(choices) : !legacy ? '<p class="note">Browser authoring requires a protected operator session and approved input bindings.</p>' : ""}
<form class="chain-filters" action="${esc(base + path)}" method="get" aria-label="Filter ${name.toLowerCase()}"><label>Find ${legacy ? "chain" : "plan"}<input name="${search}" type="search" maxlength="256" value="${esc(searchValue)}"></label>
<label>${legacy ? "Chain" : "Plan"} status${select([["", "All statuses"], ...statuses].map(([value, label]) => ({ value, label, selected: statusValue === value })), { name: status })}</label>
<label>Sort plans${select([["recent", "Newest activity first"], ["attention", "Needs attention first"]].map(([value, label]) => ({ value, label, selected: (q.sort || "recent") === value })), { name: "sort" })}</label>
${Object.entries(q).filter(([key]) => ![search, status, "cq", "cs", "sort", "co", "mo", "po", "dp"].includes(key)).map(([key, value]) => `<input type="hidden" name="${esc(key)}" value="${esc(value)}">`).join("")}
${button(`Filter ${name.toLowerCase()}`, { type: "submit" })}<a href="${esc(at(base, path, { theme }))}">Clear filters</a></form>
${snapshot.content}${reviewConfirmPanel("chain", "Review chain recovery")}${legacy ? "" : reviewConfirmPanel("plan", "Review plan action", { reconcile: true })}</main>` });
}

export function planApprovalPage({ base, query, theme, home, requestId, controlToken, signInHref, accountToken }) {
  return page({ title: "Plan approval", theme, base, body: `${header(base, "Plan approval", "plans", { theme }, home, "", accountToken)}
<main id="main" class="main chains" tabindex="-1" data-plan-approval="${esc(requestId)}" data-token="${esc(controlToken || "")}">
  <section class="chain-workspace" aria-labelledby="approval-heading">
    <h2 id="approval-heading" tabindex="-1">Saved approval request</h2>
    <p id="approval-status" role="status">Loading the saved request…</p>
    <div id="approval-proposal" class="review-confirm-body"></div>
    <div class="plan-actions">
      ${button("Approve plan", { id: "approval-submit", hidden: true, disabled: true })}
      ${button("Check saved request", { id: "approval-refresh", hidden: true })}
      <a id="approval-plan" class="plan-receipt-link" hidden>Open saved plan</a>
      ${signInHref ? `<a id="approval-sign-in" href="${esc(signInHref)}" hidden>Sign in as an operator</a>` : ""}
      <a href="${esc(at(base, "/plans", { theme: query.theme }))}">Back to plans</a>
    </div>
  </section>
</main>` });
}
