// Detached runs, adapted from command-center's lib/run.mjs so its log viewer can read a Gallivant run unchanged.
//
// A run is a child process whose stdout is a file. Nothing about it lives only in this process: the pid is on disk,
// liveness is asked of the operating system, and a daemon restarted mid-run picks it up from the folder. Each entry
// gets its own root, so one run per entry is the natural lock and entries never block each other.
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, openSync, closeSync, readSync, statSync, rmSync, existsSync, realpathSync } from "node:fs";
import { join, basename, resolve, sep } from "node:path";
import { ensureDir } from "./fs.mjs";
import { stamp } from "./time.mjs";
import { toPrdId } from "./prd.mjs";
import { readJson, writeJsonAtomic } from "./fs.mjs";
import { journalFor } from "./execution_journal.mjs";
import { LOG_LIMITS, logWindow } from "./run_log.mjs";
import { claudeRuntimeSettings, prepareRuntimeCache, RUNTIME_SETTINGS_FILE } from "./runtime-environment.mjs";
import { pidExists, processBirth } from "./daemon.mjs";
import { harnessLine } from "./harness_log.mjs";
import { dispatchNotSentError } from "./execution_io.mjs";
import { cleanupPreparationKeychain } from "./macos_keychain.mjs";
import { signalPlanWorker } from "./local_plan_boundary.mjs";

/** Signal 0 says whether a pid exists; EPERM means it exists but belongs to someone else, which still counts. */
export const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/** A signal request is not confirmation: descendants may still own the run. */
export function requestRunCancellation(runner, id) {
  runner.kill(id);
  const job = runner.current();
  return { confirmed: job?.id === id && job.running === false };
}

const STOP_GRACE_MS = 5000;
const STOP_PASSES = 3;
const STOP_SIGNAL_ATTEMPTS = 3;
const STOP_MEMBER_LIMIT = 2048;

const stopError = message => Object.assign(new Error(message), { code: "RUN_STOP_UNVERIFIED" });
const sameProcess = (a, b) => a.pid === b.pid && a.started === b.started;
const ownedGroups = (pid, members) => new Set([pid, ...members.filter(m => m.pid === m.group).map(m => m.group)]);

