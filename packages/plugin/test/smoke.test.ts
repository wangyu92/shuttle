// The plugin entry loads against the obsidian stub, registers its surfaces without I/O, keeps
// data.json to {schema: 1}, and unloads cleanly (design §5.10, §5.11, UX-D6).
import { describe, expect, it } from "vitest";
import ShuttlePlugin, { PACKAGE_NAME } from "../src/index";
import { t } from "../src/i18n";
import { Menu, Notice, type FakeEl } from "./obsidian-stub";

function fakeApp() {
  const ls = new Map<string, unknown>();
  let layoutCb: (() => void) | null = null;
  const events = new Map<string, (...a: unknown[]) => void>();
  let active: { path: string } | null = null;
  return {
    ls, events,
    setActive: (path: string | null) => { active = path === null ? null : { path }; },
    runLayout: () => layoutCb?.(),
    app: {
      workspace: {
        onLayoutReady: (cb: () => void) => { layoutCb = cb; },
        on: (name: string, cb: (...a: unknown[]) => void) => { events.set(name, cb); return { name }; },
        getActiveFile: () => active,
        iterateAllLeaves: () => undefined,
      },
      loadLocalStorage: (k: string) => ls.get(k) ?? null,
      saveLocalStorage: (k: string, v: unknown) => { if (v === null) ls.delete(k); else ls.set(k, v); },
      vault: { configDir: ".obsidian", getName: () => "Notes" },
    },
  };
}

describe("shuttle (plugin)", () => {
  it("loads its entry", () => {
    expect(PACKAGE_NAME).toBe("shuttle");
    expect(typeof ShuttlePlugin).toBe("function");
  });

  it("onload registers the status icon, commands, settings tab and protocol handlers; data.json stays {schema:1}", async () => {
    const f = fakeApp();
    const p = new ShuttlePlugin(f.app as never, { id: "shuttle" } as never) as unknown as ShuttlePlugin & {
      commands: Array<{ id: string }>; statusBar: FakeEl[]; settingTabs: unknown[]; protocolHandlers: Map<string, unknown>; data: unknown;
    };
    p.data = { schema: 1, token: "sxd_should_be_dropped" };
    await p.onload();
    expect(p.data).toEqual({ schema: 1, token: "sxd_should_be_dropped" }); // no file I/O before layout-ready
    expect(p.commands.map((c) => c.id)).toEqual(expect.arrayContaining(["open-log", "pause", "resume", "toggle-pause", "sync-now", "set-up", "unlock", "copy-debug", "add-device", "version-history", "deleted-files"]));
    expect(p.settingTabs).toHaveLength(1);
    expect([...p.protocolHandlers.keys()].sort()).toEqual(["shuttle-enroll", "shuttle-pair"]);
    const icon = p.statusBar[0]!;
    expect(icon.getAttr("data-state")).toBe("notConfigured");
    expect(icon.icon).toBe("cloud-off");
    expect(f.ls.size).toBe(0); // nothing written before layout-ready
    p.onunload();
    expect(p.data).toEqual({ schema: 1, token: "sxd_should_be_dropped" });
  });

  it("version history and deleted files: menu, commands and file menu follow the session and the open file", async () => {
    const f = fakeApp();
    const p = new ShuttlePlugin(f.app as never, { id: "shuttle" } as never) as unknown as ShuttlePlugin & {
      commands: Array<{ id: string; callback?: () => void; checkCallback?: (c: boolean) => boolean }>;
    };
    await p.onload();
    const command = p.commands.find((c) => c.id === "version-history")!;
    const statusMenu = () => { (p as unknown as { showMenu(ev: unknown): void }).showMenu({}); return Menu.last!; };
    const fileMenu = (file: unknown) => { const m = new Menu(); f.events.get("file-menu")!(m, file); return m; };
    const file = { path: "a/n.md", name: "n.md" };
    f.setActive("a/n.md");
    expect(command.checkCallback!(true)).toBe(false);                 // no session yet
    expect(fileMenu(file).items).toEqual([]);
    Notice.shown.length = 0;
    p.commands.find((c) => c.id === "deleted-files")!.callback!();
    expect(Notice.shown).toEqual([t("status.notConfigured")]);

    const st = { status: "synced", locked: false, pendingUp: 0, pendingDown: 0, failed: 0, readOnly: false };
    const asked: string[] = [];
    (p as unknown as { session: unknown }).session = {
      running: true, status: () => st, retention: () => null, stop: async () => undefined,
      history: async (ref: string) => { asked.push(ref); return { fileId: null, entries: [], next: null }; },
      listDeleted: async () => { asked.push("deleted"); return { entries: [], next: null, source: "server", unreadable: 0 }; },
    };
    p.store.activeProfile = () => ({ id: "p", vaultId: "v", vaultName: "Notes", endpoints: [], endpointMode: "auto" }) as never;
    const item = (m: Menu, key: string) => m.entries.find((e) => e.title === t(key))!;
    expect(item(statusMenu(), "menu.versionHistory").disabled).toBe(false);
    item(statusMenu(), "menu.versionHistory").click();
    item(statusMenu(), "menu.deletedFiles").click();
    expect(command.checkCallback!(true)).toBe(true);
    expect(asked).toEqual(["a/n.md", "deleted"]);
    expect(fileMenu({ path: "a", name: "a", children: [] }).items).toEqual([]);
    fileMenu({ path: "b.png", name: "b.png" }).entries[0]!.click();
    expect(asked).toEqual(["a/n.md", "deleted", "b.png"]);
    f.setActive(null);
    expect(command.checkCallback!(true)).toBe(false);
    expect(item(statusMenu(), "menu.versionHistory").disabled).toBe(true);
    st.locked = true;
    f.setActive("a/n.md");
    expect(command.checkCallback!(true)).toBe(false);
    expect(item(statusMenu(), "menu.deletedFiles").disabled).toBe(true);
    p.onunload();
  });

  it("after layout-ready: data.json is reset to {schema:1} and the welcome notice shows once", async () => {
    const g = globalThis as Record<string, unknown>;
    const saved = { document: g["document"], window: g["window"] };
    g["document"] = { visibilityState: "visible" };
    g["window"] = { WebSocket: class {} };
    try {
      const f = fakeApp();
      const p = new ShuttlePlugin(f.app as never, { id: "shuttle" } as never) as unknown as ShuttlePlugin & { data: unknown };
      p.data = { schema: 1, token: "sxd_should_be_dropped" };
      await p.onload();
      Notice.shown.length = 0;
      f.runLayout();
      for (let i = 0; i < 20 && Notice.shown.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      expect(p.data).toEqual({ schema: 1 });
      expect(Notice.shown).toEqual(["SHUTTLE is installed. Open its settings to connect a remote vault."]);
      expect(f.ls.get("shuttle:v1:welcomed")).toBe(true);
      p.onunload();
    } finally {
      g["document"] = saved.document;
      g["window"] = saved.window;
    }
  });
});
