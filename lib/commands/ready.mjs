// `gallivant ready <prd.md> [--check]`: validates the contract and records readiness in the brief.
// With APort configured, it saves the returned decision as `aport_decision` before reporting success.
// `--check` only validates the brief locally.
//
// It does not commit: the daemon reads its own snapshot of the PRD taken by `start`, so the file's git state does
// not affect the loop, and committing on the operator's behalf from an unknown cwd was a guess.
//
// The verdict comes from `check(request)`, the same gate `start` runs, over the same Request shape. Where a verdict
// is recorded is the source's business: for a file that is its own frontmatter, which is why this command reads and
// writes one and takes no git or GitHub dependency.
import { resolve } from "node:path";
import { check, renderCheck, withStatus, withFrontmatterKey, rulesFor, kindOf, prdDecision } from "../prd.mjs";
import { request as prdRequest } from "../sources/prd.mjs";
import { decidePrdReady, PRD_LIMITS } from "../deliverable.mjs";
import { readText, replaceTextAtomic } from "../fs.mjs";

export async function ready({ path, checkOnly = false, config = null, apiKey = null, fetch = globalThis.fetch, log = null, onProgress = null }) {
  const abs = resolve(path);
  const text = readText(abs);
  if (text === null) throw new Error(`cannot read ${abs}`);
  const prd = prdRequest(text, abs);
  const verdict = check(prd);
  let report = renderCheck(prd, verdict, checkOnly ? undefined : "brief validation passed.");
  if (!verdict.ok || checkOnly) return { ok: verdict.ok, report, changed: false, decisionId: null };

  // The contract passed locally. With a config whose gate is on, APort records the decision and its deny wins.
  // Without a config, or with the gate off, the decision is local only.
  const d = config?.deliverable ?? null;
  const limits = { ...PRD_LIMITS, ...(d ? { evaluator: d.evaluator, api_url: d.api_url } : { evaluator: "local" }) };
  if (limits.evaluator === "aport") onProgress?.("Recording readiness with APort...");
  // Only the rules this source was actually held to become criteria, so a criterion never names a rule not checked.
  const decision = await decidePrdReady({ prd, verdict, rules: rulesFor(kindOf(prd)), limits, apiKey, fetch, log });
  if (!decision.allow) {
    report += `\n\nAPort (${decision.source}) denied readiness:\n${decision.denials.map(x => `  - ${x.code}: ${x.message}`).join("\n")}`;
    return { ok: false, report, changed: false, decisionId: null };
  }
  const hosted = decision.source === "aport";
  const decisionId = hosted ? decision.decisionId : null;
  if (hosted && (typeof decisionId !== "string" || !/^[A-Za-z0-9]/.test(decisionId) || /[^A-Za-z0-9_.-]/.test(decisionId))) {
    return { ok: false, report: report + "\nAPort returned an unusable readiness decision identifier.", changed: false, decisionId: null };
  }

  const promote = prd.status !== "ready";
  const recordDecision = hosted && prdDecision(prd) !== decisionId;
  let next = promote ? withStatus(text, "ready") : text;
  if (recordDecision) next = withFrontmatterKey(next, "aport_decision", decisionId);
  const changed = next !== text;
  try {
    if (changed) replaceTextAtomic(abs, text, next);
    else if (hosted && readText(abs) !== text) {
      throw Object.assign(new Error("brief changed during readiness"), { code: "BRIEF_CHANGED" });
    }
  } catch (error) {
    const reason = error.code === "BRIEF_CHANGED" ? "brief changed during evaluation. Run ready again." : error.code || "write failed";
    return { ok: false, report: report + `\nCould not write readiness to ${abs}: ${reason}`, changed: false, decisionId: null };
  }

  report += hosted ? `\nAPort decision (aport): allow ${decisionId}` : "\nLocal readiness passed. No hosted decision requested.";
  if (!changed) report += "\nFile unchanged.";
  else {
    if (promote) report += "\nStatus set to ready.";
    if (recordDecision) report += "\nAPort decision recorded.";
    report += "\nFile changed. Commit the PRD when you commit the rest of your work.";
  }
  return { ok: true, report, changed, decisionId };
}
