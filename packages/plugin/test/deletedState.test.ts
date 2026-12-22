// Deleted files view logic: filter, selection, sequential restore, summary, stopping.
import { describe, expect, it } from "vitest";
import { RecoveryError } from "@shuttle/engine";
import type { DeletedEntry, DeletedPage, RecoveryErrorCode, RestoreResult } from "@shuttle/protocol";
import { t } from "../src/i18n";
import { SaveOpenError } from "../src/platform/openEditors";
import { DeletedState } from "../src/ui/deletedState";
import type { RecoveryHost } from "../src/ui/recovery";

const del = (id: string, seq: number, o: Partial<DeletedEntry> = {}): DeletedEntry =>
  ({ fileId: id, seq, path: `dir/${id}.md`, deletedAt: seq, deviceId: "d", deviceName: null, lastSeq: seq - 1, ...o });
const ok = (fileId: string): RestoreResult => ({ status: "restored", fileId, path: `dir/${fileId}.md`, seq: 99, renamed: false });

function setup(pages: Array<Partial<DeletedPage>>, restore: (id: string) => Promise<RestoreResult> = async (id) => ok(id), save: (paths: readonly string[]) => Promise<void> = async () => undefined) {
  const restored: string[] = [];
  const saved: string[] = [];
  const calls: string[] = [];
  const notes: string[] = [];
  const before: Array<number | undefined> = [];
  let n = 0;
  let parts = 0;
  const host: RecoveryHost = {
    history: async () => ({ fileId: null, entries: [], next: null }), readVersion: async () => new Uint8Array(0),
    listDeleted: async (o) => { before.push(o?.before); return { entries: [], next: null, source: "server", unreadable: 0, ...pages[Math.min(n++, pages.length - 1)] }; },
    restoreVersion: (id, seq, o) => { restored.push(`${id}@${seq}`); calls.push(`restore ${id}@${seq} over ${o?.deletedSeq}`); return restore(id); },
    retention: () => null, paused: () => false, saveOpen: async (p) => { saved.push(...p); calls.push(`save ${p.join(",")}`); await save(p); }, notify: (s) => { notes.push(s); },
  };
  const s = new DeletedState(host, () => { parts++; });
  return { s, restored, saved, calls, notes, before, parts: () => parts };
}

