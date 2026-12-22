/// <reference types="node" />
// Changing the encryption password through Session against the real server (design §4.11.1): the device
// that changes it and a device that is already unlocked keep syncing without a guard, also after a
// restart from the cached keys; a new device needs the new password; the old one is refused. Also the
// write that races another device, and the write whose answer is lost. Throwaway passwords only.
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { HttpClient, HttpRequest, Scheduler, VaultInfo } from "@shuttle/protocol";
import { startServer, type RunningServer } from "../../server/src/server";
import { PASSWORD, addUser, guardSuite, removeDir, tempDir, testOptions } from "../../server/test/helpers";
import { noteSecret } from "../../testkit/test/outputGuard";
import { requestUrlHttpClient, type RequestUrlFn } from "../src/platform/http";
import { browserWsFactory, type WebSocketCtor } from "../src/platform/ws";
import { PluginScheduler, pluginClock } from "../src/platform/timers";
import { ObsidianLocalFs } from "../src/platform/ObsidianLocalFs";
import { IdbStateStore, idbName } from "../src/state/IdbStateStore";
import { DeviceStore, MemKv, type Profile } from "../src/store/localStore";
import { Session } from "../src/session/Session";
import { commitSetup } from "../src/session/commit";
import { SetupError, createRemoteVault, signIn, unlockVault, type SetupEnv } from "../src/session/serverSetup";
import { FakeVault } from "./fakeVault";
import { FakeIndexedDb, fakeIdbEnv } from "./fakeIdb";

const TIMEOUT = 180_000;
const P = ["throwaway password zero", "throwaway password one", "throwaway password two", "throwaway password three", "throwaway password four", "throwaway password five"] as const;
const LOSER = "throwaway loser password";

// design §7.2 H3: server logs and the console are scanned for these after the suite.
guardSuite();
noteSecret(...[...P, LOSER].map((value, i) => ({ name: `encryption password ${i}`, value })));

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
const plainHttp = requestUrlHttpClient(requestUrl);
const ws = browserWsFactory(WebSocket as unknown as WebSocketCtor);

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
  readonly idb = new FakeIndexedDb();
  readonly session: Session;
  readonly env: SetupEnv;
  readonly guards: string[] = [];
  readonly logs: string[] = [];
  prof!: Profile;
  /** Reading the vault-info fails. */
  infoDown = false;
  /** Runs instead of the next PUT of the vault-info. */
  onPutInfo: ((send: () => ReturnType<HttpClient["request"]>) => ReturnType<HttpClient["request"]>) | null = null;

  constructor(readonly name: string) {
    const http: HttpClient = {
      request: (req: HttpRequest) => {
        const send = () => plainHttp.request(req);
        if (this.infoDown && req.method === "GET" && req.url.endsWith("/info")) return Promise.reject(new Error("net::ERR_CONNECTION_REFUSED"));
        const f = req.method === "PUT" && req.url.endsWith("/info") ? this.onPutInfo : null;
        if (!f) return send();
        this.onPutInfo = null;
        return f(send);
      },
    };
    this.env = { http, scheduler: this.scheduler as Scheduler, now: () => Date.now(), client: { name, platform: "linux", version: "0.1.0" } };
    this.session = new Session({
      store: this.store, http, ws, clock: pluginClock, scheduler: this.scheduler,
      fs: new ObsidianLocalFs({ vault: this.vault, fileManager: this.vault.fileManager, platform: "desktop", caseInsensitive: false }),
      openState: (id) => IdbStateStore.open(idbName("app-" + name, id), fakeIdbEnv(this.idb)),
      platformName: "linux", os: "linux", defaultDeviceName: name,
      engineOverrides: { timings: { settleMs: 50, maxWaitMs: 500, deleteHoldMs: 50, rawDebounceMs: 50 } },
    });
    this.session.on("guard", (g) => this.guards.push(g.kind));
    this.session.on("log", (e) => this.logs.push(JSON.stringify(e)));
  }

  get seenRev(): number { return this.store.seenStore(this.prof.vaultId).load()?.infoRev ?? 0; }

  /** Unlocked, no guard was ever raised, and not in an error state. */
  healthy(): void {
    expect(this.guards).toEqual([]);
    expect(this.session.openGuards()).toEqual([]);
    expect(this.session.status()).toMatchObject({ locked: false, readOnly: false });
    expect(["synced", "syncing"]).toContain(this.session.status()!.status);
  }

  async restart(): Promise<void> {
    await this.session.stop();
    await this.session.start(this.prof);
    expect(this.session.keySource).toBe("verified");
    await waitFor(`${this.name} synced after a restart`, () => this.session.status()?.status === "synced");
  }

  async close(): Promise<void> {
    await this.session.stop().catch(() => undefined);
    this.scheduler.dispose();
  }
}

