import { constants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { runProcesses } from "./run.mjs";

// The provider leads its own process group. Remember observed descendants
// that move to their own groups, and retain the home if inspection fails.
export async function waitForAuthorSettlement(child, { inspect = runProcesses, interval = 250 } = {}) {
  let exited = false, failed = false;
  const exit = new Promise((resolve, reject) => {
    child.once("error", error => {
      failed = true;
      reject(error);
    });
    child.once("exit", (code, signal) => {
      exited = true;
      resolve(signal ? 128 + (constants.signals[signal] ?? 0) : code);
    });
  });
  const observed = new Map();
  const settle = async () => {
    if (!child.pid) return true;
    while (!failed) {
      const members = inspect(child.pid, [...observed.values()]);
      if (members === null) return false;
      for (const member of members) observed.set(member.pid, member);
      if (observed.size > 2048) return false;
      if (exited && members.length === 0) return true;
      await delay(interval);
    }
    return false;
  };
  const [exitCode, settled] = await Promise.all([exit, settle()]);
  return { exitCode, settled };
}
