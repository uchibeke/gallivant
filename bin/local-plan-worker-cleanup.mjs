#!/usr/bin/env node
import { clearOwnedPlanCheckout } from "../lib/local_plan_cleanup.mjs";

const encoded = process.argv[2] ?? "";
if (!encoded || Buffer.byteLength(encoded) > 4096) throw new Error("invalid worker cleanup request");
try {
  const result = await clearOwnedPlanCheckout(JSON.parse(encoded));
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (error) {
  const code = ["CLEANUP_BOUNDARY", "EACCES", "EPERM", "ENOSPC", "EDQUOT"].includes(error.code) ? error.code : "io-error";
  process.stdout.write(JSON.stringify({ ok: false, code }));
}
