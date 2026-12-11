import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
        } else assert.equal(password, passwords.get(path));
        return result();
      }
      if (args.includes("-s")) {
        assert.equal(args.at(-1), path);
        state[args[0]] = `"${path}"\n`;
        return result();
      }
      if (args[0] === "set-keychain-settings") return result();
      if (args[0] === "default-keychain" && !state[args[0]]) {
        return { status: 1, stdout: "", stderr: "A default keychain could not be found" };
      }
      return result(state[args[0]]);
    },
  };
  assert.throws(() => prepareMacKeychain(first, options), {
    code: "MACOS_PRIVATE_KEYCHAIN",
    message: /^Private macOS Keychain setup failed \(database creation\)\./,
  });
  assert.equal(existsSync(db(first)), false);
  assert.equal(prepareMacKeychain(first, options), first);
  assert.equal(prepareMacKeychain(second, options), second);
  assert.equal(prepareMacKeychain(first, options), first);
  const secret = join(first.HOME, "Library/Keychains/.gallivant/passphrase");
  assert.equal(statSync(secret).mode & 0o777, 0o600);
  assert.notEqual(passwords.get(db(first)), passwords.get(db(second)));
  rmSync(first.HOME, { recursive: true });
  assert.equal(readFileSync(db(second), "utf8"), "empty");
});

test("missing security and symlinked Library are rejected before selection", t => {
  const env = scope(t), external = scope(t);
  const options = { platform: "darwin", invoke: () => assert.fail("selection ran") };
  assert.throws(() => prepareMacKeychain(env, { ...options, checkBinary() { throw Error("do not log me"); } }),
    { code: "MACOS_PRIVATE_KEYCHAIN", message: /^Private macOS Keychain setup failed \(security executable\)\./ });
  symlinkSync(external.HOME, join(env.HOME, "Library"));
  assert.throws(() => prepareMacKeychain(env, { ...options, checkBinary() {} }), { code: "MACOS_PRIVATE_KEYCHAIN" });
  assert.equal(existsSync(join(external.HOME, "Preferences")), false);
});

test("Darwin native children resolve isolated defaults and leave the account selections intact", {
  skip: process.platform !== "darwin" || process.env.TEST_NATIVE_MACOS_KEYCHAIN !== "1",
}, t => {
  const first = scope(t), second = scope(t), sentinel = scope(t);
  const security = (env, name) => {
    const r = spawnSync("/usr/bin/security", [name, "-d", "user"], { env, encoding: "utf8", timeout: 5000 });
    return { status: r.status, stdout: r.stdout };
  };
  const defaults = env => security(env, "default-keychain");
  const lists = env => security(env, "list-keychains");
  const account = [defaults(process.env), lists(process.env)];
  prepareMacKeychain(sentinel);
  const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
  const before = [defaults(sentinel), lists(sentinel), hash(db(sentinel))];
  prepareMacKeychain(first);
  prepareMacKeychain(second);
  prepareMacKeychain(first);
  for (const env of [first, second]) {
    assert.deepEqual(defaults(env), { status: 0, stdout: `"${db(env)}"\n` });
    assert.equal(lists(env).stdout.trim(), `"${db(env)}"`);
  }
  rmSync(first.HOME, { recursive: true });
  assert.equal(defaults(second).status, 0);
  assert.deepEqual([defaults(process.env), lists(process.env)], account);
  assert.deepEqual([defaults(sentinel), lists(sentinel), hash(db(sentinel))], before);
});
