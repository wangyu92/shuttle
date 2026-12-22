// Line diff of two texts for display (version history), as data. Built on diff-match-patch, which the
// merge code bundles anyway, but with its own instance: this one has a time limit (a huge rewrite
// degrades to a coarser diff instead of freezing the UI), while the merge must stay deterministic (I9)
// and has none. Never use it for merging.

import DiffMatchPatch from "diff-match-patch";

export type LineOp = 'same' | 'del' | 'add';

/** `text` has no line break. Line numbers are 1-based; null on the side the line is not on. */
export interface DiffLine { op: LineOp; text: string; oldNo: number | null; newNo: number | null }

export interface LineDiff { lines: DiffLine[]; added: number; removed: number }

export const LINE_DIFF_TIMEOUT_S = 1;
/** Each distinct line becomes one UTF-16 unit. */
const MAX_DISTINCT_LINES = 65_535;

let shared: DiffMatchPatch | null = null;

/** Lines of a text; "" has none, and a final line break does not add an empty line. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const out = text.split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out;
}

/**
 * What changed from `oldText` to `newText`. Within one change the removed lines come first. A
 * difference only in the final line break shows no changed line.
 */
export function diffLines(oldText: string, newText: string, o: { timeoutSec?: number } = {}): LineDiff {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const out: LineDiff = { lines: [], added: 0, removed: 0 };
  let i = 0;
  let j = 0;
  const same = (n: number): void => {
    for (let k = 0; k < n; k++) { out.lines.push({ op: "same", text: b[j] as string, oldNo: i + 1, newNo: j + 1 }); i++; j++; }
  };
  const del = (n: number): void => {
    for (let k = 0; k < n; k++) { out.lines.push({ op: "del", text: a[i] as string, oldNo: i + 1, newNo: null }); i++; }
    out.removed += n;
  };
  const add = (n: number): void => {
    for (let k = 0; k < n; k++) { out.lines.push({ op: "add", text: b[j] as string, oldNo: null, newNo: j + 1 }); j++; }
    out.added += n;
  };

  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  same(head);

  const ids = new Map<string, number>();
  const encode = (lines: readonly string[]): string => {
    const cs: string[] = [];
    for (let k = head; k < lines.length - tail; k++) {
      const line = lines[k] as string;
      let id = ids.get(line);
      if (id === undefined) ids.set(line, (id = ids.size + 1));
      cs.push(String.fromCharCode(id));
    }
    return cs.join("");
  };
  const ca = encode(a);
  const cb = encode(b);
  if (ids.size > MAX_DISTINCT_LINES) {
    del(ca.length);
    add(cb.length);
  } else {
    shared ??= new DiffMatchPatch();
    shared.Diff_Timeout = o.timeoutSec ?? LINE_DIFF_TIMEOUT_S;
    for (const d of shared.diff_main(ca, cb, false)) {
      if (d[0] === 0) same(d[1].length);
      else if (d[0] === -1) del(d[1].length);
      else add(d[1].length);
    }
  }
  same(tail);
  return out;
}
