/// <reference types="node" />
// Restore through the real @shuttle/server (design §2.7.1 "Restore"). The point that the in-memory
// remote cannot prove: a commit made outside the journal comes back to the device that made it, over
// the live socket and through catch-up after a restart, for a live head and for a tombstone whose
// local index entry is gone.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { isRecoveryError } from "../src/index";
import { type E2ENode, converge, expectSame, pair, startE2E, stopE2E, stopNodes } from "./e2eHarness";
import { bigBytes } from "./harness";

const TIMEOUT = 120_000;
const utf8 = (b: Uint8Array): string => new TextDecoder().decode(b);
const seqOf = (n: E2ENode, id: string): number => n.engine.index.remote.byFileId(id)!.seq;

beforeAll(() => startE2E("recovery"), TIMEOUT);
afterEach(stopNodes);
afterAll(stopE2E, TIMEOUT);

describe("restore through the real server", () => {
  it("live file, multi-chunk file and deleted file come back on both devices", async () => {
    const { a, b } = await pair("e2e-restore");
    const pic = bigBytes("e2e-v1");
    a.edit("n.md", "one\n");
    a.edit("p.png", pic);
    a.edit("dir/d.md", "deleted later\n");
    await converge([a, b]);
    const [n, p, d] = ["n.md", "p.png", "dir/d.md"].map((x) => a.engine.fileIdOf(x)!) as [string, string, string];
    const [nv, pv] = [seqOf(a, n), seqOf(a, p)];
    a.edit("n.md", "two\n");
    a.edit("p.png", bigBytes("e2e-v2"));
    b.fs.external.remove("dir/d.md");
    b.engine.requestScan();
    await converge([a, b]);
    expect(a.engine.index.byFileId(d)).toBeNull();

    // An edit nobody has synced yet is sent first and stays in the history.
    a.v.clock.tick(1000);
    a.fs.external.write("n.md", "three, unsynced\n", { mtime: a.v.clock.now() });
    const r = await a.engine.restoreVersion(n, nv);
    await a.engine.restoreVersion(p, pv);
    const page = await a.engine.listDeleted();
    expect(page.source).toBe("server");
    expect(page.entries).toMatchObject([{ fileId: d, path: "dir/d.md", deviceName: "beta" }]);
    await a.engine.restoreVersion(d, page.entries[0]!.lastSeq!);
    await converge([a, b]);
    await expectSame(a, b);
    for (const x of [a, b]) {
      expect(x.fs.readText("n.md")).toBe("one\n");
      expect(x.fs.files().get("p.png")).toEqual(pic);
      expect(x.fs.readText("dir/d.md")).toBe("deleted later\n");
      expect(x.engine.index.byPath("dir/d.md")!.fileId).toBe(d);
      expect(x.engine.index.byPath("n.md")!.synced!.version).toBe(r.seq);
      expect(x.engine.status().status).toBe("synced");
    }
    const hist = await b.engine.history("n.md");
    expect(await Promise.all(hist.entries.map(async (e) => utf8(await b.engine.readVersion(n, e.seq))))).toEqual(["one\n", "three, unsynced\n", "two\n", "one\n"]);
    expect(hist.entries.map((e) => [e.isHead, e.restorable, e.deviceName])).toEqual([
      [true, false, "alpha"], [false, true, "alpha"], [false, true, "alpha"], [false, true, "alpha"]]);
    expect((await a.engine.history(d)).entries.map((e) => e.kind)).toEqual(["put", "del", "put"]);
  }, TIMEOUT);

  it("the device dies between the commit and the feed: the restart applies the restore", async () => {
    const { a, b } = await pair("e2e-restore-crash");
    a.edit("n.md", "one\n");
    a.edit("d.md", "one\n");
    await converge([a, b]);
    const [n, d] = [a.engine.fileIdOf("n.md")!, a.engine.fileIdOf("d.md")!];
    const [nv, dv] = [seqOf(a, n), seqOf(a, d)];
    a.edit("n.md", "two\n");
    a.fs.external.remove("d.md");
    a.engine.requestScan();
    await converge([a, b]);
    // From here on nothing the feed delivers is ingested.
    a.engine.ingest.onChanges = () => new Promise(() => undefined);
    const cursor = a.engine.debugInfo().cursor!;
    const rn = await a.engine.restoreVersion(n, nv);
    const rd = await a.engine.restoreVersion(d, dv);
    await a.engine.stop();
    expect(a.fs.readText("n.md")).toBe("two\n");
    expect(rn.seq).toBeGreaterThan(cursor);
    // Offline edit of the restored note before the restart.
    a.v.clock.tick(1000);
    a.fs.external.write("n.md", "two\nand an offline line\n", { mtime: a.v.clock.now() });
    await a.start();
    await converge([a, b]);
    await expectSame(a, b);
    expect(a.fs.readText("d.md")).toBe("one\n");
    expect(a.engine.index.byPath("d.md")).toMatchObject({ fileId: d, synced: { version: rd.seq } });
    const all = [...a.fs.files().values()].map(utf8);
    expect(all.some((t) => t.includes("and an offline line"))).toBe(true);
    expect(a.fs.readText("n.md")).toMatch(/^one\n/);
  }, TIMEOUT);

  it("a newer remote edit refuses the restore; a taken path gives a free name", async () => {
    const { a, b } = await pair("e2e-restore-race");
    a.edit("n.md", "one\n");
    a.edit("d.md", "old\n");
    await converge([a, b]);
    const [n, d] = [a.engine.fileIdOf("n.md")!, a.engine.fileIdOf("d.md")!];
    const [nv, dv] = [seqOf(a, n), seqOf(a, d)];
    a.edit("n.md", "two\n");
    a.fs.external.remove("d.md");
    a.engine.requestScan();
    await converge([a, b]);
    // alpha's ingest is held, so beta's commits are on the server but unknown here.
    const real = a.engine.ingest.onChanges.bind(a.engine.ingest);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    a.engine.ingest.onChanges = async (batch) => { await gate; return real(batch); };
    b.edit("n.md", "beta's edit\n");
    b.edit("d.md", "beta's new note\n");
    await b.step();
    await b.step();
    const e = await a.engine.restoreVersion(n, nv).then(() => null, (x: unknown) => x);
    expect(isRecoveryError(e, "CONFLICT")).toBe(true);
    const r = await a.engine.restoreVersion(d, dv);
    expect(r).toMatchObject({ status: "restored", renamed: true });
    open();
    await converge([a, b]);
    await expectSame(a, b);
    expect(a.fs.readText("n.md")).toBe("beta's edit\n");
    expect(a.fs.readText("d.md")).toBe("beta's new note\n");
    expect(b.fs.readText(r.path)).toBe("old\n");
  }, TIMEOUT);
});
