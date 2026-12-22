// The server refuses to run on data it cannot write (0.2.1): a restore with the wrong file owner used
// to start, listen and fail every write. The files are made read-only with chmod, so the refusals are
// skipped as root, who may write anything.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { asDataDirError, probeDb } from "../src/dataDir";
import { SchemaError } from "../src/db";
import { hwmPath } from "../src/hwm";
import { DataDirError, SERVER_VERSION, startServer } from "../src/server";
import { TEST_ROOT, addUser, api, fixture, guardSuite, login, removeDir, silentIo, start, tempDir, testOptions } from "./helpers";
import { runAdmin } from "../src/adminCli";

guardSuite();

const isRoot = process.getuid?.() === 0;
const ID = `${process.getuid?.()}:${process.getgid?.()}`;
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) {
    chmodAll(d, 0o600, 0o700);
    await removeDir(d);
  }
});

function chmodAll(p: string, file: number, dir: number): void {
  if (!existsSync(p)) return;
  if (!statSync(p).isDirectory()) return chmodSync(p, file);
  chmodSync(p, 0o700);
  for (const f of readdirSync(p)) chmodAll(path.join(p, f), file, dir);
  chmodSync(p, dir);
}

/** A data directory a server has used: one user, one vault. */
async function used(): Promise<{ dir: string; vid: string }> {
  const dir = await tempDir("datadir");
  dirs.push(dir);
  const srv = await start(dir);
  const { vid } = await fixture(srv, dir);
  await srv.close();
  return { dir, vid };
}

async function refusal(dir: string): Promise<string> {
  const logs: string[] = [];
  const e = await startServer(testOptions(dir, { log: (m) => logs.push(m) })).then((s) => s.close().then(() => null), (x: unknown) => x);
  expect(e).toBeInstanceOf(DataDirError);
  expect(logs.filter((l) => l.includes("listening"))).toEqual([]);
  const m = (e as Error).message;
  expect(m).toContain(dir);
  expect(m).toContain(`uid:gid ${ID} `);
  expect(m).not.toContain("\n");
  return m;
}

describe.skipIf(isRoot)("data the server cannot write", () => {
  it("a read-only database: refused before listening, and fine again after the owner is fixed", async () => {
    const { dir } = await used();
    const db = path.join(dir, "shuttle.db");
    const before = readFileSync(db);
    chmodSync(db, 0o444);
    expect(await refusal(dir)).toContain("shuttle.db");
    expect(readdirSync(dir).filter((f) => f.startsWith("shuttle.db"))).toEqual(["shuttle.db"]);
    chmodSync(db, 0o600);
    expect(readFileSync(db).equals(before)).toBe(true);
    const srv = await start(dir);
    try {
      expect((await login(srv, "alice")).token).toBeTruthy();
    } finally {
      await srv.close();
    }
  });

  it("everything read-only, as a copy made by another user leaves it", async () => {
    const { dir } = await used();
    chmodAll(dir, 0o444, 0o555);
    expect(await refusal(dir)).toContain("EACCES");
  });

  it("an unreadable database, a read-only WAL, a parent that accepts no directory", async () => {
    const a = await used();
    chmodSync(path.join(a.dir, "shuttle.db"), 0);
    await refusal(a.dir);

    // The files of a server that was killed: the WAL is still there.
    const b = await used();
    const open = new DatabaseSync(path.join(b.dir, "shuttle.db"));
    const copy = await tempDir("datadir");
    dirs.push(copy);
    open.exec("UPDATE meta SET v = v");
    cpSync(b.dir, copy, { recursive: true });
    open.close();
    chmodSync(path.join(copy, "shuttle.db-wal"), 0o444);
    await refusal(copy);

    const parent = await tempDir("datadir");
    dirs.push(parent);
    chmodSync(parent, 0o555);
    await refusal(path.join(parent, "data"));
  });

  it("an older database with a higher high-water mark is refused with the same line, not a raw error", async () => {
    const { dir, vid } = await used();
    mkdirSync(path.dirname(hwmPath(dir, vid)), { recursive: true });
    writeFileSync(hwmPath(dir, vid), JSON.stringify({ epoch: 1, headSeq: 50 }));
    chmodSync(path.join(dir, "shuttle.db"), 0o444);
    await refusal(dir);
    // With the owner fixed the restore rule still runs at start.
    chmodSync(path.join(dir, "shuttle.db"), 0o600);
    const logs: string[] = [];
    const srv = await start(dir, { log: (m) => logs.push(m) });
    try {
      expect(logs.some((l) => l.startsWith("restore detected: vault head raised 0 -> 50"))).toBe(true);
      expect(srv.core.store.vault(vid)).toMatchObject({ head_seq: 50, restored_seq: 0 });
    } finally {
      await srv.close();
    }
  });

  it("the server process prints one line and exits with 1", async () => {
    const { dir } = await used();
    chmodSync(path.join(dir, "shuttle.db"), 0o444);
    const out = path.join(TEST_ROOT, "bundle-datadir", "shuttle-server.mjs");
    try {
      await build({
        entryPoints: [path.resolve(import.meta.dirname, "../src/index.ts")],
        outfile: out, bundle: true, format: "esm", platform: "node", target: "node22", logLevel: "warning",
        banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
      });
      const p = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", out], {
        env: { ...process.env, SHUTTLE_DATA: dir, SHUTTLE_PORT: "0", SHUTTLE_HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"],
      });
      const text = { out: "", err: "" };
      p.stdout.on("data", (d: Buffer) => { text.out += String(d); });
      p.stderr.on("data", (d: Buffer) => { text.err += String(d); });
      const kill = setTimeout(() => p.kill("SIGKILL"), 20_000);
      const code = await new Promise<number | null>((r) => p.once("close", (c) => r(c)));
      clearTimeout(kill);
      expect(code).toBe(1);
      expect(text.out).toBe("");
      expect(text.err.trimEnd().split("\n")).toHaveLength(1);
      expect(text.err).toMatch(/^shuttle-server cannot start: the data directory /);
      expect(text.err).toContain(dir);
      expect(text.err).toContain(ID);
    } finally {
      await rm(path.dirname(out), { recursive: true, force: true });
    }
  }, 60_000);
});

