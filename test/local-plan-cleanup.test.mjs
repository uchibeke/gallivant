import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearPlanCheckout } from "../lib/local_plan_boundary.mjs";
import { clearOwnedPlanCheckout } from "../lib/local_plan_cleanup.mjs";
import { directoryIdentity } from "../lib/owned_artifacts.mjs";

test("worker cleanup empties only the proved checkout and rejects changed identity", async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-cleanup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktrees = join(root, "worktrees"), checkout = join(worktrees, "acme", "widget", "task");
  const sibling = join(worktrees, "acme", "widget", "keep");
  mkdirSync(join(checkout, "web", ".next", "server"), { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(checkout, "web", ".next", "server", "page.js"), "generated");
  writeFileSync(join(sibling, "operator.txt"), "preserve");
  const proof = directoryIdentity(worktrees, "acme/widget/task"), uid = process.getuid() || 1;
  const input = { version: 1, uid, worktrees, proof };

  const receipt = await clearOwnedPlanCheckout(input, { uid });
  assert.equal(receipt.path, realpathSync(checkout));
  assert.equal(existsSync(checkout), true, "the operator-owned checkout root stays for coordinator removal");
  assert.equal(lstatSync(checkout).ino, proof.ino);
  assert.deepEqual(readdirSync(checkout), []);
  assert.equal(existsSync(join(sibling, "operator.txt")), true);

  await assert.rejects(clearOwnedPlanCheckout({ ...input, proof: { ...proof, ino: proof.ino + 1 } }, { uid }), /identity changed/);
});

test("worker cleanup stops before a later child when the checkout root is replaced", async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-cleanup-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktrees = join(root, "worktrees"), checkout = join(worktrees, "acme", "widget", "task");
  mkdirSync(checkout, { recursive: true });
  writeFileSync(join(checkout, "a"), "old");
  writeFileSync(join(checkout, "b"), "old");
  const proof = directoryIdentity(worktrees, "acme/widget/task"), uid = process.getuid() || 1;
  let calls = 0, replacement = "";

  await assert.rejects(clearOwnedPlanCheckout({ version: 1, uid, worktrees, proof }, {
    uid,
    remove: async path => {
      calls++;
      replacement = path.endsWith("/a") ? "b" : "a";
      rmSync(checkout, { recursive: true, force: true });
      mkdirSync(checkout);
      writeFileSync(join(checkout, replacement), "preserve");
    },
  }), /checkout (?:identity changed|root)/);

  assert.equal(calls, 1, "no later child is removed through a replaced checkout path");
  assert.equal(existsSync(join(checkout, replacement)), true, "replacement content is preserved");
});

test("coordinator binds worker cleanup to the exact checkout receipt", async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "plan-cleanup-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worktrees = join(root, "worktrees"), checkout = join(worktrees, "acme", "widget", "task");
  mkdirSync(checkout, { recursive: true });
  const proof = directoryIdentity(worktrees, "acme/widget/task");
  const spec = { worktrees, path: "/usr/bin:/bin" }, account = { uid: 812 };
  let calls = 0;
  const exec = async (cmd, args) => {
    calls++;
    assert.equal(cmd, "/usr/bin/sudo");
    assert.ok(args.includes("#812"));
    const request = JSON.parse(args.at(-1));
    assert.deepEqual(request.proof, proof);
    return { stdout: JSON.stringify({ ok: true, result: { version: 1, path: proof.path, dev: proof.dev, ino: proof.ino, cleared: 3 } }) };
  };

  assert.equal((await clearPlanCheckout(spec, account, checkout, proof, exec)).cleared, 3);
  assert.equal(calls, 1);
  await assert.rejects(clearPlanCheckout(spec, account, checkout, { ...proof, path: join(worktrees, "acme/widget/other") }, exec),
    /exact managed checkout proof/);
  assert.equal(calls, 1, "invalid proof is rejected before worker launch");
});
