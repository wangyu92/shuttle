// The timer-driven loop must not lose a kick that arrives while it finishes (it awaits the journal for
// the backoff wake after its last look at `rerun`). Before the fix the work waited for the next scan.

import { describe, expect, it } from "vitest";
import type { ShuttleEngine } from "../src/index";
import { Node, makeWorld } from "./engineHarness";

interface Inner { scheduleBackoffWake(): Promise<void>; scheduleRetry(ms: number): void; loopRun: Promise<void> | null }

async function idleNode(seed: string) {
  const w = await makeWorld(seed);
  const n = new Node(w, { name: "alpha", opts: { manual: false, periodicScanMs: 0, configScanMs: 0 } });
  await n.start();
  await n.scheduler.advance(5000);
  await n.engine.whenIdle();
  let runs = 0;
  const runOnce = n.engine.runOnce.bind(n.engine);
  n.engine.runOnce = ((o?: { pushOnly?: boolean }) => { runs++; return runOnce(o); }) as ShuttleEngine["runOnce"];
  return { n, inner: n.engine as unknown as Inner, runs: () => runs };
}

describe("loop wake-up", () => {
  it("runs again for a kick that arrives while the loop is finishing", async () => {
    const { n, inner, runs } = await idleNode("wake");
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const reached = new Promise<void>((r) => { entered = r; });
    const orig = inner.scheduleBackoffWake.bind(n.engine);
    inner.scheduleBackoffWake = async () => { inner.scheduleBackoffWake = orig; entered(); await gate; await orig(); };
    n.engine.kick("user");
    await n.scheduler.advance(1);
    await reached;
    const before = runs();
    n.engine.kick("remote");
    release();
    await n.engine.whenIdle();
    await n.scheduler.advance(1000);
    await n.engine.whenIdle();
    expect(runs()).toBe(before + 1);
    await n.engine.stop();
  });

  it("goes quiet after one kick, and keeps the pause after the back-to-back limit", async () => {
    const { n, runs } = await idleNode("cap");
    n.engine.kick("user");
    await n.scheduler.advance(500);
    await n.engine.whenIdle();
    expect(runs()).toBe(1);
    // Every iteration asks for another one: the loop stops at its limit until the 1 s retry.
    const inner = n.engine.runOnce.bind(n.engine);
    n.engine.runOnce = (async (o?: { pushOnly?: boolean }) => { const r = await inner(o); n.engine.kick("again"); return r; }) as ShuttleEngine["runOnce"];
    n.engine.kick("user");
    await n.scheduler.advance(1);
    await n.engine.whenIdle();
    await n.scheduler.advance(500);
    await n.engine.whenIdle();
    expect(runs()).toBe(26);
    await n.engine.stop();
  });

  it("an iteration that throws and leaves work is tried again with backoff, not at once", async () => {
    const { n } = await idleNode("throws");
    let runs = 0;
    n.engine.runOnce = (async () => {
      runs++;
      await Promise.resolve();
      n.engine.kick("again");
      throw Object.assign(new Error("disk full"), { name: "StateStoreError" });
    }) as ShuttleEngine["runOnce"];
    n.engine.kick("user");
    for (let i = 0; i < 50; i++) await n.scheduler.advance(1);
    expect(runs).toBe(1);
    await n.scheduler.advance(10_000);
    expect(runs).toBeGreaterThan(1);
    expect(runs).toBeLessThan(10);
    await n.engine.stop();
  });

  it("the pause after the limit is not stretched by a later retry that is already armed", async () => {
    const { n, inner } = await idleNode("far");
    let runs = 0;
    n.engine.runOnce = (async () => ({ ran: true, reconciled: 0, run: null, drain: null, work: ++runs < 40 ? 1 : 0 })) as ShuttleEngine["runOnce"];
    inner.scheduleRetry(300_000);
    n.engine.kick("user");
    await n.scheduler.advance(500);
    await n.engine.whenIdle();
    expect(runs).toBe(25);
    await n.scheduler.advance(2000);
    await n.engine.whenIdle();
    expect(runs).toBe(40);
    await n.engine.stop();
  });
});
