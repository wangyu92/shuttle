// The history, deleted files and change password dialogs against the obsidian stub: what they draw, that
// nothing is drawn after close, that passwords do not stay behind, and that every string exists.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RecoveryError } from "@shuttle/engine";
import type { HistoryEntry, RestoreResult } from "@shuttle/protocol";
import { EN } from "../src/i18n/en";
import { has, t } from "../src/i18n";
import { ChangePasswordError, type ChangePasswordErrorCode, type ChangePasswordInput } from "../src/session/changePassword";
import { ChangePasswordModal } from "../src/ui/ChangePasswordModal";
import { DeletedFilesModal } from "../src/ui/DeletedFilesModal";
import { HistoryModal } from "../src/ui/HistoryModal";
import { CHANGE_PASSWORD_TEXT, changePasswordErrorText, emptyPasswordForm, passwordFormError, passwordInput } from "../src/ui/passwordForm";
import type { RecoveryHost } from "../src/ui/recovery";
import { ShuttleSettingTab } from "../src/ui/SettingsTab";
import { Modal, Notice, controls, type Component, type FakeEl } from "./obsidian-stub";

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
const el = (m: unknown): FakeEl => (m as { contentEl: FakeEl }).contentEl;
const button = (m: unknown, key: string, p: Record<string, number> = {}): Component => {
  const b = controls(el(m)).find((c) => c.kind === "button" && c.text === t(key, p));
  if (!b) throw new Error(`no button ${key}`);
  return b;
};
const field = (m: unknown, key: string): Component => controls(el(m)).find((c) => c.name === t(key))!;
const v = (seq: number, o: Partial<HistoryEntry> = {}): HistoryEntry =>
  ({ fileId: "f", seq, ts: seq, kind: "put", path: "n.md", size: 5, mtime: 1, deviceId: "d", deviceName: "Phone", isHead: false, restorable: true, unreadable: false, ...o });

function host(o: Partial<RecoveryHost> = {}): RecoveryHost {
  return {
    history: async () => ({ fileId: "f", entries: [v(3, { isHead: true, restorable: false }), v(2, { path: "old name.md" }), v(1, { kind: "archive" })], next: 1 }),
    readVersion: async (_f, seq) => new TextEncoder().encode(seq === 3 ? "a\nnow\n" : "a\n<b>then</b>\n"),
    listDeleted: async () => ({ entries: [{ fileId: "x", seq: 9, path: "dir/x.md", deletedAt: 1, deviceId: "d", deviceName: null, lastSeq: 8 }], next: null, source: "server", unreadable: 0 }),
    restoreVersion: async (fileId) => ({ status: "restored", fileId, path: "n.md", seq: 10, renamed: false }) as RestoreResult,
    retention: () => ({ noteDays: 31, attachmentDays: 15, configDays: 30, tombstoneDays: 91 }),
    paused: () => false, saveOpen: async () => undefined, notify: () => undefined, ...o,
  };
}

const g = globalThis as Record<string, unknown>;
const saved = g["window"];
beforeAll(() => { g["window"] = globalThis; });
afterAll(() => { g["window"] = saved; });

describe("HistoryModal", () => {
  it("lists versions with tags and the vault's own retention, shows text and changes, restores after a confirm", async () => {
    const sent: number[] = [];
    const m = new HistoryModal({} as never, host({ restoreVersion: async (fileId, seq) => { sent.push(seq); return { status: "restored", fileId, path: "n.md", seq: 10, renamed: false }; } }), "n.md", "n.md");
    m.open();
    await flush();
    const texts = el(m).texts();
    expect(texts).toEqual(expect.arrayContaining([t("hist.retention", { note: 31, att: 15 }), t("hist.tag.current"), t("hist.tag.archive"), t("hist.oldName", { path: "old name.md" }), "Phone, 5 B"]));
    expect(button(m, "btn.loadMore").disabled).toBe(false);
    const rows = el(m).byClass("shuttle-row");
    rows[1]!.fire("keydown", { key: "Enter", preventDefault: () => undefined });
    await flush();
    expect(rows[1]!.getAttr("aria-pressed")).toBe("true");
    expect(el(m).byClass("shuttle-preview")[0]!.text).toBe("a\n<b>then</b>\n");     // as text, not markup
    await field(m, "hist.changes").enter(true);
    await flush();
    expect(el(m).byClass("shuttle-diff-del").map((e) => e.texts())).toEqual([["−", "<b>then</b>"]]);
    expect(el(m).byClass("shuttle-diff-add").map((e) => e.texts())).toEqual([["+", "now"]]);
    button(m, "btn.restore").press();
    expect(sent).toEqual([]);                                          // nothing before the confirm
    const confirm = Modal.opened.at(-1);
    expect(confirm).not.toBe(m);
    await button(confirm, "btn.restore").press();
    await flush();
    expect(sent).toEqual([2]);
    m.close();
    expect(el(m).children).toEqual([]);
  });

  it("offline shows the reason and Try again; an answer after close draws nothing", async () => {
    const m = new HistoryModal({} as never, host({ history: async () => { throw new RecoveryError("NOT_CONNECTED", "x"); } }), "n.md", "n.md");
    m.open();
    await flush();
    expect(el(m).texts()).toContain(t("err.rec.notConnected"));
    expect(button(m, "btn.tryAgain")).toBeDefined();
    const late = new HistoryModal({} as never, host(), "n.md", "n.md");
    late.open();
    late.close();
    await flush();
    expect(el(late).children).toEqual([]);
  });

  it("an unsynced file says that there are no versions", async () => {
    const m = new HistoryModal({} as never, host({ history: async () => ({ fileId: null, entries: [], next: null }) }), "n.md", "n.md");
    m.open();
    await flush();
    expect(el(m).texts()).toContain(t("hist.none"));
    m.close();
  });
});

