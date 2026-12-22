/// <reference types="node" />
// End to end: two engines (createEngine over MemLocalFs + MemStateStore) syncing through the real
// @shuttle/server via ServerAdapter, over fetch and the `ws` package on 127.0.0.1 (design §7.5, §2.13).
// Covers create, concurrent edits that merge (dmp3), rename, delete, a multi-chunk binary file and a
// conflict copy. Server data lives under ~/tmp/claude/shuttle-p1/server-test (never the system temp
// dir). Fixtures only: user "alice", no real hosts.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { type E2ENode, converge, expectSame, pair, startE2E, stopE2E, stopNodes } from "./e2eHarness";
import { TEST_PARAMS, bigBytes } from "./harness";

const TIMEOUT = 120_000;

const copies = (n: E2ENode): string[] => [...n.fs.files().keys()].filter((p) => p.includes("Conflicted copy"));

beforeAll(() => startE2E("e2e"), TIMEOUT);
afterEach(stopNodes);
afterAll(stopE2E, TIMEOUT);

describe("two engines through the real server", () => {
  it("create, binary, rename and delete reach the other device", async () => {
    const { a, b } = await pair("e2e-basic");
    const bin = bigBytes("pic");
    expect(bin.length).toBeGreaterThan(TEST_PARAMS.chunker.max);
    a.edit("notes/one.md", "hello\n");
    a.edit("att/pic.bin", bin);
    a.edit("empty.md", "");
    await converge([a, b]);
    await expectSame(a, b);
    expect(b.fs.readText("notes/one.md")).toBe("hello\n");
    expect(b.fs.files().get("att/pic.bin")).toEqual(bin);
    expect(b.fs.exists("empty.md")).toBe(true);

    // Edit on B flows back to A.
    b.edit("notes/one.md", "hello\nfrom beta\n");
    await converge([a, b]);
    expect(a.fs.readText("notes/one.md")).toBe("hello\nfrom beta\n");

    // Rename (an fs rename event on A).
    a.v.clock.tick(1000);
    a.fs.external.rename("att/pic.bin", "moved/pic.bin");
    a.engine.requestScan();
    await converge([a, b]);
    await expectSame(a, b);
    expect(b.fs.exists("att/pic.bin")).toBe(false);
    expect(b.fs.files().get("moved/pic.bin")).toEqual(bin);

    // Delete: B moves its copy to the trash.
    a.fs.external.remove("notes/one.md");
    a.engine.requestScan();
    await converge([a, b]);
    await expectSame(a, b);
    expect(b.fs.exists("notes/one.md")).toBe(false);
    expect(b.fs.trash.some((t) => t.path === "notes/one.md")).toBe(true);
    expect(a.engine.status().status).toBe("synced");
    expect(b.engine.status().status).toBe("synced");
  }, TIMEOUT);

  it("concurrent edits of different lines merge on both devices (dmp3)", async () => {
    const { a, b } = await pair("e2e-merge");
    a.edit("n.md", "l1\nl2\nl3\nl4\nl5\n");
    await converge([a, b]);
    expect(b.fs.readText("n.md")).toBe("l1\nl2\nl3\nl4\nl5\n");
    a.edit("n.md", "L1\nl2\nl3\nl4\nl5\n");
    b.edit("n.md", "l1\nl2\nl3\nl4\nL5\n");
    // Both commit against the same base before either sees the other: B's push gets CONFLICT.
    await a.step();
    await b.step();
    await converge([a, b]);
    expect(a.fs.readText("n.md")).toBe("L1\nl2\nl3\nl4\nL5\n");
    expect(b.fs.readText("n.md")).toBe("L1\nl2\nl3\nl4\nL5\n");
    expect(copies(a)).toEqual([]);
    expect(copies(b)).toEqual([]);
  }, TIMEOUT);

  it("overlapping edits keep both versions as a conflict copy (I10)", async () => {
    const { a, b } = await pair("e2e-conflict");
    a.edit("n.md", "same line\n");
    await converge([a, b]);
    a.edit("n.md", "alpha line\n");
    b.edit("n.md", "beta line\n");
    await a.step();
    await b.step();
    await converge([a, b]);
    await expectSame(a, b);
    const cs = copies(b);
    expect(cs.length).toBe(1);
    expect(cs[0]).toContain("Conflicted copy");
    const texts = [b.fs.readText("n.md"), b.fs.readText(cs[0]!)].sort();
    expect(texts).toEqual(["alpha line\n", "beta line\n"]);
    expect(a.fs.readText(cs[0]!)).toBe(b.fs.readText(cs[0]!));
  }, TIMEOUT);
});

