import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, unlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { repoNames } from "./config.mjs";
import { acquireCliMutation, acquireRuntimeOwner, readDaemon } from "./daemon.mjs";
import { dispatchCapacity, occupiedAuthorSlots } from "./dispatch_capacity.mjs";
import { checkGh, checkHarness } from "./probe.mjs";
import { boundedCall, dispatchNotSentError, redact } from "./execution_io.mjs";
import { writeJsonAtomic } from "./fs.mjs";
import { repositoryIdentity } from "./repository.mjs";
import { planControl, inspectPlan, inspectPlanApproval, migratePlans, previewPlan } from "./dependency_plan_admission.mjs";
import { newPlanReviewId, operatorBinding } from "./dependency_plan_registry.mjs";
import { planFailure } from "./dependency_plan_anchors.mjs";
import { bindPlanOperator, planOperator } from "./operator_intent.mjs";
import { execFileAsync } from "./process.mjs";
import { cleanupBoundary, directoryIdentity, sameDirectory } from "./owned_artifacts.mjs";
import { recoveryDigest as digest } from "./recovery_digest.mjs";
import { BROWSER_SESSION_MS, makeTrackerSessions } from "./tracker_sessions.mjs";
import { clearPlanCheckout, grantPlanCheckout, grantPlanOverlayAccess, isManagedCheckout, localPlanError, localWorkerAuthorCommand, localWorkerCommand, localWorkerSpec, planSocketPath,
  privatePlanConfig, privatePlanHome, probePlanWorker, PROOF_MS, validLocalPlan, workerGitCommand } from "./local_plan_boundary.mjs";

// This CLI release enforces admin-required sandbox settings against project overrides.
const PROTECTED_CLAUDE_MINIMUM = "2.1.285";
const workerProbeOptions = harness => harness === "claude" ? { minimumVersion: PROTECTED_CLAUDE_MINIMUM } : {};
const SESSION_MS = 30 * 60_000;
const APPROVAL_MS = 15 * 60_000;
const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const message = "Run plan setup --check and restore the qualified worker, grant and installation. Reload the coordinator after configuration changes.";
const setupRequired = () => localPlanError(`Local plan service is unavailable. ${message}`);
const scopes = config => [...new Set(repoNames(config))].sort();
const capacityEnabled = limits => Boolean(limits.graph_authors && limits.graph_per_repository);
const recorded = config => Object.hasOwn(config, "local_plan");
const scopeActions = /^(?:read|queue|observe|link|migrate|hold|unhold|cancel|retry|edit|attach|(?:chain|task)\/[a-z-]+)$/;
const expired = () => planFailure("PLAN_STALE", "The local plan approval expired. Preview and review the current plan again.");
const auth = () => planFailure("PLAN_AUTHORITY", "Obtain an operator session from the private local plan service.");
const hmac = (key, text) => createHmac("sha256", Buffer.from(key, "hex")).update(text).digest("hex");
const socketStat = path => { try { return lstatSync(path); } catch (error) { if (error.code !== "ENOENT") throw error; return null; } };
const enrollment = (spec, account) => digest([spec.fingerprint, spec.worker, account]);
const planPolicy = (spec, account) => digest([spec.policyFingerprint, spec.worker, account]);

