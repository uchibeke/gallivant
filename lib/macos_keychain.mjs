import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { writeJsonAtomic } from "./fs.mjs";
import { acquireProcessLock } from "./daemon.mjs";

const security = "/usr/bin/security";
const relativeStorage = "Library/Keychains/.gallivant";
const databaseName = "session.keychain-db";
const secretName = "passphrase";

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

function directory(parent, name) {
  const path = join(parent, name);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  privateEntry(path, true);
  return path;
}

function run(args, env, input) {
  return spawnSync(security, args, { env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    timeout: 5000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
}

// Callers must supply a launcher-owned HOME and retain it until its children
// settle. Only the isolated Security preferences and the owned database change.
export function prepareMacKeychain(env, { platform = process.platform, invoke = run,
  checkBinary = () => accessSync(security, constants.X_OK), acquire = acquireProcessLock } = {}) {
  if (platform !== "darwin") return env;
  let stage = "security executable", lock;
  try {
    checkBinary();
    stage = "private home";
    const home = realpathSync(env.HOME);
    const account = realpathSync(userInfo().homedir);
    if (home === account || account.startsWith(home + "/") || /["\\\x00-\x1f\x7f]/.test(home)) throw macKeychainError(stage);
    privateEntry(home, true);
    Object.assign(env, { HOME: home, CFFIXED_USER_HOME: home });

    // Security receives the very same home selectors as the eventual child,
    // with no provider variables, loader overrides or preference overrides.
    const selectors = { HOME: home, CFFIXED_USER_HOME: home, LC_ALL: "C" };
    const library = directory(home, "Library");
    const prefs = directory(library, "Preferences");
    const storage = directory(directory(library, "Keychains"), ".gallivant");
    if (lstatSync(storage).mode & 0o077) throw macKeychainError("unsafe private storage");
    const plist = join(prefs, "com.apple.security.plist");
    const database = join(storage, databaseName);
    const secret = join(storage, secretName);
    const checked = (args, input) => {
      const result = invoke(args, selectors, input);
      if (result.status !== 0 || result.error || result.stderr) throw macKeychainError(stage);
      return result.stdout.trim();
    };
    const quote = path => `"${path}"`;
    stage = "setup lock";
    lock = acquire(join(storage, "setup.lock"), "private Keychain");
    privateEntry(plist, false, true);
    stage = "isolated search list";
    const list = () => checked(["list-keychains", "-d", "user"]).split("\n").map(line => line.trim()).filter(Boolean);
    const entries = list();
    const existingDefault = invoke(["default-keychain", "-d", "user"], selectors);
    if (existingDefault.error || (existingDefault.status === 0
      ? existingDefault.stdout.trim() !== quote(database)
      : existingDefault.status !== 1 || !existingDefault.stderr.includes("A default keychain could not be found"))) {
      throw macKeychainError(stage);
    }
    if (entries.some(path => path !== quote(database))) throw macKeychainError(stage);

    stage = "database creation";
    const exists = privateEntry(database, false, true);
    if (!privateEntry(secret, false, true)) {
      if (exists) throw macKeychainError(stage);
      writeJsonAtomic(secret, randomBytes(32).toString("hex"), 0o600, { durable: true });
    }
    if ((lstatSync(secret).mode & 0o777) !== 0o600) throw macKeychainError(stage);
    const password = JSON.parse(readFileSync(secret, "utf8"));
    if (!/^[a-f0-9]{64}$/.test(password)) throw macKeychainError(stage);
    // The tool parses subcommands from stdin in interactive mode. Keeping the
    // password there excludes it from argv, inherited env and error objects.
    if (!exists) {
      try {
        checked(["-i", "-q"], `create-keychain -p ${password} ${quote(database)}\n`);
        privateEntry(database, false);
      } catch (error) {
        rmSync(database, { force: true });
        throw error;
      }
    }
    stage = "database selection";
    checked(["set-keychain-settings", database]);
    checked(["list-keychains", "-d", "user", "-s", database]);
    checked(["default-keychain", "-d", "user", "-s", database]);
    if (checked(["default-keychain", "-d", "user"]) !== quote(database) || list().join("\n") !== quote(database)) throw macKeychainError(stage);
    stage = "database unlock";
    checked(["-i", "-q"], `unlock-keychain -p ${password} ${quote(database)}\n`);
    return env;
  } catch { throw macKeychainError(stage); }
  finally {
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
    const home = join(realpathSync(cwd), "home");
    if (realpathSync(home) !== home) return;
    const storage = join(home, relativeStorage);
    if (realpathSync(storage) !== storage || !privateEntry(storage, true, true) ||
        (lstatSync(storage).mode & 0o077)) return;
    const secret = join(storage, secretName), database = join(storage, databaseName);
    if (!privateEntry(secret, false, true)) return;
    lock = acquireProcessLock(join(storage, "setup.lock"), "private Keychain");
    if (privateEntry(database, false, true)) rmSync(database);
    rmSync(secret, { force: true });
  } catch { /* A future settlement can retry an unavailable cleanup. */ }
  finally { try { lock?.release(); } catch { /* Preserve the existing turn outcome. */ } }
}
