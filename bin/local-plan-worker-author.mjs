// sudo has already selected the dedicated worker and reset its account home.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { macKeychainError, prepareMacKeychain } from "../lib/macos_keychain.mjs";

const [provider, command, ...args] = process.argv.slice(2);
let home;
try {
  const account = userInfo();
  if (process.platform !== "darwin" || account.uid === 0 || !["codex", "claude"].includes(provider)) throw macKeychainError("worker identity");
  home = mkdtempSync(join(tmpdir(), "native-author-"));
  const env = { ...process.env, HOME: home };
  // Continue using the dedicated account's provider profile, including its
  // saved session, while native children inherit the disposable home.
  if (provider === "codex") env.CODEX_HOME = join(account.homedir, ".codex");
  if (provider === "claude") env.CLAUDE_CONFIG_DIR = join(account.homedir, ".claude");
  prepareMacKeychain(env, { root: home });

  const child = spawn(command, args, { stdio: "inherit", env });
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
  const forward = signal => child.kill(signal);
  for (const signal of signals) process.on(signal, forward);
  process.exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(signal ? 128 + (constants.signals[signal] ?? 0) : code));
  });
  for (const signal of signals) process.removeListener(signal, forward);
} catch (error) {
  process.stderr.write(`${error.code === "MACOS_PRIVATE_KEYCHAIN" ? error.message : macKeychainError("worker author launch").message}\n`);
  process.exitCode = 1;
} finally {
  if (home) rmSync(home, { recursive: true, force: true });
}
