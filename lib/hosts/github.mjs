import { githubDefinition } from "./github_contract.mjs";
// GitHub's transport, credentials, prompt commands and wire-to-domain conversion.
import { repositoryIdentity } from "../repository.mjs";
import { makeGh } from "../gh.mjs";
import { resolveCredential } from "../credential.mjs";
import { actor } from "../host_contract.mjs";
import { githubReviewSummary } from "./github_review_summary.mjs";
import { ACTIONS_STATUS_LIMITS, actionsRepairEvidence, githubCheckOutcome, pendingActionsStatuses } from "./github_actions_status.mjs";

const source = Object.freeze({ host: "github.com", adapter: "github-pull-request" });
const stamp = (record, kind) => ({ source, eventId: String(record.id ?? record.number ?? ""), actor: actor(record.user ?? record.author),
  headSha: record.commit_id ?? record.headRefOid ?? null, createdAt: record.created_at ?? record.createdAt ?? record.submitted_at ?? null,
  updatedAt: record.updated_at ?? record.updatedAt ?? null, kind });
export function normalizeEvent(record, kind) {
  if (!record || record.id == null || (record.state !== "PENDING" && !Number.isFinite(Date.parse(record.submitted_at ?? record.created_at)))) throw new Error(`Incomplete ${kind} record`);
  const reviewSummary = kind === "comment" ? githubReviewSummary(record) : null;
  const structuredReview = kind === "comment" && String(record.body ?? "").includes("codex-review-state:");
  return { ...record, ...stamp(record, kind), at: record.submitted_at ?? record.created_at, reviewId: record.pull_request_review_id ?? null,
    replyTo: record.in_reply_to_id ?? null, ...(structuredReview ? { reviewSummary } : {}) };
}
export function normalizeCheck(record, headSha) {
  const context = record.__typename === "StatusContext";
  const state = context ? record.state : record.status === "COMPLETED" ? record.conclusion : "PENDING";
  if (typeof (context ? record.state : record.status) !== "string" || typeof state !== "string" || !(record.name || record.context)) throw new Error("Incomplete CI record");
  return { ...record, source, actor: actor(record.creator), eventId: String(record.id ?? record.context ?? record.name), headSha,
    name: context ? record.context : record.workflowName ? `${record.workflowName} / ${record.name}` : record.name,
    outcome: githubCheckOutcome(state),
    url: context ? record.targetUrl : record.detailsUrl, runId: String(record.detailsUrl ?? record.targetUrl ?? "").match(/\/actions\/runs\/(\d+)/)?.[1] ?? null,
    createdAt: record.createdAt ?? record.startedAt ?? null, updatedAt: record.completedAt ?? record.createdAt ?? null };
}
// gh pr view aggregates pages. At the first page boundary, verify the aggregate
// independently so a truncated page cannot hide a failing or pending job.
const checkCountQuery = `query($owner:String!, $name:String!, $pr:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$pr) {
      headRefOid
      commits(last:1) { nodes { commit { oid statusCheckRollup { contexts(first:1) { totalCount } } } } }
    }
  }
}`;
const pageSize = 100;
async function checkCount(api, repo, record) {
  if (!Array.isArray(record?.statusCheckRollup) || record.statusCheckRollup.length < pageSize ||
      !Number.isSafeInteger(record.number)) return;
  const [owner, name] = repositoryIdentity(repo).path.split("/");
  const result = await api.json(["api", "--hostname", "github.com", "graphql", "-f", "query=" + checkCountQuery,
    "-f", "owner=" + owner, "-f", "name=" + name, "-F", "pr=" + record.number]);
  const pr = result?.data?.repository?.pullRequest;
  const commit = pr?.commits?.nodes?.[0]?.commit;
  if (result?.errors?.length || !pr?.headRefOid || pr.headRefOid !== record.headRefOid || commit?.oid !== record.headRefOid)
    throw new Error("Incomplete pull request or CI evidence; check count does not match the current head");
  return commit.statusCheckRollup?.contexts?.totalCount;
}

export function normalizePr(record, { full = true, expectedChecks } = {}) {
  if (!record || !Number.isSafeInteger(record.number) || !record.url || !record.headRefOid || !["OPEN", "CLOSED", "MERGED"].includes(record.state) ||
      (full && (!Array.isArray(record.statusCheckRollup) ||
        (record.statusCheckRollup.length >= pageSize && record.statusCheckRollup.length !== expectedChecks)))) throw new Error("Incomplete pull request or CI evidence; preserve the last known state");
  return { ...record, ...stamp(record, "pull-request"), ...(full ? { statusCheckRollup: record.statusCheckRollup.map(c => normalizeCheck(c, record.headRefOid)) } : {}) };
}

export const github = Object.freeze({
  ...githubDefinition,
  credential: (config, options) => resolveCredential(config, options),
  create(options) {
    const api = makeGh(options);
    const reconcile = pendingActionsStatuses({ clock: options?.clock ?? Date, log: options?.log,
      readJobs: (repo, id, attempt) => api.json(["api", "--hostname", "github.com",
        `repos/${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`], { timeout: ACTIONS_STATUS_LIMITS.timeoutMs }),
      read: (repo, id) => api.json(["api", "--hostname", "github.com", `repos/${repo}/actions/runs/${id}`], { timeout: ACTIONS_STATUS_LIMITS.timeoutMs }) });
    const observedPr = async (repo, record) => {
      const expectedChecks = await checkCount(api, repo, record);
      return reconcile(repo, normalizePr(record, { expectedChecks }));
    };
    return { ...api,
      repairCIEvidence: actionsRepairEvidence(path => api.json(["api", "--hostname", "github.com", path],
        { timeout: ACTIONS_STATUS_LIMITS.timeoutMs }), options?.clock),
      prView: async (repo, ...args) => observedPr(repo, await api.prView(repo, ...args)),
      setRecoveryMetadata: async (repo, ...args) => observedPr(repo, await api.setRecoveryMetadata(repo, ...args)),
      prListByHead: async (...args) => {
        const rows = await api.prListByHead(...args);
        if (!Array.isArray(rows) || rows.length >= 30) throw new Error("Incomplete PR list; narrow or recover the branch before retrying");
        return rows.map(r => normalizePr(r, { full: false }));
      },
      prListMine: async (...args) => {
        const rows = await api.prListMine(...args);
        if (!Array.isArray(rows) || rows.length >= 100) throw new Error("Incomplete PR recovery list; recover explicitly by PR URL before retrying");
        return rows.map(r => normalizePr(r, { full: false }));
      },
      ...Object.fromEntries([["reviews", "review"], ["inlineComments", "inline"], ["issueComments", "comment"]].map(([method, kind]) =>
        [method, async (...args) => (await api[method](...args)).map(r => normalizeEvent(r, kind))])),
    };
  },
});
