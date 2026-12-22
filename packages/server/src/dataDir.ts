// Startup proof that the data directory can be written (0.2.1). AGPL-3.0-only.
// A restore with the wrong file owner used to start, listen and then fail every write: SQLite opens a
// file it may not write as read-only without an error. The check runs before the server listens.
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, openSync, rmSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** The process may not write its data directory. `message` is the one line the operator needs. */
export class DataDirError extends Error {
  constructor(dataDir: string, cause: unknown) {
    const id = `${process.getuid?.() ?? "?"}:${process.getgid?.() ?? "?"}`;
    const why = (cause instanceof Error ? cause.message : String(cause)).replace(/\s+/g, " ");
    super(`cannot start: the data directory ${dataDir} is not writable for this process, which runs as uid:gid ${id} (${why}). Make ${id} the owner of the directory and everything in it, then start again.`);
    this.name = "DataDirError";
  }
}

const FS_CODES: ReadonlySet<unknown> = new Set(["EACCES", "EPERM", "EROFS"]);
const SQLITE_BUSY = 5;
/** SQLITE_PERM, SQLITE_READONLY, SQLITE_CANTOPEN (primary codes). */
const SQLITE_DENIED: ReadonlySet<number> = new Set([3, 8, 14]);

function sqliteCode(e: unknown): number | null {
  const n = (e as { errcode?: unknown } | null)?.errcode;
  return typeof n === "number" ? n & 0xff : null;
}

/** Runs one startup step; a refusal by the file system or SQLite becomes a DataDirError, anything else passes. */
export function asDataDirError<T>(dataDir: string, step: () => T): T {
  try {
    return step();
  } catch (e) {
    if (FS_CODES.has((e as { code?: unknown } | null)?.code) || SQLITE_DENIED.has(sqliteCode(e) ?? -1)) throw new DataDirError(dataDir, e);
    throw e;
  }
}

/**
 * The directory accepts a new file, and the database files that exist are ours to write. The second
 * part is here, before SQLite opens them, because a read-only open leaves -wal and -shm files with the
 * same read-only mode behind. It asks for access only: opening and closing a file would drop the locks
 * this process holds on it.
 */
export function probeDir(dataDir: string): void {
  const f = path.join(dataDir, `.write-test-${randomBytes(6).toString("hex")}`);
  closeSync(openSync(f, "wx"));
  rmSync(f);
  for (const name of ["shuttle.db", "shuttle.db-wal", "shuttle.db-shm"]) {
    const db = path.join(dataDir, name);
    if (existsSync(db)) accessSync(db, constants.R_OK | constants.W_OK);
  }
}

/**
 * The database accepts a write: a real UPDATE, rolled back. BEGIN IMMEDIATE alone proves nothing, it
 * succeeds on a read-only file in WAL mode. Another process holding the write lock (shuttle-admin, a
 * server that is still stopping) is not a refusal: SQLite reports a read-only file before it waits.
 */
export function probeDb(db: DatabaseSync): void {
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("UPDATE meta SET v = v WHERE k = 'schema'");
  } catch (e) {
    if (sqliteCode(e) !== SQLITE_BUSY) throw e;
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}
