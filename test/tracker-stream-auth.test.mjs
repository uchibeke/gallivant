import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { streamRun } from "../lib/tracker/stream.mjs";
import { routes } from "../lib/commands/serve.mjs";
import { tempHome } from "./helpers.mjs";
import { fixture as uiFixture, RUN, TASK } from "./ui/fixture.mjs";

class Response extends EventEmitter {
  constructor(slow = false) { super(); this.slow = slow; this.frames = []; this.req = { headers: {} }; }
  writeHead(status) { this.status = status; }
  write(frame) { this.frames.push(frame); return !this.slow; }
  end() { this.ended = true; this.emit("close"); }
}

test("log streams fail closed before reading when session authorization is unavailable", () => {
  for (const authorize of [() => false, () => { throw new Error("revocation store unavailable"); }]) {
    const res = new Response(), meter = { bytesRead: 0 };
    streamRun(res, "/not/a/run", { authorize, meter });
    assert.equal(res.status, 401); assert.equal(res.ended, true);
    assert.equal(res.frames.length, 0); assert.equal(meter.bytesRead, 0);
  }
});

test("the real log route closes when a host removes the original repository grant", async t => {
  const world = await uiFixture({ live: true }); t.after(() => world.close());
  let repositories = ["acme/atlas"];
  world.ctx.localPlans = { enabled: true, sessionForRequest: () => ({ sessionId: "fixture", repositories }) };
  const res = new Response();
  routes["GET /api/run/output"](world.ctx, res.req, res, new URL(`http://localhost/api/run/output?id=${TASK}&run=${RUN}`));
  assert.equal(res.ended, undefined);
  repositories = ["acme/other"];
  res.emit("drain");
  assert.equal(res.ended, true);
});

for (const slow of [false, true]) test(`revocation closes an active ${slow ? "backpressured" : "idle"} log stream and frees its buffer`, async t => {
  const dir = tempHome(), res = new Response(slow), meter = { bytesRead: 0 };
  writeFileSync(join(dir, "job.json"), JSON.stringify({ exit: null }));
  writeFileSync(join(dir, "job.log"), "private log\n");
  let authorized = true;
  const stream = streamRun(res, dir, { authorize: () => authorized, isRunning: () => true, meter, pollMs: 5, beatMs: 100000 });
  t.after(() => stream.close());
  assert.ok(res.frames.length); assert.equal(stream.blocked(), slow);
  const reads = meter.bytesRead, frames = res.frames.length;
  authorized = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("revoked stream stayed open")), 1000);
    res.once("close", () => { clearTimeout(timer); resolve(); });
  });
  assert.equal(res.ended, true); assert.equal(stream.bufferedBytes(), 0);
  assert.equal(res.listenerCount("drain"), 0);
  res.emit("drain");
  assert.equal(meter.bytesRead, reads); assert.equal(res.frames.length, frames);
});