let dir: string | undefined;
let srv: RunningServer;
let a: Device;
let b: Device;
const devices: Device[] = [];
const conn = () => ({ urls: [srv.url], allowHttp: true });
const liveInfo = () => JSON.parse(srv.core.s.get<{ info_json: string }>("SELECT info_json FROM vaults")!.info_json) as VaultInfo;

async function join(name: string, passphrase: string): Promise<Device> {
  const d = new Device(name);
  devices.push(d);
  const auth = await signIn(d.env, conn(), { username: "alice", password: PASSWORD }, name);
  const u = await unlockVault(d.env, conn(), auth.token, a.prof.vaultId, passphrase, null);
  d.prof = await commitSetup(d.store, {
    vaultId: a.prof.vaultId, vaultName: "main", endpoints: [{ url: srv.url, label: "Local" }], allowHttp: true,
    auth: { token: auth.token, deviceId: auth.deviceId }, cache: u.cache, info: u.info,
  }, Date.now());
  await d.session.start(d.prof);
  return d;
}

let n = 0;
/** A note goes from one device to the other, both ways. */
async function syncsBothWays(x: Device, y: Device): Promise<void> {
  for (const [from, to] of [[x, y], [y, x]] as const) {
    const path = `note ${++n}.md`;
    from.vault.userWrite(path, `text ${n}\n`);
    await waitFor(`${path} from ${from.name} to ${to.name}`, () => to.vault.text(path) === `text ${n}\n`);
  }
  x.healthy();
  y.healthy();
}

beforeAll(async () => {
  dir = await tempDir("plugin-password");
  srv = await startServer(testOptions(dir));
  await addUser(dir, "alice");
  a = new Device("Mac");
  devices.push(a);
  const auth = await signIn(a.env, conn(), { username: "alice", password: PASSWORD }, "Mac");
  const v = await createRemoteVault(a.env, conn(), auth.token, "main", P[0]);
  a.prof = await commitSetup(a.store, {
    vaultId: v.vaultId, vaultName: "main", endpoints: [{ url: srv.url, label: "Local" }], allowHttp: true,
    auth: { token: auth.token, deviceId: auth.deviceId, username: "alice", owner: true }, cache: v.cache, info: v.info,
  }, Date.now());
  await a.session.start(a.prof);
  b = await join("iPhone", P[0]);
  await syncsBothWays(a, b);
}, TIMEOUT);

afterAll(async () => {
  for (const d of devices) await d.close();
  await srv?.close();
  await removeDir(dir);
}, TIMEOUT);

