import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { recoveryDigest as digest } from "../lib/recovery_digest.mjs";
import { qualificationArtifact } from "../lib/recovery_qualification_artifact.mjs";
import { qualificationGate, protectedQualification } from "../lib/recovery_qualification.mjs";
import { actorSuites, actorFixtures, checkActorFixtures, qualifyActor } from "../lib/actor_qualification.mjs";
import { runContracts } from "./qualify-autonomous-recovery.mjs";

export function installedActorArtifact(root) {
  if (!root) throw qualificationGate("Supply a clean exact private package installation in the protected host.");
  const require = createRequire(resolve(root, "package.json"));
  const lock = require("./package-lock.json").packages;
  const packages = {};
  for (const [name, version, integrity] of [
    ["actors", "0.7.0", "3cfe7ba833f4ab09aae37b5f57681ce4337cb97a1c590197af825db97510500a"],
    ["services-core", "0.2.2", "0d5276d43cc4be23ca78bd868a18d5e72bfc828a64eb9bd9ec0c6af47de0c42c"],
  ]) {
    const path = "node_modules/@nityentertainment/" + name;
    const row = lock[path];
    if (row?.version !== version || row.link || require("./" + path + "/package.json").version !== version ||
        createHash("sha256").update(row.integrity).digest("hex") !== integrity ||
        Object.keys(lock).some(key => key.endsWith("/" + path))) throw qualificationGate("Installed package pin mismatch.");
    packages[name] = { version, integrity };
  }
  const runtime = require("@nityentertainment/actors/runtime");
  const work = require("@nityentertainment/actors/roles/work");
  if (![runtime.createActorExecutorHttpClient, runtime.createActorExecutorHttpHandler, runtime.ActorExternalExecutor,
    runtime.ActorExecutorService, runtime.actorExecutorCommandSchema?.parse, work.verifyWorkTaskAdmission,
    require("@nityentertainment/actors/service").RoleCatalog].every(fn => typeof fn === "function"))
    throw qualificationGate("Missing installed executor or work contracts.");
  return { packages, wire: 1, node: process.version, schemas: digest(work.WORK_SCHEMA_IDS),
    descriptors: ["planning", "repositoryAuthor", "repositoryReview"].map(role => work.WORK_SCHEMA_IDS[role].descriptorRef),
    templates: ["CompanyPlanner", "SoftwareEngineer", "GeneralReviewer"].map(name => {
      const { id, revision, contentHash } = work.WORK_TEMPLATES[name];
      return { id, revision, contentHash };
    }) };
}

export async function actorQualificationCommand(args, { ctx, task = process.env.GALLIVANT_QUALIFICATION_TASK } = {}) {
  if (args.length !== 2 || args[0] !== "--mode" || !["fixtures", "native", "live", "evidence"].includes(args[1]))
    throw qualificationGate("Choose --mode fixtures, native, live or evidence. Caller-supplied manifests are refused.");
  const mode = args[1];
  if (mode !== "fixtures" && !task) throw qualificationGate("An operator must pin the disposable qualification task in protected coordinator state.");
  const artifact = qualificationArtifact();
  if (mode === "fixtures") {
    const results = runContracts(actorSuites, actorFixtures, Date.now() + 120000);
    checkActorFixtures(results);
    return { version: 1, mode, artifact, results, aggregate: digest(results), result: "passed", installed: "not-run", live: "not-run" };
  }
  ctx ??= (await import("../lib/context.mjs")).makeContext({ readOnly: true });
  const phase = mode === "evidence" ? "check-evidence" : mode;
  protectedQualification(ctx, task, phase);
  artifact.installed = installedActorArtifact(ctx.actorInstallRoot);
  const cases = await qualifyActor(ctx, task, phase, artifact);
  return { version: 1, mode, result: "passed", cases, artifact: digest(artifact) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = await actorQualificationCommand(process.argv.slice(2));
    process.stdout.write(JSON.stringify(report) + "\n");
  } catch (error) {
    const remedy = error.code === "RECOVERY_QUALIFICATION" ? error.message : "Restore the protected host, exact install and signed owner evidence.";
    process.stderr.write(JSON.stringify({ result: error.missingEvidence ? "not-run" : "refused", remedy }) + "\n");
    process.exitCode = 1;
  }
}
