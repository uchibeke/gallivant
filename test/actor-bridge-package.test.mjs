import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createServer, request } from "node:http";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { tempHome } from "./helpers.mjs";
import { createActorBridgeHandler, executorPath, executorBytes, nodeExecutorListener } from "@uchibeke/gallivant/actor-bridge/http";

let consumer;
function packedConsumer() {
  if (consumer) return consumer;
  const root = tempHome(), destination = join(root, "node_modules/@uchibeke/gallivant");
  mkdirSync(destination, { recursive: true });
  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", root],
    { timeout: 30000, env: { ...process.env, npm_config_cache: join(root, "cache") } }));
  assert.ok(!pack.files.some(f => /^docs\/(plans|actor-service|prds)\//.test(f.path)));
  assert.ok(!pack.files.some(f => /(?:@nityentertainment\/|\.tgz$)/.test(f.path)));
  execFileSync("tar", ["-xzf", join(root, pack.filename), "-C", destination, "--strip-components=1"]);
  // Supply only the declared public dependencies from the verified lock.
  const pkg = JSON.parse(readFileSync(join(destination, "package.json")));
  for (const name of Object.keys(pkg.dependencies)) {
    if (pkg.bundledDependencies.includes(name)) continue;
    if (name.startsWith("@")) mkdirSync(join(root, "node_modules", name.split("/")[0]), { recursive: true });
    symlinkSync(resolve("node_modules", name), join(root, "node_modules", name), "dir");
  }
  writeFileSync(join(root, "check.mjs"), `
    import { createActorExecutorBridge, actorCommandSchema, delegatedIntentSchema } from "@uchibeke/gallivant/actor-bridge";
    import { createNodeActorHost, createActorBridgeHandler } from "@uchibeke/gallivant/actor-bridge/http";
    export { createNodeActorHost };
    if (!actorCommandSchema.oneOf || delegatedIntentSchema.additionalProperties !== false ||
      ![createActorExecutorBridge, createNodeActorHost, createActorBridgeHandler].every(f => typeof f === "function")) throw Error();
  `);
  consumer = import(pathToFileURL(join(root, "check.mjs")));
  return consumer;
}

test("packed exports resolve with ordinary dependencies and no private package", async () => {
  await packedConsumer();
});

// Keep the registered origin, method, path, credentials and payload intact.
// Only the socket destination changes for this offline transport.
async function loopback(t, origin, listener) {
  const server = createServer(listener);
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return async input => {
    const url = new URL(input.url);
    assert.equal(url.origin, origin);
    const bytes = Buffer.from(await input.arrayBuffer());
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.address().port, path: url.pathname + url.search,
        method: input.method, headers: { ...Object.fromEntries(input.headers), host: url.host }, signal: input.signal },
      res => resolve(new Response(res, { status: res.statusCode, headers: res.headers })));
      req.on("error", reject);
      req.end(bytes);
    });
  };
}

test("mounted executor bounds both streams, rejects spoofing, GET and management", async t => {
  let calls = 0, large = false;
  const origin = "https://executor.invalid";
  const bridge = { commandSchema: { parse(value) {
    if (Object.keys(value).join() !== "action" || value.action !== "get") throw Error();
  } }, handle(request) {
    calls++;
    if (request.headers.get("authorization") !== "service") return Response.json({}, { status: 403 });
    return Response.json({ ok: true, observation: large ? "x".repeat(executorBytes) : "unknown" });
  } };
  const handler = createActorBridgeHandler({ origin, allowedOrigins: [origin], bridge });
  assert.throws(() => createActorBridgeHandler({ origin, allowedOrigins: [], bridge }));
  assert.throws(() => createActorBridgeHandler({ origin, allowedOrigins: origin + ".other.invalid", bridge }));
  assert.equal((await handler(new Request("https://other.invalid" + executorPath))).status, 404);
  const mounted = await loopback(t, origin, nodeExecutorListener(origin, handler));
  const send = async (data, headers, method = "POST") => {
    const response = await mounted(new Request(origin + executorPath, { method, body: data && JSON.stringify(data),
      headers: { authorization: "service", "content-type": "application/json", ...headers } }));
    await response.arrayBuffer();
    return response.status;
  };
  const get = { action: "get" };
  assert.equal(await send(null, {}, "GET"), 405);
  assert.equal(await send({ ...get, tenant: "other" }), 400);
  assert.equal(await send({ action: "revoke" }), 400);
  assert.equal(await send(get, { "x-verified-context": "proof" }), 400);
  assert.equal(await send("x".repeat(executorBytes)), 413);
  assert.equal(calls, 0);
  assert.equal(await send(get, { authorization: "consumer" }), 403);
  assert.equal(await send(get), 200);
  large = true;
  assert.equal(await send(get), 502);
});

if (process.env.ACTOR_TEST_INSTALL) test("installed S4 client and W1 contracts with packed Node host and mounted auth", async t => {
  const { installedContract } = await import("./fixtures/installed-actor.mjs");
  const { actorFixture } = await import("./fixtures/actor-intake.mjs");
  const packed = await packedConsumer();
  await installedContract(await actorFixture(), async options => {
    const host = await packed.createNodeActorHost(options);
    try { return { ...host, handle: await loopback(t, options.origin, host.listener) }; }
    catch (error) { await host.dispose(); throw error; }
  });
});
