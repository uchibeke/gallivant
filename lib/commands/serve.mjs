import { workspaceQuery } from "../tracker/query.mjs";
import { acquireCliMutation } from "../daemon.mjs";
// `gallivant serve`: the tracker. One local page showing every entry and every run, with the log tailing live.
//
// Reads remain GET-only. One protected POST queues a local operator request; only the daemon
// applies it through the existing resume and review loop. No shell commands come from the browser.
//
// It binds to 127.0.0.1. Qualified local-plan deployments additionally require scoped operator authentication.
// Legacy local mode is not multi-user isolation; never publish it on 0.0.0.0 without host authentication.
import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { requestControl, lastMessage, validControlRequestId } from "../control.mjs";
import { controlView } from "../tracker/control_view.mjs";
import { divergenceOf, model } from "./status.mjs";
import { divergenceReason } from "../prd.mjs";
import { isOurProcess, alive } from "../run.mjs";
import { executionRunner, executionLive, unsubmittedInitialDispatch } from "../execution.mjs";
import { logWindow } from "../run_log.mjs";
import { executionCapabilities } from "../harness.mjs";
import { redact } from "../execution_io.mjs";
import { readJson } from "../fs.mjs";
import { join } from "node:path";
// `handleFor` from state.mjs is the canonical handle. This file used to spell the rule again with its own fallback,
// and two spellings of one rule is how the canonical one kept the `undefined#3` bug that never showed up here.
import { handleFor } from "../state.mjs";
import { streamRun, sliceRun, TAIL } from "../tracker/stream.mjs";
import { attemptHarness, listRuns, listFlatRuns, runDir, sourceRunDir, validRunId } from "../tracker/runs.mjs";
import { ASSETS, themeOf } from "../tracker/assets.mjs";
import { overviewSnapshot } from "../tracker/overview.mjs";
import { dashboard, runPage, runsPage, page, esc, CSP, GROUPINGS } from "../tracker/pages.mjs";
import { workspaceProjection, workspaceSnapshot, workspaceVerification } from "../tracker/workspace.mjs";
import { reviewActivity } from "../tracker/review.mjs";
import { chainsPage, chainsSnapshot, planApprovalPage } from "../tracker/chains.mjs";
import { chainControl } from "../tracker/chain_controls.mjs";
import { inspectPlan, inspectPlanApproval, planControl, requireLegacyControl, requirePlanTaskControl } from "../dependency_plan_admission.mjs";
import { PLAN_LIMITS } from "../dependency_plan_limits.mjs";
import { planFailure } from "../dependency_plan_anchors.mjs";
import { localPlanPath } from "../dependency_plan_sources.mjs";
import { isPlanReviewId } from "../dependency_plan_registry.mjs";
import { boundPlanOptions, planReferences, planReviewView, planValidationMessage, uploadedPlanInput } from "../tracker/plan_authoring.mjs";
import { planOperator } from "../operator_intent.mjs";
import { intakeCapabilities, inspectIntake, mutateIntake, intakeError } from "../tracker/intake_service.mjs";
import { intakePage, intakeReview } from "../tracker/intake.mjs";
import { healthPage, healthSnapshot } from "../tracker/health_page.mjs";
import { readArtifact, rememberArtifactReview } from "../tracker/artifacts.mjs";
import { approvalFilesRef } from "../tracker/artifact_links.mjs";
import { requestFactoryAccess, scopedTracker, factoryObservations } from "../tracker/factory_access.mjs";
import { factoryCatalog, factoryTaskContext } from "../tracker/factory_projection.mjs";
import { planHref } from "../tracker/factory_links.mjs";
import { taskStore } from "../task_store.mjs";
import { repoNames } from "../config.mjs";
import { at, header } from "../tracker/shell.mjs";

