// D16: community plugin toggles default off per device. A device that caught up while they were off
// must pull the plugin folders once the user turns them on (re-inclusion of deferred remote heads).
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG_CATEGORIES } from "../src/filter/configCategories";
import { Node, makeWorld, syncAll } from "./engineHarness";

const ON = { ...DEFAULT_CONFIG_CATEGORIES, "community-plugin": true, "community-plugin-data": true };

describe("community plugin toggle (D16)", () => {
  it("turning the toggles on pulls plugins that arrived while they were off", async () => {
    const w = await makeWorld("community-toggle");
    const a = new Node(w, { name: "alpha", settings: { configCategories: ON } });
    a.fs.seed({
      "note.md": "n\n",
      ".obsidian/community-plugins.json": "[\"foo\"]",
      ".obsidian/plugins/foo/main.js": "console.log(1)",
      ".obsidian/plugins/foo/manifest.json": "{\"id\":\"foo\"}",
    });
    await a.start();
    await syncAll([a]);
    const b = new Node(w, { name: "beta" });
    await b.start();
    await syncAll([a, b]);
    expect(b.fs.exists("note.md")).toBe(true);
    expect(b.fs.exists(".obsidian/plugins/foo/main.js")).toBe(false);
    await b.engine.updateSettings({ configCategories: ON });
    await syncAll([a, b]);
    expect(b.fs.readText(".obsidian/plugins/foo/main.js")).toBe("console.log(1)");
    expect(b.fs.readText(".obsidian/community-plugins.json")).toBe("[\"foo\"]");
  });

  it("toggles saved while the engine was stopped take effect on the next start", async () => {
    const w = await makeWorld("community-toggle-restart");
    const a = new Node(w, { name: "alpha", settings: { configCategories: ON } });
    a.fs.seed({ ".obsidian/plugins/foo/main.js": "x" });
    await a.start();
    const b = new Node(w, { name: "beta" });
    await b.start();
    await syncAll([a, b]);
    // The plugin saves settings without a session; the next start gets them as its options.
    (b as unknown as { o: { settings: object } }).o.settings = { configCategories: ON };
    await b.restart();
    await syncAll([a, b], 60);
    expect(b.fs.readText(".obsidian/plugins/foo/main.js")).toBe("x");
  });

  it("turning the toggles on pushes plugins this device already had", async () => {
    const w = await makeWorld("community-toggle-push");
    const a = new Node(w, { name: "alpha", settings: { configCategories: ON } });
    const b = new Node(w, { name: "beta" });
    b.fs.seed({ "n.md": "n\n", ".obsidian/plugins/bar/main.js": "y" });
    await a.start();
    await b.start();
    await syncAll([a, b]);
    expect(a.fs.exists(".obsidian/plugins/bar/main.js")).toBe(false);
    await b.engine.updateSettings({ configCategories: ON });
    await syncAll([a, b]);
    expect(a.fs.readText(".obsidian/plugins/bar/main.js")).toBe("y");
  });
});
