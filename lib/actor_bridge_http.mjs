import { Readable } from "node:stream";
import { createActorExecutorBridge } from "./actor_bridge.mjs";
import { createNodeCoordinator, createNodeOwnerStore } from "./runtime_node.mjs";

export const executorPath = "/v1/actor-executor/commands";
export const executorBytes = 32768;
const error = status => Response.json({ ok: false, error: { code: status >= 500 ? "UNAVAILABLE" : "INVALID_INPUT",
  retryable: false, correlationId: "executor" } }, { status });

async function bounded(body) {
  const reader = body?.getReader();
  const chunks = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > executorBytes) {
      void reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

// Services owns authentication, verified context resolution, validation and
// response semantics. Management has no HTTP route on this listener.
export function createActorBridgeHandler({ origin, allowedOrigins, bridge }) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || !Array.isArray(allowedOrigins) || !allowedOrigins.includes(origin) ||
      typeof bridge.handle !== "function" || typeof bridge.commandSchema?.parse !== "function") throw new Error("Expected a registered HTTPS executor origin");
  const endpoint = origin + executorPath;
  return async request => {
    if (request.url !== endpoint || request.headers.has("host") && request.headers.get("host") !== url.host) return error(404);
    if (request.method !== "POST") return error(405);
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "") ||
        request.headers.has("content-encoding") || request.headers.has("forwarded") || [...request.headers.keys()].some(k =>
          /^x-.*(?:context|verified|principal|tenant|account|actor-id|consumer|grant|forwarded)/i.test(k))) return error(400);
    if (Number(request.headers.get("content-length")) > executorBytes) return error(413);
    let bytes;
    try {
      bytes = await bounded(request.body);
      if (!bytes) return error(413);
      bridge.commandSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    } catch { return error(400); }
    try {
      const answer = await bridge.handle(new Request(endpoint, { method: "POST", headers: request.headers,
        signal: request.signal, body: bytes }));
      const body = await bounded(answer.body);
      if (!body || answer.status >= 300 && answer.status < 400) return error(502);
      JSON.parse(body.toString());
      return new Response(body, { status: answer.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    } catch { return error(503); }
  };
}

// Mount on an existing TLS service. Never derive the target from Host or
// forwarded headers. The host keeps its normal durable wake-up scheduler.
export function nodeExecutorListener(origin, handle) {
  const authority = new URL(origin).host;
  return async (req, res) => {
    try {
      const response = req.headers.host !== authority || req.url !== executorPath ? error(404) :
        req.method !== "POST" ? error(405) : await handle(new Request(origin + executorPath, {
          method: "POST", headers: req.headers, body: Readable.toWeb(req), duplex: "half",
        }));
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(body);
    } catch { res.writeHead(503); res.end(); }
  };
}

export async function createNodeActorHost({ origin, allowedOrigins, delivery, ctx, durable, replicas = 1, schedule }) {
  const store = createNodeOwnerStore({ home: ctx.home, durable, replicas });
  const coordinator = createNodeCoordinator({ ctx: { ...ctx, actorControls: delivery.actorControls },
    store, schedule, manifest: delivery.manifest });
  const bridge = await createActorExecutorBridge({ ...delivery, async contextFor(scope, repoId) {
    const bound = await delivery.contextFor(scope, repoId);
    if (bound.ctx.home !== ctx.home) throw new Error("Executor and coordinator must share the original owner volume");
    return bound;
  } });
  try {
    const handle = createActorBridgeHandler({ origin, allowedOrigins, bridge });
    return Object.freeze({ ...bridge, handle, listener: nodeExecutorListener(origin, handle), coordinator });
  } catch (cause) { await bridge.dispose?.(); throw cause; }
}