// A checkout-scoped operator token never escapes this home by default. The
// approval window is separate from a browser token and from durable execution.
export function makeLocalPlans(ctx, { specFor = localWorkerSpec, probe = probePlanWorker, exec = execFileAsync, clock = Date,
  clearCheckout = clearPlanCheckout } = {}) {
  const { home, config, state } = ctx;
  const enabled = recorded(config), record = config.local_plan;
  const bootPolicy = { repos: scopes(config), capacity: dispatchCapacity(config) };
  const browserSessions = enabled ? makeTrackerSessions(home, { clock }) : null;
  let proof, pending, cachedSpec, listener, listenerPid;
  let lastError = enabled ? message : null;
  const path = () => planSocketPath(realpathSync(home));
  const socketRunning = () => socketStat(path())?.isSocket();
  const currentRecord = () => {
    const raw = privatePlanConfig(home);
    if (!enabled || !validLocalPlan(record) || !isDeepStrictEqual(raw.local_plan, record) || !isDeepStrictEqual(record.repositories, bootPolicy.repos) ||
        !isDeepStrictEqual(scopes(raw), bootPolicy.repos) || !isDeepStrictEqual(dispatchCapacity(raw), bootPolicy.capacity)) throw setupRequired();
    for (const key of ["harness", "worktrees", "git_hosts", "github_token_file"]) {
      if (!isDeepStrictEqual(raw[key], bootRaw[key])) throw setupRequired();
    }
    privatePlanHome(home);
    return record;
  };
  const bootRaw = enabled ? (() => { try { return privatePlanConfig(home); } catch { return {}; } })() : null;
  const spec = () => {
    currentRecord();
    const next = specFor(ctx, record.worker);
    if (enrollment(next, record.account) !== record.launch) throw localPlanError(`The installed local plan launcher or runtime changed. ${message}`);
    if (record.planPolicy !== undefined && planPolicy(next, record.account) !== record.planPolicy)
      throw localPlanError(`The local plan worker policy changed. ${message}`);
    cachedSpec = next;
    return next;
  };
  const currentProof = () => {
    if (!proof || proof.expiresAt <= clock.now() || !socketRunning()) throw localPlanError(lastError ?? message);
    spec();
    return proof;
  };
  async function verify({ requireSocket = true, checkout = null, checkoutParent = null } = {}) {
    try {
      const selected = spec();
      const socket = socketRunning() ? path() : null;
      if (!socket && requireSocket) throw localPlanError("Start the coordinator with gallivant up to open the local approval socket.");
      if (socket && requireSocket && !listener) {
        const status = await callLocalPlans(home, { op: "status" }, { timeout: 15_000 });
        if (status.launch !== record.launch) throw setupRequired();
      }
      const identity = await probe(selected, { exec, pid: listenerPid ?? process.pid, socket, checkout, checkoutParent });
      if (!isDeepStrictEqual(identity, record.account) || spec().fingerprint !== selected.fingerprint ||
          socket && !socketRunning()) throw setupRequired();
      if (socket) proof = { registry: state.file, qualified: true, workerExcluded: true, launchDigest: record.launch,
        ...(record.planPolicy ? { planPolicyDigest: record.planPolicy } : {}), expiresAt: clock.now() + PROOF_MS };
      lastError = null;
      return selected;
    } catch (error) {
      proof = null;
      lastError = error.code === "PLAN_QUALIFICATION" ? error.message : message;
      throw localPlanError(lastError);
    }
  }
  function refresh() {
    if (!pending) pending = verify().finally(() => { pending = null; });
    return pending;
  }
  function session(repositories, until = Infinity, { localControl = false } = {}) {
    const current = currentProof();
    if (until <= clock.now()) throw auth();
    const grant = ({ action, scope }) => {
      const allowed = action === "requalify" ? localControl : scopeActions.test(action);
      if (!allowed || scope.tenant !== "local" || !scope.repositories.every(repo => repositories.includes(repo))) return null;
      if (action === "migrate" && !isDeepStrictEqual(repositories, bootPolicy.repos)) return null;
      if (action === "queue" && !capacityEnabled(bootPolicy.capacity)) return null;
      return hmac(record.key, JSON.stringify([record.owner, action, scope.repositories]));
    };
    return { principal: record.owner, tenant: "local", grant, isolation: { ...current, expiresAt: Math.min(current.expiresAt, until) } };
  }
  const socketAuthority = () => bindPlanOperator(state.file, () => session(bootPolicy.repos, Infinity, { localControl: true }));
  const dispatchAuthority = enabled ? bindPlanOperator(state.file, () => session(bootPolicy.repos), { dispatchOnly: true }) : undefined;
  const assertDispatch = binding => {
    const plan = state.graphPlan(binding.instanceId);
    if (!plan) throw setupRequired();
    if (!isDeepStrictEqual(operatorBinding(session(bootPolicy.repos), plan.scope), plan.approval.bindings.operator)) {
      throw localPlanError("The plan's execution approval differs from the qualified worker policy. Review it with gallivant plan requalify.");
    }
  };

  const approvalWindow = () => {
    const { launchDigest } = currentProof();
    const expiresAt = (Math.floor(clock.now() / APPROVAL_MS) + 1) * APPROVAL_MS;
    return { expiresAt, seal: hmac(record.key, `plan-preview:${launchDigest}:${expiresAt}`) };
  };
  const planContext = planAuthority => ({ planAuthority, planApprovalWindow: approvalWindow, refreshPlanAuthority: refresh,
    assertPlanWindow: window => { if (!isDeepStrictEqual(window, approvalWindow())) throw expired(); } });

  const sign = payload => hmac(record.key, `tracker-session:${payload}`);
  function sessionRepositories(requested) {
    if (!Array.isArray(requested) || !requested.length || requested.length > 64) throw auth();
    const repositories = [...new Set(requested.map(repo => repositoryIdentity(repo).key))].sort();
    if (!repositories.every(repo => bootPolicy.repos.includes(repo))) throw auth();
    return repositories;
  }
  function issueSession(requested) {
    const repositories = sessionRepositories(requested);
    const expiresAt = clock.now() + SESSION_MS;
    // A session binds the enrollment and its explicit approved repository list.
    const payload = Buffer.from(JSON.stringify({ repositories, expiresAt, launch: record.launch })).toString("base64url");
    return { session: `${payload}.${sign(payload)}`, expiresAt, repositories };
  }
  function checkSession(token) {
    if (!enabled || !validLocalPlan(record) || typeof token !== "string" || token.length > 8192) return null;
    const [payload, signature, extra] = token.split(".");
    if (extra !== undefined || !/^[a-zA-Z0-9_-]+$/.test(payload) || !/^[a-f0-9]{64}$/.test(signature ?? "") ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload)))) return null;
    try {
      const { repositories, expiresAt, launch } = JSON.parse(Buffer.from(payload, "base64url"));
      if (launch !== record.launch || expiresAt <= clock.now() || !repositories.every(repo => bootPolicy.repos.includes(repo))) return null;
      return { repositories, expiresAt };
    } catch { return null; }
  }
  function sessionForRequest(req) {
    const header = req.headers.authorization;
    if (typeof header !== "string" || header.length > 12_000) return null;
    const bearer = header.match(/^Bearer (\S+)$/i)?.[1];
    const basic = header.match(/^Basic ([a-zA-Z0-9+/]+={0,2})$/i)?.[1];
    const login = basic && Buffer.from(basic, "base64").toString("utf8");
    const password = login?.startsWith("operator:") ? login.slice(9) : null;
    if (!bearer && !password) return null;
    try {
      currentRecord();
      if (bearer || !password.startsWith("browser.")) return checkSession(bearer ?? password);
      return browserSessions.check(password, { repositories: bootPolicy.repos, launch: record.launch });
    }
    catch { return null; }
  }
  const operatorForReader = (req, reader) => {
    const initial = reader(req);
    if (!initial) return undefined;
    return bindPlanOperator(state.file, () => {
      const scoped = reader(req);
      if (!scoped || scoped.kind !== initial.kind || scoped.sessionId !== initial.sessionId) throw auth();
      const repositories = initial.repositories.filter(repo => scoped.repositories.includes(repo));
      return session(repositories, Math.min(initial.expiresAt, scoped.expiresAt));
    });
  };
  const operatorForRequest = req => operatorForReader(req, sessionForRequest);
  const revokeRequestSession = req => {
    const scoped = sessionForRequest(req);
    if (scoped?.kind !== "browser") return false;
    browserSessions.revoke(scoped.sessionId); return true;
  };
  // Only the trusted embedding server supplies this resolver. Never obtain it
  // from headers, request JSON, a task, or the worker's claimed identity.
  function forHostSession(resolveHostSession) {
    if (!validLocalPlan(record) || typeof resolveHostSession !== "function") throw auth();
    const hostIdentity = req => {
      try {
        const supplied = resolveHostSession(req);
        if (!supplied) return null;
        if (supplied.verified !== true || typeof supplied.id !== "string" || !/^[a-f0-9]{64}$/.test(supplied.id) ||
            typeof supplied.principal !== "string" || !supplied.principal.trim() || supplied.principal.length > 320 ||
            !Number.isSafeInteger(supplied.expiresAt) || supplied.expiresAt <= clock.now() ||
            supplied.expiresAt > clock.now() + BROWSER_SESSION_MS) return null;
        const sessionId = hmac(record.key, JSON.stringify(["tracker-host", supplied.id, supplied.principal]));
        return { kind: "host", sessionId, repositories: supplied.repositories, expiresAt: supplied.expiresAt };
      } catch { return null; }
    };
    const hostSession = req => {
      try {
        const host = hostIdentity(req);
        if (!host || browserSessions.revoked(host.sessionId)) return null;
        currentRecord();
        return { ...host, repositories: sessionRepositories(host.repositories) };
      } catch { return null; }
    };
    const reader = req => hostSession(req) ?? sessionForRequest(req);
    const revokeHost = host => {
      if (!host) return false;
      browserSessions.revoke(host.sessionId);
      return true;
    };
    return { ...service, sessionForRequest: reader, operatorForRequest: req => operatorForReader(req, reader),
      revokeHostSession: req => revokeHost(hostIdentity(req)),
      revokeRequestSession: req => revokeHost(hostSession(req)) || revokeRequestSession(req) };
  }

  async function listen() {
    if (!enabled) return null;
    const root = privatePlanHome(home).root, socket = planSocketPath(root);
    const original = socketStat(socket);
    if (original) {
      if (!original.isSocket() || original.uid !== process.getuid()) throw localPlanError("The local approval socket path is occupied. Inspect it before restarting the coordinator.");
      unlinkSync(socket); // Only the exclusive daemon owner calls listen.
    }
    let active = 0;
    const server = createServer({ requestTimeout: 8000, headersTimeout: 5000, keepAliveTimeout: 1000 }, async (req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/plan") { res.writeHead(404); res.end(); return; }
      if (active >= 4) { send(res, 503, { code: "PLAN_BUSY", error: "The local plan service is busy. Retry the same request." }); return; }
      active++;
      try {
        const command = await readRequest(req);
        await refresh();
        if (req.destroyed && !req.complete || res.destroyed) return;
        const scope = socketAuthority(), scoped = { ...ctx, ...planContext(scope) };
        const { op, ...input } = command;
        let data;
        if (op === "status") data = { launch: currentProof().launchDigest };
        else if (op === "session") { planOperator(state.file, scope); data = issueSession(input.repositories); }
        else if (op === "browser-login") {
          planOperator(state.file, scope);
          data = browserSessions.issue({ repositories: sessionRepositories(input.repositories), launch: record.launch });
        }
        else if (op === "browser-logout") {
          planOperator(state.file, scope); browserSessions.revoke(input.sessionId); data = { revoked: true };
        }
        else if (op === "preview") data = { ...await previewPlan(scoped, input), requestId: newPlanReviewId() };
        else if (op === "approval") data = inspectPlanApproval(scoped, input.requestId);
        else if (op === "control") {
          if (["approve", "approve-tool"].includes(input.stage)) {
            throw planFailure("PLAN_CONSENT", "Open the saved approval link to approve this revision, or use a host that conveys recorded operator consent.");
          }
          data = await planControl(scoped, input);
        }
        else if (op === "inspect") data = inspectPlan(scoped, input.selector);
        else if (op === "migration") data = migratePlans(scoped, input.approve);
        else throw planFailure("PLAN_REQUEST", "Unknown local plan command.");
        send(res, 200, data);
      } catch (error) {
        send(res, 409, { code: String(error.code || "PLAN_ERROR"), error: redact(error.message) });
      } finally { active--; }
    });
    await new Promise((ok, fail) => {
      server.once("error", fail);
      server.listen(socket, () => { server.off("error", fail); ok(); });
    });
    server.on("error", error => { lastError = message; proof = null; ctx.log.warn(`Local plan service: ${error.code}`); });
    listener = server;
    listenerPid = process.pid;
    return () => {
      listener = null; proof = null;
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    };
  }

  const assertLegacyContext = () => {
    if (enabled) return;
    let enrolled = false;
    try { enrolled = recorded(privatePlanConfig(home)); } catch { /* Legacy configs retain their existing behavior. */ }
    if (enrolled) throw setupRequired();
  };
  function authorLaunch(provider, entry, cmd, args, options) {
    if (!enabled) {
      assertLegacyContext();
      const plan = entry?.plan && state.graphPlan(entry.plan.instanceId);
      if (plan?.approval.bindings.window) throw dispatchNotSentError(setupRequired());
      return null;
    }
    // Intake and first-party review use their existing separately enforced
    // tools-disabled preparation route and an explicit sanitized environment.
    if (options.executionKind === "intake" && options.inheritEnv === false && isManagedCheckout(home, options.cwd)) return null;
    return (async () => {
      const configured = Object.hasOwn(config.harness, provider) && config.harness[provider];
      if (!configured || cmd !== configured.bin) throw setupRequired();
      const cwd = realpathSync(options.cwd);
      const selected = await verify({ requireSocket: Boolean(entry?.plan), checkout: cwd });
      const route = selected.routes[provider];
      if (!route || cmd !== route.bin) throw setupRequired();
      if (!isManagedCheckout(selected.worktrees, cwd)) throw localPlanError("Launch the worker only in its managed checkout.");
      if (provider === "claude") {
        const settings = args.indexOf("--settings");
        if (settings < 0 || args[settings + 1] !== route.settings) throw setupRequired();
        // Repository and worker-writable settings cannot supply hooks or grant
        // permissions. Use only the qualified policy and the worker's login.
        // Terminate option parsing so the variadic MCP flag cannot consume the prompt.
        args = [...args.slice(0, -1), "--setting-sources", "", "--strict-mcp-config",
          "--mcp-config", '{"mcpServers":{}}', "--", args.at(-1)];
      }
      if (entry?.plan) assertDispatch(entry.plan);
      const git = workerGitCommand(selected, record.account, [], { cwd, env: options.env });
      const launch = localWorkerAuthorCommand(selected, record.account, provider, cmd, args, git.options);
      // Do not give a worker a run-directory capability via the runner's env.
      return { ...launch, leaderOnly: true };
    })().catch(error => { throw dispatchNotSentError(error); });
  }

  const checkHarnessOptions = (harness, options = {}) => {
    if (!enabled || !["codex", "claude"].includes(harness)) return options;
    return { ...options, ...workerProbeOptions(harness), launcher: (cmd, args) => {
      const selected = spec(), route = selected.routes[harness];
      if (!route || cmd !== route.bin) throw setupRequired();
      return localWorkerCommand(selected, record.account, cmd, args);
    } };
  };
  const gitBoundary = enabled && {
    provision: async path => {
      const selected = await verify({ requireSocket: false, checkoutParent: dirname(path) });
      await grantPlanCheckout(selected, record.account, path, exec);
    },
    overlayAccess: checkout => {
      if (process.platform !== "linux") return;
      const root = cachedSpec?.worktrees ?? realpathSync(config.worktrees);
      if (!isManagedCheckout(root, resolve(checkout))) return;
      const selected = spec();
      if (checkout !== realpathSync(checkout) || relative(selected.worktrees, checkout).split(sep).length !== 3 ||
          !isManagedCheckout(selected.worktrees, checkout)) throw localPlanError("Use the canonical managed checkout for approved overlays.");
      return (fd, path) => grantPlanOverlayAccess(checkout, record.account, fd, path);
    },
    execute: (cmd, args, options, execute) => {
      const root = cachedSpec?.worktrees ?? realpathSync(config.worktrees);
      if (!isManagedCheckout(root, options.cwd && resolve(options.cwd))) return execute(cmd, args, options);
      const launch = workerGitCommand(spec(), record.account, args, options);
      return execute(launch.cmd, launch.args, { ...options, ...launch.options });
    },
  };
  const removeWorkspaceDirectory = enabled ? async (path, options, proof) => {
    // Hold the coordinator's admitted root across worker launch, receipt and
    // final removal. Linux may immediately recycle an unlinked inode once its
    // last descriptor closes; keeping this descriptor live makes a replaced
    // path observably different even after the worker process exits.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0));
    try {
      const held = fstatSync(fd);
      if (!proof || !held.isDirectory() || held.dev !== proof.dev || held.ino !== proof.ino) {
        throw cleanupBoundary("The checkout root changed before worker cleanup.");
      }
      const selected = await verify({ requireSocket: false, checkout: path });
      await clearCheckout(selected, record.account, path, proof, exec);
      const rel = relative(selected.worktrees, path).split(sep).join("/");
      const after = fstatSync(fd);
      if (!after.isDirectory() || after.dev !== proof.dev || after.ino !== proof.ino ||
          !sameDirectory(directoryIdentity(selected.worktrees, rel), proof)) {
        throw cleanupBoundary("The checkout root changed after worker cleanup.");
      }
      return await rm(path, options);
    } finally {
      closeSync(fd);
    }
  } : undefined;
  const service = { enabled, listen, refresh, dispatchAuthority, assertDispatch, planContext, operatorForRequest, sessionForRequest, revokeRequestSession, forHostSession,
    authorLaunch, checkHarnessOptions, gitBoundary, removeWorkspaceDirectory, assertLegacyContext };
  return service;
}

