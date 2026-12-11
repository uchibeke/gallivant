// sudo has already selected the dedicated worker and reset its account home.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { macKeychainError, prepareMacKeychain } from "../lib/macos_keychain.mjs";
import { waitForAuthorSettlement } from "../lib/local_plan_author.mjs";

const [provider, command, ...args] = process.argv.slice(2);
let home, cleanup = true;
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

  const child = spawn(command, args, { stdio: "inherit", env, detached: true });
  cleanup = !child.pid;
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
  const forward = signal => child.kill(signal);
  for (const signal of signals) process.on(signal, forward);
  const { exitCode, settled } = await waitForAuthorSettlement(child);
  process.exitCode = exitCode;
  cleanup = settled;
  if (!settled) process.stderr.write("Private author home retained because worker process settlement could not be verified.\n");
  for (const signal of signals) process.removeListener(signal, forward);
} catch (error) {
  process.stderr.write(`${error.code === "MACOS_PRIVATE_KEYCHAIN" ? error.message : macKeychainError("worker author launch").message}\n`);
  process.exitCode = 1;
} finally {
  if (home && cleanup) rmSync(home, { recursive: true, force: true });
}