describe("DeletedFilesModal", () => {
  it("draws rows, opens a file's history by fileId, restores the selection after a confirm", async () => {
    const asked: string[] = [];
    const base = host();
    const m = new DeletedFilesModal({} as never, host({ history: (ref, o) => { asked.push(ref); return base.history(ref, o); } }));
    m.open();
    await flush();
    expect(el(m).texts()).toEqual(expect.arrayContaining([t("del.retention", { days: 91 }), "x.md", "dir"]));
    el(m).byClass("shuttle-row")[0]!.fire("click");
    await flush();
    expect(asked).toEqual(["x"]);
    Modal.opened.at(-1)!.close();
    expect(button(m, "btn.restoreSelected", { n: 0 }).disabled).toBe(true);
    const box = el(m).all().find((e) => e.tag === "input")!;
    box.checked = true;
    box.fire("change");
    button(m, "btn.restoreSelected", { n: 1 }).press();
    await button(Modal.opened.at(-1), "btn.restore").press();
    await flush();
    expect(el(m).texts()).toEqual(expect.arrayContaining([t("del.done", { n: 1 }), t("del.none")]));
    m.close();
    expect(el(m).children).toEqual([]);
  });

  it("offline: the banner is there and nothing can be selected at once", async () => {
    const m = new DeletedFilesModal({} as never, host({ listDeleted: async () => ({ entries: [], next: null, source: "local", unreadable: 0 }) }));
    m.open();
    await flush();
    expect(el(m).texts()).toContain(t("del.offline"));
    expect(button(m, "btn.tryAgain")).toBeDefined();
    m.close();
  });
});

const NEW = "throwaway new password";
const fill = (m: unknown, current: string | null): void => {
  if (current !== null) field(m, "chpw.current").enter(current);
  field(m, "chpw.new").enter(NEW);
  field(m, "chpw.confirm").enter(NEW);
  field(m, "chpw.ack").enter(true);
};

