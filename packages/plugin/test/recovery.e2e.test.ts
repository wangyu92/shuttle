/// <reference types="node" />
// Version history and deleted files through the views' logic, Session and the real server, with two
// devices: an old version comes back on both, text that was still only in an open editor becomes a
// version first, a deleted file is restored with its history.
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Scheduler } from "@shuttle/protocol";
import { startServer, type RunningServer } from "../../server/src/server";
import { PASSWORD, addUser, guardSuite, removeDir, tempDir, testOptions } from "../../server/test/helpers";
import { t } from "../src/i18n";
import { saveOpenEditors, type LeavesLike } from "../src/platform/openEditors";
import { requestUrlHttpClient, type RequestUrlFn } from "../src/platform/http";
import { browserWsFactory, type WebSocketCtor } from "../src/platform/ws";
import { PluginScheduler, pluginClock } from "../src/platform/timers";
import { ObsidianLocalFs } from "../src/platform/ObsidianLocalFs";
import { IdbStateStore, idbName } from "../src/state/IdbStateStore";
import { DeviceStore, MemKv, type Profile } from "../src/store/localStore";
import { Session } from "../src/session/Session";
import { commitSetup } from "../src/session/commit";
import { createRemoteVault, signIn, unlockVault, type SetupEnv } from "../src/session/serverSetup";
import { DeletedState } from "../src/ui/deletedState";
import { HistoryState } from "../src/ui/historyState";
import type { RecoveryHost } from "../src/ui/recovery";
import { FakeVault } from "./fakeVault";
import { FakeIndexedDb, fakeIdbEnv } from "./fakeIdb";

const TIMEOUT = 300_000;
const PASS = "correct horse battery staple";
guardSuite();

const requestUrl: RequestUrlFn = async (p) => {
  const headers: Record<string, string> = { ...(p.headers ?? {}) };
  if (p.contentType) headers["Content-Type"] = p.contentType;
  const init: RequestInit = { method: p.method ?? "GET", headers };
  if (p.body !== undefined) init.body = p.body;
  const r = await fetch(p.url, init);
  const h: Record<string, string> = {};
  r.headers.forEach((v, k) => { h[k] = v; });
  return { status: r.status, headers: h, arrayBuffer: await r.arrayBuffer() };
};
const http = requestUrlHttpClient(requestUrl);
const ws = browserWsFactory(WebSocket as unknown as WebSocketCtor);