export const DEFAULT_PORT = 8791;
const HOST = "127.0.0.1";
const TOKENS = new WeakMap();
const tokenFor = ctx => {
  if (!TOKENS.has(ctx)) TOKENS.set(ctx, randomBytes(32).toString("hex"));
  return TOKENS.get(ctx);
};
// Check the peer and Host independently: loopback binding alone does not stop DNS rebinding.
const localRequest = req => {
  if (!["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket?.remoteAddress)) return false;
  try {
    const host = req.headers.host;
    const url = new URL(`http://${host}`);
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      && url.host === host && Number(url.port || 80) === req.socket.localPort;
  } catch { return false; }
};

/** Headers every response carries. The CSP is explained in tracker/pages.mjs. */
const SECURITY = {
  "content-security-policy": CSP,
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

const send = (res, code, type, body, cache = "no-store") => { res.writeHead(code, { "content-type": type, "cache-control": cache, ...SECURITY }); res.end(body); };
const html = (res, code, body) => send(res, code, "text/html; charset=utf-8", body);
const json = (res, code, value) => send(res, code, "application/json; charset=utf-8", JSON.stringify(value, null, 2));
const notFound = (res, what, view) => html(res, 404, page({ title: "Page unavailable", theme: view.theme, base: view.base,
  body: `${header(view.base, "Page unavailable", null, view.query, view.home)}<main class="main" id="main" tabindex="-1"><p>${esc(what)}</p><p><a href="${esc(at(view.base, "/", view.query))}">Back to the dashboard</a></p></main>` }));

const liveness = job => job?.execution?.provider && !job.bin ? executionLive(job) : !!job && job.exit === null && isOurProcess(job.pid, job.bin);

/**
 * Every run the tracker knows about: Gallivant's own, plus any flat run trees the caller pointed it at.
 *
 * `ctx.runSources` is a list of `{ label, dir }`. The point of it is that a run folder is a run folder: command
 * center writes the same job.json and job.log under `<project>/.content-pipeline/runs/`, so the same table can show
 * those rows rather than the operator keeping two tabs open. They are listed, never opened: there is no registry to
 * validate an id against outside Gallivant's own tree, so nothing here builds a path from a query string for them.
 */
const allRuns = (ctx, entries, { entry = null } = {}) => {
  const mine = listRuns(ctx.home, entries, { isRunning: liveness, entry, clock: ctx.clock, maxIterations: ctx.config.max_iterations });
  // A filter names a Gallivant entry, and no foreign run belongs to one, so a filtered list is Gallivant's alone.
  if (entry) return mine;
  const theirs = (ctx.runSources || []).flatMap(s => listFlatRuns(s.dir, { source: s.label, isRunning: liveness, clock: ctx.clock }));
  return [...mine, ...theirs].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || b.run.localeCompare(a.run));
};

/** What the URL asks for about presentation: which palette to force, which grouping, and where we are mounted. */
const viewOf = (url, base = "", home = null) => {
  const by = url.searchParams.get("by") || "";
  return {
    theme: themeOf(url.searchParams.get("theme")),
    by: GROUPINGS.includes(by) ? by : GROUPINGS[0],
    // The raw values, so a link out of one page keeps the reader's choices rather than resetting them.
    query: workspaceQuery(Object.fromEntries(url.searchParams)),
    base,
    home,
  };
};

/**
 * Resolve `?id=` to a registry entry. The query string is never joined to a path: an id is accepted only when the
 * registry has it, so a traversal attempt (`../../etc`, `..%2f..`) simply does not match an entry and is a 404.
 */
const entryFrom = (ctx, url) => {
  const id = url.searchParams.get("id") || "";
  const entry = id ? ctx.state.get(id) : null;
  return entry ? { id, entry } : null;
};

/**
 * Which run a page or a stream is about: `?run=` when the reader picked one from the runs list, otherwise the run
 * this entry last dispatched. A `?run=` that is not a valid run id, or that names no folder, is refused rather than
 * silently falling back to the current run, because a reader following a link deserves to know it was wrong.
 */
const runFor = (ctx, id, wanted) => {
  const runner = executionRunner(ctx, id);
  if (wanted && !validRunId(wanted)) return null;
  const job = wanted ? runner.read(wanted) : runner.current();
  if (!job) return null;
  const entry = ctx.state.get(id);
  const current = !wanted || job.id === entry?.last?.run ? entry?.harness : null;
  return { id: job.id, exit: job.exit, running: wanted ? liveness(job) : job.running,
    startedAt: job.startedAt, endedAt: job.endedAt, execution: job.execution, harness: attemptHarness(job, current),
    session: job.sessionId ?? job.session };
};

/**
 * Which run directory a log request is about, or null.
 *
 * The two log routes (the live stream and the history window) address a run exactly the same way, so they resolve it
 * the same way, here, once. Two spellings of one rule is how a traversal gets into the second one after the first is
 * fixed: a run from a configured flat tree is addressed by its source label, matched against the configured list; one
 * of Gallivant's own is addressed by a registry entry id and a run id, and the directory is rebuilt from those rather
 * than from the query string. Nothing a query string contains is ever joined to a path as given.
 */
const logDirFor = (ctx, url) => {
  const source = url.searchParams.get("source") || "";
  const wanted = url.searchParams.get("run") || "";
  if (source) {
    const dir = sourceRunDir(ctx.runSources, source, wanted);
    return dir ? { dir, isRunning: job => !!job && job.exit === null && alive(job.pid) } : null;
  }
  const hit = entryFrom(ctx, url);
  if (!hit) return null;
  const run = runFor(ctx, hit.id, wanted);
  if (!run) return null;
  const dir = runDir(ctx.home, ctx.state.entries(), hit.id, run.id);
  return dir ? { dir, id: hit.id, runId: run.id, isRunning: liveness } : null;
};

const workspaceFor = (ctx, { id, entry }, run, row, access) => {
  const runner = executionRunner(ctx, id);
  const observations = factoryObservations(ctx, access, { planId: entry.plan?.instanceId ?? null });
  const factory = factoryTaskContext(access, { ...observations, id, entry, presentation: row.presentation });
  const sanitize = value => {
    for (const runId of new Set([run?.id, entry.last?.run].filter(validRunId))) {
      if (runner.sanitize) value = runner.sanitize(value, runId);
    }
    return redact(value);
  };
  return sanitize(workspaceProjection({ id, entry, run, presentation: row.presentation, factory, divergence: row.divergence,
    capabilities: runner.capabilities, now: observations.now, sanitize }));
};

// Shared loopback, origin, token and bounded JSON boundary for controls.
async function protectedInput(ctx, req, res, { planUpload = false } = {}) {
  if (!localRequest(req) || req.headers.origin !== `http://${req.headers.host}`
    || req.headers["x-gallivant-token"] !== tokenFor(ctx)) return json(res, 403, { error: "Open this page on localhost and reload before trying again." });
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") return json(res, 415, { error: "JSON required" });
  const chunks = [];
  const limit = 32768;
  // JSON escapes can expand the UTF-8 manifest up to six times on the wire.
  const maximum = planUpload ? PLAN_LIMITS.sourceBytes * 6 + limit : limit;
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > maximum) return json(res, 413, { error: "Request too large" });
    chunks.push(Buffer.from(chunk));
  }
  let input;
  try { input = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { return json(res, 400, { error: "Invalid JSON" }); }
  if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Invalid request" });
  if (size > limit && !Object.hasOwn(input, "manifest")) return json(res, 413, { error: "Request too large" });
  return input;
}

const planContext = (ctx, req) => {
  const planAuthority = ctx.planOperatorForRequest?.(req);
  return ctx.localPlans?.enabled ? { ...ctx, ...ctx.localPlans.planContext(planAuthority) } : { ...ctx, planAuthority };
};
const approvalSelector = url => {
  const ids = url.searchParams.getAll("approval");
  return ids.length === 1 && isPlanReviewId(ids[0]) ? ids[0] : "";
};

const SESSION_VIEWS = new Set(["/", "/tasks", "/plans", "/chains", "/runs", "/system"]);
function sessionView(path) {
  if (["/api/overview", "/api/session", "/api/status"].includes(path)) return "/";
  if (["/health", "/api/system-health"].includes(path)) return "/system";
  if (["/run", "/api/artifact"].includes(path) || path.startsWith("/api/run/")) return "/tasks";
  const target = path.startsWith("/api/") ? path.slice(4) : path;
  return SESSION_VIEWS.has(target) ? target : null;
}
function trackerLoginLink(ctx, base, target, approval = "") {
  return ctx.hostLoginPath
    ? at("", ctx.hostLoginPath, {}, { returnTo: at(base, approval ? "/plans" : target, {}, { approval }) })
    : at(base, "/plan-session", {}, { return: approval ? "" : target, approval });
}
function trackerSignInRequired(ctx, res, path, view, target, approval = "") {
  const error = "Your dashboard login is missing, expired or revoked.";
  const link = trackerLoginLink(ctx, view.base, target, approval);
  const help = ctx.hostLoginPath
    ? "Use a host account with an explicit grant for this workspace."
    : "Run <code>gallivant plan login --repo OWNER/REPO</code>. Enter <code>operator</code> as the username and the returned session as the password.";
  const content = `<main class="main" id="main" tabindex="-1" aria-labelledby="tracker-sign-in-heading">
<h1 id="tracker-sign-in-heading">Sign in required</h1><p>${error}</p>
<p><a class="header-action" href="${esc(link)}">Sign in to Gallivant</a></p><p>${help}</p></main>`;
  if (path.startsWith("/api/")) json(res, 401, { code: "TRACKER_SIGN_IN_REQUIRED", error, content });
  else html(res, 401, page({ title: "Sign in required", base: view.base, theme: view.theme, body: content }));
  return true;
}
const canSignOut = session => session?.kind === "browser" || session?.kind === "host";
function planApiError(ctx, res, error, { workspace = false } = {}) {
  const code = error.code;
  if (code === "PLAN_QUALIFICATION") return json(res, 403, { code, error: "Local plan authority is unavailable. Run plan setup --check on the coordinator host." });
  if (["PLAN_AUTHORITY", "PLAN_MISSING", "PLAN_ANCHOR"].includes(code)) {
    return json(res, 403, { code: "PLAN_AUTHORITY", error: "The plan or producer is unavailable or access is not authorized." });
  }
  if (["PLAN_INPUT", "PLAN_REQUEST", "PLAN_CONTROL", "PLAN_STALE", "PLAN_EXPIRED", "PLAN_CONSENT",
    "PLAN_CONFLICT", "PLAN_CYCLE", "PLAN_LIMIT", "TASK_RUNTIME_PIN"].includes(code)) {
    return json(res, ["PLAN_INPUT", "PLAN_REQUEST"].includes(code) ? 400 : 409, { code, error: redact(error.message) });
  }
  if (workspace) return json(res, 409, { code: "PLAN_PREVIEW", error: planValidationMessage(error) ??
    "Review unavailable. Check the approved ready briefs, repository/base and route bindings with the operator, then preview again." });
  ctx.log?.warn?.(`Plan review unavailable: ${error.message}`);
  return json(res, 409, { error: "Plan review unavailable. Inspect the approved sources, host and policy bindings with the operator CLI." });
}

// The existing status model supplies the same saved observations and local
// run metadata the CLI and task detail already use. The factory index adds
// pre-registration work without opening any attempt or querying a host.
function workspaceModel(ctx, { access }) {
  const m = model(ctx);
  const repos = new Set(repoNames(ctx.config));
  let intakes = [], intakeUnavailable = false;
  if (!access.protectedReads) {
    try { intakes = taskStore(ctx.home).list().filter(intake => repos.has(intake.repo)); }
    catch { intakeUnavailable = true; }
  }
  const taskRows = [...m.needs_you, ...m.running, ...m.done];
  return { ...m, factory: factoryCatalog(access, { ...factoryObservations(ctx, access), taskRows, intakes, intakeUnavailable }) };
}

const intakeRestricted = "This workspace identity cannot use local intake. Use the authorized intake service or operator CLI.";

function taskControlView(access, id, entry, run, capabilities, options = {}) {
  const view = controlView(entry, run, capabilities, options);
  let canSubmit = false;
  for (const action of ["message", "resume", "recheck", "cancel"]) {
    const authorized = access.taskControl(id, entry, action);
    canSubmit ||= authorized;
    if (!authorized) view.controls[action] = false;
  }
  if (options.briefChanged) {
    view.gate = "Review the approved brief and sources before continuing the agent.";
    view.controls.resume = view.controls.message = false;
  }
  if (!view.controls.message) view.controls.interrupt = false;
  return { ...view, canSubmit };
}

// The route table, keyed by method and path, as in command-center's server.mjs. Anything not listed is a 404, and
// GET never changes state; protected writes use the canonical task and chain services.
export const routes = {
  "GET /api/session": (ctx, req, res, _url, v) => {
    if (!ctx.localPlans?.enabled) return json(res, 200, { canSignOut: false });
    const session = ctx.localPlans.sessionForRequest(req);
    if (!session) return trackerSignInRequired(ctx, res, "/api/session", v, "/");
    json(res, 200, { kind: session.kind ?? "api", expiresAt: session.expiresAt,
      canSignOut: canSignOut(session), token: tokenFor(ctx) });
  },
  "POST /api/session/logout": async (ctx, req, res) => {
    const input = await protectedInput(ctx, req, res);
    if (!input) return;
    if (Object.keys(input).length) return json(res, 400, { error: "Unexpected sign-out fields." });
    if (!ctx.localPlans?.revokeRequestSession(req)) return json(res, 403, { error: "No revocable browser login is active." });
    json(res, 200, { signedOut: true });
  },
  "GET /": (ctx, _req, res, _url, v) => html(res, 200, dashboard(workspaceModel(ctx, v), { clock: ctx.clock, ...v })),
  "GET /tasks": (ctx, _req, res, _url, v) => html(res, 200, dashboard(workspaceModel(ctx, v), { clock: ctx.clock, ...v, surface: "tasks" })),
  "GET /health": (ctx, _req, res, _url, v) => html(res, 200, healthPage(ctx, v)),
  "GET /system": (ctx, _req, res, _url, v) => html(res, 200, healthPage(ctx, v)),
  "GET /api/system-health": (ctx, _req, res, _url, v) => json(res, 200, healthSnapshot(ctx, v)),

  "GET /api/artifact": (ctx, req, res, url, v) => {
    if (!localRequest(req) || req.headers["sec-fetch-site"] === "cross-site") return json(res, 403, { error: "File unavailable within this workspace." });
    const fields = ["artifact", "artifactAt", "id", "task", "plan", "node", "chain", "milestone", "approval"];
    if (url.search.length > 8192 || [...url.searchParams.keys()].some(key =>
      !fields.includes(key) || url.searchParams.getAll(key).length !== 1)) return json(res, 400, { error: "Invalid file selector." });
    const origin = `${req.socket.encrypted ? "https" : "http"}://${req.headers.host}`;
    const result = readArtifact(ctx, v.access, Object.fromEntries(url.searchParams), origin);
    return result ? json(res, 200, result) : json(res, 404, { error: "File unavailable within this workspace." });
  },

  "GET /task/new": (ctx, req, res, url, v) => {
    if (!localRequest(req)) return json(res, 403, { error: "Open intake on localhost." });
    if (v.access.protectedReads) return json(res, 403, { error: intakeRestricted });
    let task = null, error = null;
    try { if (url.searchParams.has("task")) task = inspectIntake(ctx, { taskId: url.searchParams.get("task") }); }
    catch (e) { error = intakeError(e).error; }
    html(res, 200, intakePage({ ...v, task, error, capabilities: intakeCapabilities(ctx), token: v.controlToken(),
      instance: createHash("sha256").update(ctx.home).digest("hex").slice(0, 24) }));
  },
  "GET /api/task/intake": (ctx, req, res, url, v) => {
    if (!localRequest(req)) return json(res, 403, { error: "Open intake on localhost." });
    if (v.access.protectedReads) return json(res, 403, { error: intakeRestricted });
    try {
      const task = inspectIntake(ctx, Object.fromEntries(url.searchParams));
      json(res, 200, { task, content: intakeReview(task, v) });
    } catch (error) { json(res, 409, intakeError(error)); }
  },
  ...Object.fromEntries(["prepare", "answer", "resume", "validate", "start"].map(action => [`POST /api/task/intake/${action}`, async (ctx, req, res, _url, v) => {
    const input = await protectedInput(ctx, req, res);
    if (!input) return;
    if (ctx.planOperatorForRequest) return json(res, 403, { error: intakeRestricted });
    try {
      const owner = acquireCliMutation(ctx.home);
      try {
        const task = await mutateIntake(ctx, action, input, owner);
        json(res, 200, { task, content: intakeReview(task, v) });
      } finally { owner.release(); }
    } catch (error) { json(res, 409, intakeError(error)); }
  }])),

  ...Object.fromEntries(["/chains", "/plans"].flatMap(path => [
    [`GET ${path}`, (ctx, _req, res, url, v) => html(res, 200, path === "/plans" && url.searchParams.has("approval")
      ? planApprovalPage({ ...v, requestId: approvalSelector(url), controlToken: v.access.operator ? v.controlToken() : null,
        signInHref: ctx.localPlans?.enabled && !v.access.operator && approvalSelector(url) &&
          trackerLoginLink(ctx, v.base, "/plans", approvalSelector(url)) })
      : chainsPage(ctx, { ...v, legacy: path === "/chains", controlToken: v.controlToken() }))],
    [`GET /api${path}`, (ctx, req, res, _url, v) => json(res, 200, chainsSnapshot(ctx, { ...v, legacy: path === "/chains", authorized: localRequest(req) }))],
  ])),
  "POST /api/chain/control": async (ctx, req, res, url) => {
    const input = await protectedInput(ctx, req, res);
    if (!input) return;
    const name = url.searchParams.get("chain") || "";
    const chain = ctx.state.getChain(name);
    if (!chain) return ctx.planOperatorForRequest ? planApiError(ctx, res, { code: "PLAN_MISSING" }) : json(res, 404, { error: "Unknown chain." });
    if (ctx.planOperatorForRequest) {
      try { requireLegacyControl(planContext(ctx, req), chain.repo, `chain/${input.action}`, { chain: name }); }
      catch (error) { return planApiError(ctx, res, error); }
    }
    try {
      const owner = acquireCliMutation(ctx.home);
      try { json(res, 200, redact(await chainControl(ctx, name, input))); }
      finally { owner.release(); }
    } catch (error) {
      // Source parser/host errors may contain file contents or private paths.
      const safe = /^(?:Invalid chain control|Chain (?:changed|is)|chain (?:changed|or inputs changed)|Request identity|A start claim|No undispatched|Retry is|Only active|This namespace|Use the manifest-aware|another .*task mutation)/i.test(error.message);
      json(res, 409, { error: safe ? redact(error.message) : "Recovery review unavailable. Check repository and task identity, approved base, ready briefs and sources with the CLI, then review again. No changes were accepted." });
    }
  },
  "GET /api/plan": (ctx, req, res, url, v) => {
    if (!localRequest(req)) return json(res, 403, { error: "Open this workspace on localhost." });
    try { json(res, 200, redact(inspectPlan(planContext(ctx, req), url.searchParams.get("plan"), v.query))); }
    catch (error) { planApiError(ctx, res, error); }
  },
  "GET /api/plan/references": (ctx, req, res, url, v) => {
    if (!localRequest(req) || !v.access.operator) return planApiError(ctx, res, { code: "PLAN_AUTHORITY" });
    try { json(res, 200, planReferences(ctx, v.access, url.searchParams)); }
    catch (error) { planApiError(ctx, res, error, { workspace: true }); }
  },
  "GET /api/plan/approval": (ctx, req, res, url, v) => {
    if (!localRequest(req) || req.headers["sec-fetch-site"] === "cross-site") return planApiError(ctx, res, { code: "PLAN_AUTHORITY" });
    try {
      const result = inspectPlanApproval(planContext(ctx, req), approvalSelector(url), v.base);
      json(res, 200, redact({ ...result, ...(result.proposal ? { artifact: approvalFilesRef(result.requestId, result.revision) } : {}) }));
    } catch (error) { planApiError(ctx, res, error, { workspace: true }); }
  },
  "POST /api/plan/control": async (ctx, req, res, _url, v) => {
    const body = await protectedInput(ctx, req, res, { planUpload: true });
    if (!body) return;
    const { manifest, file, workspace, ...command } = body;
    const workspaceView = workspace === true || manifest !== undefined;
    try {
      const scoped = planContext(ctx, req);
      if (Object.hasOwn(command, "input") || manifest !== undefined && file !== undefined ||
          workspace !== undefined && workspace !== true || workspaceView && file !== undefined) {
        throw planFailure("PLAN_REQUEST", "Invalid plan control request.");
      }
      let sourceMode;
      if (manifest !== undefined) {
        const operator = planOperator(scoped.state.file, scoped.planAuthority);
        command.input = uploadedPlanInput(ctx, operator, manifest, { receiptOnly: command.stage === "reconcile" });
        sourceMode = "upload";
      } else if (file !== undefined) {
        if (!ctx.planInputs?.directory) return json(res, 403, { error: "Plan source review requires an operator-approved directory." });
        const bound = Array.isArray(ctx.planInputs.bindings);
        const options = bound
          ? boundPlanOptions(ctx, planOperator(scoped.state.file, scoped.planAuthority))
          : ctx.planInputs;
        command.input = { file: localPlanPath(file, "plan file"), options };
        sourceMode = bound ? "bound" : "file";
      }
      let artifact;
      const onReview = (review, capture) => {
        const operator = planOperator(scoped.state.file, scoped.planAuthority);
        artifact = rememberArtifactReview(ctx, operator, command, review, capture);
      };
      const result = await planControl(scoped, command, { onReview, sourceMode, base: v.base,
        consentFor: intent => ctx.planApprovalConsentForRequest?.(req, intent) });
      json(res, 200, redact({ ...(workspaceView ? planReviewView(result) : result), ...(artifact ? { artifact } : {}) }));
    } catch (error) { planApiError(ctx, res, error, {
      workspace: workspaceView || ["save", "approve", "approve-tool", "reconcile-review"].includes(command.stage),
    }); }
  },
  "POST /api/ci-timing": async (ctx, req, res) => {
    const input = await protectedInput(ctx, req, res);
    if (!input) return;
    try {
      const operator = ctx.planOperatorForRequest?.(req);
      if (!operator || !ctx.deferredCI) return json(res, 403, { error: "Use the authenticated CI timing operator ingress." });
      json(res, 200, redact(await ctx.deferredCI.command(ctx, operator, input)));
    }
    catch (error) { json(res, ["PLAN_AUTHORITY", "CI_AUTHORITY"].includes(error.code) ? 403 : 409, {
      error: String(error.code || "").startsWith("CI_") ? redact(error.message) : "Inspect the pilot's GitHub access and the saved activation receipts.",
    }); }
  },

  "GET /runs": (ctx, _req, res, url, v) => {
    const entries = ctx.state.entries();
    const filter = url.searchParams.get("entry") || "";
    // A filter naming an entry the registry does not have lists nothing rather than everything, so a stale link
    // never quietly widens what it shows.
    const known = filter && entries.some(([id]) => id === filter);
    const rows = filter && !known ? [] : allRuns(ctx, entries, { entry: filter || null });
    // The run the reader picked in the sidebar, matched against the rows already listed rather than resolved from
    // the query string, so `open` can name nothing that is not on this page anyway.
    const want = url.searchParams.get("open") || "", from = url.searchParams.get("source") || "";
    const open = want ? rows.find(r => r.run === want && (r.source || "") === from) || null : null;
    html(res, 200, runsPage(rows, { entry: filter, open, ...v }));
  },

  "GET /run": (ctx, req, res, url, v) => {
    const hit = entryFrom(ctx, url);
    if (!hit) {
      const target = url.searchParams.get("id");
      if (target && !url.searchParams.has("run")) {
        const future = factoryCatalog(v.access).tasks.filter(task => task.id === target && task.plan && !task.registered);
        if (future.length === 1) {
          res.writeHead(302, { location: planHref(v.base, v.query, future[0].plan), "cache-control": "no-store", ...SECURITY }); return res.end();
        }
      }
      return notFound(res, "This task is unavailable or access is outside this workspace’s scope.", v);
    }
    const { id, entry } = hit;
    const wanted = url.searchParams.get("run") || "";
    const run = runFor(ctx, id, wanted);
    if (wanted && !run) return notFound(res, "No such run for that entry.", v);
    // The divergence comes off the model's own row rather than being recomputed here: the model is built for this
    // response anyway, and one comparison per request beats two that could disagree.
    const m = model(ctx);
    const row = [...m.needs_you, ...m.running, ...m.done].find(r => r.id === id) || null;
    let initialLaunch = false;
    try { initialLaunch = !!unsubmittedInitialDispatch(entry, executionRunner(ctx, id)); } catch { /* Unresolved or stopped ownership cannot enable a launch control. */ }
    const runner = executionRunner(ctx, id);
    html(res, 200, runPage({ clock: ctx.clock, id, entry, handle: handleFor(id, entry), run, initialLaunch,
      controlContext: taskControlView(v.access, id, entry, runner.current(), runner.capabilities, { initialLaunch, briefChanged: !!row.divergence }),
      controlInstance: createHash("sha256").update(ctx.home).digest("hex").slice(0, 24),
      maxIterations: ctx.config.max_iterations, model: m, workspace: workspaceFor(ctx, hit, run, row, v.access), attempts: listRuns(ctx.home, [[id, entry]], { limit: 12, isRunning: liveness, clock: ctx.clock, maxIterations: ctx.config.max_iterations }), divergence: row?.divergence ?? null, ...v, controlToken: v.controlToken() }));
  },

  "GET /api/run/workspace": (ctx, _req, res, url, v) => {
    const hit = entryFrom(ctx, url);
    if (!hit) return json(res, 404, { error: "Task unavailable in this workspace." });
    const wanted = url.searchParams.get("run") || "";
    const run = !wanted && url.searchParams.get("attempt") === "none" ? null : runFor(ctx, hit.id, wanted);
    if (wanted && !run) return json(res, 404, { error: "Selected attempt unavailable; last snapshot retained." });
    const m = model(ctx, { taskId: hit.id });
    const row = [...m.needs_you, ...m.running, ...m.done].find(row => row.id === hit.id);
    const w = workspaceFor(ctx, hit, run, row, v.access);
    json(res, 200, workspaceSnapshot(w, { ...v, clock: ctx.clock || Date }));
  },

  "GET /api/run/control": (ctx, _req, res, url, v) => {
    const hit = entryFrom(ctx, url);
    if (!hit) return json(res, 404, { error: "unknown entry" });
    const runner = executionRunner(ctx, hit.id), run = runner.current();
    let resumable = Boolean(hit.entry.session);
    try { resumable ||= Boolean(unsubmittedInitialDispatch(hit.entry, runner)); } catch { /* Unresolved ownership cannot enable a launch control. */ }
    const requestId = url.searchParams.get("requestId");
    if (requestId !== null && !validControlRequestId(requestId)) return json(res, 400, { error: "Invalid control request identity." });
    const view = taskControlView(v.access, hit.id, hit.entry, run, runner.capabilities, {
      initialLaunch: resumable && !hit.entry.session, briefChanged: !!divergenceReason(divergenceOf(ctx, hit.id, hit.entry)),
    });
    const request = requestId && [hit.entry.control, ...(hit.entry.control_history || [])].find(c => c?.id === requestId);
    const snapshot = { control: hit.entry.control || null, ...(requestId ? { requestId, request: request || null } : {}),
      lastMessage: lastMessage(hit.entry), state: hit.entry.state, reason: hit.entry.reason, ...view };
    json(res, 200, run && runner.sanitize ? runner.sanitize(snapshot, run.id) : redact(snapshot));
  },

  "GET /api/run/review-activity": (ctx, _req, res, url) => {
    const id = url.searchParams.get("id") || "";
    const entry = id && (ctx.state.reviewActivityEntry ? ctx.state.reviewActivityEntry(id) : ctx.state.get(id));
    if (!entry) return json(res, 404, { error: "unknown entry" });
    json(res, 200, reviewActivity(entry));
  },

  "POST /api/run/control": async (ctx, req, res, url) => {
    const input = await protectedInput(ctx, req, res);
    if (!input) return;
    const hit = entryFrom(ctx, url);
    if (!hit) return ctx.planOperatorForRequest ? planApiError(ctx, res, { code: "PLAN_MISSING" }) : json(res, 404, { error: "unknown entry" });
    if (hit.entry.plan && !ctx.planOperatorForRequest) return json(res, 404, { error: "unknown entry" });
    if (Object.keys(input).some(key => !["action", "note", "interrupt", "requestId"].includes(key))) return json(res, 400, { error: "Unknown control field." });
    try {
      if (hit.entry.plan) requirePlanTaskControl(planContext(ctx, req), hit.entry.plan, input.action);
      else if (ctx.planOperatorForRequest) requireLegacyControl(planContext(ctx, req), hit.entry.repo, `task/${input.action}`, { task: hit.id });
    } catch (error) { return planApiError(ctx, res, error); }
    try {
      const owner = acquireCliMutation(ctx.home);
      try { json(res, 202, requestControl(ctx, { handle: hit.id, action: input.action, note: input.note, interrupt: input.interrupt, requestId: input.requestId })); }
      finally { owner.release(); }
    }
    catch (e) { json(res, 409, { error: e.message }); }
  },

  // The stylesheet and the script, served rather than inlined so the CSP needs no nonce and no hash. They cannot
  // change under a running server, so they are the one thing here worth caching in the browser.
  "GET /tracker.css": (_ctx, _req, res) => send(res, 200, ASSETS["/tracker.css"].type, ASSETS["/tracker.css"].body, "max-age=60"),
  "GET /tracker.js": (_ctx, _req, res) => send(res, 200, ASSETS["/tracker.js"].type, ASSETS["/tracker.js"].body, "max-age=60"),

  "GET /api/overview": (ctx, _req, res, _url, v) => json(res, 200, overviewSnapshot(workspaceModel(ctx, v), { ...v, clock: ctx.clock || Date })),
  "GET /api/tasks": (ctx, _req, res, _url, v) => json(res, 200, overviewSnapshot(workspaceModel(ctx, v), { ...v, clock: ctx.clock || Date, surface: "tasks" })),
  "GET /api/status": (ctx, _req, res, _url, v) => {
    if (v.access.protectedReads) return json(res, 200, overviewSnapshot(workspaceModel(ctx, v), { ...v, clock: ctx.clock || Date }).factory);
    json(res, 200, model(ctx));
  },
  "GET /api/capabilities": (_ctx, _req, res) => json(res, 200, { version: 1, providers: executionCapabilities() }),

  "GET /api/runs": (ctx, _req, res, url) => {
    const filter = url.searchParams.get("entry") || "";
    json(res, 200, { runs: allRuns(ctx, ctx.state.entries(), { entry: filter || null }) });
  },

  // The live log of a run, as server-sent events.
  //
  // The path is /output rather than /log on purpose. "log?id=" has the shape of a tracking pixel, and content
  // blockers that filter on the URL (uBlock Origin Lite's default rules, via declarativeNetRequest) reject it
  // inside the browser before the request is sent: Chrome reports blocked:other, the server sees nothing at all,
  // and the pane waits on a stream that was never opened. Ordinary fetches to /api/run/status are untouched, which
  // is what made this look like a streaming bug rather than a blocked request.
  "GET /api/run/output": (ctx, req, res, url) => {
    const hit = logDirFor(ctx, url);
    if (!hit) return json(res, 404, { error: "unknown run" });
    const initial = ctx.localPlans?.sessionForRequest(req);
    const authorize = () => {
      const current = ctx.localPlans.sessionForRequest(req);
      return Boolean(initial && current && initial.kind === current.kind && initial.sessionId === current.sessionId &&
        initial.repositories.every(repo => current.repositories.includes(repo)));
    };
    streamRun(res, hit.dir, { req, isRunning: hit.isRunning,
      ...(ctx.localPlans?.enabled ? { authorize } : {}) });
  },

  // A window of a run's log, older than what the pane is already showing. A read, not a stream, so it is its own
  // path rather than a mode of /output: the tail on open exists because thousands of lines as individual
  // server-sent events stall the browser until it drops the connection, and answering "give me the previous 400" as
  // one JSON body is the shape that does not have that problem. Same addressing and the same validation as /output,
  // through the same `logDirFor`, so a traversal that fails on one fails on the other by construction.
  //
  // `?before=<id>` is the id of the oldest line the pane has, so the answer is the window before it, and `before` in
  // the answer is how many lines are older still. No `before` means the window the tail did not show.
  "GET /api/run/history": (ctx, _req, res, url) => {
    const hit = logDirFor(ctx, url);
    if (!hit) return json(res, 404, { error: "unknown run" });
    const raw = url.searchParams.get("before");
    // A non-numeric `before` is not a request for the start of the file, it is a broken link, and answering it with
    // the first 400 lines would look like the feature working. Absent is the one case that means "the default".
    if (raw !== null && !/^-?\d+$/.test(raw)) return json(res, 400, { error: "before must be a line number" });
    json(res, 200, { run: url.searchParams.get("run") || "", tail: TAIL, ...sliceRun(hit.dir, { end: raw === null ? null : Number(raw) }) });
  },

  // Kept so an old bookmark or a copied URL still resolves.
  "GET /api/run/log": (_ctx, _req, res, url, v) => { res.writeHead(302, { location: `${v.base}/api/run/output${url.search || ""}`, ...SECURITY }); res.end(); },

  "GET /api/run/status": (ctx, _req, res, url) => {
    const hit = entryFrom(ctx, url);
    if (!hit) return json(res, 404, { error: "unknown entry" });
    const run = runFor(ctx, hit.id, url.searchParams.get("run") || "");
    if (!run) return json(res, 404, { error: "no run" });
    const window = logWindow(executionRunner(ctx, hit.id).dirOf(run.id));
    json(res, 200, { entry: hit.id, run: run.id, running: run.running, exit: run.exit, lines: window.total, last: window.lines.at(-1) || "", ...(window.gap ? { gap: window.gap } : {}) });
  },
  "GET /api/run/result": (ctx, _req, res, url) => {
    const hit = logDirFor(ctx, url);
    if (!hit) return json(res, 404, { error: "unknown run" });
    const result = readJson(join(hit.dir, "result.json"));
    if (!result) return json(res, 404, { error: "result has not been collected" });
    // Private results retain exact ownership and artifacts. Public responses
    // use the summary and the run's supplied-secret redaction, never payloads.
    const artifacts = (Array.isArray(result.artifacts) ? result.artifacts.slice(0, 100)
      : Array.isArray(result.files) ? result.files.slice(0, 100).map(f => ({ path: f.path, hash: f.afterHash })) : [])
      .map(f => ({ path: f.path, hash: f.hash }));
    const execution = hit.id ? executionRunner(ctx, hit.id) : null;
    const verification = readJson(join(hit.dir, "verification.json"));
    const publication = readJson(join(hit.dir, "result-application.json"));
    // The workspace needs artifact metadata, never outcome prose, verification
    // logs or private provider payloads. Keep the existing full evidence link.
    if (url.searchParams.get("view") === "summary") {
      const bounded = v => typeof v === "string" ? (execution?.sanitize ? execution.sanitize(v, hit.runId) : redact(v)).slice(0, 256) : null;
      const verify = workspaceVerification(verification, publication);
      const summary = { version: result.version, taskId: bounded(result.taskId), runId: bounded(result.runId),
        artifacts: artifacts.map(f => ({ path: bounded(f.path), hash: bounded(f.hash) })), ...(verify ? { verification: verify } : {}) };
      return json(res, 200, execution?.sanitize ? execution.sanitize(summary, hit.runId) : redact(summary));
    }
    if (Array.isArray(publication?.paths)) publication.paths = artifacts.map(f => f.path);
    const outcome = execution?.outcome?.(hit.runId, { savedOnly: true }) ?? result.outcome;
    const view = { version: result.version, taskId: result.taskId, runId: result.runId, inputHead: result.inputHead ?? null,
      providerJobId: result.providerJobId ?? null, sessionId: result.sessionId ?? null, turnId: result.turnId ?? null,
      outcome, artifacts, publication, verification };
    json(res, 200, execution?.sanitize ? execution.sanitize(view, hit.runId) : redact(view));
  },
};

/**
 * Route one request. Exported so the tests can drive every handler with fake request and response objects, and so a
 * host server can delegate a prefix to it (see `mount`).
 *
 * `base` is the mount path to strip from the request and to put back on every URL the pages emit. Empty means this
 * tracker owns the origin, which is what `gallivant serve` does.
 */
export function handle(ctx, req, res, { base = "", home = null } = {}) {
  const url = new URL(req.url, `http://${HOST}`);
  // Under a mount, `/gallivant/runs` is this router's `/runs`, and `/gallivant` itself is its `/`.
  const path = base && url.pathname.startsWith(base) ? url.pathname.slice(base.length) || "/" : url.pathname;
  if (path === "/session-signed-out" && req.method === "GET" && ctx.localPlans?.enabled) return html(res, 200, page({ title: "Signed out", base,
    body: `<main class="main" id="main" tabindex="-1"><h1>Signed out of Gallivant</h1><p>Agent work continues independently.</p><a href="${esc(trackerLoginLink(ctx, base, "/"))}">Sign in again</a></main>` }));
  if (path === "/plan-session" && ctx.localPlans?.enabled) return trackerSession(ctx, req, res, base);
  const route = routes[`${req.method} ${path}`];
  const view = viewOf(url, base, home);
  const approvalPage = req.method === "GET" && path === "/plans" && url.searchParams.has("approval");
  const target = req.method === "GET" && !approvalPage ? sessionView(path) : null;
  const signInRequired = () => target && trackerSignInRequired(ctx, res, path, view, target);
  if (!route) return path.startsWith("/api/") ? json(res, 404, { error: "not found" }) : notFound(res, `No page at ${esc(url.pathname)}.`, view);
  const failed = e => {
    ctx.log?.warn?.(`serve ${req.method} ${url.pathname}: ${e.message}`);
    // The reader gets the status, never the exception text: a message can carry a path or a token, and this page is
    // the one thing in Gallivant a browser renders.
    if (res.headersSent) return res.end();
    return path.startsWith("/api/")
      ? json(res, 500, { error: "internal error" })
      : html(res, 500, page({ title: "Workspace unavailable", base: view.base, theme: view.theme,
        body: `${header(view.base, "Workspace unavailable", null, view.query, view.home)}<main class="main" id="main" tabindex="-1"><p>Saved observations could not be loaded. Retry this view or check the coordinator diagnostics.</p></main>` }));
  };
  const dispatch = () => {
    const workspaceRead = req.method === "GET" && !Object.hasOwn(ASSETS, path) &&
      !["/api/session", "/api/plan", "/api/plan/approval", "/api/capabilities", "/api/run/log"].includes(path);
    if (workspaceRead) {
      view.access = requestFactoryAccess(ctx, req);
      if (ctx.localPlans?.enabled && !view.access.operator && signInRequired()) return;
      view.controlToken = () => localRequest(req) ? tokenFor(ctx) : null;
      if (!path.startsWith("/api/") && view.access.operator && canSignOut(ctx.localPlans?.sessionForRequest(req))) {
        view.accountToken = view.controlToken();
      }
    }
    const result = route(workspaceRead && path !== "/api/artifact" ? scopedTracker(ctx, view.access) : ctx, req, res, url, view);
    return result?.catch ? result.catch(failed) : result;
  };
  try {
    if (ctx.localPlans && req.method === "POST" && !ctx.localPlans.enabled) ctx.localPlans.assertLegacyContext();
    if (ctx.localPlans?.enabled && !Object.hasOwn(ASSETS, path)) {
      if (!localRequest(req)) return planApiError(ctx, res, { code: "PLAN_AUTHORITY" });
      // Basic credentials learned in the mount apply inside its trailing-slash path.
      if (base && req.method === "GET" && url.pathname === base) {
        res.writeHead(302, { ...SECURITY, "cache-control": "no-store", location: `${base}/${url.search}` });
        return res.end();
      }
      const authorized = ctx.localPlans.sessionForRequest(req);
      if (req.method === "POST" && !authorized) return planApiError(ctx, res, { code: "PLAN_AUTHORITY" });
      if (!authorized && signInRequired()) return;
      if (path === "/api/session/logout") return dispatch();
      if (authorized) return ctx.localPlans.refresh().then(dispatch, error =>
        approvalPage ? dispatch() : planApiError(ctx, res, error)).catch(failed);
    }
    return dispatch();
  } catch (e) { return e.code === "PLAN_QUALIFICATION" ? planApiError(ctx, res, e) : failed(e); }
}

async function trackerSession(ctx, req, res, base) {
  if (req.method !== "GET" || !localRequest(req)) return planApiError(ctx, res, { code: "PLAN_AUTHORITY" });
  // The browser caches HTTP authentication for this origin and protection
  // space. Loopback cookies would also go to other listeners on this host.
  if (!ctx.localPlans.sessionForRequest(req)) {
    res.writeHead(401, { ...SECURITY, "cache-control": "no-store", "content-type": "text/plain; charset=utf-8",
      "www-authenticate": 'Basic realm="Local plan operator", charset="UTF-8"' });
    return res.end("For persistent browser access, run gallivant plan login --repo OWNER/REPO. Use operator as the username and the returned session as the password. API tokens from plan session still expire after 30 minutes.");
  }
  try {
    await ctx.localPlans.refresh();
    const url = new URL(req.url, `http://${HOST}`), approval = approvalSelector(url), target = url.searchParams.get("return");
    res.writeHead(303, { ...SECURITY, "cache-control": "no-store", location: at(base, !approval && SESSION_VIEWS.has(target) ? target : "/plans", {}, { approval }) });
    res.end();
  } catch (error) { return planApiError(ctx, res, error); }
}

/**
 * Mount the tracker inside a server somebody else owns, so one process and one port serve both. The host matches the
 * prefix and hands the request over; everything below that prefix is this router's, including its own 404.
 *
 *   import { mount } from "@uchibeke/gallivant/lib/commands/serve.mjs";
 *   const tracker = mount(makeContext(), { base: "/gallivant" });
 *   createServer((req, res) => {
 *     if (tracker.owns(req)) return tracker.handle(req, res);
 *     ...the host's own routes
 *   }).listen(8790, "127.0.0.1");
 *
 * `home` is an optional `{ label, url }` link back out to the host, so the switch works both ways rather than being a
 * one-way trip into the tracker.
 *
 * The host keeps its own auth and its own bind address. Two things follow from that, and they are the host's to get
 * right rather than something this module can enforce: a host that answers on a public address publishes the
 * tracker there too. The host must authenticate the whole prefix; verified host-session delegation also needs
 * explicitly scoped grants and qualified local-plan authority.
 */
export function mount(ctx, { base = "/gallivant", home = null, hostSessionForRequest = null, hostLoginPath = null } = {}) {
  const prefix = "/" + String(base).replace(/^\/+|\/+$/g, "");
  if (prefix === "/") throw new Error("mount needs a non-empty base path, for example /gallivant");
  if (hostSessionForRequest) {
    if (!ctx.localPlans?.enabled || typeof ctx.localPlans.forHostSession !== "function") throw new Error("Verified host login requires qualified local plan authority.");
    if (hostLoginPath !== null && (typeof hostLoginPath !== "string" || !/^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/i.test(hostLoginPath))) {
      throw new Error("The host login path must be a same-origin route.");
    }
    const localPlans = ctx.localPlans.forHostSession(hostSessionForRequest);
    ctx = { ...ctx, hostLoginPath, localPlans, planOperatorForRequest: localPlans.operatorForRequest };
  }
  return {
    base: prefix,
    hostSessionSupported: true,
    /** Whether this request belongs to the tracker: the prefix itself, or anything under it. */
    owns: req => { const p = new URL(req.url, `http://${HOST}`).pathname; return p === prefix || p.startsWith(prefix + "/"); },
    handle: (req, res) => handle(ctx, req, res, { base: prefix, home }),
    hostSignInRequired(req, res) {
      if (!ctx.hostLoginPath || req.method !== "GET") return false;
      const url = new URL(req.url, `http://${HOST}`), path = url.pathname.slice(prefix.length) || "/";
      if (Object.hasOwn(ASSETS, path)) return false;
      const approval = ["/plans", "/api/plan/approval"].includes(path) ? approvalSelector(url) : "";
      return trackerSignInRequired(ctx, res, path, viewOf(url, prefix, home), sessionView(path) ?? "/", approval);
    },
    revokeHostSession: req => ctx.localPlans?.revokeHostSession?.(req),
  };
}

export function serve(ctx, { port = DEFAULT_PORT, instance = null } = {}) {
  const server = createServer((req, res) => {
    if (instance && req.method === "GET" && req.url === "/api/health") return localRequest(req)
      ? json(res, 200, { instance }) : json(res, 403, { error: "local requests only" });
    return handle(ctx, req, res);
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    // 127.0.0.1, never 0.0.0.0 and never a hostname that could resolve to a LAN address. There is no auth here and
    // the pages show branch names, paths and log output, so reachability from another machine is the whole risk.
    server.listen(port, HOST, () => { ctx.log.info(`serve: http://${HOST}:${port}`); resolve(server); });
  });
}
