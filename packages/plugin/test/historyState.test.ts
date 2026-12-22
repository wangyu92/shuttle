// Version history view logic: paging, late answers, previews, comparison, restore outcomes, and the
// diff rows and error texts behind it.
import { describe, expect, it } from "vitest";
import { RecoveryError } from "@shuttle/engine";
import type { HistoryEntry, HistoryPage, RecoveryErrorCode, RestoreResult } from "@shuttle/protocol";
import { has, t } from "../src/i18n";
import { SaveOpenError, saveOpenEditors } from "../src/platform/openEditors";
import { DIFF_ROWS_MAX, diffView } from "../src/ui/diffView";
import { localTime, logMessage } from "../src/ui/format";
import { HistoryState, IMAGE_PREVIEW_MAX, TEXT_PREVIEW_MAX, imageMime, previewKind, type HistoryPart } from "../src/ui/historyState";
import { RECOVERY_TEXT, recoveryErrorText, type RecoveryHost } from "../src/ui/recovery";

const F = "file-1";
const T0 = 1_700_000_000_000;
export const entry = (seq: number, o: Partial<HistoryEntry> = {}): HistoryEntry => ({
  fileId: F, seq, ts: T0 + seq * 1000, kind: "put", path: "a/n.md", size: 10, mtime: 1, deviceId: "d", deviceName: "Mac", isHead: false, restorable: true, unreadable: false, ...o,
});
const head = (seq: number, o: Partial<HistoryEntry> = {}) => entry(seq, { isHead: true, restorable: false, ...o });
const page = (entries: HistoryEntry[], next: number | null = null): HistoryPage => ({ fileId: F, entries, next });
const bytes = (s: string) => new TextEncoder().encode(s);
const tick = () => new Promise((r) => setTimeout(r, 0));