/** Above the engine's desktop configuration scan (60 s), which picks up work whose wake-up came too late for the loop. */
async function waitFor(what: string, cond: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

class Device {
  readonly vault = new FakeVault();
  readonly store = new DeviceStore(new MemKv());
  readonly scheduler = new PluginScheduler();
  readonly session: Session;
  readonly env: SetupEnv;
  readonly notes: string[] = [];
  /** Open editors with text that is not on disk yet, by path. */
  readonly typed = new Map<string, string>();
  prof!: Profile;

  constructor(readonly name: string) {
    this.env = { http, scheduler: this.scheduler as Scheduler, now: () => Date.now(), client: { name, platform: "linux", version: "0.1.0" } };
    const idb = new FakeIndexedDb();
    this.session = new Session({
      store: this.store, http, ws, clock: pluginClock, scheduler: this.scheduler,
      fs: new ObsidianLocalFs({ vault: this.vault, fileManager: this.vault.fileManager, platform: "desktop", caseInsensitive: false }),
      openState: (id) => IdbStateStore.open(idbName("app-" + name, id), fakeIdbEnv(idb)),
      platformName: "linux", os: "linux", defaultDeviceName: name,
      engineOverrides: { timings: { settleMs: 50, maxWaitMs: 500, deleteHoldMs: 50, rawDebounceMs: 50 } },
    });
  }

  host(): RecoveryHost {
    const s = this.session;
    const leaves: LeavesLike = {
      iterateAllLeaves: (cb) => {
        for (const [path, text] of this.typed) cb({ view: { file: { path }, save: async () => { this.vault.userWrite(path, text); this.typed.delete(path); } } });
      },
    };
    return {
      history: (r, o) => s.history(r, o), readVersion: (f, q, o) => s.readVersion(f, q, o), listDeleted: (o) => s.listDeleted(o),
      restoreVersion: (f, q, o) => s.restoreVersion(f, q, o), retention: () => s.retention(), paused: () => s.status()?.status === "paused",
      saveOpen: (p) => saveOpenEditors(leaves, p), notify: (x) => { this.notes.push(x); },
    };
  }

  async write(path: string, text: string, other: Device): Promise<void> {
    this.vault.userWrite(path, text);
    await waitFor(`${path} on ${other.name}`, () => other.vault.text(path) === text);
  }

  async close(): Promise<void> {
    await this.session.stop().catch(() => undefined);
    this.scheduler.dispose();
  }
}

let dir: string | undefined;
let srv: RunningServer;
const a = new Device("laptop");
const b = new Device("phone");

beforeAll(async () => {
  dir = await tempDir("plugin-recovery");
  srv = await startServer(testOptions(dir));
  await addUser(dir, "alice");
  const conn = { urls: [srv.url], allowHttp: true };
  const endpoints = [{ url: srv.url, label: "Local" }];
  const authA = await signIn(a.env, conn, { username: "alice", password: PASSWORD }, a.name);
  const made = await createRemoteVault(a.env, conn, authA.token, "main", PASS);
  a.prof = await commitSetup(a.store, { vaultId: made.vaultId, vaultName: "main", endpoints, allowHttp: true, auth: { token: authA.token, deviceId: authA.deviceId, username: "alice", owner: true }, cache: made.cache, info: made.info }, Date.now());
  const authB = await signIn(b.env, conn, { username: "alice", password: PASSWORD }, b.name);
  const u = await unlockVault(b.env, conn, authB.token, made.vaultId, PASS, null);
  b.prof = await commitSetup(b.store, { vaultId: made.vaultId, vaultName: "main", endpoints, allowHttp: true, auth: { token: authB.token, deviceId: authB.deviceId }, cache: u.cache, info: u.info }, Date.now());
  await a.session.start(a.prof);
  await b.session.start(b.prof);
}, TIMEOUT);
afterAll(async () => {
  await a.close();
  await b.close();
  await srv?.close();
  await removeDir(dir);
}, TIMEOUT);

describe("recovery views over the real server", () => {
  it("restores an old version on both devices; text still in the editor is kept as a version", async () => {
    await a.write("n.md", "one\n", b);
    await b.write("n.md", "one\ntwo\n", a);
    a.typed.set("n.md", "one\ntwo\ntyped, not saved yet\n");
    const h = new HistoryState(a.host(), "n.md", "n.md", () => undefined);
    await h.load();
    expect(h.entries.map((e) => [e.deviceName, e.isHead])).toEqual([["phone", true], ["laptop", false]]);
    await h.select(h.entries[1]!);
    expect(h.preview).toEqual({ kind: "text", text: "one\n" });
    await h.setComparing(true);
    expect(h.changes).toMatchObject({ kind: "ready", view: { added: 1, removed: 0 } });
    await h.restore(h.selected!);
    expect(h.message).toBeNull();
    expect(a.notes).toHaveLength(1);
    await waitFor("the old text on both devices", () => a.vault.text("n.md") === "one\n" && b.vault.text("n.md") === "one\n");
    expect(h.entries).toHaveLength(4);
    await h.select(h.entries[1]!);
    expect(h.preview).toEqual({ kind: "text", text: "one\ntwo\ntyped, not saved yet\n" });
    expect(a.session.retention()?.noteDays).toBeGreaterThan(0);
    h.close();
  }, TIMEOUT);

  it("restores deleted files, one under a new name, and the first with its history", async () => {
    await a.write("dir/x.md", "ex\n", b);
    await a.write("dir/y.md", "why\n", b);
    for (const p of ["dir/x.md", "dir/y.md"]) {
      await a.vault.delete({ path: p, name: p.slice(4) });
      await waitFor(`${p} gone on ${b.name}`, () => b.vault.text(p) === null);
    }
    const s = new DeletedState(b.host(), () => undefined);
    await s.load();
    expect(s.entries.map((e) => [e.path, e.deviceName])).toEqual([["dir/y.md", "laptop"], ["dir/x.md", "laptop"]]);
    await a.write("dir/y.md", "another y\n", b);                       // the name is used again meanwhile
    s.selectAll(true);
    await s.restoreSelected();
    expect(s.failures.size).toBe(0);
    expect(s.summary[0]).toBe(t("del.done", { n: 2 }));
    expect(s.summary).toHaveLength(2);                                 // and the new name of y
    await waitFor("x on both", () => a.vault.text("dir/x.md") === "ex\n" && b.vault.text("dir/x.md") === "ex\n");
    const y = () => a.vault.getFiles().map((f) => f.path).filter((p) => p.startsWith("dir/y (restored"));
    await waitFor("y under its new name", () => y().length === 1 && a.vault.text(y()[0]!) === "why\n");
    expect([a.vault.text("dir/y.md"), b.vault.text("dir/y.md")]).toEqual(["another y\n", "another y\n"]);
    const h = new HistoryState(a.host(), "dir/x.md", "dir/x.md", () => undefined);
    await h.load();
    expect(h.entries.map((e) => e.kind)).toEqual(["put", "del", "put"]);
    h.close();
    await s.load();
    expect(s.entries).toEqual([]);
  }, TIMEOUT);

  it("a stale deleted list does not put old text over a file that is back with new work in it", async () => {
    await a.write("dir/z.md", "ex\n", b);
    await a.vault.delete({ path: "dir/z.md", name: "z.md" });
    await waitFor("z gone on phone", () => b.vault.text("dir/z.md") === null);
    const s = new DeletedState(b.host(), () => undefined);
    await s.load();
    const e = s.entries.find((x) => x.path === "dir/z.md")!;
    s.toggle(e, true);
    const h = new HistoryState(b.host(), e.fileId, e.path, () => undefined);
    await h.load();
    expect(h.deleted).toBe(true);
    await a.session.restoreVersion(e.fileId, e.lastSeq!, { deletedSeq: e.seq });
    await waitFor("z back on both", () => a.vault.text("dir/z.md") === "ex\n" && b.vault.text("dir/z.md") === "ex\n");
    await a.write("dir/z.md", "ex\nan hour of new work\n", b);
    await s.restoreSelected();
    expect(s.summary).toEqual([t("del.done", { n: 0 }), t("del.failed", { k: 1, reason: t("del.conflict") })]);
    expect(s.entries.some((x) => x.fileId === e.fileId)).toBe(false);
    await h.restore(h.entries[1]!);
    expect(h.message).toBe(t("err.rec.conflict"));
    expect(h.deleted).toBe(false);
    h.close();
    const later = "after\n";
    await b.write("marker.md", later, a);
    for (const d of [a, b]) expect(d.vault.text("dir/z.md")).toBe("ex\nan hour of new work\n");
  }, TIMEOUT);

  it("paused: the history says why, the deleted list comes from this device and restores nothing", async () => {
    b.session.pause();
    const h = new HistoryState(b.host(), "n.md", "n.md", () => undefined);
    await h.load();
    expect(h.listError).toBe(t("err.rec.paused"));
    const s = new DeletedState(b.host(), () => undefined);
    await s.load();
    expect(s.offline).toBe(true);
    b.session.resume();
    await waitFor("history after resume", () => b.session.status()?.status === "synced");
    await h.load();
    expect(h.listError).toBeNull();
    expect(h.entries.length).toBeGreaterThan(0);
  }, TIMEOUT);
});
