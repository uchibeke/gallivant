import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { acquireProcessLock } from "../lib/daemon.mjs";
import { waitForAuthorSettlement } from "../lib/local_plan_author.mjs";
import { prepareMacKeychain } from "../lib/macos_keychain.mjs";

function scope(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "native-keychain-test-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { HOME: home };
}

const db = env => join(env.HOME, "Library", "Keychains", ".gallivant", "session.keychain-db");

test("Linux has no filesystem or tool dependency", t => {
  const env = scope(t);
  const unexpected = () => assert.fail("Darwin setup ran");
  assert.equal(prepareMacKeychain(env, { platform: "linux", checkBinary: unexpected, invoke: unexpected }), env);
  assert.equal(existsSync(join(env.HOME, "Library")), false);
});

test("private selection and retry use home-local state and keep secrets off argv", t => {
  const first = scope(t), second = scope(t), states = new Map(), passwords = new Map();
  let fail = true;
  const options = {
    platform: "darwin",
    checkBinary() {},
    acquire: () => ({ release() {} }),
    invoke(args, env, input) {
      assert.equal(env.HOME, env.CFFIXED_USER_HOME);
      const path = db(env);
      const state = states.get(path) ?? {};
      states.set(path, state);
      const result = (stdout = "") => ({ status: 0, stdout, stderr: "" });
      if (args[0] === "-i") {
        assert.deepEqual(args, ["-i", "-q"]);
        const [, op, password, target] = input.match(/^(create|unlock)-keychain -p ([0-9a-f]{64}) "(.*)"\n$/);
        assert.equal(target, path);
        if (op === "create") {
          if (fail) {
            fail = false;
            writeFileSync(path, "partial", { mode: 0o600 });
            return { status: 1, stderr: password };
          }
          assert.equal(existsSync(path), false);
          writeFileSync(path, "empty", { mode: 0o600 });
          passwords.set(path, password);
        } else assert.ok(password === passwords.get(path), "unlock reused the private passphrase");
        return result();
      }
      if (args.includes("-s")) {
        assert.equal(args.at(-1), path);
        state[args[0]] = `"${path}"\n`;
        writeFileSync(join(env.HOME, "Library/Preferences/com.apple.security.plist"), "private preferences");
        return result();
      }
      if (args[0] === "set-keychain-settings") return result();
      if (args[0] === "default-keychain" && !state[args[0]]) {
        return { status: 1, stdout: "", stderr: "A default keychain could not be found" };
      }
      return result(state[args[0]]);
    },
  };
  assert.throws(() => prepareMacKeychain(first, { ...options, root: first.HOME }), {
    code: "MACOS_PRIVATE_KEYCHAIN",
    message: /^Private macOS Keychain setup failed \(database creation\)\./,
  });
  assert.equal(existsSync(join(first.HOME, "Library")), false);
  assert.equal(prepareMacKeychain(first, { ...options, root: first.HOME }), first);
  assert.equal(prepareMacKeychain(second, { ...options, root: second.HOME }), second);
  assert.equal(prepareMacKeychain(first, { ...options, root: first.HOME }), first);
  const secret = join(first.HOME, "Library/Keychains/.gallivant/passphrase");
  assert.equal(statSync(secret).mode & 0o777, 0o600);
  const ready = join(first.HOME, "Library/Keychains/.gallivant/ready");
  assert.equal(statSync(ready).mode & 0o777, 0o600);
  const passwordBeforeInterruption = readFileSync(secret);
  rmSync(ready); // The database and preferences are durable before readiness.
  prepareMacKeychain(first, { ...options, root: first.HOME });
  assert.ok(readFileSync(secret).equals(passwordBeforeInterruption), "retry preserved the private passphrase");
  assert.equal(statSync(ready).mode & 0o777, 0o600);
  assert.ok(passwords.get(db(first)) !== passwords.get(db(second)), "scopes received distinct passphrases");
  rmSync(first.HOME, { recursive: true });
  assert.equal(readFileSync(db(second), "utf8"), "empty");
});

test("missing security and symlinked Library are rejected before selection", t => {
  const env = scope(t), external = scope(t);
  const options = { platform: "darwin", root: env.HOME, acquire: () => ({ release() {} }), invoke: () => assert.fail("selection ran") };
  assert.throws(() => prepareMacKeychain(env, { ...options, checkBinary() { throw Error("do not log me"); } }),
    { code: "MACOS_PRIVATE_KEYCHAIN", message: /^Private macOS Keychain setup failed \(security executable\)\./ });
  symlinkSync(external.HOME, join(env.HOME, "Library"));
  assert.throws(() => prepareMacKeychain(env, { ...options, checkBinary() {} }), { code: "MACOS_PRIVATE_KEYCHAIN" });
  assert.equal(existsSync(join(external.HOME, "Preferences")), false);
});

test("canonical confinement and lock refusal leave the profile untouched", t => {
  const root = scope(t), foreign = scope(t);
  const forbidden = () => assert.fail("setup must stop before Security runs");
  const options = { platform: "darwin", root: root.HOME, checkBinary() {}, invoke: forbidden };
  const alias = join(root.HOME, "external");
  symlinkSync(foreign.HOME, alias);
  for (const HOME of [foreign.HOME, alias, root.HOME + "/../" + root.HOME.split("/").at(-1), userInfo().homedir]) {
    assert.throws(() => prepareMacKeychain({ HOME }, { ...options, acquire: forbidden }),
      { message: /^Private macOS Keychain setup failed \(private home\)/ });
  }
  assert.throws(() => prepareMacKeychain(root, { ...options, acquire() { throw Error("live owner"); } }),
    { message: /^Private macOS Keychain setup failed \(setup lock\)/ });
  assert.equal(existsSync(join(root.HOME, "Library")), false);
  assert.equal(existsSync(join(foreign.HOME, "Library")), false);
});