interface Deferred<X> { promise: Promise<X>; resolve(v: X): void; reject(e: unknown): void }
function deferred<X>(): Deferred<X> {
  let resolve!: (v: X) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<X>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

function setup(o: Partial<RecoveryHost> = {}, label = "a/n.md", ref = label) {
  const calls: string[] = [];
  const notes: string[] = [];
  const parts: HistoryPart[] = [];
  const urls = { made: [] as string[], live: new Set<string>() };
  const restored: RestoreResult[] = [];
  const host: RecoveryHost = {
    history: async (r, q) => { calls.push(`history ${r} ${q?.before ?? "-"}`); return page([head(3), entry(2), entry(1)]); },
    readVersion: async (_f, seq, q) => { calls.push(`read ${seq} ${q?.maxBytes}`); return bytes(`text ${seq}\n`); },
    listDeleted: async () => ({ entries: [], next: null, source: "server", unreadable: 0 }),
    restoreVersion: async (_f, seq) => { calls.push(`restore ${seq}`); return { status: "restored", fileId: F, path: "a/n.md", seq: 9, renamed: false }; },
    retention: () => null, paused: () => false,
    saveOpen: async (p) => { calls.push(`save ${p.join(",")}`); },
    notify: (s) => { notes.push(s); },
    ...o,
  };
  const s = new HistoryState(host, ref, label, (p) => parts.push(p), (r) => restored.push(r), {
    create: (_b, mime) => { const u = `blob:${urls.made.length}:${mime}`; urls.made.push(u); urls.live.add(u); return u; },
    revoke: (u) => { urls.live.delete(u); },
  });
  return { s, host, calls, notes, parts, urls, restored };
}

describe("HistoryState: list", () => {
  it("loads, pages with `before`, drops duplicates, and asks by fileId after the first page", async () => {
    let n = 0;
    const seen: string[] = [];
    const { s } = setup({ history: async (r, q) => { seen.push(`${r} ${q?.before ?? "-"}`); return n++ === 0 ? page([head(5), entry(4)], 4) : page([entry(4), entry(2)]); } });
    await s.load();
    expect([s.loading, s.next, s.entries.map((e) => e.seq)]).toEqual([false, 4, [5, 4]]);
    await s.more();
    expect(s.entries.map((e) => e.seq)).toEqual([5, 4, 2]);
    await s.more();                                                   // no further page: no request
    expect(seen).toEqual(["a/n.md -", `${F} 4`]);
  });

  it("a failed page keeps the list; paused explains why there is no connection", async () => {
    let n = 0;
    let paused = false;
    const { s } = setup({ paused: () => paused, history: async () => { if (n++ === 0) return page([head(5)], 5); throw new RecoveryError("NOT_CONNECTED", "x"); } });
    await s.load();
    await s.more();
    expect(s.entries).toHaveLength(1);
    expect(s.next).toBe(5);
    expect(s.listError).toBe(t("err.rec.notConnected"));
    paused = true;
    await s.more();
    expect(s.listError).toBe(t("err.rec.paused"));
  });

  it("nothing changes after close", async () => {
    const d = deferred<HistoryPage>();
    const { s, parts } = setup({ history: () => d.promise });
    const p = s.load();
    s.close();
    const n = parts.length;
    d.resolve(page([head(1)]));
    await p;
    expect(s.entries).toEqual([]);
    expect(parts).toHaveLength(n);
  });
});

describe("HistoryState: preview", () => {
  it("shows the text of the last choice only, whatever order the answers come in", async () => {
    const d = new Map([[2, deferred<Uint8Array>()], [1, deferred<Uint8Array>()]]);
    const { s } = setup({ readVersion: (_f, seq) => d.get(seq)!.promise });
    await s.load();
    const a = s.select(s.entries[1]!);
    const b = s.select(s.entries[2]!);
    d.get(1)!.resolve(bytes("one"));
    await b;
    d.get(2)!.resolve(bytes("two"));
    await a;
    expect(s.selected?.seq).toBe(1);
    expect(s.preview).toEqual({ kind: "text", text: "one" });
    expect(s.copyable()).toBe("one");
  });

  it("does not read what it cannot show, and still offers restore", async () => {
    const list = [head(9), entry(8, { size: TEXT_PREVIEW_MAX + 1 }), entry(7, { path: "a/n.pdf" }), entry(6, { kind: "del", path: "a/n.md", size: null, restorable: false }),
      entry(5, { unreadable: true, path: null, size: null, restorable: false }), entry(4, { path: "a/x.png", size: IMAGE_PREVIEW_MAX + 1 })];
    const { s, calls } = setup({ history: async () => page(list) });
    await s.load();
    const kinds: Array<[string, boolean]> = [];
    for (const e of s.entries.slice(1)) { await s.select(e); kinds.push([s.preview.kind, s.canRestore]); }
    expect(kinds).toEqual([["info", true], ["info", true], ["info", false], ["info", false], ["info", true]]);
    expect(calls.filter((c) => c.startsWith("read"))).toEqual([]);
  });

  it("bytes that are not text show no preview; a missing version shows its error", async () => {
    const { s } = setup({ readVersion: async (_f, seq) => { if (seq === 1) throw new RecoveryError("VERSION_UNAVAILABLE", "gone"); return new Uint8Array([0xff, 0xfe, 0x00]); } });
    await s.load();
    await s.select(s.entries[1]!);
    expect(s.preview.kind).toBe("info");
    expect(s.copyable()).toBeNull();
    await s.select(s.entries[2]!);
    expect(s.preview).toEqual({ kind: "error", text: t("err.rec.versionUnavailable") });
  });

  it("image URLs are revoked on the next choice and on close; none is made after close", async () => {
    const late = deferred<Uint8Array>();
    const img = { path: "a/x.svg" };
    const { s, urls } = setup({ history: async () => page([head(4, img), entry(3, img), entry(2, img)]), readVersion: (_f, seq) => seq === 2 ? late.promise : Promise.resolve(bytes("<svg/>")) });
    await s.load();
    await s.select(s.entries[0]!);
    expect(urls.live.size).toBe(1);
    expect(urls.made[0]).toContain("image/svg+xml");
    await s.select(s.entries[1]!);
    expect([...urls.live]).toEqual([urls.made[1]]);
    s.close();
    expect(urls.live.size).toBe(0);
    const other = setup({ history: async () => page([head(4, img), entry(2, img)]), readVersion: () => late.promise });
    await other.s.load();
    const p = other.s.select(other.s.entries[1]!);
    other.s.close();
    late.resolve(bytes("<svg/>"));
    await p;
    expect(other.urls.made).toEqual([]);
  });
});

describe("HistoryState: show changes", () => {
  it("compares with the current version, reads it once, and stays on for the next choice", async () => {
    const { s, calls } = setup();
    await s.load();
    await s.select(s.entries[1]!);
    expect(s.canCompare).toBe(true);
    await s.setComparing(true);
    expect(s.changes).toMatchObject({ kind: "ready", view: { added: 1, removed: 1 } });
    await s.select(s.entries[2]!);
    expect(s.changes).toMatchObject({ kind: "ready" });
    expect(calls.filter((c) => c.startsWith("read 3"))).toHaveLength(1);
    await s.select(s.entries[0]!);
    expect([s.canCompare, s.changes]).toEqual([false, null]);
    await s.setComparing(false);
    await s.select(s.entries[1]!);
    expect(s.changes).toBeNull();
  });

  it("is not offered for a deleted file; a current version that is too large says so", async () => {
    const del = setup({ history: async () => page([head(3, { kind: "del", size: null }), entry(2)]) });
    await del.s.load();
    await del.s.select(del.s.entries[1]!);
    expect([del.s.deleted, del.s.canCompare, del.s.canRestore]).toEqual([true, false, true]);
    const big = setup({ readVersion: async (_f, seq) => { if (seq === 3) throw new RecoveryError("TOO_LARGE", "x"); return bytes("a"); } });
    await big.s.load();
    await big.s.select(big.s.entries[1]!);
    await big.s.setComparing(true);
    expect(big.s.changes).toEqual({ kind: "error", text: t("hist.cannotCompare") });
  });

  it("a comparison that finishes after another choice or after switching off is dropped", async () => {
    const cur = deferred<Uint8Array>();
    const { s } = setup({ readVersion: (_f, seq) => seq === 3 ? cur.promise : Promise.resolve(bytes(`v${seq}`)) });
    await s.load();
    await s.select(s.entries[1]!);
    const p = s.setComparing(true);
    expect(s.changes).toEqual({ kind: "loading" });
    await s.setComparing(false);
    cur.resolve(bytes("now"));
    await p;
    expect(s.changes).toBeNull();
  });
});

describe("HistoryState: restore", () => {
  it("saves the open editor first, reports, and reloads the list", async () => {
    const { s, calls, notes, restored } = setup({}, "a/new.md");      // renamed here, the remote still says a/n.md
    await s.load();
    await s.select(s.entries[2]!);
    await s.restore(s.selected!);
    expect(calls.slice(-3)).toEqual(["save a/new.md,a/n.md", "restore 1", `history ${F} -`]);
    expect(notes).toEqual([t("rec.restoredTo", { path: "a/n.md", time: localTime(T0 + 1000) })]);
    expect(restored).toHaveLength(1);
    expect([s.selected, s.restoring, s.message]).toEqual([null, false, null]);
  });

  it("a file shown as deleted is restored only over that delete; a live one over whatever is current", async () => {
    const over: unknown[] = [];
    const restoreVersion: RecoveryHost["restoreVersion"] = async (_f, _s, o) => { over.push(o?.deletedSeq); throw new RecoveryError("UNSYNCED_CHANGES", "x"); };
    const gone = setup({ restoreVersion, history: async () => page([head(3, { kind: "del", size: null }), entry(2)]) });
    await gone.s.load();
    await gone.s.restore(gone.s.entries[1]!);
    const live = setup({ restoreVersion });
    await live.s.load();
    await live.s.restore(live.s.entries[1]!);
    expect(over).toEqual([3, undefined]);
  });

  it("an editor that cannot be saved stops the restore", async () => {
    const { s, calls } = setup({ saveOpen: async () => { throw new SaveOpenError(new Error("disk full")); } });
    await s.load();
    await s.restore(s.entries[1]!);
    expect(calls.some((c) => c.startsWith("restore"))).toBe(false);
    expect(s.message).toBe(t("err.rec.saveOpen"));
  });

  it("unsynced changes keep the view; a conflict reloads the list and keeps the message", async () => {
    let code: RecoveryErrorCode = "UNSYNCED_CHANGES";
    const { s, calls } = setup({ restoreVersion: async () => { throw new RecoveryError(code, "x"); } });
    await s.load();
    await s.select(s.entries[1]!);
    await s.restore(s.selected!);
    expect([s.message, s.selected?.seq, s.canRestore]).toEqual([t("err.rec.unsyncedChanges"), 2, true]);
    code = "CONFLICT";
    const loads = calls.filter((c) => c.startsWith("history")).length;
    await s.restore(s.selected!);
    expect(s.message).toBe(t("err.rec.conflict"));
    expect(calls.filter((c) => c.startsWith("history"))).toHaveLength(loads + 1);
  });

  it("one at a time; the current version is never sent; the outcome after close is a notice", async () => {
    const d = deferred<RestoreResult>();
    let sent = 0;
    const { s, notes, parts } = setup({ restoreVersion: () => { sent++; return d.promise; } });
    await s.load();
    await s.restore(s.entries[0]!);
    expect(sent).toBe(0);
    const p = s.restore(s.entries[1]!);
    await tick();
    await s.restore(s.entries[2]!);
    expect(sent).toBe(1);
    s.close();
    const n = parts.length;
    d.reject(new RecoveryError("OUTCOME_UNKNOWN", "x"));
    await p;
    expect(notes).toEqual([t("err.rec.outcomeUnknown")]);
    expect(parts).toHaveLength(n);
  });

  it("the same content and a taken name are told apart", async () => {
    const r: RestoreResult = { status: "unchanged", fileId: F, path: "a/n.md", seq: 3, renamed: false };
    const { s, notes } = setup({ restoreVersion: async () => r });
    await s.load();
    await s.restore(s.entries[1]!);
    Object.assign(r, { status: "restored", renamed: true, path: "a/n (restored).md" });
    await s.restore(s.entries[1]!);
    expect(notes).toEqual([t("rec.unchanged"), t("rec.restoredAs", { path: "a/n (restored).md" })]);
  });
});

describe("diff rows", () => {
  it("folds unchanged stretches and keeps three lines around a change", () => {
    const old = Array.from({ length: 20 }, (_, i) => `l${i}`);
    const now = [...old];
    now[10] = "new";
    const d = diffView(old.join("\n"), now.join("\n"));
    expect(d.rows.map((r) => (r.op === "gap" ? `gap ${r.n}` : `${r.op} ${r.text}`))).toEqual(
      ["gap 7", "same l7", "same l8", "same l9", "del l10", "add new", "same l11", "same l12", "same l13", "gap 6"]);
    expect([d.added, d.removed, d.hidden, d.breaksOnly]).toEqual([1, 1, 0, false]);
  });
  it("CRLF against LF is no change, but says that line breaks differ", () => {
    expect(diffView("a\r\nb\r\n", "a\nb\n")).toMatchObject({ rows: [], breaksOnly: true });
    expect(diffView("a\r\nb\r\n", "a\nc\n")).toMatchObject({ added: 1, removed: 1 });
    expect(diffView("a\n", "a\n")).toMatchObject({ rows: [], breaksOnly: false });
  });
  it("caps the rows and counts the rest", () => {
    const d = diffView("", Array.from({ length: DIFF_ROWS_MAX + 5 }, (_, i) => `x${i}`).join("\n"));
    expect([d.rows.length, d.hidden, d.added]).toEqual([DIFF_ROWS_MAX, 5, DIFF_ROWS_MAX + 5]);
  });
});

describe("texts and helpers", () => {
  it("every engine error code has a text", () => {
    for (const [code, key] of Object.entries(RECOVERY_TEXT)) {
      expect(has(key)).toBe(true);
      expect(recoveryErrorText(new RecoveryError(code as RecoveryErrorCode, "x"), false)).toBe(t(key));
    }
  });
  it("the restore log line shows the version's time, not milliseconds", () => {
    const e = { ts: T0, level: "info", cat: "general", path: "n.md" } as const;
    expect(logMessage({ ...e, key: "log.versionRestored", params: { time: T0 } })).toBe(`Restored the version of ${localTime(T0)}`);
    expect(logMessage({ ...e, key: "log.versionRestoredAs", params: { time: T0, from: "old.md" } })).toContain("old.md");
  });
  it("preview kinds and image types", () => {
    expect(["n.md", "b.canvas", "x.CSV", "p.png", "q.JPG", "a.pdf", "noext", "dir.md/file"].map(previewKind)).toEqual(["text", "text", "text", "image", "image", "none", "none", "none"]);
    expect([imageMime("a.svg"), imageMime("a.JPG"), imageMime("a.webp")]).toEqual(["image/svg+xml", "image/jpeg", "image/webp"]);
  });
  it("saves only editors of the wanted files, also when a name is not NFC, and reports a failure", async () => {
    const saved: string[] = [];
    const leaf = (path: string, save?: () => Promise<void>) => ({ view: { file: { path }, save: save ?? (async () => { saved.push(path); }) } });
    const ws = (leaves: Array<{ view?: unknown }>) => ({ iterateAllLeaves: (cb: (l: never) => unknown) => { for (const l of leaves) cb(l as never); } });
    const nfd = "\u1112\u1161\u11ab.md";
    await saveOpenEditors(ws([leaf("a.md"), leaf("b.md"), leaf(nfd), { view: { file: { path: "a.md" } } }, { view: { file: null } }, {}]), ["a.md", nfd.normalize("NFC")]);
    expect(saved).toEqual(["a.md", nfd]);
    await expect(saveOpenEditors(ws([leaf("a.md", async () => { throw new Error("no space"); })]), ["a.md"])).rejects.toBeInstanceOf(SaveOpenError);
  });
});
