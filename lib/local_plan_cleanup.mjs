import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  cleanupBoundary,
  directoryIdentity,
  inventoryOwnedDirectory,
  sameDirectory,
  TASK_WORKSPACE_INVENTORY_BOUNDS,
} from "./owned_artifacts.mjs";

function checkoutRelative(worktrees, path) {
  const rel = relative(worktrees, path);
  const parts = rel.split(sep);
  if (!rel || isAbsolute(rel) || parts.length !== 3 || parts.some(part => !part || part === "." || part === "..")) {
    throw cleanupBoundary("worker cleanup requires one canonical task checkout");
  }
  return parts.join("/");
}

/**
 * Empty a proved task checkout as the account that owned its generated files.
 * The operator-owned root stays in place for the coordinator to remove after
 * rechecking the same inode.
 */
export async function clearOwnedPlanCheckout(input, { remove = rm, uid = process.getuid?.() } = {}) {
  if (!input || input.version !== 1 || !Number.isSafeInteger(input.uid) || input.uid <= 0 || input.uid !== uid ||
      typeof input.worktrees !== "string" || !isAbsolute(input.worktrees) || !input.proof) {
    throw cleanupBoundary("worker cleanup authority is invalid");
  }
  const worktrees = realpathSync(input.worktrees);
  const root = lstatSync(worktrees);
  if (!root.isDirectory() || worktrees !== input.proof.root || root.ino !== input.proof.rootIno) {
    throw cleanupBoundary("worker cleanup root identity changed");
  }
  const rel = checkoutRelative(worktrees, input.proof.path);
  const current = directoryIdentity(worktrees, rel);
  if (!sameDirectory(current, input.proof)) throw cleanupBoundary("worker cleanup checkout identity changed");

  // Keep the admitted directory object open while children are removed. A
  // path-only inode check can miss a remove-and-recreate race on filesystems
  // that immediately reuse the unlinked inode number; the open descriptor
  // prevents that object from being recycled until cleanup releases it.
  const fd = openSync(current.path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_DIRECTORY ?? 0));
  const sameOpenRoot = () => {
    const held = fstatSync(fd), atPath = directoryIdentity(worktrees, rel);
    return held.isDirectory() && held.dev === current.dev && held.ino === current.ino && sameDirectory(atPath, input.proof);
  };
  try {
    if (!sameOpenRoot()) throw cleanupBoundary("worker cleanup checkout changed while opening its root");
    inventoryOwnedDirectory(current, TASK_WORKSPACE_INVENTORY_BOUNDS);
    const names = readdirSync(current.path);
    if (!sameOpenRoot()) throw cleanupBoundary("worker cleanup checkout changed before removal");
    for (const name of names) {
      if (!sameOpenRoot()) throw cleanupBoundary("worker cleanup checkout identity changed during removal");
      await remove(join(current.path, name), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
    }
    if (!sameOpenRoot()) throw cleanupBoundary("worker cleanup removed or replaced the checkout root");
    return { version: 1, path: current.path, dev: current.dev, ino: current.ino, cleared: names.length };
  } finally {
    closeSync(fd);
  }
}