describe("DeletedState", () => {
  it("pages, drops duplicates, and filters by folder or name in any normal form", async () => {
    const { s, before } = setup([{ entries: [del("a", 9), del("b", 8)], next: 8, unreadable: 1 }, { entries: [del("b", 8), del("c", 5, { path: "\u1112\u1161\u11ab/Note.md" })], unreadable: 2 }]);
    await s.load();
    await s.more();
    expect(before).toEqual([undefined, 8]);
    expect(s.entries.map((e) => e.fileId)).toEqual(["a", "b", "c"]);
    expect(s.unreadable).toBe(3);
    s.setFilter(" \ud55c/nOTE ");
    expect(s.visible.map((e) => e.fileId)).toEqual(["c"]);
  });

  it("select all takes what the filter shows; hidden selections are counted; an entry without content cannot be selected", async () => {
    const { s } = setup([{ entries: [del("a", 9), del("b", 8), del("c", 7, { lastSeq: null })] }]);
    await s.load();
    s.setFilter("a.md");
    s.selectAll(true);
    expect([...s.selected]).toEqual(["a"]);
    s.setFilter("b.md");
    expect(s.hiddenSelected).toBe(1);
    s.setFilter("");
    s.selectAll(true);
    s.toggle(s.entries[2]!, true);
    expect([...s.selected]).toEqual(["a", "b"]);
    s.selectAll(false);
    expect(s.canRestore).toBe(false);
  });

  it("restores one after the other, removes what came back, and sums up with reasons", async () => {
    let running = 0;
    let most = 0;
    const { s, restored, saved, calls } = setup([{ entries: [del("a", 9), del("b", 8), del("c", 7), del("d", 6)] }], async (id) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      if (id === "b") throw new RecoveryError("VERSION_UNAVAILABLE", "x");
      return id === "c" ? { ...ok(id), renamed: true, path: "dir/c (restored).md" } : ok(id);
    });
    await s.load();
    for (const e of s.entries.slice(0, 3)) s.toggle(e, true);
    await s.restoreSelected();
    expect(most).toBe(1);
    expect(restored).toEqual(["a@8", "b@7", "c@6"]);
    expect(saved).toEqual(["dir/a.md", "dir/b.md", "dir/c.md"]);
    // Each editor is saved before its file is restored, over the tombstone the list showed.
    expect(calls).toEqual(["save dir/a.md", "restore a@8 over 9", "save dir/b.md", "restore b@7 over 8", "save dir/c.md", "restore c@6 over 7"]);
    expect(s.entries.map((e) => e.fileId)).toEqual(["b", "d"]);
    expect([...s.selected]).toEqual(["b"]);
    expect(s.failures.get("b")).toBe(t("err.rec.versionUnavailable"));
    expect(s.summary).toEqual([t("del.done", { n: 2 }), t("del.failed", { k: 1, reason: t("err.rec.versionUnavailable") }), t("rec.restoredAs", { path: "dir/c (restored).md" })]);
    expect(s.progress).toBeNull();
  });

  it("an editor that cannot be saved stops the restore of its file only", async () => {
    const { s, restored } = setup([{ entries: [del("a", 9), del("b", 8)] }], undefined, async (p) => { if (p.includes("dir/a.md")) throw new SaveOpenError(new Error("disk full")); });
    await s.load();
    s.selectAll(true);
    await s.restoreSelected();
    expect(restored).toEqual(["b@7"]);
    expect(s.failures.get("a")).toBe(t("err.rec.saveOpen"));
  });

  it("a file that is back already, or may be: the list is read again and the outcome stays", async () => {
    for (const [code, text] of [["CONFLICT", t("del.conflict")], ["OUTCOME_UNKNOWN", t("err.rec.outcomeUnknown")]] as const) {
      const { s, before } = setup([{ entries: [del("a", 9), del("b", 8)] }, { entries: [del("b", 8)] }], async () => { throw new RecoveryError(code, "x"); });
      await s.load();
      s.toggle(s.entries[0]!, true);
      await s.restoreSelected();
      expect(before).toHaveLength(2);
      expect(s.entries.map((e) => e.fileId)).toEqual(["b"]);
      expect([s.selected.size, s.canRestore]).toEqual([0, false]);
      expect(s.summary).toEqual([t("del.done", { n: 0 }), t("del.failed", { k: 1, reason: text })]);
    }
    expect(t("err.rec.outcomeUnknown")).not.toContain("no harm");
  });

  it("a reason that holds for every file ends the queue", async () => {
    for (const code of ["NOT_CONNECTED", "PAUSED", "GUARD_OPEN", "LOCKED", "READ_ONLY", "NOT_READY"] as RecoveryErrorCode[]) {
      const { s, restored } = setup([{ entries: [del("a", 9), del("b", 8), del("c", 7)] }], async () => { throw new RecoveryError(code, "x"); });
      await s.load();
      s.selectAll(true);
      await s.restoreSelected();
      expect(restored).toHaveLength(1);
      expect(s.summary[0]).toBe(t("del.done", { n: 0 }));
      expect(s.summary[2]).toBe(t("del.notTried", { n: 2 }));
      expect(s.selected.size).toBe(3);
    }
  });

  it("closing stops after the current file and tells the outcome in a notice", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { s, restored, notes, parts } = setup([{ entries: [del("a", 9), del("b", 8)] }], async (id) => { await gate; return ok(id); });
    await s.load();
    s.selectAll(true);
    const p = s.restoreSelected();
    await new Promise((r) => setTimeout(r, 0));
    s.toggle(s.entries[0]!, false);                                   // ignored while restoring
    expect(s.selected.size).toBe(2);
    s.close();
    const n = parts();
    release();
    await p;
    expect(restored).toEqual(["a@8"]);
    expect(notes).toEqual([`${t("del.done", { n: 1 })}\n${t("del.notTried", { n: 1 })}`]);
    expect(parts()).toBe(n);
  });

  it("the offline list cannot be restored from; an answer after close is dropped", async () => {
    const off = setup([{ entries: [del("a", 9)], source: "local" }]);
    await off.s.load();
    off.s.selectAll(true);
    expect([off.s.offline, off.s.canRestore]).toEqual([true, false]);
    await off.s.restoreSelected();
    expect(off.restored).toEqual([]);
    const late = setup([{ entries: [del("a", 9)] }]);
    const p = late.s.load();
    late.s.close();
    await p;
    expect(late.s.entries).toEqual([]);
  });

  it("a file restored from its history leaves the list", async () => {
    const { s } = setup([{ entries: [del("a", 9), del("b", 8)] }]);
    await s.load();
    s.selectAll(true);
    s.drop("a");
    expect([s.entries.map((e) => e.fileId), [...s.selected]]).toEqual([["b"], ["b"]]);
  });

  it("a file restored from its history while the queue runs is not restored a second time", async () => {
    const { s, restored } = setup([{ entries: [del("a", 9), del("b", 8), del("c", 7)] }], async (id) => { if (id === "a") s.drop("b"); return ok(id); });
    await s.load();
    s.selectAll(true);
    await s.restoreSelected();
    expect(restored).toEqual(["a@8", "c@6"]);
    expect(s.summary).toEqual([t("del.done", { n: 2 })]);
  });

  it("reading the list again goes as far as before and keeps the marks of unchanged files", async () => {
    const { s, before } = setup([{ entries: [del("a", 9), del("b", 8)], next: 8 }, { entries: [del("c", 5), del("d", 4)], next: 4 },
      { entries: [del("b", 12), del("a", 9)], next: 9 }, { entries: [del("d", 4)], next: 4 }],
    async (id) => { throw new RecoveryError(id === "c" ? "CONFLICT" : "UNSYNCED_CHANGES", "x"); });
    await s.load();
    await s.more();
    s.selectAll(true);
    await s.restoreSelected();
    expect(before).toEqual([undefined, 8, undefined, 9]);
    expect([...s.selected].sort()).toEqual(["a", "d"]);         // b was deleted anew, c is back
    expect([...s.failures.keys()].sort()).toEqual(["a", "d"]);
    expect(s.summary).toHaveLength(3);
  });
});