describe("change password form", () => {
  it("asks for what is missing, in order", () => {
    const f = emptyPasswordForm();
    expect(passwordFormError(f)).toBe("err.chpw.currentMissing");
    f.current = "x";
    f.next = "ninechars";
    expect(passwordFormError(f)).toBe("err.pwShort");
    f.next = NEW;
    expect(passwordFormError(f)).toBe("err.pwMismatch");
    f.confirm = NEW;
    expect(passwordFormError(f)).toBe("err.chpw.ack");
    f.ack = true;
    expect(passwordFormError(f)).toBeNull();
    expect(passwordInput(f)).toEqual({ current: "x", next: NEW });
    f.forgot = true;
    expect(passwordInput(f)).toEqual({ current: null, next: NEW });
  });

  it("every error code has a text; an unknown error shows its name only", () => {
    for (const [code, key] of Object.entries(CHANGE_PASSWORD_TEXT)) {
      expect(has(key)).toBe(true);
      expect(changePasswordErrorText(new ChangePasswordError(code as ChangePasswordErrorCode, "FORBIDDEN"))).toBe(t(key, { code: "FORBIDDEN" }));
    }
    expect(changePasswordErrorText(new TypeError(NEW))).not.toContain(NEW);
  });

  it("sends the current password, closes with a notice, and leaves no password in the fields", async () => {
    const sent: ChangePasswordInput[] = [];
    const m = new ChangePasswordModal({} as never, { canReset: () => false, change: async (o) => { sent.push(o); } });
    m.open();
    expect(controls(el(m)).some((c) => c.text === t("chpw.forgot"))).toBe(false);
    button(m, "btn.changePw").press();
    expect(el(m).texts()).toContain(t("err.chpw.currentMissing"));
    fill(m, "old one");
    const inputs = ["chpw.current", "chpw.new", "chpw.confirm"].map((k) => field(m, k).inputEl);
    Notice.shown.length = 0;
    await button(m, "btn.changePw").press();
    await flush();
    expect(sent).toEqual([{ current: "old one", next: NEW }]);
    expect(Notice.shown).toEqual([t("notice.pwChanged")]);
    expect(inputs.map((i) => i.value)).toEqual(["", "", ""]);
    expect(el(m).children).toEqual([]);
    expect(JSON.stringify((m as unknown as { f: unknown }).f)).not.toContain(NEW);
  });

  it("forgotten: no current password is asked or sent", async () => {
    const sent: ChangePasswordInput[] = [];
    const m = new ChangePasswordModal({} as never, { canReset: () => true, change: async (o) => { sent.push(o); } });
    m.open();
    field(m, "chpw.current").enter("half remembered");
    button(m, "chpw.forgot").press();
    expect(el(m).texts()).toContain(t("chpw.forgotBody"));
    expect(field(m, "chpw.current")).toBeUndefined();
    fill(m, null);
    button(m, "btn.changePw").press();
    await flush();
    expect(sent).toEqual([{ current: null, next: NEW }]);
  });

  it("a failure keeps the form for another try; no success is claimed when the outcome is unknown", async () => {
    let tries = 0;
    const m = new ChangePasswordModal({} as never, { canReset: () => true, change: async () => { if (tries++ === 0) throw new ChangePasswordError("UNCONFIRMED"); } });
    m.open();
    fill(m, "old one");
    Notice.shown.length = 0;
    button(m, "btn.changePw").press();
    expect(controls(el(m)).filter((c) => c.kind !== "search").every((c) => c.disabled)).toBe(true);
    await flush();
    expect(el(m).texts()).toContain(t("err.chpw.unconfirmed"));
    expect(Notice.shown).toEqual([]);
    expect(field(m, "chpw.new").inputEl.value).toBe(NEW);
    button(m, "btn.changePw").press();
    await flush();
    expect(tries).toBe(2);
    expect(Notice.shown).toEqual([t("notice.pwChanged")]);
  });

  it("closed while it runs: the outcome is a notice and nothing is drawn", async () => {
    let fail!: (e: unknown) => void;
    const m = new ChangePasswordModal({} as never, { canReset: () => true, change: () => new Promise((_r, rej) => { fail = rej; }) });
    m.open();
    fill(m, "old one");
    button(m, "btn.changePw").press();
    m.close();
    Notice.shown.length = 0;
    fail(new ChangePasswordError("UNCONFIRMED"));
    await flush();
    expect(Notice.shown).toEqual([t("err.chpw.unconfirmed")]);
    expect(el(m).children).toEqual([]);
  });
});

describe("settings rows", () => {
  const tab = (o: { running: boolean; locked: boolean }) => {
    const opened: string[] = [];
    const h = {
      profile: () => ({ id: "p", vaultId: "v", vaultName: "Notes", endpoints: [], endpointMode: "auto" }), running: () => o.running, locked: () => o.locked,
      status: () => null, tooltip: () => "", isOwner: () => false, deviceSettings: () => ({}), onStatus: () => ({ dispose: () => undefined }),
      openDeleted: () => { opened.push("deleted"); }, changePassword: () => { opened.push("password"); },
    };
    const s = new ShuttleSettingTab({} as never, {} as never, h as never);
    s.display();
    const page = (s as unknown as { containerEl: FakeEl }).containerEl;
    return { opened, by: (key: string) => controls(page).find((c) => c.name === t(key)) };
  };
  it("deleted files and change password are there while unlocked, and gone while locked or stopped", () => {
    const on = tab({ running: true, locked: false });
    on.by("set.deleted.name")!.press();
    on.by("set.changePw.name")!.press();
    expect(on.opened).toEqual(["deleted", "password"]);
    for (const o of [{ running: true, locked: true }, { running: false, locked: false }]) {
      const off = tab(o);
      expect([off.by("set.deleted.name"), off.by("set.changePw.name")]).toEqual([undefined, undefined]);
    }
  });
});

describe("strings", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.name === "@eaDir" ? [] : e.isDirectory() ? files(path.join(d, e.name)) : e.name.endsWith(".ts") ? [path.join(d, e.name)] : []);
  const code = files(src).filter((f) => !f.endsWith(`${path.sep}en.ts`)).map((f) => readFileSync(f, "utf8")).join("\n");

  it("every literal key passed to t() exists", () => {
    const keys = [...code.matchAll(/\bt\("([A-Za-z0-9.\-_]+)"/g)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(150);
    expect([...new Set(keys)].filter((k) => !has(k))).toEqual([]);
  });
  it("the strings of these views are all used, and nothing promises them for later", () => {
    const mine = Object.keys(EN).filter((k) => /^(hist|del|rec|chpw|err\.rec|err\.chpw|fmenu)\./.test(k));
    expect(mine.filter((k) => !code.includes(`"${k}"`))).toEqual([]);
    expect(Object.values(EN).filter((s) => /coming later|later version/i.test(s))).toEqual([]);
  });
});
