import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { prepareMacKeychain } from "../lib/macos_keychain.mjs";

const security = "/usr/bin/security";
const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const optional = process.platform !== "darwin" || process.env.TEST_NATIVE_MACOS_KEYCHAIN_BROWSER !== "1";
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function selections(env) {
  return ["default-keychain", "list-keychains"].map(command => {
    try { return execFileSync(security, [command, "-d", "user"], { env, encoding: "utf8", timeout: 5000 }); }
    catch (error) {
      if (command === "default-keychain" && error.status === 1 &&
          error.stderr.includes("A default keychain could not be found")) return null;
      throw error;
    }
  });
}

test("direct Darwin Chrome screenshots succeed before and after locking the isolated Keychain", { skip: optional, timeout: 240_000 }, t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-keychain-browser-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const account = selections(process.env);
  const start = execFileSync("/bin/date", ["+%Y-%m-%d %H:%M:%S"], { encoding: "utf8", timeout: 3000 }).trim();
  const env = { ...process.env, HOME: root };
  prepareMacKeychain(env, { root });
  const [selected] = selections(env);
  const database = join(root, "Library/Keychains/.gallivant/session.keychain-db");
  assert.equal(selected.trim(), `"${database}"`);
  const html = join(root, "capture.html");
  writeFileSync(html, "<!doctype html><title>Native Keychain check</title><main>Headless Chrome</main>");

  for (const phase of ["fresh", "after-lock"]) {
    if (phase === "after-lock") {
      execFileSync(security, ["lock-keychain", database], { env, timeout: 5000 });
      prepareMacKeychain(env, { root });
    }
    for (let index = 0; index < 10; index++) {
      const profile = mkdtempSync(join(root, "chrome-profile-"));
      const screenshot = join(root, `${phase}-${index}.png`);
      try {
        // Direct CLI reproduction. A disposable profile protects browser data,
        // while the real Keychain path is exercised by omitting the mock flag.
        const output = execFileSync(process.env.TEST_CHROME_BIN || chrome, [
          "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
          "--disable-background-networking", "--window-size=400,300", `--user-data-dir=${profile}`,
          `--screenshot=${screenshot}`, pathToFileURL(html).href,
        ], { env, timeout: 8000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 });
        assert.ok(readFileSync(screenshot).subarray(0, 8).equals(png), `${phase} screenshot ${index + 1}`);
        assert.doesNotMatch(output.toString(), /Keychain Not Found|system\.keychain\.create\.loginkc/i);
      } finally { rmSync(profile, { recursive: true, force: true }); }
      assert.deepEqual(selections(process.env), account);
    }
  }
  const events = execFileSync("/usr/bin/log", [
    "show", "--start", start, "--style", "compact", "--info",
    "--predicate", 'eventMessage CONTAINS "system.keychain.create.loginkc"',
  ], { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 });
  assert.doesNotMatch(events, /system\.keychain\.create\.loginkc/);
});
