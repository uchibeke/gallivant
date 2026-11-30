import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, linkSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BROWSER_SESSION_MS, makeTrackerSessions } from "../lib/tracker_sessions.mjs";
import { tempHome } from "./helpers.mjs";

function fixture() {
  const home = tempHome(); chmodSync(home, 0o700);
  let now = Date.now();
  const clock = { now: () => now }, scope = { repositories: ["acme/widget"], launch: "a".repeat(64) };
  const open = () => makeTrackerSessions(home, { clock });
  return { home, scope, open, advance: ms => { now += ms; } };
}

test("browser login survives half an hour and restart without extending its absolute expiry", () => {
  const f = fixture(), issued = f.open().issue(f.scope);
  f.advance(31 * 60_000);
  assert.equal(f.open().check(issued.session, f.scope)?.sessionId, issued.sessionId);
  for (let i = 0; i < 5; i++) assert.equal(f.open().check(issued.session, f.scope)?.expiresAt, issued.expiresAt);
  f.advance(BROWSER_SESSION_MS);
  assert.equal(f.open().check(issued.session, f.scope), null);
});

test("logout revokes one browser credential durably without revoking another", () => {
  const f = fixture(), a = f.open().issue(f.scope), b = f.open().issue(f.scope);
  f.open().revoke(a.sessionId); f.open().revoke(a.sessionId);
  assert.equal(f.open().check(a.session, f.scope), null);
  assert.equal(f.open().check(b.session, f.scope)?.sessionId, b.sessionId);
  for (const file of readdirSync(join(f.home, "tracker-sessions"))) {
    const data = readFileSync(join(f.home, "tracker-sessions", file), "utf8");
    assert.equal(data.includes(a.session), false); assert.equal(data.includes(b.session), false);
  }
});

test("changed enrollment, removed grants and forged browser credentials fail closed", () => {
  const f = fixture(), issued = f.open().issue(f.scope);
  assert.equal(f.open().check(issued.session, { ...f.scope, launch: "b".repeat(64) }), null);
  assert.equal(f.open().check(issued.session, { ...f.scope, repositories: [] }), null);
  assert.equal(f.open().check(issued.session + "extra", f.scope), null);
  assert.equal(f.open().check(issued.session.replace(/.$/, ch => ch === "a" ? "b" : "a"), f.scope), null);
});

test("a symlinked session directory cannot redirect issuance or revocation", () => {
  const f = fixture(), issued = f.open().issue(f.scope), path = join(f.home, "tracker-sessions");
  renameSync(path, join(f.home, "preserved"));
  const elsewhere = tempHome(); symlinkSync(elsewhere, path, "dir");
  assert.throws(() => f.open().issue(f.scope), { code: "TRACKER_SESSION" });
  assert.throws(() => f.open().revoke(issued.sessionId), { code: "TRACKER_SESSION" });
  assert.equal(f.open().check(issued.session, f.scope), null);
  assert.deepEqual(readdirSync(elsewhere), []);
});

test("malformed issuance and revocation identifiers are rejected without coercion", () => {
  const f = fixture(), store = f.open();
  for (const scope of [{ ...f.scope, repositories: [] }, { ...f.scope, repositories: ["x".repeat(1025)] },
    { ...f.scope, launch: "invalid" }, { ...f.scope, repositories: ["acme/widget", "acme/widget"] }]) {
    assert.throws(() => store.issue(scope), { code: "TRACKER_SESSION" });
  }
  assert.throws(() => store.revoke(["a".repeat(64)]), { code: "TRACKER_SESSION" });
  assert.equal(store.revoked(["a".repeat(64)]), true);
  assert.deepEqual(readdirSync(f.home), []);
});

test("corrupt, public and hardlinked credential records fail closed", () => {
  const f = fixture(), store = f.open(), issued = store.issue(f.scope);
  const file = join(f.home, "tracker-sessions", issued.sessionId + ".json"), saved = readFileSync(file);
  writeFileSync(file, "incomplete");
  assert.equal(store.check(issued.session, f.scope), null);
  writeFileSync(file, saved); chmodSync(file, 0o644);
  assert.equal(store.check(issued.session, f.scope), null);
  chmodSync(file, 0o600); linkSync(file, join(f.home, "copied-record"));
  assert.equal(store.check(issued.session, f.scope), null);
});
