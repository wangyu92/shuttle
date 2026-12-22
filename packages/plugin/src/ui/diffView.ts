// "Show changes" as rows: the engine's line diff with long unchanged stretches folded, and a cap so a
// rewritten large note does not put tens of thousands of elements on the page. Pure.

import { diffLines, type DiffLine } from "@shuttle/engine";

export const DIFF_CONTEXT = 3;
export const DIFF_ROWS_MAX = 2000;

export type DiffRow = { op: DiffLine["op"]; text: string } | { op: "gap"; n: number };

export interface DiffView {
  rows: DiffRow[]; added: number; removed: number;
  /** Rows left out by the cap. */
  hidden: number;
  /** The texts differ, but in line breaks only. */
  breaksOnly: boolean;
}

/** From `version` (removed lines) to `current` (added lines). CRLF and LF count as the same break. */
export function diffView(version: string, current: string): DiffView {
  const d = diffLines(version.replace(/\r\n/g, "\n"), current.replace(/\r\n/g, "\n"));
  const near = new Array<boolean>(d.lines.length).fill(false);
  d.lines.forEach((l, i) => {
    if (l.op === "same") return;
    for (let k = Math.max(0, i - DIFF_CONTEXT); k <= Math.min(near.length - 1, i + DIFF_CONTEXT); k++) near[k] = true;
  });
  const rows: DiffRow[] = [];
  if (d.added + d.removed > 0) {
    for (let i = 0; i < d.lines.length;) {
      let j = i;
      while (j < d.lines.length && !near[j]) j++;
      if (j > i) rows.push({ op: "gap", n: j - i });
      for (i = j; i < d.lines.length && near[i]; i++) rows.push({ op: d.lines[i]!.op, text: d.lines[i]!.text });
    }
  }
  const hidden = Math.max(0, rows.length - DIFF_ROWS_MAX);
  return { rows: rows.slice(0, DIFF_ROWS_MAX), added: d.added, removed: d.removed, hidden, breaksOnly: d.added + d.removed === 0 && version !== current };
}
