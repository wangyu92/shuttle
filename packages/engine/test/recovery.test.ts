// Version history, deleted files and restore (design §2.7.1 "Restore", recovery/Recovery.ts) over the
// in-memory remote. The committing device must get the restored head through the feed, and no local
// or remote text may be lost whatever races the restore. The same flows over the real server are in
// recovery.e2e.server.test.ts.

import { describe, expect, it } from "vitest";
import type { RecoveryErrorCode, VersionRecord } from "@shuttle/protocol";
import { remoteError } from "@shuttle/protocol";
import { isRecoveryError } from "../src/index";
import { Node, TEST_PARAMS, makeWorld, sortedEntries, syncAll, type NodeOpts, type World } from "./engineHarness";
import { bigBytes } from "./harness";

const utf8 = (b: Uint8Array): string => new TextDecoder().decode(b);

async function world(seed: string, files: Record<string, string | Uint8Array>, bOpts: Partial<NodeOpts> = {}): Promise<{ w: World; a: Node; b: Node }> {
  const w = await makeWorld(seed);
  const a = new Node(w, { name: "alpha" });
  const b = new Node(w, { name: "beta", ...bOpts });
  a.fs.seed(files);
  await a.start();
  await b.start();
  await syncAll([a, b]);
  return { w, a, b };
}

/** A local edit the engine has not synced yet. */
function type(n: Node, path: string, text: string | Uint8Array): void {
  n.w.clock.tick(1000);
  n.fs.external.write(path, text, { mtime: n.w.clock.now() });
}

async function edit(n: Node, path: string, text: string | Uint8Array, all: Node[]): Promise<void> {
  type(n, path, text);
  n.engine.requestScan();
  await syncAll(all);
}

async function del(n: Node, path: string, all: Node[]): Promise<void> {
  n.w.clock.tick(1000);
  n.fs.external.remove(path);
  n.engine.requestScan();
  await syncAll(all);
}

const idOf = (n: Node, path: string): string => {
  const id = n.engine.fileIdOf(path);
  if (id === null) throw new Error(`no file at ${path}`);
  return id;
};

const seqOf = (n: Node, path: string): number => n.engine.index.remote.byFileId(idOf(n, path))!.seq;

async function same(a: Node, b: Node): Promise<void> {
  expect(sortedEntries(await b.diskMap())).toEqual(sortedEntries(await a.diskMap()));
}

async function refused(p: Promise<unknown>, code: RecoveryErrorCode): Promise<void> {
  const e = await p.then(() => null, (x: unknown) => x);
  expect(isRecoveryError(e) ? e.code : e).toBe(code);
}

const log = (w: World): Map<number, VersionRecord> => (w.server as unknown as { log: Map<number, VersionRecord> }).log;
const blobStore = (w: World): Map<string, Uint8Array> => (w.server as unknown as { blobs: Map<string, Uint8Array> }).blobs;

/** Every text of the retained versions of a file (I6 oracle). */
async function texts(n: Node, fileId: string): Promise<string[]> {
  const page = await n.engine.history(fileId, { limit: 500 });
  const out: string[] = [];
  for (const e of page.entries) if (e.kind !== "del") out.push(utf8(await n.engine.readVersion(fileId, e.seq)));
  return out;
}