/** Live descendants, including tool helpers that create their own process groups. */
export function runProcesses(pid, known = [], exec = execFileSync, isolated = null) {
  try {
    const text = exec("ps", ["-axo", isolated ? "pid=,ppid=,pgid=,stat=,ruid=,lstart=" : "pid=,ppid=,pgid=,stat=,lstart="], {
      encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, LC_ALL: "C", LANG: "C", TZ: "UTC" },
    });
    const pattern = isolated ? /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.+?)\s*$/ : /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/;
    const rows = text.split("\n").filter(row => row.trim()).map(row => {
      const m = pattern.exec(row);
      if (!m) throw new Error("unreadable process row");
      return { pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), zombie: m[4].includes("Z"), started: m[isolated ? 6 : 5], ...(isolated ? { uid: Number(m[5]) } : {}) };
    });
    if (isolated) {
      const byPid = new Map(rows.map(row => [row.pid, row]));
      const anchors = [{ pid, started: isolated.birth }, ...known.filter(member => member.pid !== pid)];
      const reused = new Set(), ids = new Set(), conflicts = [];
      for (const anchor of anchors) {
        const row = byPid.get(anchor.pid);
        if (!row) {
          if (isolated.exists?.(anchor.pid)) conflicts.push({ pid: anchor.pid, expected: anchor.started, observed: "missing from ps" });
          continue;
        }
        // A different birth identity proves the recorded process exited and
        // its PID was reused. It is neither an owned signal target nor a
        // reason to fence the next writer. Birth-matching processes remain
        // fenced, including a UID change that makes signal authority unsafe.
        if (anchor.started && !sameProcess(anchor, row)) { reused.add(row.pid); continue; }
        if (!anchor.started || (anchor.uid !== undefined && anchor.uid !== row.uid)) {
          conflicts.push({ pid: row.pid, expected: anchor.started, observed: row.started, uid: row.uid });
        } else ids.add(row.pid);
      }
      if (!isolated.birth || conflicts.length) {
        throw stopError(!isolated.birth ? `Missing birth identity for root PID ${pid}` :
          `Recorded identity changed: ${JSON.stringify(conflicts.slice(0, 8))} (${conflicts.length} total)`);
      }
      // Only birth-matching anchors and their descendants grant authority.
      // A group number can survive the exit or reuse of its original leader.
      const children = new Map();
      for (const row of rows) {
        if (!children.has(row.parent)) children.set(row.parent, []);
        children.get(row.parent).push(row.pid);
      }
      for (const id of ids) for (const child of children.get(id) ?? []) ids.add(child);
      // Before lineage tracking, a saved group member could have been inferred
      // from its PGID. Retain it as a fence until lineage can be proven or it exits.
      const unresolved = (isolated.candidates ?? []).filter(member => {
        const row = byPid.get(member.pid);
        if (!row) return isolated.exists?.(member.pid);
        if (!sameProcess(row, member)) { reused.add(row.pid); return false; }
        return !row.zombie && !ids.has(member.pid);
      });
      if (unresolved.length) {
        const detail = unresolved.slice(0, 8).map(member => `${member.pid} (birth ${member.started})`);
        throw stopError(`Legacy ownership is unproven for PIDs ${detail.join(", ")} (${unresolved.length} total)`);
      }
      const members = rows.filter(row => ids.has(row.pid) && !row.zombie);
      const groups = ownedGroups(pid, [...known, ...members]);
      // A group can retain a tool orphaned between captures. A group match
      // fences dispatch, but only verified lineage can grant signal authority.
      const orphans = new Map();
      for (const previous of isolated.orphans ?? []) {
        const row = byPid.get(previous.pid);
        if (row && !sameProcess(row, previous)) { reused.add(row.pid); continue; }
        if (row ? sameProcess(row, previous) && !row.zombie && !ids.has(row.pid) : isolated.exists?.(previous.pid)) {
          orphans.set(previous.pid, previous);
        }
      }
      for (const row of rows) {
        if (row.zombie || reused.has(row.pid) || ids.has(row.pid) || !groups.has(row.group)) continue;
        if (row.parent > 1 && byPid.has(row.parent)) continue;
        if (!orphans.has(row.pid)) orphans.set(row.pid, { pid: row.pid, group: row.group, started: row.started });
      }
      isolated.recordOrphans?.([...orphans.values()]);
      return members.map(({ pid, group, started, uid }) => ({ pid, group, started, uid }));
    }
    // Recorded group leaders keep orphaned tools discoverable after a daemon restart.
    // A tool in a shared outside group never grants ownership of that entire group.
    const groups = ownedGroups(pid, known);
    const ids = new Set(rows.filter(m => groups.has(m.group) || known.some(old => sameProcess(m, old))).map(m => m.pid));
    let count;
    do {
      count = ids.size;
      for (const m of rows) if (ids.has(m.parent)) ids.add(m.pid);
    } while (ids.size !== count);
    return rows.filter(m => ids.has(m.pid) && !m.zombie).map(({ pid, group, started }) => ({ pid, group, started }));
  } catch (error) {
    if (error.code === "RUN_STOP_UNVERIFIED") throw error;
    return null;
  } // Unknown must not authorize another writer or a signal.
}

/**
 * Liveness that survives pid reuse: after a daemon crash the exit is never recorded, and days later the same pid
 * can belong to a stranger. A run is ours only if the process's command still names the harness binary.
 */
export function isOurProcess(pid, cmd) {
  if (!alive(pid)) return false;
  try {
    const comm = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
    return comm.includes(basename(cmd)) || comm.includes(cmd);
  } catch { return false; }
}

// The run folder name. One shape with the brief's id, capped because this is a path segment.
const slug = s => toPrdId(s, { max: 40 }) || "run";
export const LOCAL_OUTPUT_LIMITS = Object.freeze({ records: 100, bytes: LOG_LIMITS.windowBytes, pages: 2 });
const PRIVATE_OUTPUT_RETENTION_MS = 86_400_000;

