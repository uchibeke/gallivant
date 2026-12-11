import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { writeJsonAtomic } from "./fs.mjs";
import { acquireProcessLock } from "./daemon.mjs";

const security = "/usr/bin/security";
const relativeStorage = "Library/Keychains/.gallivant";
const databaseName = "session.keychain-db";
const secretName = "passphrase";
const readyName = "ready";
const lockName = ".native-keychain.lock";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

export function macKeychainError(stage) {
  return Object.assign(new Error(`Private macOS Keychain setup failed (${stage}). Check /usr/bin/security, private workspace permissions and the worker's macOS Security session, then retry the launch.`), { code: "MACOS_PRIVATE_KEYCHAIN" });
}

function entry(path) {
  try { return lstatSync(path); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

function privateEntry(path, directory, optional = false) {
  const info = entry(path);
  if (!info && optional) return false;
  if (!info || !(directory ? info.isDirectory() : info.isFile() && info.nlink === 1) ||
      info.uid !== process.getuid() || (info.mode & 0o022)) throw macKeychainError("unsafe private path");
  return true;
}

function directory(path, created) {
  if (!privateEntry(path, true, true)) {
    mkdirSync(path, { mode: 0o700 });
    created.push(path);
  }
}

function within(root, target) {
  const path = relative(root, target);
  return !isAbsolute(path) && path.split(sep)[0] !== "..";
}

function confinedHome(home, root) {
  if (![home, root].every(path => typeof path === "string" && isAbsolute(path) && !path.split(sep).includes(".."))) {
    throw macKeychainError("private home");
  }
  const canonicalHome = realpathSync(home), scope = realpathSync(root);
  const account = realpathSync(userInfo().homedir);
  if (!within(scope, canonicalHome) || within(canonicalHome, account) ||
      /["\\\x00-\x1f\x7f]/.test(canonicalHome)) throw macKeychainError("private home");
  privateEntry(scope, true);
  privateEntry(canonicalHome, true);
  return canonicalHome;
}

function run(args, env, input) {
  return spawnSync(security, args, { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    timeout: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
}

// Callers must supply a launcher-owned HOME and retain it until its children
// settle. Only the isolated Security preferences and the owned database change.
export function prepareMacKeychain(env, { root, platform = process.platform, invoke = run,
  checkBinary = () => accessSync(security, constants.X_OK), acquire = acquireProcessLock } = {}) {
  if (platform !== "darwin") return env;
  let stage = "security executable", lock, rollback;
  try {
    checkBinary();
    stage = "private home";
    const home = confinedHome(env.HOME, root);
    const selectors = { HOME: home, CFFIXED_USER_HOME: home, LC_ALL: "C" };
    const library = join(home, "Library"), prefs = join(library, "Preferences");
    const keychains = join(library, "Keychains"), storage = join(home, relativeStorage);
    const plist = join(prefs, "com.apple.security.plist");
    const database = join(storage, databaseName), secret = join(storage, secretName), ready = join(storage, readyName);
    const paths = [library, prefs, keychains, storage];
    const checked = (args, input) => {
      const result = invoke(args, selectors, input);
      if (result.status !== 0 || result.error || result.stderr) throw macKeychainError(stage);
      return result.stdout.trim();
    };
    const quote = path => `"${path}"`;
    const list = () => checked(["list-keychains", "-d", "user"]).split("\n").map(line => line.trim()).filter(Boolean);
    stage = "setup lock";
    // Existing process exclusion retires only a demonstrably dead owner.
    // A live or unverified owner gets an immediate, bounded refusal.
    privateEntry(join(home, lockName), false, true);
    lock = acquire(join(home, lockName), "private Keychain");
    stage = "existing configuration";
    for (const path of paths) privateEntry(path, true, true);
    if (entry(storage)?.mode & 0o077) throw macKeychainError(stage);
    const preferenceExists = privateEntry(plist, false, true);
    const hasSecret = privateEntry(secret, false, true);
    const isReady = privateEntry(ready, false, true);
    if (isReady && ((lstatSync(ready).mode & 0o777) !== 0o600 ||
        !preferenceExists || JSON.parse(readFileSync(ready, "utf8")).preferences !== digest(readFileSync(plist)))) {
      throw macKeychainError(stage);
    }
    const exists = privateEntry(database, false, true);
    const current = invoke(["default-keychain", "-d", "user"], selectors);
    const selected = current.status === 0 && !current.error && !current.stderr ? current.stdout.trim() : null;
    const missing = !current.error && current.status === 1 &&
      current.stderr.includes("A default keychain could not be found");
    if (!selected && !missing) throw macKeychainError(stage);

    if (!hasSecret) {
      if (isReady || exists) throw macKeychainError(stage);
      if (selected) {
        const path = /^"([^"]+)"$/.exec(selected)?.[1];
        if (!path || !isAbsolute(path) || !within(home, path) ||
            !within(home, realpathSync(path)) || !privateEntry(path, false)) throw macKeychainError(stage);
        return Object.assign(env, { HOME: home, CFFIXED_USER_HOME: home });
      }
      if (preferenceExists) throw macKeychainError(stage);
    }
    if (selected && selected !== quote(database)) throw macKeychainError(stage);
    if (list().some(path => path !== quote(database))) throw macKeychainError(stage);
    if (isReady && (!exists || selected !== quote(database))) throw macKeychainError(stage);

    const created = [];
    const oldPreferences = preferenceExists && !isReady ? readFileSync(plist) : null;
    // Pending state survives interruption. An ordinary failure restores this
    // attempt's starting state, so a retry can still use its original password.
    rollback = () => {
      if (isReady) return;
      if (!exists) rmSync(database, { force: true });
      if (!hasSecret) rmSync(secret, { force: true });
      rmSync(ready, { force: true });
      if (oldPreferences) writeFileSync(plist, oldPreferences, { mode: 0o600 });
      else rmSync(plist, { force: true });
      for (const path of created.reverse()) {
        if (path === storage) rmSync(path, { recursive: true, force: true });
        else rmdirSync(path);
      }
    };

    stage = "database creation";
    for (const path of paths) directory(path, created);
    if (!hasSecret) writeJsonAtomic(secret, randomBytes(32).toString("hex"), 0o600, { durable: true });
    if ((lstatSync(secret).mode & 0o777) !== 0o600) throw macKeychainError(stage);
    const password = JSON.parse(readFileSync(secret, "utf8"));
    if (typeof password !== "string" || !/^[a-f0-9]{64}$/.test(password)) throw macKeychainError(stage);
    // Security reads subcommands from stdin. Passwords stay out of argv,
    // inherited environments and diagnostics.
    if (!exists) {
      checked(["-i", "-q"], `create-keychain -p ${password} ${quote(database)}\n`);
      privateEntry(database, false);
    }
    stage = "database unlock";
    checked(["-i", "-q"], `unlock-keychain -p ${password} ${quote(database)}\n`);
    checked(["set-keychain-settings", database]);
    stage = "database selection";
    if (!isReady) {
      checked(["list-keychains", "-d", "user", "-s", database]);
      checked(["default-keychain", "-d", "user", "-s", database]);
    }
    if (checked(["default-keychain", "-d", "user"]) !== quote(database) || list().join("\n") !== quote(database)) throw macKeychainError(stage);
    if (!isReady) {
      privateEntry(plist, false);
      writeJsonAtomic(ready, { version: 1, preferences: digest(readFileSync(plist)) }, 0o600, { durable: true });
    }
    return Object.assign(env, { HOME: home, CFFIXED_USER_HOME: home });
  } catch {
    try { rollback?.(); }
    catch { throw macKeychainError("setup rollback"); }
    throw macKeychainError(stage);
  } finally {
    try { lock?.release(); }
    catch { throw macKeychainError("setup lock release"); }
  }
}

// Preparation retains its profile and diagnostics after a turn. Remove just
// the two generated files once the runner has confirmed the scope has settled.
export function cleanupPreparationKeychain(cwd) {
  if (process.platform !== "darwin") return;
  let lock;
  try {
    const home = confinedHome(join(cwd, "home"), cwd);
    const storage = join(home, relativeStorage);
    if (realpathSync(storage) !== storage || !privateEntry(storage, true, true) ||
        (lstatSync(storage).mode & 0o077)) return;
    const secret = join(storage, secretName), database = join(storage, databaseName);
    if (!privateEntry(secret, false, true)) return;
    lock = acquireProcessLock(join(home, lockName), "private Keychain");
    if (privateEntry(join(storage, readyName), false, true)) {
      const plist = join(home, "Library/Preferences/com.apple.security.plist");
      if (realpathSync(join(home, "Library/Preferences")) !== join(home, "Library/Preferences")) return;
      if (privateEntry(plist, false, true) &&
          JSON.parse(readFileSync(join(storage, readyName), "utf8")).preferences === digest(readFileSync(plist))) rmSync(plist);
      rmSync(join(storage, readyName));
    }
    if (privateEntry(database, false, true)) rmSync(database);
    rmSync(secret, { force: true });
  } catch { /* A future settlement can retry an unavailable cleanup. */ }
  finally { try { lock?.release(); } catch { /* Preserve the existing turn outcome. */ } }
}