describe("restore a live file", () => {
  it("puts the old content on every device through the feed, as a new version", async () => {
    const { a, b } = await world("rs-live", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    const id = idOf(a, "n.md");
    const ops = a.fsOps.length;
    const r = await a.engine.restoreVersion(id, v1);
    expect(r).toMatchObject({ status: "restored", fileId: id, path: "n.md", renamed: false });
    // The call itself writes nothing: the file changes with the normal apply.
    expect(a.fsOps.slice(ops).filter((o) => o.op === "write" || o.op === "rename")).toEqual([]);
    expect(a.fs.readText("n.md")).toBe("two\n");
    await syncAll([a, b]);
    expect(a.fs.readText("n.md")).toBe("one\n");
    expect(a.engine.index.byPath("n.md")).toMatchObject({ fileId: id, synced: { version: r.seq } });
    expect(await texts(a, id)).toEqual(["one\n", "two\n", "one\n"]);
    await same(a, b);
    const e = a.engine.log.entries().find((x) => x.key === "log.versionRestored")!;
    expect(e).toMatchObject({ path: "n.md", fileId: id, cat: "general", level: "info" });
    expect(e.params.time).toBe((await a.engine.history(id)).entries[2]!.ts);
    // An ordinary put: the receiver uploads nothing (I16) and nothing is left to do.
    expect(a.engine.status().status).toBe("synced");
    expect(b.engine.status().status).toBe("synced");
  });

  it("is a no-op for the content that is already current", async () => {
    const { w, a, b } = await world("rs-same", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    const id = idOf(a, "n.md");
    expect(await a.engine.restoreVersion(id, v1)).toMatchObject({ status: "unchanged", seq: v1, path: "n.md" });
    await edit(a, "n.md", "two\n", [a, b]);
    const r = await a.engine.restoreVersion(id, v1);
    await syncAll([a, b]);
    const commits = w.server.stats.commits;
    expect(await a.engine.restoreVersion(id, v1)).toMatchObject({ status: "unchanged", seq: r.seq });
    expect(w.server.stats.commits).toBe(commits);
  });

  it("sends unsynced local edits first, so they survive as a version", async () => {
    const { a, b } = await world("rs-unsynced", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    const id = idOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    type(a, "n.md", "precious, not synced\n");
    await a.engine.restoreVersion(id, v1);
    await syncAll([a, b]);
    expect(a.fs.readText("n.md")).toBe("one\n");
    expect(await texts(a, id)).toEqual(["one\n", "precious, not synced\n", "two\n", "one\n"]);
    await same(a, b);
  });

  it("notices an edit that kept size and mtime", async () => {
    const { a, b } = await world("rs-stealth", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    const id = idOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    const st = (await a.fs.stat("n.md"))!;
    a.fs.external.write("n.md", "2wo\n", { mtime: st.mtime });
    await a.engine.restoreVersion(id, v1);
    await syncAll([a, b]);
    expect(await texts(a, id)).toEqual(["one\n", "2wo\n", "two\n", "one\n"]);
  });

  it("refuses when local edits cannot be sent, and keeps them", async () => {
    const { w, a, b } = await world("rs-quota", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    const id = idOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    const head = seqOf(a, "n.md");
    w.server.quotaBytes = 1;
    type(a, "n.md", "stuck here\n");
    await refused(a.engine.restoreVersion(id, v1), "UNSYNCED_CHANGES");
    expect(a.fs.readText("n.md")).toBe("stuck here\n");
    expect(w.server.inspect().heads.find((h) => h.fileId === id)!.seq).toBe(head);
  });

  it("a remote edit this device has not seen: CONFLICT, and that edit stays current", async () => {
    const { w, a, b } = await world("rs-remote", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    const id = idOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    w.server.pauseFeed();
    type(b, "n.md", "from beta\n");
    b.engine.requestScan();
    await b.engine.runOnce();
    const commits = w.server.stats.commits;
    await refused(a.engine.restoreVersion(id, v1), "CONFLICT");
    expect(w.server.stats.commits).toBe(commits + 1);   // no retry loop
    w.server.resumeFeed();
    await syncAll([a, b]);
    expect(a.fs.readText("n.md")).toBe("from beta\n");
    await same(a, b);
    // Knowing the new head, the same request works.
    await a.engine.restoreVersion(id, v1);
    await syncAll([a, b]);
    expect(b.fs.readText("n.md")).toBe("one\n");
    expect(await texts(a, id)).toEqual(["one\n", "from beta\n", "two\n", "one\n"]);
  });

  it("an edit right after the restore merges into it; an overlapping one becomes a conflict copy", async () => {
    const lines = "l1\nl2\nl3\nl4\nl5\n";
    const { a, b } = await world("rs-race", { "m.md": lines, "c.md": "one\n" });
    const [mv, cv] = [seqOf(a, "m.md"), seqOf(a, "c.md")];
    await edit(a, "m.md", "NEW1\nl2\nl3\nl4\nl5\n", [a, b]);
    await edit(a, "c.md", "two\n", [a, b]);
    await a.engine.restoreVersion(idOf(a, "m.md"), mv);
    await a.engine.restoreVersion(idOf(a, "c.md"), cv);
    type(a, "m.md", "NEW1\nl2\nl3\nl4\nl5 typed after\n");
    type(a, "c.md", "two typed after\n");
    a.engine.requestScan();
    await syncAll([a, b]);
    expect(a.fs.readText("m.md")).toBe("l1\nl2\nl3\nl4\nl5 typed after\n");
    expect(a.fs.readText("c.md")).toBe("one\n");
    const copy = [...a.fs.files().keys()].filter((p) => p.includes("Conflicted copy"));
    expect(copy.map((p) => a.fs.readText(p))).toEqual(["two typed after\n"]);
    await same(a, b);
  });

  it("this device's own push meets its restored head before the feed brings it: merged or copied", async () => {
    const { w, a, b } = await world("rs-selfrace", { "m.md": "l1\nl2\nl3\nl4\nl5\n", "c.md": "one\n", "gone.md": "one\n" });
    const [mv, cv, gv] = [seqOf(a, "m.md"), seqOf(a, "c.md"), seqOf(a, "gone.md")];
    await edit(a, "m.md", "NEW1\nl2\nl3\nl4\nl5\n", [a, b]);
    await edit(a, "c.md", "two\n", [a, b]);
    await edit(a, "gone.md", "two\n", [a, b]);
    w.server.pauseFeed();
    await a.engine.restoreVersion(idOf(a, "m.md"), mv);
    await a.engine.restoreVersion(idOf(a, "c.md"), cv);
    const gone = idOf(a, "gone.md");
    await a.engine.restoreVersion(gone, gv);
    type(a, "m.md", "NEW1\nl2\nl3\nl4\nl5 typed after\n");
    type(a, "c.md", "two typed after\n");
    a.fs.external.remove("gone.md");
    await a.flushEvents();
    await a.flushEvents();                         // the delete hold is over as well
    a.engine.requestScan();
    const r = await a.engine.runOnce();
    expect(r.run).toMatchObject({ conflicts: 3, acked: 0 });
    w.server.resumeFeed();
    await syncAll([a, b]);
    expect(a.fs.readText("m.md")).toBe("l1\nl2\nl3\nl4\nl5 typed after\n");
    expect(a.fs.readText("c.md")).toBe("one\n");
    const copy = [...a.fs.files().keys()].filter((p) => p.includes("Conflicted copy"));
    expect(copy.map((p) => a.fs.readText(p))).toEqual(["two typed after\n"]);
    expect(a.fs.readText("gone.md")).toBe("one\n");       // the restored version is newer than the delete's base
    await same(a, b);
  });

  it("an edit that reaches the server before the restore wins the race: CONFLICT, nothing lost", async () => {
    const { w, a, b } = await world("rs-race2", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    const id = idOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    let once = true;
    w.server.onCall = async (c) => {
      if (c.method !== "commit" || c.device !== a.deviceId || !once) return;
      once = false;
      type(b, "n.md", "two\nbeta was faster\n");
      b.engine.requestScan();
      await b.engine.runOnce();
    };
    await refused(a.engine.restoreVersion(id, v1), "CONFLICT");
    w.server.onCall = null;
    await syncAll([a, b]);
    expect(a.fs.readText("n.md")).toBe("two\nbeta was faster\n");
    await same(a, b);
  });

  it("another device's unsynced edit survives a restore made elsewhere", async () => {
    const { w, a, b } = await world("rs-other", { "n.md": "one\n" });
    const v1 = seqOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    w.server.pauseFeed();
    type(b, "n.md", "beta offline work\n");
    await a.engine.restoreVersion(idOf(a, "n.md"), v1);
    w.server.resumeFeed();
    b.engine.requestScan();
    await syncAll([a, b]);
    await same(a, b);
    expect([...a.fs.files().values()].map(utf8).sort()).toEqual(["beta offline work\n", "one\n"]);
  });

  it("keeps the current name of a renamed file", async () => {
    const { a, b } = await world("rs-renamed", { "old.md": "one\n" });
    const v1 = seqOf(a, "old.md");
    const id = idOf(a, "old.md");
    a.fs.external.rename("old.md", "dir/new.md");
    a.engine.requestScan();
    await syncAll([a, b]);
    await edit(a, "dir/new.md", "two\n", [a, b]);
    expect((await a.engine.history(id)).entries.map((e) => e.path)).toEqual(["dir/new.md", "dir/new.md", "old.md"]);
    expect(await a.engine.restoreVersion(id, v1)).toMatchObject({ path: "dir/new.md", renamed: false });
    await syncAll([a, b]);
    expect([...b.fs.files().keys()]).toEqual(["dir/new.md"]);
    expect(b.fs.readText("dir/new.md")).toBe("one\n");
  });

  it("a multi-chunk file reuses its blobs; empty and archive versions restore too", async () => {
    const big = bigBytes("v1");
    expect(big.length).toBeGreaterThan(TEST_PARAMS.chunker.max);
    const { w, a, b } = await world("rs-kinds", { "p.png": big, "e.md": "" });
    const [pv, ev] = [seqOf(a, "p.png"), seqOf(a, "e.md")];
    await edit(a, "p.png", bigBytes("v2"), [a, b]);
    await edit(a, "e.md", "text\n", [a, b]);
    const puts = w.server.stats.blobPuts;
    await a.engine.restoreVersion(idOf(a, "p.png"), pv);
    await a.engine.restoreVersion(idOf(a, "e.md"), ev);
    await syncAll([a, b]);
    expect(w.server.stats.blobPuts).toBe(puts);
    expect(b.fs.files().get("p.png")).toEqual(big);
    expect(b.fs.readText("e.md")).toBe("");

    // LWW: beta's older picture loses and is archived; it is in the history and can be restored.
    w.server.pauseFeed();
    const loser = new TextEncoder().encode("beta's picture");
    type(b, "p.png", loser);
    type(a, "p.png", new TextEncoder().encode("alpha's picture"));
    a.engine.requestScan();
    await a.engine.runOnce();
    w.server.resumeFeed();
    b.engine.requestScan();
    await syncAll([a, b]);
    const arch = (await a.engine.history("p.png")).entries.find((e) => e.kind === "archive")!;
    expect(arch).toMatchObject({ restorable: true, isHead: false, deviceName: "beta", size: loser.length });
    await a.engine.restoreVersion(arch.fileId, arch.seq);
    await syncAll([a, b]);
    expect(b.fs.files().get("p.png")).toEqual(loser);
    await same(a, b);
  });
});

describe("restore a deleted file", () => {
  it("brings it back under the same fileId with its history, also when the index entry is long gone", async () => {
    const { a, b } = await world("rs-del", { "dir/d.md": "keep me\n", "x.md": "x" });
    const id = idOf(a, "dir/d.md");
    await del(b, "dir/d.md", [a, b]);
    expect(a.fs.exists("dir/d.md")).toBe(false);
    await a.restart();
    await syncAll([a, b]);
    expect(a.engine.index.byFileId(id)).toBeNull();
    const page = await a.engine.listDeleted();
    expect(page).toMatchObject({ source: "server", next: null, unreadable: 0 });
    expect(page.entries).toMatchObject([{ fileId: id, path: "dir/d.md", deviceName: "beta" }]);
    expect(await a.engine.restoreVersion(id, page.entries[0]!.lastSeq!)).toMatchObject({ status: "restored", path: "dir/d.md", renamed: false });
    await syncAll([a, b]);
    for (const n of [a, b]) {
      expect(n.fs.readText("dir/d.md")).toBe("keep me\n");
      expect(n.engine.index.byPath("dir/d.md")!.fileId).toBe(id);
    }
    expect((await a.engine.history(id)).entries.map((e) => [e.kind, e.isHead, e.restorable])).toEqual([["put", true, false], ["del", false, false], ["put", false, true]]);
    expect((await a.engine.listDeleted()).entries).toEqual([]);
    // It is an ordinary file again: deleting it once more works.
    await del(a, "dir/d.md", [a, b]);
    expect(b.fs.exists("dir/d.md")).toBe(false);
  });

  it("a delete that was not synced yet is sent first, then undone", async () => {
    const { a, b } = await world("rs-del-local", { "d.md": "text\n", "x.md": "x" });
    const id = idOf(a, "d.md");
    const v = seqOf(a, "d.md");
    a.fs.external.remove("d.md");
    await a.flushEvents();
    await a.flushEvents();                         // the event arrived, its hold is over; nothing pushed
    await a.engine.restoreVersion(id, v);
    await syncAll([a, b]);
    for (const n of [a, b]) expect(n.fs.readText("d.md")).toBe("text\n");
    expect((await a.engine.history(id)).entries.map((e) => e.kind)).toEqual(["put", "del", "put"]);
  });

  it("uses a free name when the path is taken, here or only on the server", async () => {
    const { w, a, b } = await world("rs-taken", { "d.md": "old\n", "x.md": "x" });
    const id = idOf(a, "d.md");
    const v = seqOf(a, "d.md");
    await del(a, "d.md", [a, b]);
    // Known here (other case, same key).
    await edit(b, "D.md", "a new note\n", [a, b]);
    const r = await a.engine.restoreVersion(id, v);
    expect(r).toMatchObject({ status: "restored", renamed: true });
    expect(r.path).toMatch(/^d \(restored \d{4}-\d\d-\d\d\)\.md$/);
    await syncAll([a, b]);
    expect(b.fs.readText(r.path)).toBe("old\n");
    expect(b.fs.readText("D.md")).toBe("a new note\n");
    expect(a.engine.log.entries().some((e) => e.key === "log.versionRestoredAs" && e.path === r.path && e.params.from === "d.md")).toBe(true);
    await same(a, b);

    // Known only to the server: PATH_TAKEN, then the free name. The first free name is a local file here.
    await del(a, r.path, [a, b]);
    await del(a, "D.md", [a, b]);
    const other = r.path;
    w.server.pauseFeed();
    type(b, "d.md", "taken meanwhile\n");
    b.engine.requestScan();
    await b.engine.runOnce();
    const r2 = await a.engine.restoreVersion(id, v);
    // Its last path was the restored name, which is free again.
    expect(r2).toMatchObject({ path: other, renamed: false });
    w.server.resumeFeed();
    await syncAll([a, b]);
    await same(a, b);
  });

  it("PATH_TAKEN from the server and an untracked local file both lead to the next free name", async () => {
    const { w, a, b } = await world("rs-taken2", { "d.md": "old\n", "x.md": "x" });
    const id = idOf(a, "d.md");
    const v = seqOf(a, "d.md");
    await del(a, "d.md", [a, b]);
    w.server.pauseFeed();
    type(b, "d.md", "taken meanwhile\n");
    b.engine.requestScan();
    await b.engine.runOnce();
    const day = new Date(w.clock.now()).toISOString().slice(0, 10);
    type(a, `d (restored ${day}).md`, "local, not synced\n");
    const r = await a.engine.restoreVersion(id, v);
    expect(r.path).toBe(`d (restored ${day} 2).md`);
    w.server.resumeFeed();
    a.engine.requestScan();
    await syncAll([a, b]);
    await same(a, b);
    expect(sortedEntries(new Map([...b.fs.files()].map(([p, x]) => [p, utf8(x)])))).toEqual(sortedEntries(new Map([
      ["d.md", "taken meanwhile\n"], [r.path, "old\n"], [`d (restored ${day}).md`, "local, not synced\n"], ["x.md", "x"],
    ])));
  });

  it("a new local file created at the path right after the restore is kept", async () => {
    const { a, b } = await world("rs-newfile", { "d.md": "old\n", "x.md": "x" });
    const id = idOf(a, "d.md");
    const v = seqOf(a, "d.md");
    await del(a, "d.md", [a, b]);
    await a.engine.restoreVersion(id, v);
    type(a, "d.md", "written before the pull\n");
    a.engine.requestScan();
    await syncAll([a, b]);
    await same(a, b);
    expect(a.fs.readText("d.md")).toBe("old\n");
    expect([...b.fs.files().values()].map(utf8)).toContain("written before the pull\n");
  });
});

describe("a restore meets a delete another device made offline", () => {
  it("live file: the restored version stays, as any other edit would", async () => {
    const { a, b } = await world("rs-offdel", { "n.md": "one\n", "x.md": "x" });
    const v1 = seqOf(a, "n.md");
    b.fs.external.remove("n.md");                  // not synced yet
    await edit(a, "n.md", "two\n", [a]);
    await a.engine.restoreVersion(idOf(a, "n.md"), v1);
    await syncAll([a]);
    b.w.clock.tick(1000);
    b.engine.requestScan();
    await syncAll([a, b]);
    for (const n of [a, b]) expect(n.fs.readText("n.md")).toBe("one\n");
  });

  it("deleted on both, restored on one: it comes back on both", async () => {
    const { a, b } = await world("rs-offdel2", { "n.md": "one\n", "x.md": "x" });
    const v1 = seqOf(a, "n.md");
    const id = idOf(a, "n.md");
    b.fs.external.remove("n.md");
    await del(a, "n.md", [a]);
    await a.engine.restoreVersion(id, v1);
    await syncAll([a]);
    b.w.clock.tick(1000);
    b.engine.requestScan();
    await syncAll([a, b]);
    for (const n of [a, b]) expect(n.fs.readText("n.md")).toBe("one\n");
  });
});

describe("restore of a file that was seen as deleted", () => {
  it("is refused when the file is live again, or was deleted anew; the current text stays", async () => {
    const { w, a, b } = await world("rs-stale", { "d.md": "old\n", "x.md": "x" });
    const id = idOf(a, "d.md");
    await del(a, "d.md", [a, b]);
    const seen = (await b.engine.listDeleted()).entries[0]!;
    await a.engine.restoreVersion(id, seen.lastSeq!, { deletedSeq: seen.seq });
    await syncAll([a, b]);
    await edit(a, "d.md", "old\nan hour of new work\n", [a, b]);
    const commits = w.server.stats.commits;
    await refused(b.engine.restoreVersion(id, seen.lastSeq!, { deletedSeq: seen.seq }), "CONFLICT");
    expect(w.server.stats.commits).toBe(commits);
    await del(a, "d.md", [a, b]);
    await refused(b.engine.restoreVersion(id, seen.lastSeq!, { deletedSeq: seen.seq }), "CONFLICT");
    const now = (await b.engine.listDeleted()).entries[0]!;
    await b.engine.restoreVersion(id, now.lastSeq!, { deletedSeq: now.seq });
    await syncAll([a, b]);
    for (const n of [a, b]) expect(n.fs.readText("d.md")).toBe("old\nan hour of new work\n");
  });
});

describe("faults", () => {
  it("crash after the commit, before the new head arrives: the restart converges", async () => {
    for (const path of ["n.md", "d.md"]) {
      const { w, a, b } = await world("rs-crash-" + path, { "n.md": "one\n", "d.md": "one\n", "x.md": "x" });
      const id = idOf(a, path);
      const v = seqOf(a, path);
      if (path === "n.md") await edit(a, path, "two\n", [a, b]);
      else await del(a, path, [a, b]);
      w.server.pauseFeed();
      a.crashAt = a.points.length + 1;
      await expect(a.engine.restoreVersion(id, v)).rejects.toThrow("crash at restore:committed");
      const head = w.server.inspect().heads.find((h) => h.fileId === id)!;
      expect(head.kind).toBe("put");
      await a.restart();
      w.server.resumeFeed();
      await syncAll([a, b]);
      expect(a.fs.readText(path)).toBe("one\n");
      expect(a.engine.index.byPath(path)).toMatchObject({ fileId: id, synced: { version: head.seq } });
      expect(a.engine.status().status).toBe("synced");
      await same(a, b);
    }
  });

  it("crash with a local edit made right after the commit: the edit is merged after the restart", async () => {
    const { w, a, b } = await world("rs-crash-edit", { "n.md": "l1\nl2\nl3\n" });
    const id = idOf(a, "n.md");
    const v = seqOf(a, "n.md");
    await edit(a, "n.md", "X1\nl2\nl3\n", [a, b]);
    w.server.pauseFeed();
    a.crashAt = a.points.length + 1;
    await a.engine.restoreVersion(id, v).catch(() => undefined);
    type(a, "n.md", "X1\nl2\nl3 edited\n");
    await a.restart();
    w.server.resumeFeed();
    await syncAll([a, b]);
    expect(a.fs.readText("n.md")).toBe("l1\nl2\nl3 edited\n");
    await same(a, b);
  });

  it("killed at any point or store commit from the restore to the pull: nothing lost, one outcome", async () => {
    let kills = 0;
    for (const how of ["crashAt", "commitCrashAt"] as const) {
      for (const kind of ["live", "deleted"]) {
        for (let k = 1; ; k++) {
          const { a, b } = await world(`rs-kill-${how}-${kind}-${k}`, { "n.md": "one\n", "x.md": "x" });
          const id = idOf(a, "n.md");
          const v = seqOf(a, "n.md");
          if (kind === "live") {
            await edit(a, "n.md", "two\n", [a, b]);
            type(a, "n.md", "unsynced\n");
          } else await del(a, "n.md", [a, b]);
          a[how] = (how === "crashAt" ? a.points.length : a.commits) + k;
          await a.engine.restoreVersion(id, v).then(() => syncAll([a]), () => undefined).catch(() => undefined);
          const died = a.crashed;
          await a.restart();
          a.engine.requestScan();
          await syncAll([a, b]);
          await same(a, b);
          expect(a.engine.status().status, `${how} ${kind} ${k}`).toBe("synced");
          const all = await texts(a, id);
          expect(all, `${how} ${kind} ${k}`).toContain("one\n");
          if (kind === "live") expect(all, `${how} ${kind} ${k}`).toContain("unsynced\n");
          const disk = a.fs.exists("n.md") ? a.fs.readText("n.md") : null;
          expect(["one\n", kind === "live" ? "unsynced\n" : null]).toContain(disk);
          expect([...a.fs.files().keys()].filter((x) => x.includes("Conflicted copy"))).toEqual([]);
          if (!died) {
            expect(disk).toBe("one\n");
            break;
          }
          kills++;
        }
      }
    }
    expect(kills).toBeGreaterThan(20);
  }, 60_000);

  it("a lost answer is resolved by resending the same commit: one new version", async () => {
    const { w, a, b } = await world("rs-lost", { "n.md": "one\n" });
    const id = idOf(a, "n.md");
    const v = seqOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    w.server.injectFault({ method: "commit", when: "after" });
    const replays = w.server.stats.replays;
    expect(await a.engine.restoreVersion(id, v)).toMatchObject({ status: "restored" });
    expect(w.server.stats.replays).toBe(replays + 1);
    await syncAll([a, b]);
    expect(await texts(a, id)).toEqual(["one\n", "two\n", "one\n"]);

    // Lost twice: the caller learns that the outcome is open, and the feed still delivers it.
    await edit(a, "n.md", "three\n", [a, b]);
    w.server.injectFault({ method: "commit", when: "after", times: 2 });
    await refused(a.engine.restoreVersion(id, v), "OUTCOME_UNKNOWN");
    await syncAll([a, b]);
    expect(a.fs.readText("n.md")).toBe("one\n");
    // Asking again is harmless.
    expect(await a.engine.restoreVersion(id, v)).toMatchObject({ status: "unchanged" });
  });

  it("missing record, missing blob, damaged version, delete record: typed errors, nothing committed", async () => {
    const { w, a, b } = await world("rs-gone", { "p.png": bigBytes("v1"), "n.md": "one\n" });
    const [id, nid] = [idOf(a, "p.png"), idOf(a, "n.md")];
    const [v, nv] = [seqOf(a, "p.png"), seqOf(a, "n.md")];
    await edit(a, "p.png", bigBytes("v2"), [a, b]);
    await edit(a, "n.md", "two\n", [a, b]);
    // A device without the content in its chunk cache.
    const c = new Node(w, { name: "gamma" });
    await c.start();
    await syncAll([a, b, c]);
    const commits = w.server.stats.commits;
    const kept = blobStore(w).get(log(w).get(v)!.blobs[0]!)!;
    blobStore(w).delete(log(w).get(v)!.blobs[0]!);
    await refused(c.engine.restoreVersion(id, v), "VERSION_UNAVAILABLE");
    await refused(c.engine.readVersion(id, v), "VERSION_UNAVAILABLE");
    await refused(c.engine.restoreVersion(id, 999_999), "VERSION_UNAVAILABLE");
    await refused(c.engine.restoreVersion("0".repeat(32), v), "VERSION_UNAVAILABLE");
    const bad = kept.slice();
    bad[bad.length - 1]! ^= 1;
    blobStore(w).set(log(w).get(v)!.blobs[0]!, bad);
    await refused(c.engine.restoreVersion(id, v), "UNREADABLE");
    const rec = log(w).get(nv)!;
    log(w).set(nv, { ...rec, inline: log(w).get(seqOf(a, "n.md"))!.inline! });
    await refused(c.engine.restoreVersion(nid, nv), "UNREADABLE");
    expect(w.server.stats.commits).toBe(commits);

    await del(a, "n.md", [a, b, c]);
    const dead = w.server.inspect().heads.find((h) => h.fileId === nid)!;
    await refused(a.engine.restoreVersion(nid, dead.seq), "NO_CONTENT");
    await refused(a.engine.readVersion(nid, dead.seq), "NO_CONTENT");
  });

  it("a blob the server lost is uploaded again when this device still has it", async () => {
    const big = bigBytes("v1");
    const { w, a, b } = await world("rs-reupload", { "p.png": big });
    const id = idOf(b, "p.png");
    const v = seqOf(b, "p.png");
    await edit(a, "p.png", bigBytes("v2"), [a, b]);
    // beta downloaded v1 once, so its chunk cache holds the sealed blobs.
    for (const x of log(w).get(v)!.blobs) blobStore(w).delete(x);
    expect(await b.engine.restoreVersion(id, v)).toMatchObject({ status: "restored" });
    await syncAll([a, b]);
    expect(a.fs.files().get("p.png")).toEqual(big);
    await same(a, b);
  });
});

describe("refusals", () => {
  it("locked, paused, guard, mode, scope, settings file, offline, not started", async () => {
    const { w, a, b } = await world("rs-refuse", { "n.md": "one\n", "p.png": "pic1", ".obsidian/app.json": "{\"a\":1}" });
    const id = idOf(a, "n.md");
    const v = seqOf(a, "n.md");
    const [pid, pv] = [idOf(a, "p.png"), seqOf(a, "p.png")];
    await edit(a, "n.md", "two\n", [a, b]);
    await edit(a, "p.png", "pic2", [a, b]);
    const commits = w.server.stats.commits;
    const cfg = a.engine.fileIdOf(".obsidian/app.json");
    if (cfg !== null) await refused(a.engine.restoreVersion(cfg, seqOf(a, ".obsidian/app.json")), "CONFIG_FILE");
    expect(cfg).not.toBeNull();

    await a.engine.updateSettings({ mode: "pull-only" });
    await refused(a.engine.restoreVersion(id, v), "READ_ONLY");
    await a.engine.updateSettings({ mode: "bidirectional", selective: { images: false, audio: true, videos: true, pdfs: true, other: true } });
    await syncAll([a, b]);
    await refused(a.engine.restoreVersion(pid, pv), "OUT_OF_SCOPE");

    (a.engine as unknown as { guardPause: string | null }).guardPause = "massDeleteLocal";
    await refused(a.engine.restoreVersion(id, v), "GUARD_OPEN");
    (a.engine as unknown as { guardPause: string | null }).guardPause = null;

    (a.engine as unknown as { tampered: boolean }).tampered = true;
    await refused(a.engine.restoreVersion(id, v), "TAMPERED");
    (a.engine as unknown as { tampered: boolean }).tampered = false;
    (a.engine as unknown as { catchingUp: boolean }).catchingUp = true;
    await refused(a.engine.restoreVersion(id, v), "NOT_READY");
    (a.engine as unknown as { catchingUp: boolean }).catchingUp = false;

    a.engine.pause();
    await refused(a.engine.restoreVersion(id, v), "PAUSED");
    await refused(a.engine.history(id), "NOT_CONNECTED");
    a.engine.resume();
    await a.engine.whenConnected();
    await syncAll([a, b]);
    await a.engine.lock();
    await refused(a.engine.restoreVersion(id, v), "LOCKED");
    await refused(a.engine.history(id), "LOCKED");
    await refused(a.engine.listDeleted(), "LOCKED");
    expect(w.server.stats.commits).toBe(commits);

    const c = new Node(w, { name: "gamma" });
    await c.start();
    await c.engine.stop();
    await refused(c.engine.restoreVersion(id, v), "NOT_CONNECTED");
  });

  it("an integrity hold: repair() comes first", async () => {
    const { w, a, b } = await world("rs-hold", { "n.md": "one\n" });
    const id = idOf(a, "n.md");
    const v = seqOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    await a.engine.index.update(id, (e) => { e.integrityHold = true; });
    const commits = w.server.stats.commits;
    await refused(a.engine.restoreVersion(id, v), "INTEGRITY_HOLD");
    expect(w.server.stats.commits).toBe(commits);
  });
});

describe("history and deleted lists", () => {
  it("pages newest first, marks the head once, names devices and survives an unreadable record", async () => {
    const { w, a, b } = await world("rs-hist", { "n.md": "v1" });
    const id = idOf(a, "n.md");
    for (let i = 2; i <= 5; i++) await edit(i % 2 ? a : b, "n.md", `v${i}`, [a, b]);
    const seqs = [...log(w).values()].filter((r) => r.fileId === id).map((r) => r.seq);
    const bad = log(w).get(seqs[1]!)!;
    log(w).set(bad.seq, { ...bad, meta: bad.meta.slice(0, -4) + (bad.meta.endsWith("AAAA") ? "BBBB" : "AAAA") });
    const p1 = await a.engine.history("n.md", { limit: 2 });
    const p2 = await a.engine.history(id, { limit: 2, before: p1.next! });
    const p3 = await a.engine.history(id, { limit: 2, before: p2.next! });
    const all = [...p1.entries, ...p2.entries, ...p3.entries];
    expect(all.map((e) => e.seq)).toEqual([...seqs].reverse());
    expect(p3.next).toBeNull();
    expect(all.map((e) => e.isHead)).toEqual([true, false, false, false, false]);
    expect(all.map((e) => e.deviceName)).toEqual(["alpha", "beta", "alpha", "beta", "alpha"]);
    expect(all[3]).toMatchObject({ unreadable: true, restorable: false, path: null, size: null });
    expect(all[2]).toMatchObject({ unreadable: false, restorable: true, path: "n.md", size: 2 });
    await refused(a.engine.restoreVersion(id, bad.seq), "UNREADABLE");
    await refused(a.engine.readVersion(id, seqs[0]!, { maxBytes: 1 }), "TOO_LARGE");
    expect(utf8(await a.engine.readVersion(id, seqs[0]!, { maxBytes: 2 }))).toBe("v1");
    expect(await a.engine.history("never.md")).toEqual({ fileId: null, entries: [], next: null });
  });

  it("a remote that answers with another file's or another version's record is not believed", async () => {
    const { w, a, b } = await world("rs-swap", { "n.md": "one\n", "m.md": "other\n" });
    const id = idOf(a, "n.md");
    const v = seqOf(a, "n.md");
    const other = seqOf(a, "m.md");
    await edit(a, "n.md", "two\n", [a, b]);
    const real = w.server.getVersion.bind(w.server);
    w.server.getVersion = (f, s) => (s === v ? real(idOf(a, "m.md"), other) : real(f, s));
    await refused(a.engine.restoreVersion(id, v), "UNREADABLE");
    await refused(a.engine.readVersion(id, v), "UNREADABLE");
    w.server.getVersion = (f) => real(f, seqOf(a, "n.md"));
    await refused(a.engine.readVersion(id, v), "UNREADABLE");
  });

  it("deleted list: newest first, paged, without settings files, out-of-scope files and paths live again", async () => {
    const files: Record<string, string> = { "keep.md": "k", "private/s.md": "s", "again.md": "1", ".obsidian/app.json": "{\"a\":1}" };
    for (let i = 0; i < 5; i++) files[`d${i}.md`] = String(i);
    const { w, a, b } = await world("rs-list", files);
    for (const p of ["private/s.md", "d0.md", ".obsidian/app.json", "d1.md", "again.md", "d2.md", "d3.md", "d4.md"]) await del(b, p, [a, b]);
    await edit(b, "again.md", "2", [a, b]);
    await a.engine.updateSettings({ excludedFolders: ["private"] });
    await syncAll([a, b]);
    const p1 = await a.engine.listDeleted({ limit: 3 });
    expect(p1.entries.map((e) => e.path)).toEqual(["d4.md", "d3.md", "d2.md"]);
    const p2 = await a.engine.listDeleted({ limit: 3, before: p1.next! });
    expect(p2.entries.map((e) => e.path)).toEqual(["d1.md", "d0.md"]);
    expect(p2.next).toBeNull();
    expect((await b.engine.listDeleted()).entries.map((e) => e.path)).toEqual(["d4.md", "d3.md", "d2.md", "d1.md", "d0.md", "private/s.md"]);

    // Offline (or the request fails): the same list from the mirror.
    w.server.injectFault({ method: "listDeleted" });
    const f = await a.engine.listDeleted({ limit: 3 });
    expect(f).toMatchObject({ source: "local", next: p1.next });
    expect(f.entries.map((e) => [e.path, e.lastSeq])).toEqual(p1.entries.map((e) => [e.path, e.lastSeq]));
    a.engine.pause();
    expect((await a.engine.listDeleted()).entries.map((e) => e.path)).toEqual(["d4.md", "d3.md", "d2.md", "d1.md", "d0.md"]);
  });

  it("retention comes from the vault-info", async () => {
    const { w, a } = await world("rs-ret", { "n.md": "x" });
    expect(a.engine.retention()).toEqual(w.server.inspect().info!.retention);
  });
});

describe("with the loop running on timers", () => {
  it("a debounced edit is flushed, a held delete is waited for, and the refusal is bounded", async () => {
    const w = await makeWorld("rs-auto");
    const a = new Node(w, { name: "alpha", opts: { manual: false } });
    a.fs.seed({ "n.md": "one\n", "d.md": "bye\n", "x.md": "x" });
    await a.start();
    const run = async <T>(p: Promise<T>): Promise<T> => {
      let done = false;
      void p.then(() => { done = true; }, () => { done = true; });
      for (let i = 0; i < 400 && !done; i++) await a.scheduler.advance(100);
      return p;
    };
    const quiet = async (): Promise<void> => { for (let i = 0; i < 60; i++) await a.scheduler.advance(100); };
    await quiet();
    const [id, v] = [idOf(a, "n.md"), seqOf(a, "n.md")];
    const [did, dv] = [idOf(a, "d.md"), seqOf(a, "d.md")];
    type(a, "n.md", "typed just now\n");              // an fs event, still debounced
    await a.scheduler.advance(0);
    expect(a.engine.events.isPending("n.md")).toBe(true);
    await run(a.engine.restoreVersion(id, v));
    await quiet();
    expect(a.fs.readText("n.md")).toBe("one\n");
    expect(await run(texts(a, id))).toEqual(["one\n", "typed just now\n", "one\n"]);

    a.fs.external.remove("d.md");
    await a.scheduler.advance(0);
    expect(a.engine.events.isPending("d.md")).toBe(true);
    await run(a.engine.restoreVersion(did, dv));
    await quiet();
    expect(a.fs.readText("d.md")).toBe("bye\n");

    // Commits are throttled: one is retried after the server's delay.
    type(a, "n.md", "later\n");
    await quiet();
    w.server.injectFault({ method: "commit", error: remoteError("RATE_LIMITED", "too many commits", { retryAfterMs: 300 }) });
    expect(await run(a.engine.restoreVersion(id, v))).toMatchObject({ status: "restored" });
    await quiet();

    w.server.quotaBytes = 1;
    type(a, "n.md", "cannot be sent\n");
    const t0 = w.clock.monotonic();
    await refused(run(a.engine.restoreVersion(id, v)), "UNSYNCED_CHANGES");
    expect(w.clock.monotonic() - t0).toBeLessThan(20_000);
    expect(a.fs.readText("n.md")).toBe("cannot be sent\n");
    await a.engine.stop();
  });

  it("two restores of one file at once run one after the other", async () => {
    const { a, b } = await world("rs-two", { "n.md": "one\n" });
    const id = idOf(a, "n.md");
    const v1 = seqOf(a, "n.md");
    await edit(a, "n.md", "two\n", [a, b]);
    const v2 = seqOf(a, "n.md");
    await edit(a, "n.md", "three\n", [a, b]);
    const [x, y] = await Promise.allSettled([a.engine.restoreVersion(id, v1), a.engine.restoreVersion(id, v2)]);
    expect(x.status).toBe("fulfilled");
    expect(y.status === "fulfilled" || isRecoveryError(y.reason, "CONFLICT")).toBe(true);
    await syncAll([a, b]);
    expect(a.fs.readText("n.md")).toBe(y.status === "fulfilled" ? "two\n" : "one\n");
    await same(a, b);
  });
});