async function readRequest(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw planFailure("PLAN_REQUEST", "The local plan command is too large.");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw planFailure("PLAN_REQUEST", "Invalid local plan command.");
  return value;
}

function send(res, status, value) {
  if (res.destroyed) return;
  let bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > MAX_RESPONSE_BYTES) {
    status = 413;
    bytes = JSON.stringify({ code: "PLAN_LIMIT", error: "The local plan response exceeds its size bound." });
  }
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(bytes);
}

export function callLocalPlans(home, command, { timeout = 55_000 } = {}) {
  let socket;
  try { socket = planSocketPath(privatePlanHome(home).root); }
  catch (error) { return Promise.reject(error); }
  const data = JSON.stringify(command);
  if (Buffer.byteLength(data) > MAX_REQUEST_BYTES) return Promise.reject(planFailure("PLAN_REQUEST", "The local plan command is too large."));
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: socket, path: "/v1/plan", method: "POST", agent: false, signal: AbortSignal.timeout(timeout),
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, async res => {
      try {
        let bytes = 0;
        const chunks = [];
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > MAX_RESPONSE_BYTES) throw planFailure("PLAN_LIMIT", "The local plan response is too large.");
          chunks.push(chunk);
        }
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (res.statusCode !== 200) throw planFailure(value.code ?? "PLAN_SERVICE", value.error ?? "The local plan request failed.");
        resolve(value);
      } catch (error) { reject(error); }
    });
    req.on("error", error => reject(localPlanError(`The local plan socket request failed (${error.code ?? "unavailable"}). Start or reload the coordinator with gallivant up.`)));
    req.end(data);
  });
}