describe("the database write probe", () => {
  it("fails on a connection SQLite opened read-only, passes on a writable or a busy one, and changes nothing", async () => {
    const { dir } = await used();
    const file = path.join(dir, "shuttle.db");
    const rw = new DatabaseSync(file);
    const ro = new DatabaseSync(file, { readOnly: true });
    const second = new DatabaseSync(file);
    try {
      const changes = () => (rw.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
      const v = changes();
      expect(() => probeDb(ro)).toThrow(/readonly database/);
      expect(() => asDataDirError(dir, () => probeDb(ro))).toThrow(DataDirError);
      probeDb(second);
      expect([ro.isTransaction, second.isTransaction, changes()]).toEqual([false, false, v]);
      rw.exec("BEGIN IMMEDIATE");
      probeDb(second);
      rw.exec("ROLLBACK");
      // Other failures keep their own error.
      expect(() => asDataDirError(dir, () => { throw new SchemaError("schema 9"); })).toThrow(SchemaError);
    } finally {
      for (const d of [ro, second, rw]) d.close();
    }
  });
});

describe("data the server can write", () => {
  it("starts on a missing directory, leaves no probe file, and shows the setup code", async () => {
    const parent = await tempDir("datadir");
    dirs.push(parent);
    const dir = path.join(parent, "new", "data");
    const logs: string[] = [];
    const srv = await start(dir, { log: (m) => logs.push(m) });
    try {
      expect(logs[0]).toMatch(new RegExp(`^shuttle-server ${SERVER_VERSION.replace(/\./g, "\\.")} listening on `));
      expect(logs.some((l) => l.includes("setup code:"))).toBe(true);
      expect(readdirSync(dir).filter((f) => f.startsWith("."))).toEqual([]);
      expect(srv.core.db.isTransaction).toBe(false);
      expect((await api(srv, null, "GET", "/v1/health")).status).toBe(200);
    } finally {
      await srv.close();
    }
  });

  it("starts while another process holds the write lock", async () => {
    const { dir } = await used();
    const other = new DatabaseSync(path.join(dir, "shuttle.db"));
    other.exec("BEGIN IMMEDIATE");
    let srv;
    try {
      srv = await start(dir);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    try {
      await addUser(dir, "bob", false);
      expect((await login(srv, "bob")).token).toBeTruthy();
      const { io, out } = silentIo(dir);
      expect(await runAdmin(["status"], io)).toBe(0);
      expect(out.some((l) => l.startsWith("users 2"))).toBe(true);
    } finally {
      await srv.close();
    }
  }, 30_000);
});
