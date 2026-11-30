import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { syncDirectory } from "./fs.mjs";

export const BROWSER_SESSION_MS = 30 * 86_400_000;
const ID = /^[a-f0-9]{64}$/;
const PASSWORD = /^browser\.([a-f0-9]{64})\.([A-Za-z0-9_-]{43})$/;
const MAX_RECORD_BYTES = 128 * 1024;
const hash = value => createHash("sha256").update(value).digest("hex");
const invalid = () => Object.assign(new Error("Browser session storage is unavailable; preserve it and inspect ownership."), { code: "TRACKER_SESSION" });

/** Opaque browser credentials are hashed at rest, independently revocable and
 * never renewed by reads or polling. The qualified operator owns this home. */
export function makeTrackerSessions(home, { clock = Date } = {}) {
  const root = realpathSync(home), directory = join(root, "tracker-sessions");
  function folder(create = false) {
    for (const path of [home, directory]) {
      if (path === directory && create) {
        try { mkdirSync(path, { mode: 0o700 }); syncDirectory(root); } catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== (path === home ? root : resolve(path)) ||
          process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) throw invalid();
    }
    return directory;
  }
  function read(name) {
    try {
      const file = join(folder(), name), stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES ||
          process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077)) throw invalid();
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }
  function write(name, value) {
    const bytes = JSON.stringify(value);
    if (Buffer.byteLength(bytes) > MAX_RECORD_BYTES) throw invalid();
    const dir = folder(true), fd = openSync(join(dir, name), "wx", 0o600);
    try { writeFileSync(fd, bytes); fsyncSync(fd); }
    finally { closeSync(fd); }
    syncDirectory(dir);
  }
  function revoked(id) {
    if (typeof id !== "string" || !ID.test(id)) return true;
    try { lstatSync(join(folder(), `${id}.revoked`)); return true; }
    catch (error) { if (error.code === "ENOENT") return false; throw error; }
  }
  return {
    issue({ repositories, launch }) {
      if (!Array.isArray(repositories) || !repositories.length || repositories.length > 64 ||
          repositories.some(repo => typeof repo !== "string" || !repo.trim() || repo.length > 1024) ||
          new Set(repositories).size !== repositories.length || typeof launch !== "string" || !ID.test(launch)) throw invalid();
      const id = randomBytes(32).toString("hex"), session = `browser.${id}.${randomBytes(32).toString("base64url")}`;
      const issuedAt = clock.now(), expiresAt = issuedAt + BROWSER_SESSION_MS;
      write(`${id}.json`, { version: 1, id, tokenHash: hash(session), repositories, launch, issuedAt, expiresAt });
      return { kind: "browser", session, sessionId: id, expiresAt, repositories };
    },
    check(token, { repositories, launch }) {
      try {
        const id = typeof token === "string" && PASSWORD.exec(token)?.[1];
        if (!id || revoked(id)) return null;
        const saved = read(`${id}.json`);
        if (saved?.version !== 1 || saved.id !== id || !/^[a-f0-9]{64}$/.test(saved.tokenHash ?? "") || saved.launch !== launch ||
            !Number.isSafeInteger(saved.issuedAt) || saved.issuedAt > clock.now() || !Number.isSafeInteger(saved.expiresAt) ||
            saved.expiresAt - saved.issuedAt !== BROWSER_SESSION_MS || saved.expiresAt <= clock.now() ||
            !Array.isArray(saved.repositories) || !saved.repositories.length || saved.repositories.length > 64 ||
            saved.repositories.some(repo => typeof repo !== "string" || !repositories.includes(repo)) ||
            new Set(saved.repositories).size !== saved.repositories.length ||
            !timingSafeEqual(Buffer.from(saved.tokenHash, "hex"), Buffer.from(hash(token), "hex"))) return null;
        return { kind: "browser", sessionId: id, repositories: saved.repositories, expiresAt: saved.expiresAt };
      } catch { return null; }
    },
    revoked,
    revoke(id) {
      if (typeof id !== "string" || !ID.test(id)) throw invalid();
      if (revoked(id)) return;
      try { write(`${id}.revoked`, { version: 1, revokedAt: clock.now() }); }
      catch (error) { if (error.code !== "EEXIST" || !revoked(id)) throw error; }
    },
  };
}