function proposedCapacity(config) {
  const caps = dispatchCapacity(config);
  const graph_authors = Math.min(caps.graph_authors || 2, caps.authors);
  return { graph_authors, graph_per_repository: Math.min(caps.graph_per_repository || 1, graph_authors, caps.per_repository) };
}

export async function setupLocalPlans(ctx, { check = false, worker }, { specFor = localWorkerSpec, probe = probePlanWorker,
  hostCheck = checkGh, harnessCheck = checkHarness, exec = execFileAsync, tracker = () => null } = {}) {
  const { config, home } = ctx, capacity = dispatchCapacity(config), repos = scopes(config);
  const current = config.local_plan, selected = worker ?? current?.worker ?? "gallivant-worker";
  const hosts = [...new Set(repos.map(repo => repositoryIdentity(repo).host))];
  const names = Object.keys(config.harness);
  const result = { platform: process.platform, architecture: process.arch, host: hosts.length ? hosts : ["github.com"],
    worker: { route: names.join(", "), executable: names.length === 1 ? config.harness[names[0]]?.bin ?? null : null,
      executables: Object.fromEntries(names.map(name => [name, config.harness[name]?.bin ?? null])),
      account: selected ?? null, modelAccess: "unverified" },
    isolation: { launcher: "/usr/bin/sudo", status: "unverified" }, approvalAccess: "unavailable", capacity,
    prerequisite: null, changed: false, reload: false };
  const blocked = reason => ({ ...result, prerequisite: reason });
  let raw, spec, account, launch, policy;
  try {
    raw = privatePlanConfig(home);
    privatePlanHome(home);
    if (socketStat(join(home, "runtime-pin.json"))) return blocked("Use an unpinned local home or its manifest-aware operator service.");
    if (!repos.length || repos.length > 64 || hosts.some(host => host !== "github.com")) return blocked("Configure 1–64 GitHub repositories in repos before enrolling the local operator scope.");
    if (recorded(config) && !validLocalPlan(current)) return blocked("Restore the private local_plan setup record from its matching configuration backup.");
    if (current && selected !== current.worker) return blocked("Reuse the enrolled worker account for this home and its existing provider sessions.");
    spec = specFor(ctx, selected);
    const socket = socketStat(planSocketPath(spec.root))?.isSocket() ? planSocketPath(spec.root) : null;
    const view = socket && current && tracker();
    account = await probe(spec, { exec, socket, trackerPort: view?.alive ? view.port : null });
    launch = enrollment(spec, account);
    policy = planPolicy(spec, account);
    result.isolation = { ...result.isolation, status: "worker-excluded", uid: account.uid, launch, planPolicy: policy,
      socket: socket ? "denied" : "unchecked",
      tracker: view?.alive ? "unauthenticated-mutations-denied" : "unchecked" };
    const host = await boundedCall(signal => hostCheck(ctx.host, { signal }), { deadlineMs: 5000 });
    if (!host.ok) return blocked("Authenticate the configured GitHub host and grant access to the registered repositories. Run gallivant doctor.");
    for (const provider of Object.keys(spec.routes)) {
      const harness = await harnessCheck(provider, config, { signal: AbortSignal.timeout(6000),
        ...workerProbeOptions(provider), launcher: (cmd, args) => localWorkerCommand(spec, account, cmd, args) });
      if (!harness.ok) return blocked(`${harness.fix ? harness.fix + ". " : ""}Install and sign in to the configured ${provider} executable under the dedicated worker account. Model access still needs a separately authorized check.`);
    }
  } catch (error) { return blocked(error.code === "PLAN_QUALIFICATION" ? error.message : `Local prerequisites could not be read (${error.code ?? "invalid configuration"}). Run gallivant doctor and inspect the local setup guide.`); }

  const same = current?.launch === launch && current.planPolicy === policy &&
    isDeepStrictEqual(current.repositories, repos) && capacityEnabled(capacity);
  if (same) {
    result.approvalAccess = "enrolled";
    result.owner = current.owner;
    if (!socketStat(planSocketPath(spec.root))?.isSocket() || !readDaemon(home)?.alive) {
      result.reload = true;
      return blocked("Start or reload the coordinator with gallivant up to open the approval socket.");
    }
    try {
      const live = await callLocalPlans(home, { op: "status" }, { timeout: 15_000 });
      if (live.launch === launch) return { ...result, approvalAccess: "local-socket" };
    } catch (error) { return blocked(redact(error.message)); }
    return blocked(`The running coordinator uses a different launcher. ${message}`);
  }
  const trackerRunning = () => { const record = tracker(); return record?.alive || record?.exists; };
  if (readDaemon(home)?.alive || trackerRunning()) return blocked("Run gallivant down and rerun setup after the coordinator and standalone tracker have stopped. Existing runs keep their ownership.");
  const busy = () => {
    if (current) return false;
    if ((socketStat(ctx.state.file)?.size ?? 0) > 64 * 1024 * 1024) return true;
    const saved = ctx.state.load();
    return [...occupiedAuthorSlots(saved)].some(slot => saved.entries[slot.id]?.execution?.transport !== "remote");
  };
  const settling = "Observe and settle existing local author runs or unsubmitted reservations before enrolling the worker boundary.";
  if (busy()) return blocked(settling);
  if (check) return blocked(current?.launch !== undefined && current.launch !== launch
    ? "Qualification changed. Restore the original installation or run plan setup to qualify the changed route."
    : "Run plan setup to enroll this operator and enable bounded graph capacity.");
  const runtime = acquireRuntimeOwner(home);
  let mutation;
  try {
    mutation = acquireCliMutation(home);
    if (trackerRunning()) return blocked("Stop the standalone tracker before changing local plan setup.");
    const fresh = specFor(ctx, selected);
    if (!isDeepStrictEqual(privatePlanConfig(home), raw) || fresh.fingerprint !== spec.fingerprint ||
        fresh.policyFingerprint !== spec.policyFingerprint) return blocked("Configuration or installation changed during setup. Rerun plan setup --check.");
    if (current && !isDeepStrictEqual(account, current.account)) return blocked("Restore the original dedicated OS account and profile before requalifying this home.");
    if (busy()) return blocked(settling);
    const local_plan = { version: 1, worker: selected, account, launch, planPolicy: policy, repositories: repos,
      owner: current?.owner ?? randomUUID(), key: current?.key ?? randomBytes(32).toString("hex") };
    const dispatch_capacity = { ...raw.dispatch_capacity, ...proposedCapacity(config) };
    writeJsonAtomic(resolve(spec.root, "config.json"), { ...raw, local_plan, dispatch_capacity }, 0o600, { durable: true });
    return { ...result, owner: local_plan.owner, approvalAccess: "enrolled", capacity: { ...capacity, ...dispatch_capacity }, changed: true,
      reload: true, next: "Start the coordinator with gallivant up. Preview the plan and approve the exact digest." };
  } finally { mutation?.release(); runtime.release(); }
}
