// A pause while the connection is still being made: the connect used to finish afterwards, so that
// after resume the device said "synced" but had no feed and received nothing.

import { describe, expect, it } from "vitest";
import type { RemoteAdapter } from "@shuttle/protocol";
import { Node, makeWorld, syncAll } from "./engineHarness";

async function setup(seed: string) {
  const w = await makeWorld(seed);
  const a = new Node(w, { name: "alpha" });
  const b = new Node(w, { name: "beta" });
  await a.start();
  await b.start();
  await syncAll([a, b]);
  b.engine.pause();
  await b.scheduler.advance(10);
  const inner = b.engine as unknown as { remote: RemoteAdapter; connecting: Promise<void> | null };
  const connect = inner.remote.connect.bind(inner.remote);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  inner.remote.connect = async () => { if (calls++ === 0) await gate; return connect(); };
  b.engine.resume();
  expect(inner.connecting).not.toBeNull();
  b.engine.pause();
  const settle = async (): Promise<void> => { for (let i = 0; i < 20 && inner.connecting; i++) { await inner.connecting; await b.scheduler.advance(1); } };
  const arrives = async (): Promise<void> => {
    w.clock.tick(1000);
    a.fs.external.write("n.md", "from alpha\n", { mtime: w.clock.now() });
    a.engine.requestScan();
    await syncAll([a, b]);
    expect(b.engine.status().status).toBe("synced");
    expect(b.fs.files().has("n.md")).toBe(true);
  };
  return { b, release, settle, arrives };
}

describe("pause while connecting", () => {
  it("resume after the connect finished: changes arrive", async () => {
    const { b, release, settle, arrives } = await setup("pc1");
    release();
    await settle();
    expect(b.engine.status().status).toBe("paused");
    b.engine.resume();
    await settle();
    await arrives();
  });

  it("resume before the connect finished: changes arrive", async () => {
    const { b, release, settle, arrives } = await setup("pc2");
    b.engine.resume();
    release();
    await settle();
    await arrives();
  });
});