test("pre-existing preferences remain byte-for-byte intact with or without a usable default", t => {
  const env = scope(t);
  const directory = join(env.HOME, "Library/Preferences");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "com.apple.security.plist");
  const bytes = Buffer.from([0, 105, 255, 7]);
  writeFileSync(path, bytes);
  const existing = join(env.HOME, "existing.keychain");
  writeFileSync(existing, "", { mode: 0o600 });
  let selected = existing;
  const options = { root: env.HOME, platform: "darwin", checkBinary() {}, acquire: () => ({ release() {} }),
    invoke(args) {
      assert.deepEqual(args, ["default-keychain", "-d", "user"]);
      return selected ? { status: 0, stdout: `"${selected}"`, stderr: "" }
        : { status: 1, stdout: "", stderr: "A default keychain could not be found" };
    },
  };
  assert.equal(prepareMacKeychain(env, options), env);
  selected = join(userInfo().homedir, "unowned.keychain");
  assert.throws(() => prepareMacKeychain(env, options), { code: "MACOS_PRIVATE_KEYCHAIN" });
  selected = null;
  assert.throws(() => prepareMacKeychain(env, options), { code: "MACOS_PRIVATE_KEYCHAIN" });
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(existsSync(join(env.HOME, "Library/Keychains")), false);
});

const runChild = promisify(execFile);
const keychainModule = new URL("../lib/macos_keychain.mjs", import.meta.url).href;
const start = (env, cwd) => runChild(process.execPath, ["--input-type=module", "-e", `
  import { prepareMacKeychain } from ${JSON.stringify(keychainModule)};
  prepareMacKeychain(process.env, { root: process.env.HOME });
`], { env: { ...process.env, ...env }, cwd, timeout: 20_000 });

test("the native test child resolves its module independently of cwd", async t => {
  const { HOME: cwd } = scope(t);
  const launch = start({ HOME: "relative-home" }, cwd);
  if (process.platform === "darwin") await assert.rejects(launch, /setup failed \(private home\)/);
  else await launch;
});

test("Darwin native children resolve isolated defaults and leave the account selections intact", {
  skip: process.platform !== "darwin" || process.env.TEST_NATIVE_MACOS_KEYCHAIN !== "1", timeout: 45_000,
}, async t => {
  const first = scope(t), second = scope(t), sentinel = scope(t);
  const security = (env, name) => {
    const r = spawnSync("/usr/bin/security", [name, "-d", "user"], { env, encoding: "utf8", timeout: 5000 });
    return { status: r.status, stdout: r.stdout?.split("\n").map(line => line.trim()).filter(Boolean).join("\n") };
  };
  const defaults = env => security(env, "default-keychain");
  const lists = env => security(env, "list-keychains");
  const account = [defaults(process.env), lists(process.env)];
  prepareMacKeychain(sentinel, { root: sentinel.HOME });
  const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
  const before = [defaults(sentinel), lists(sentinel), hash(db(sentinel))];
  const lockPath = join(first.HOME, ".native-keychain.lock");
  const lock = acquireProcessLock(lockPath, "test Keychain");
  try {
    await assert.rejects(start(first), /setup lock/);
    assert.equal(existsSync(join(first.HOME, "Library")), false);
  } finally { lock.release(); }
  const dead = spawnSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8", timeout: 5000 });
  assert.equal(dead.status, 0);
  writeFileSync(lockPath, JSON.stringify({ pid: Number(dead.stdout), instance: "exited-test-owner" }), { mode: 0o600 });
  await Promise.all([start(first), start(second)]);
  prepareMacKeychain(first, { root: first.HOME });
  prepareMacKeychain(second, { root: second.HOME });
  for (const env of [first, second]) {
    assert.deepEqual(defaults(env), { status: 0, stdout: `"${db(env)}"` });
    assert.equal(lists(env).stdout, `"${db(env)}"`);
  }
  rmSync(first.HOME, { recursive: true });
  assert.equal(defaults(second).status, 0);
  assert.deepEqual([defaults(process.env), lists(process.env)], account);
  assert.deepEqual([defaults(sentinel), lists(sentinel), hash(db(sentinel))], before);
});


test("author settlement outlives provider exit while a native tool owns the home", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 100 });
  const tool = { pid: 101, group: 101, started: "tool birth" };
  let scans = 0;
  const result = await waitForAuthorSettlement(child, {
    interval: 1,
    inspect(pid, known) {
      assert.equal(pid, child.pid);
      scans++;
      if (scans === 1) {
        child.emit("exit", 7, null);
        return [tool];
      }
      assert.deepEqual(known, [tool]);
      return scans === 2 ? [tool] : [];
    },
  });
  assert.equal(scans, 3);
  assert.deepEqual(result, { exitCode: 7, settled: true });
});

test("author settlement preserves the home if process inspection gets lost", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 100 });
  const result = await waitForAuthorSettlement(child, {
    inspect() {
      child.emit("exit", 0, null);
      return null;
    },
  });
  assert.deepEqual(result, { exitCode: 0, settled: false });
});
