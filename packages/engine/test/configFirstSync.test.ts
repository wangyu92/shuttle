import { describe, expect, it } from "vitest";
// D18: a new device whose own config JSON differs from the remote head gets it merged, never a
// conflict copy. On real devices the first scan ran before the first connect, so each create was
// answered path-taken (row P1), which renamed the local file to a copy (19 copies, 11-17 to 11-20).
import { Node, makeWorld, syncAll } from "./engineHarness";

const names = (n: Node) => [...n.fs.files({ includeConfigDir: true }).keys()].sort();

describe("first sync of a new device with its own config JSON", () => {
  it("merges app.json without a conflict copy", async () => {
    const w = await makeWorld("cfg-first");
    const a = new Node(w, { name: "alpha" });
    a.fs.seed({ "n.md": "n\n", ".obsidian/app.json": "{\n  \"a\": 1\n}", ".obsidian/core-plugins.json": "{\n  \"x\": true\n}" });
    await a.start();
    await syncAll([a]);
    const b = new Node(w, { name: "beta" });
    b.fs.seed({ ".obsidian/app.json": "{\n  \"b\": 2\n}", ".obsidian/core-plugins.json": "{\n  \"x\": false\n}" });
    await b.start();
    await syncAll([a, b], 60);
    for (const n of [a, b]) for (const p of names(n)) expect(p).not.toMatch(/Conflicted copy/);
  });

  it("two devices that create the same config JSON before either synced merge it", async () => {
    const w = await makeWorld("cfg-race");
    const a = new Node(w, { name: "alpha" });
    const b = new Node(w, { name: "beta" });
    a.fs.seed({ ".obsidian/app.json": "{\n  \"a\": 1\n}" });
    b.fs.seed({ ".obsidian/app.json": "{\n  \"b\": 2\n}" });
    await a.start();
    await b.start();
    await syncAll([a, b], 60);
    for (const n of [a, b]) for (const p of names(n)) expect(p).not.toMatch(/Conflicted copy/);
  });

  it("a new device that scans before its first connect merges config JSON (no conflict copy)", async () => {
    const w = await makeWorld("cfg-offline-first");
    const a = new Node(w, { name: "alpha" });
    a.fs.seed({ "n.md": "n\n", ".obsidian/app.json": "{\n  \"a\": 1\n}" });
    await a.start();
    await syncAll([a]);
    const b = new Node(w, { name: "beta" });
    b.fs.seed({ ".obsidian/app.json": "{\n  \"b\": 2\n}" });
    w.server.injectFault({ device: b.deviceId, method: "subscribe", when: "before" });
    await b.start();
    await b.engine.runOnce();
    expect(b.engine.status().pendingUp).toBeGreaterThan(0);
    w.clock.tick(10 * 60 * 1000);
    expect(await b.engine.whenConnected()).toBe(true);
    await syncAll([a, b], 60);
    for (const n of [a, b]) for (const p of names(n)) expect(p).not.toMatch(/Conflicted copy/);
    expect(JSON.parse(b.fs.readText(".obsidian/app.json")!)).toEqual({ a: 1, b: 2 });
    expect(a.fs.readText(".obsidian/app.json")).toBe(b.fs.readText(".obsidian/app.json"));
  });
});

