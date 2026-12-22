import { describe, expect, it } from "vitest";
import { Prng } from "@shuttle/testkit";
import { diffLines, merge3, splitLines, type LineDiff } from "../src/index";

const show = (d: LineDiff): string[] => d.lines.map((l) => ({ same: " ", del: "-", add: "+" })[l.op] + l.text);
const side = (d: LineDiff, not: "add" | "del"): string[] => d.lines.filter((l) => l.op !== not).map((l) => l.text);

describe("diffLines", () => {
  it("shows removed lines before added ones and numbers both sides", () => {
    const d = diffLines("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n");
    expect(show(d)).toEqual([" a", "-b", "+B", " c", " d", "+e"]);
    expect(d).toMatchObject({ added: 2, removed: 1 });
    expect(d.lines.map((l) => [l.oldNo, l.newNo])).toEqual([[1, 1], [2, null], [null, 2], [3, 3], [4, 4], [null, 5]]);
  });

  it("empty, equal, final line break, odd line contents", () => {
    expect(diffLines("", "")).toEqual({ lines: [], added: 0, removed: 0 });
    expect(show(diffLines("", "x\n\ny"))).toEqual(["+x", "+", "+y"]);
    expect(show(diffLines("x\n", ""))).toEqual(["-x"]);
    expect(show(diffLines("x", "x\n"))).toEqual([" x"]);
    expect(show(diffLines("hasOwnProperty", "__proto__\nhasOwnProperty"))).toEqual(["+__proto__", " hasOwnProperty"]);
  });

  it("both sides can always be rebuilt from the rows", () => {
    const r = new Prng("linediff");
    for (let i = 0; i < 200; i++) {
      const text = (): string => Array.from({ length: r.int(30) }, () => "line " + r.int(8)).join("\n") + (r.int(2) ? "\n" : "");
      const [a, b] = [text(), text()];
      const d = diffLines(a, b);
      expect(side(d, "add")).toEqual(splitLines(a));
      expect(side(d, "del")).toEqual(splitLines(b));
      expect(d.lines.filter((l) => l.op === "add").length).toBe(d.added);
      expect(d.lines.filter((l) => l.op === "del").length).toBe(d.removed);
    }
  });

  it("stays bounded on a full rewrite and on more distinct lines than one UTF-16 unit can name", () => {
    const text = (tag: string, n: number): string => Array.from({ length: n }, (_, i) => `${tag}${i}`).join("\n");
    const t0 = performance.now();
    const big = diffLines(text("a", 15_000), text("b", 15_000), { timeoutSec: 0.2 });
    expect(big).toMatchObject({ added: 15_000, removed: 15_000 });
    expect(performance.now() - t0).toBeLessThan(5000);
    const many = diffLines(text("a", 40_000), text("b", 40_000));
    expect(many).toMatchObject({ added: 40_000, removed: 40_000 });
  });

  it("does not touch the merge's own diff settings (I9)", () => {
    diffLines("a\nb", "a\nc", { timeoutSec: 0.001 });
    expect(merge3("l1\nl2\nl3\n", "L1\nl2\nl3\n", "l1\nl2\nL3\n")).toEqual({ text: "L1\nl2\nL3\n", clean: true });
  });
});