export function makeRunner(root, { clock = Date, probe, processes = runProcesses, birth = processBirth,
  exists = pidExists, signal = (pid, sig) => process.kill(pid, sig), signalWorker = signalPlanWorker, launch } = {}) {
  const pendingKills = new Map();
  const pointer = join(root, "latest-run");
  const projectionQueue = join(root, "local-output-queue.json");
  const dirOf = id => {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`invalid run id ${id}`);
    return join(root, id);
  };
  const currentId = () => { try { return readFileSync(pointer, "utf8").trim() || null; } catch { return null; } };
  const read = id => { try { return JSON.parse(readFileSync(join(dirOf(id), "job.json"), "utf8")); } catch { return null; } };
  const resources = id => /^[A-Za-z0-9_-]+$/.test(id) ? readJson(join(dirOf(id), "runtime-artifacts.json")) : null;
  const write = (id, job) => {
    const file = join(dirOf(id), "job.json");
    if (job.leaderOnly) writeJsonAtomic(file, job, 0o600, { durable: true });
    else writeFileSync(file, JSON.stringify(job, null, 1), { mode: 0o600, flush: true });
  };
  const lines = id => { try { return readFileSync(join(dirOf(id), read(id)?.privateOutput ? "provider.log" : "job.log"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
  const outputQueue = () => {
    const saved = readJson(projectionQueue, { version: 1, runs: [] });
    if (!saved || saved.version !== 1 || !Array.isArray(saved.runs) || saved.runs.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id)) || new Set(saved.runs).size !== saved.runs.length) {
      throw Object.assign(new Error("unsupported local output queue; preserve the run tree and restore a compatible package/queue backup before dispatch"), { code: "RUN_OUTPUT_VERSION" });
    }
    return saved;
  };
  const outputCheckpoint = id => {
    const checkpoint = readJson(join(dirOf(id), "local-output.json"), { offset: 0 });
    if (!checkpoint || !Number.isSafeInteger(checkpoint.offset) || checkpoint.offset < 0 || (checkpoint.discarding !== undefined && typeof checkpoint.discarding !== "boolean")) throw new Error("invalid local output cursor; preserve diagnostics and restore its matching checkpoint before dispatch or replay");
    return checkpoint;
  };
  const privateFiles = id => ["provider.log", "sensitive-redactions.json"].map(name => join(dirOf(id), name));
  // Fixed run-owned filename, never a cleanup path supplied by the harness.
  // Unknown process ownership or surviving tools retain the snapshot. Recovery
  // calls this again after restart; cleanup does not depend on an exit callback.
  const cleanupRuntime = job => {
    if (!job?.runtimeSettings && !job?.preparationKeychain) return;
    const file = join(dirOf(job.id), RUNTIME_SETTINGS_FILE);
    if (!job.preparationKeychain && !existsSync(file)) return;
    if (job.pid) {
      if (job.leaderOnly && job.killed && job.stopSettledAt == null) return;
      const members = job.leaderOnly ? settledIsolatedMembers(job) : processes(job.pid, job.stopMembers ?? []);
      if (members === null || members.length) return;
    }
    if (job.runtimeSettings) rmSync(file, { force: true });
    if (job.preparationKeychain) {
      const cwd = readJson(join(dirOf(job.id), "cmd.json"))?.cwd;
      if (cwd) cleanupPreparationKeychain(cwd);
    }
  };
  // Register projection and cleanup before replacing latest-run. Called before the
  // execution boundary saves a paid intent, and again by standalone start.
  function prepareStart() {
    const job = current(), queue = outputQueue();
    if (job?.running) throw Object.assign(new Error(`run in progress: ${job.id}`), { code: "BUSY" });
    if (job?.pid && !settledProcesses(job)) throw Object.assign(new Error("Existing tools have not been confirmed stopped; inspect the owned run before launching again."), { code: "RUN_STOP_UNVERIFIED" });
    cleanupRuntime(job);
    if (!job?.privateOutput) return;
    const checkpoint = outputCheckpoint(job.id);
    if ((checkpoint.pending || privateFiles(job.id).some(file => existsSync(file))) && !queue.runs.includes(job.id)) {
      writeJsonAtomic(projectionQueue, { version: 1, runs: [...queue.runs, job.id] });
    }
  }
  // Only coordinator calls observe. Public readers never ingest raw diagnostics.
  function observeRun(job, meter) {
    if (!job?.privateOutput) return false;
    const dir = dirOf(job.id), [file, redactionsFile] = privateFiles(job.id);
    const redactions = readJson(redactionsFile);
    const checkpointFile = join(dir, "local-output.json"), checkpoint = outputCheckpoint(job.id);
    const present = existsSync(file), size = present ? statSync(file).size : 0;
    const retained = present || existsSync(redactionsFile);
    const journal = () => journalFor(dir, { ...job.privateOutput, secrets: redactions?.secrets || [] });
    const gap = reason => {
      journal().append({ eventId: `gap-${checkpoint.offset}-${reason}`, type: "gap", provenance: "coordinator", timestamp: clock.now(), data: `[gap: ${reason}; remaining local diagnostic history is unavailable]` });
      writeJsonAtomic(checkpointFile, { offset: size, pending: false, gap: reason });
      meter.records = (meter.records || 0) + 1;
    };
    const expiresAt = redactions?.expiresAt ?? job.startedAt + PRIVATE_OUTPUT_RETENTION_MS;
    if (expiresAt <= clock.now() && existsSync(join(dir, "result.json"))) {
      if (checkpoint.pending || size > checkpoint.offset) gap("diagnostic retention expired");
      rmSync(file, { force: true }); rmSync(redactionsFile, { force: true }); return false;
    }
    if (!present) { if (checkpoint.pending) gap("diagnostic file missing"); return retained; }
    if (size < checkpoint.offset) { gap("diagnostic file truncated"); return retained; }
    if (!redactions && size > checkpoint.offset) { gap("redaction metadata missing"); return retained; }
    // Drained runs still need expiry checks, but no diagnostic read or journal write.
    if (checkpoint.pending === false && size === checkpoint.offset) return retained;
    const fd = openSync(file, "r");
    try {
      let discarding = checkpoint.discarding === true, prefixBytes = 0;
      // Older cursors advanced a window into an omitted record without saving
      // discard state. A bounded lookbehind repairs that mid-record cursor.
      if (!discarding && checkpoint.pending && checkpoint.offset > 0) {
        const previous = Buffer.alloc(1);
        prefixBytes = readSync(fd, previous, 0, 1, checkpoint.offset - 1);
        discarding = prefixBytes === 1 && previous[0] !== 10;
      }
      const pageBytes = LOCAL_OUTPUT_LIMITS.bytes - prefixBytes;
      const length = Math.min(pageBytes, Math.max(0, size - checkpoint.offset));
      const buffer = Buffer.alloc(length), n = readSync(fd, buffer, 0, length, checkpoint.offset), data = buffer.subarray(0, n);
      meter.pages = (meter.pages || 0) + 1; meter.bytesRead = (meter.bytesRead || 0) + n + prefixBytes;
      meter.maxBufferBytes = Math.max(meter.maxBufferBytes || 0, length);
      const log = journal();
      let consumed = 0;
      let records = 0;
      if (discarding) {
        const newline = data.indexOf(10);
        consumed = newline < 0 ? n : newline + 1;
        discarding = newline < 0 && (job.running || checkpoint.offset + n < size);
      }
      while (consumed < n && records < LOCAL_OUTPUT_LIMITS.records) {
        const newline = data.indexOf(10, consumed);
        if (newline < 0) break;
        const part = data.subarray(consumed, newline).toString("utf8");
        log.append({ eventId: `byte-${checkpoint.offset + consumed}`, type: "output", timestamp: clock.now(), provenance: "local-cli", data: part });
        consumed = newline + 1;
        records++;
      }
      if (!consumed && n === pageBytes) {
        log.append({ eventId: `byte-${checkpoint.offset}`, type: "gap", data: "oversized local record omitted", timestamp: clock.now() });
        consumed = n; records++;
        discarding = job.running || checkpoint.offset + n < size;
      }
      // An exit can leave a final line without newline. Preserve it once.
      if (!discarding && !job.running && records < LOCAL_OUTPUT_LIMITS.records && n && consumed < n && checkpoint.offset + n === size) {
        log.append({ eventId: `byte-${checkpoint.offset + consumed}`, type: "output", data: data.subarray(consumed).toString("utf8"), timestamp: clock.now(), provenance: "local-cli" });
        consumed = n; records++;
      }
      meter.records = (meter.records || 0) + records;
      const pending = discarding || checkpoint.offset + consumed < size;
      writeJsonAtomic(checkpointFile, { offset: checkpoint.offset + consumed, pending, discarding });
      return pending || retained;
    } finally { closeSync(fd); }
  }
  function observe({ meter = {} } = {}) {
    const id = currentId(), active = id && read(id);
    if (active?.leaderOnly && active.pid && !active.killed) {
      const { members, error, orphans, orphanError } = inspectIsolated(active);
      try { recordIsolated(active, members, error || orphanError, orphans); }
      catch (failure) { if (failure.code !== "RUN_STOP_UNVERIFIED") throw failure; }
    }
    const queue = outputQueue(), job = current(), old = queue.runs[0], remaining = queue.runs.slice(1);
    cleanupRuntime(job);
    if (old && old !== job?.id) {
      const previous = read(old);
      cleanupRuntime(previous);
      if (!previous?.privateOutput) throw new Error(`queued output ${old} lacks its owned job metadata; preserve the queue and restore job.json before replay`);
      if (observeRun({ ...previous, running: running(previous) }, meter)) remaining.push(old);
    }
    const retained = job ? observeRun(job, meter) : false;
    if (old === job?.id && retained) remaining.push(old);
    if (old) writeJsonAtomic(projectionQueue, { version: 1, runs: remaining });
    return meter;
  }
  function outputNextAt() {
    const ids = new Set([currentId(), ...outputQueue().runs]);
    let due = Infinity;
    for (const id of ids) {
      const job = id && read(id);
      if (!job?.privateOutput) continue;
      const [log, metadata] = privateFiles(id), checkpoint = outputCheckpoint(id);
      const size = existsSync(log) ? statSync(log).size : 0;
      if (checkpoint.pending || size !== checkpoint.offset && existsSync(log)) return clock.now();
      if ((existsSync(log) || existsSync(metadata)) && existsSync(join(dirOf(id), "result.json")))
        due = Math.min(due, readJson(metadata)?.expiresAt ?? job.startedAt + PRIVATE_OUTPUT_RETENTION_MS);
    }
    return Number.isFinite(due) ? due : null;
  }
  // A terminated leader can leave tool subprocesses behind. Do not start a second
  // writer until its tool processes are gone, even though cancellation recorded an exit.
  const running = job => {
    if (!job?.pid) return false;
    if (job.leaderOnly) {
      if (job.killed) return job.stopSettledAt == null;
      const members = settledIsolatedMembers(job);
      return members === null || members.length > 0;
    }
    if (!job.killed && job.exit !== null) return false;
    if (!job.killed && probe) return probe(job.pid, job.bin);
    // A present but unverified PID and descendants of an exited leader both
    // keep the writer open. Silence or a mismatched command is not cessation.
    if (!job.killed && exists(job.pid) && birth(job.pid) === job.birth && job.birth) return true;
    const members = processes(job.pid, job.stopMembers ?? []);
    return !job.killed && exists(job.pid) || members === null || members.length > 0;
  };
  const unverified = () => Object.assign(new Error("Cannot verify the interrupted process tree. Inspect its remaining processes before retrying; no replacement was started."), { code: "RUN_STOP_UNVERIFIED" });
  const verifiedMembers = job => job.stopOwnershipVersion === 1 ? job.stopMembers ?? [] : [];
  const legacyCandidates = job => job.stopOwnershipVersion === 1 ? job.stopCandidates ?? [] : job.stopMembers ?? [];

  function inspectIsolated(job) {
    try {
      let orphans = [];
      const members = processes(job.pid, verifiedMembers(job), undefined, {
        birth: job.birth, exists, candidates: legacyCandidates(job), orphans: job.stopOrphans,
        recordOrphans: records => { orphans = records; },
      });
      if (members === null) return { members, error: `Process inspection unavailable for root PID ${job.pid}` };
      if (members.length + orphans.length > STOP_MEMBER_LIMIT) return { members: null, error: `Ownership snapshot exceeds ${STOP_MEMBER_LIMIT} members for root PID ${job.pid}` };
      const detail = orphans.slice(0, 8).map(member => `PID ${member.pid} (birth ${member.started}, group ${member.group})`);
      const orphanError = detail.length ? `Unresolved process-group members: ${detail.join(", ")} (${orphans.length} total)` : null;
      return { members, error: null, orphans, orphanError };
    } catch (error) {
      if (error.code !== "RUN_STOP_UNVERIFIED") throw error;
      return { members: null, error: error.message };
    }
  }

  function settledIsolatedMembers(job) {
    const { members, error, orphanError } = inspectIsolated(job);
    return error || orphanError ? null : members;
  }

  function recordIsolated(job, members, error = null, orphans = job.stopOrphans ?? []) {
    const known = new Map(verifiedMembers(job).map(member => [member.pid, member]));
    for (const member of members ?? []) known.set(member.pid, member);
    if (known.size > STOP_MEMBER_LIMIT) {
      const detail = `Ownership history exceeds ${STOP_MEMBER_LIMIT} members for root PID ${job.pid}`;
      if (job.stopError !== detail) write(job.id, { ...job, stopError: detail });
      throw stopError(detail);
    }
    const candidates = legacyCandidates(job);
    const next = { ...job, stopOwnershipVersion: 1, stopMembers: [...known.values()], stopOrphans: orphans,
      ...(candidates.length ? { stopCandidates: candidates } : {}), stopRemaining: members ?? job.stopRemaining ?? null, stopError: error,
      ...(job.killed && !error && members?.length === 0 ? { stopSettledAt: clock.now() } : {}) };
    if (JSON.stringify(job) !== JSON.stringify(next)) write(job.id, next);
    return next;
  }

  function reconcileIsolated(job, { observationOnly = false } = {}) {
    if (job.stopSettledAt != null) return;
    const sig = clock.now() >= job.killAfter ? "SIGKILL" : "SIGTERM";
    const counter = sig === "SIGKILL" ? "stopKillAttempts" : "stopTermAttempts";
    const attempts = job[counter] ?? 0;
    const delivered = new Set();
    for (let pass = 0; pass <= STOP_PASSES; pass++) {
      const { members, error, orphans, orphanError } = inspectIsolated(job);
      const observeOnly = observationOnly || attempts >= STOP_SIGNAL_ATTEMPTS;
      job = recordIsolated(job, members, error || orphanError || (observeOnly && members.length ? job.stopError : null), orphans);
      if (error) throw stopError(error);
      if (!members.length) {
        if (orphanError) throw stopError(orphanError);
        return;
      }
      if (pass === STOP_PASSES || observeOnly) break;
      const targets = members.filter(member => !delivered.has(member.pid));
      if (!targets.length) break;
      if (pass === 0) {
        job = { ...job, [counter]: attempts + 1 };
        write(job.id, job);
      }
      try { signalRun(job, targets, sig); }
      catch (error) {
        recordIsolated(job, members, error.message);
        throw error;
      }
      for (const target of targets) delivered.add(target.pid);
    }
    if (job.stopOrphans?.length) throw stopError(job.stopError);
    if (sig === "SIGKILL" && (job.stopKillAttempts ?? 0) >= STOP_SIGNAL_ATTEMPTS) {
      const detail = `Stop policy exhausted for root PID ${job.pid}`;
      recordIsolated(job, job.stopRemaining, detail);
      throw stopError(detail);
    }
  }

  const verifiedStopMembers = job => {
    if (!job.birth) return null;
    const members = processes(job.pid);
    return members?.some(m => m.pid === job.pid && m.started === job.birth) && birth(job.pid) === job.birth ? members : null;
  };
  const signalRun = (job, members, sig) => {
    if (members === null) throw unverified();
    for (const m of members) {
      if (!job.stopMembers?.some(old => sameProcess(m, old))) throw unverified();
    }
    const targets = members.filter(m => exists(m.pid));
    if (!job.leaderOnly && targets.some(member => birth(member.pid) !== member.started && exists(member.pid))) throw unverified();
    // Signal only individually identified members. A shared or reused group
    // can contain a process that was never owned by this run.
    targets.sort((a, b) => (a.pid === job.pid) - (b.pid === job.pid));
    let direct = targets;
    if (job.leaderOnly && targets.length) {
      // Deliver to the original worker before stopping its launcher. This
      // also handles sudo executing the worker in place of the launcher PID.
      let delegated;
      try { delegated = signalWorker(readJson(join(dirOf(job.id), "cmd.json")), targets, sig); }
      catch { throw stopError(`Worker helper refused or returned an invalid ${sig} receipt for PIDs ${targets.slice(0, 8).map(m => m.pid).join(", ")} (${targets.length} total)`); }
      if (!(delegated instanceof Set) || [...delegated].some(pid => !targets.some(member => member.pid === pid))) {
        throw stopError(`Invalid ${sig} receipt for root PID ${job.pid}`);
      }
      direct = targets.filter(m => m.pid === job.pid && !delegated.has(m.pid) &&
        (m.uid === undefined || m.uid === process.getuid()));
    }
    for (const member of direct) {
      if (!exists(member.pid)) continue;
      if (birth(member.pid, job.leaderOnly && member.uid !== undefined ? { uid: process.getuid() } : undefined) !== member.started) {
        if (!exists(member.pid)) continue;
        throw stopError(`Cannot verify PID ${member.pid} with recorded birth ${member.started}`);
      }
      try { signal(member.pid, sig); } catch (e) { if (e.code !== "ESRCH") throw e; }
    }
  };
  const finishKill = job => {
    if (job?.leaderOnly && job?.killed) return reconcileIsolated(job);
    if (job?.killed) signalRun(job, processes(job.pid, job.stopMembers ?? []), "SIGKILL");
  };

  /** Spawn durably. inheritEnv=false uses only the caller's env plus run-directory metadata.
   * Keep launch controls separate from the options recorded by runners.
   */
  async function start(name, cmd, args, { cwd, env = {}, inheritEnv = true, runId = null, privateOutput = null, runtimeSettings = null },
    { executionKind, beforeSpawn } = {}) {
    const id = runId || `${stamp(clock)}-${slug(name)}`;
    const preparationKeychain = process.platform === "darwin" && executionKind === "intake" &&
      !inheritEnv && env.CFFIXED_USER_HOME === env.HOME && typeof env.HOME === "string";
    let out, ownedSettings = false, spawnedJob = null, spawnAttempted = false;
    try {
      prepareStart();
      const prior = currentId();
      const artifacts = prepareRuntimeCache(cwd, env, prior && resources(prior));
      ensureDir(dirOf(id), 0o700);
      if (artifacts) writeJsonAtomic(join(dirOf(id), "runtime-artifacts.json"), { ...artifacts, run: id }, 0o600, { durable: true });
      if (privateOutput) {
        const redactions = Object.entries(env).filter(([key]) => /token|password|secret|api_key/i.test(key)).map(([, value]) => value).filter(Boolean);
        writeJsonAtomic(join(dirOf(id), "sensitive-redactions.json"), { expiresAt: clock.now() + PRIVATE_OUTPUT_RETENTION_MS, secrets: redactions });
        writeFileSync(join(dirOf(id), "job.log"), "", { mode: 0o600 });
      }
      out = openSync(join(dirOf(id), privateOutput ? "provider.log" : "job.log"), "w", 0o600);
      if (runtimeSettings) {
        const index = args.indexOf("--settings");
        if (index < 0 || args[index + 1] !== runtimeSettings.settings) throw new Error("runtime settings do not match the launch arguments");
        const directory = realpathSync(dirOf(id)), checkout = realpathSync(cwd || process.cwd());
        if (directory === checkout || directory.startsWith(checkout + sep)) throw new Error("runtime settings must be outside the agent checkout");
        const destination = join(dirOf(id), RUNTIME_SETTINGS_FILE);
        const settings = claudeRuntimeSettings(runtimeSettings.settings, destination, runtimeSettings.node);
        ownedSettings = settings === destination;
        args = [...args]; args[index + 1] = settings;
      }
      const selected = launch?.(cmd, args, { cwd, env, inheritEnv, executionKind });
      const boundary = selected instanceof Promise ? await selected : selected;
      const childCmd = boundary?.cmd ?? cmd, childArgs = boundary?.args ?? args;
      writeFileSync(join(dirOf(id), "cmd.json"), JSON.stringify({ cmd: childCmd, args: childArgs, cwd }, null, 1), { mode: 0o600 });
      if (boundary) beforeSpawn?.();
      // spawn changes the OS directory but inherits PWD. OpenCode 1.18.31 prefers PWD for its tool root;
      // leaving the daemon's value here can send edits and Git writes to the wrong checkout.
      spawnAttempted = true;
      const child = boundary?.options ?? { cwd, env: { ...(inheritEnv ? process.env : {}), ...env, PWD: resolve(cwd || process.cwd()), CP_RUN_DIR: dirOf(id) } };
      const p = spawn(childCmd, childArgs, { ...child, detached: true, stdio: ["ignore", out, out] });
      const job = { id, name, pid: p.pid ?? null, birth: birth(p.pid), bin: childCmd, startedAt: clock.now(), exit: null, cmd: `${cmd} ${args.slice(0, 4).join(" ")}`,
        ...(boundary?.leaderOnly ? { leaderOnly: true } : {}), ...(privateOutput ? { privateOutput } : {}), ...(ownedSettings ? { runtimeSettings: true } : {}), ...(preparationKeychain ? { preparationKeychain } : {}) };
      spawnedJob = job;
      let startupFailed = false;
      p.on("error", err => {
        if (startupFailed) return;
        const j = read(id) || job;
        write(id, { ...j, exit: 127, endedAt: clock.now(), error: err.message });
        cleanupRuntime(job);
      });
      // A death by signal has no exit code; record the signal so it is never mistaken for success.
      p.on("exit", (code, signal) => {
        const j = read(id);
        // kill owns the terminal record while its fallback is pending. If that write
        // failed, retrying it here could throw out of band before descendants are killed.
        if (!startupFailed && j && j.pid === p.pid && j.exit === null && !pendingKills.has(id)) write(id, { ...j, exit: code ?? 128, signal: signal ?? null, endedAt: clock.now() });
        cleanupRuntime(j || job);
      });
      p.unref();
      try {
        write(id, job);
        writeFileSync(pointer, id);
        return job;
      } catch (error) {
        startupFailed = true;
        // This PID belongs to the child just spawned. Do not depend on job.json or
        // latest-run: either may be missing, truncated, or still point to an older run.
        if (job.pid) {
          // Capture descendants before the leader can exit in response to TERM.
          try {
            if (!terminate(job) && job.birth && birth(job.pid) === job.birth) p.kill("SIGTERM");
          } finally { await waitForKill(id); }
        }
        throw error;
      }
    } catch (error) {
      if (ownedSettings || spawnedJob?.preparationKeychain) cleanupRuntime(spawnedJob || { id, runtimeSettings: true });
      if (preparationKeychain && !spawnedJob && cwd) cleanupPreparationKeychain(cwd);
      throw spawnAttempted ? error : dispatchNotSentError(error);
    } finally {
      // spawn duplicates this descriptor for the child. Close the parent's copy
      // on successful startup and on pre/post-spawn failures alike.
      if (out !== undefined) try { closeSync(out); } catch { /* closed */ }
    }
  }

  /** The newest run with liveness resolved: { ...job, running }. Null when nothing has run. */
  function current() {
    const id = currentId();
    const job = id && read(id);
    return job ? { ...job, running: running(job) } : null;
  }

  /**
   * Record the outcome of a run whose process is gone but whose exit was never written (the daemon was not there
   * when it ended). `inferExit` decides from the log lines the caller already read.
   */
  function settle(id, inferExit = () => 1) {
    const job = read(id);
    cleanupRuntime(job);
    if (!job || job.exit !== null) return job;
    if (running(job)) return { ...job, running: true };
    const settled = { ...job, exit: inferExit(), endedAt: clock.now(), inferred: true };
    write(id, settled);
    return settled;
  }

  // A persisted, ownership-checked job or a child just created by start owns this PID.
  function terminate(job) {
    if (pendingKills.has(job.id)) return true;
    const members = job.leaderOnly ? inspectIsolated(job).members : verifiedStopMembers(job);
    if (!members?.length) return false;
    const stopped = { ...job, killed: true, ...(job.leaderOnly ? { stopOwnershipVersion: 1 } : {}), stopMembers: members };
    scheduleKill(job.id, () => signalRun(stopped, job.leaderOnly ? inspectIsolated(stopped).members : processes(job.pid, members), "SIGKILL"));
    signalRun(stopped, members, "SIGTERM");
    return true;
  }

  function scheduleKill(id, fallback) {
    if (pendingKills.has(id)) return;
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const timer = setTimeout(() => {
      let error = null;
      try { fallback(); } catch (e) { error = e; }
      finally { pendingKills.delete(id); finish(error); }
    }, STOP_GRACE_MS);
    timer.unref();
    pendingKills.set(id, { timer, done });
  }

  /** Stop the verified author and tools. The fallback rechecks each recorded member. */
  function kill(id) {
    const job = read(id);
    if (job?.leaderOnly && job.pid) {
      if (job.stopSettledAt != null) return false;
      if (job.killed) {
        reconcileIsolated(job, { observationOnly: pendingKills.has(id) });
        return false;
      }
      if (!running(job)) return false;
      const stopped = { ...job, exit: job.exit ?? 137, endedAt: job.endedAt ?? clock.now(), killed: true,
        killAfter: clock.now() + STOP_GRACE_MS };
      write(id, stopped);
      scheduleKill(id, () => finishKill(read(id)));
      reconcileIsolated(stopped);
      return true;
    }
    if (job?.killed) {
      // Recovery is based on surviving process identities, not an arbitrary deadline.
      // Reads (including tracker GETs) never signal.
      if (clock.now() >= job.killAfter) finishKill(job);
      return false;
    }
    if (!job || !running(job)) return false;
    const stopMembers = verifiedStopMembers(job);
    if (!stopMembers) throw unverified();
    const stopped = { ...job, exit: 137, endedAt: clock.now(), killed: true, stopMembers, killAfter: clock.now() + 5000 };
    // Own the fallback before writing evidence: a full disk must not leave the
    // child alive or let an exit callback throw before its tools are stopped.
    scheduleKill(id, () => finishKill(stopped));
    try { write(id, stopped); }
    finally { signalRun(stopped, stopMembers, "SIGTERM"); }
    return true;
  }

  /** Keep a short-lived caller alive until its requested stop fallback has run. */
  function waitForKill(id) {
    const pending = pendingKills.get(id);
    if (!pending) return Promise.resolve();
    pending.timer.ref();
    return pending.done.then(error => { if (error) throw error; });
  }

  const settledProcesses = job => Boolean(job && job.exit != null && (!job.pid || (job.leaderOnly
    ? job.killed ? job.stopSettledAt != null : settledIsolatedMembers(job)?.length === 0
    : processes(job.pid, job.stopMembers ?? [])?.length === 0)));
  return { root, start, prepareStart, current, read, lines, observe, outputNextAt, settle, kill, waitForKill, dirOf, resources,
    phase: (id, provider) => {
      const { lines } = logWindow(dirOf(id), { count: 24 });
      const last = lines.flatMap(line => harnessLine(provider, line) || []).findLast(event => ["tool", "beat", "result"].includes(event?.kind));
      return ["tool", "beat"].includes(last?.kind) ? "tool-observed" : last?.kind === "result" ? "final-event-observed" : "output-unresolved";
    }, cleanupSettled: id => settledProcesses(read(id)), annotate: (id, patch) => { const job = read(id); if (job) write(id, { ...job, ...patch }); } };
}