describe("change the encryption password", () => {
  it("with the current password: both devices keep syncing and restart from their keys", async () => {
    const keys = a.store.keys(a.prof.vaultId);
    const ring = a.store.ring(a.prof.vaultId);
    await expect(a.session.changePassword({ current: "not the password", next: P[1] })).rejects.toMatchObject({ code: "WRONG_PASSWORD" });
    expect(liveInfo().infoRev).toBe(1);

    const first = a.session.changePassword({ current: P[0], next: P[1] });
    await expect(a.session.changePassword({ current: P[0], next: P[2] })).rejects.toMatchObject({ code: "BUSY" });
    // Notes written while the password changes are not lost.
    a.vault.userWrite("during.md", "typed meanwhile\n");
    await first;
    expect(liveInfo().infoRev).toBe(2);
    expect(a.seenRev).toBe(2);
    expect(a.store.keys(a.prof.vaultId)).toEqual(keys);
    expect(a.store.ring(a.prof.vaultId)).toEqual(ring);
    await waitFor("the note written meanwhile", () => b.vault.text("during.md") === "typed meanwhile\n");
    await waitFor("B takes over the new vault-info", () => b.seenRev === 2);
    await syncsBothWays(a, b);

    await a.restart();
    await b.restart();
    await syncsBothWays(a, b);
  }, TIMEOUT);

  it("a new device needs the new password", async () => {
    await expect(join("Old password", P[0])).rejects.toSatisfy((e: unknown) => e instanceof SetupError && e.kind === "pwWrong");
    const c = await join("Tablet", P[1]);
    await syncsBothWays(a, c);
    expect(c.vault.text("during.md")).toBe("typed meanwhile\n");
  }, TIMEOUT);

  it("the changing device can lock and unlock right away, with the new password only", async () => {
    await a.session.changePassword({ current: P[1], next: P[2] });
    await a.session.lock();
    expect(a.session.canResetPassword()).toBe(false);
    await expect(a.session.changePassword({ current: P[2], next: P[3] })).rejects.toMatchObject({ code: "LOCKED" });
    await expect(a.session.unlock(P[1])).rejects.toMatchObject({ code: "WrongPassphrase" });
    await a.session.unlock(P[2]);
    await syncsBothWays(a, b);
  }, TIMEOUT);

  it("forgotten: a device that still holds the keys sets a new one; a locked device then opens with it", async () => {
    await b.session.lock();               // stays connected, with the vault-info from before the change
    b.vault.userWrite("while locked.md", "kept\n");
    expect(a.session.canResetPassword()).toBe(true);
    await a.session.changePassword({ current: null, next: P[3] });
    await expect(b.session.unlock(P[2])).rejects.toMatchObject({ code: "WrongPassphrase" });
    expect(b.store.keys(b.prof.vaultId)).toBeNull();
    await b.session.unlock(P[3]);
    // B took over the vault-info it unlocked with: offline, the retired password stays retired.
    expect(b.seenRev).toBe(liveInfo().infoRev);
    await b.session.lock();
    b.infoDown = true;
    await expect(b.session.unlock(P[2])).rejects.toMatchObject({ code: "WrongPassphrase" });
    await b.session.unlock(P[3]);
    b.infoDown = false;
    await waitFor("the note written while locked", () => a.vault.text("while locked.md") === "kept\n");
    await syncsBothWays(a, b);
    await b.restart();
    await syncsBothWays(a, b);
  }, TIMEOUT);

  it("while paused: nothing trips when the engine connects again", async () => {
    a.session.pause();
    await a.session.changePassword({ current: P[3], next: P[4] });
    expect(a.session.status()?.status).toBe("paused");
    expect(a.seenRev).toBe(liveInfo().infoRev);
    a.session.resume();
    await waitFor("A takes over its own change", () => a.seenRev === liveInfo().infoRev);
    await syncsBothWays(a, b);
  }, TIMEOUT);

  it("a race is refused and changes nothing; a lost answer is settled by reading back", async () => {
    // B's change lands between A's read and A's write: the server answers 412.
    a.onPutInfo = async (send) => {
      await b.session.changePassword({ current: null, next: P[5] });
      return send();
    };
    const rev = liveInfo().infoRev;
    await expect(a.session.changePassword({ current: P[4], next: LOSER })).rejects.toMatchObject({ code: "RACE" });
    expect(liveInfo().infoRev).toBe(rev + 1);
    await syncsBothWays(a, b);

    // The server applies the write, the answer never arrives.
    a.onPutInfo = async (send) => {
      await send();
      throw new Error("net::ERR_CONNECTION_RESET");
    };
    await a.session.changePassword({ current: P[5], next: P[1] });
    expect(liveInfo().infoRev).toBe(rev + 2);

    // The write never arrives.
    a.onPutInfo = () => Promise.reject(new Error("net::ERR_CONNECTION_REFUSED"));
    await expect(a.session.changePassword({ current: P[1], next: P[2] })).rejects.toMatchObject({ code: "UNREACHABLE" });
    expect(liveInfo().infoRev).toBe(rev + 2);
    await syncsBothWays(a, b);
    await a.restart();
    const c = await join("Laptop", P[1]);
    await syncsBothWays(a, c);
  }, TIMEOUT);

  it("a device locked during a rebuild of the vault unlocks into the new epoch", async () => {
    await b.session.lock();
    await a.session.engine!.rebuildRemote({ confirmFiltered: true });
    await b.session.unlock(P[1]);
    await waitFor("B in the new epoch", () => b.session.status()?.status === "synced" && b.seenRev === liveInfo().infoRev);
    expect(b.guards.filter((g) => g !== "epoch")).toEqual([]);
    b.vault.userWrite("after rebuild.md", "text\n");
    await waitFor("a note from B", () => a.vault.text("after rebuild.md") === "text\n");
  }, TIMEOUT);

  it("changed while paused, and the server goes back to the old vault-info: the rollback guard opens", async () => {
    const c = await join("Old laptop", P[1]);
    const old = srv.core.s.get<{ info_json: string; info_etag: string }>("SELECT info_json, info_etag FROM vaults")!;
    await syncsBothWays(a, c);
    c.session.pause();
    await c.session.changePassword({ current: null, next: P[2] });
    srv.core.s.run("UPDATE vaults SET info_json = ?, info_etag = ?", old.info_json, old.info_etag);
    c.session.resume();
    await waitFor("the rollback guard", () => c.guards.includes("rollback"));
    expect(c.session.status()).toMatchObject({ status: "paused" });
  }, TIMEOUT);

  it("no password or key shows up in the activity log", () => {
    const all = devices.flatMap((d) => d.logs).join("\n");
    expect(all.length).toBeGreaterThan(0);
    for (const s of [...P, LOSER, ...Object.values(a.store.keys(a.prof.vaultId)!.kvs)]) expect(all).not.toContain(s);
  });
});
