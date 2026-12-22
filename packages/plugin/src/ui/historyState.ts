// State of the version history view (design §5.2.2 item 2): list with paging, preview of the chosen
// version, comparison with the current one, restore. No DOM and no Obsidian, so it is tested directly;
// HistoryModal only draws it. Every read carries a token: an answer for an earlier choice, or one that
// arrives after close(), is dropped.

import { fileClassOf, isRecoveryError } from "@shuttle/engine";
import type { FileId, HistoryEntry, RestoreResult, Seq } from "@shuttle/protocol";
import { t } from "../i18n";
import { humanSize, localTime } from "./format";
import { diffView, type DiffView } from "./diffView";
import { recoveryErrorText, restoredText, type RecoveryHost } from "./recovery";

/** Larger texts are not shown; they can still be restored. */
export const TEXT_PREVIEW_MAX = 1024 * 1024;
export const IMAGE_PREVIEW_MAX = 20 * 1024 * 1024;

/** Text files besides notes. Anything else shows its size only. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  "txt", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "ini", "xml", "html", "htm", "css", "js", "ts", "py", "sh", "c", "h", "cpp", "java",
  "tex", "bib", "log", "srt", "vtt", "ics", "mdx", "markdown", "org", "rst",
]);

const extOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
};

export function previewKind(path: string): "text" | "image" | "none" {
  const c = fileClassOf(path);
  if (c === "notes" || TEXT_EXTENSIONS.has(extOf(path))) return "text";
  return c === "images" ? "image" : "none";
}

export function imageMime(path: string): string {
  const ext = extOf(path);
  return `image/${({ svg: "svg+xml", jpg: "jpeg", ico: "x-icon", tif: "tiff" } as Record<string, string>)[ext] ?? ext}`;
}

export type Preview =
  | { kind: "none" } | { kind: "loading" }
  | { kind: "text"; text: string }
  | { kind: "image"; url: string }
  | { kind: "info"; text: string }
  | { kind: "error"; text: string };

export type Changes = { kind: "loading" } | { kind: "ready"; view: DiffView } | { kind: "error"; text: string };

export interface ObjectUrls { create(bytes: Uint8Array, mime: string): string; revoke(url: string): void }

export const browserUrls: ObjectUrls = {
  create: (bytes, mime) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime })),
  revoke: (url) => URL.revokeObjectURL(url),
};

export type HistoryPart = "list" | "view";

export class HistoryState {
  entries: HistoryEntry[] = [];
  /** More pages exist. */
  next: Seq | null = null;
  loading = false;
  /** The list (or its next page) could not be loaded. */
  listError: string | null = null;
  selected: HistoryEntry | null = null;
  preview: Preview = { kind: "none" };
  /** The "Show changes" switch; it stays on from version to version. */
  comparing = false;
  changes: Changes | null = null;
  restoring = false;
  /** Outcome of the last restore that did not work. */
  message: string | null = null;

  private fileId: FileId | null = null;
  private closed = false;
  private listTok = 0;
  private viewTok = 0;
  private current: { seq: Seq; text: string } | null = null;

  constructor(
    private readonly host: RecoveryHost,
    /** A vault path, or the fileId of a deleted file. */
    private readonly ref: string,
    /** Path to show until the list names one. */
    private readonly label: string,
    private readonly changed: (part: HistoryPart) => void,
    private readonly onRestored: (r: RestoreResult) => void = () => undefined,
    private readonly urls: ObjectUrls = browserUrls,
  ) {}

  /** The file's name now (its last one when it is deleted). */
  get path(): string {
    return this.head?.path ?? this.label;
  }
  get head(): HistoryEntry | null {
    return this.entries.find((e) => e.isHead) ?? null;
  }
  get deleted(): boolean {
    return this.head?.kind === "del";
  }
  get canRestore(): boolean {
    return !this.restoring && this.selected?.restorable === true;
  }
  /** The chosen version is a text and there is another, live version to compare it with. */
  get canCompare(): boolean {
    const h = this.head;
    return this.preview.kind === "text" && h !== null && !h.unreadable && h.kind === "put" && this.selected?.seq !== h.seq;
  }

  async load(): Promise<void> {
    if (this.closed) return;
    this.entries = [];
    this.next = null;
    this.clearView();
    this.changed("view");
    await this.page(undefined);
  }

  async more(): Promise<void> {
    if (this.closed || this.loading || this.next === null) return;
    await this.page(this.next);
  }

  private async page(before: Seq | undefined): Promise<void> {
    const tok = ++this.listTok;
    this.loading = true;
    this.listError = null;
    this.changed("list");
    try {
      const p = await this.host.history(this.fileId ?? this.ref, before === undefined ? {} : { before });
      if (tok !== this.listTok) return;
      this.fileId = p.fileId ?? this.fileId;
      const known = new Set(this.entries.map((e) => e.seq));
      this.entries.push(...p.entries.filter((e) => !known.has(e.seq)));
      this.next = p.next;
    } catch (e) {
      if (tok !== this.listTok) return;
      this.listError = recoveryErrorText(e, this.host.paused());
    }
    this.loading = false;
    this.changed("list");
  }

  async select(e: HistoryEntry): Promise<void> {
    if (this.closed || this.selected?.seq === e.seq) return;
    this.clearView();
    this.selected = e;
    this.message = null;
    const tok = this.viewTok;
    const show = (p: Preview): void => { this.preview = p; this.changed("view"); };
    if (e.unreadable) return show({ kind: "info", text: t("err.rec.unreadable") });
    if (e.kind === "del") return show({ kind: "info", text: t("hist.deletedHere") });
    const path = e.path ?? this.path;
    const size = e.size ?? 0;
    const kind = previewKind(path);
    if (kind === "none") return show({ kind: "info", text: t("hist.noPreview", { size: humanSize(size) }) });
    const max = kind === "text" ? TEXT_PREVIEW_MAX : IMAGE_PREVIEW_MAX;
    const tooLarge: Preview = { kind: "info", text: t("hist.tooLarge", { size: humanSize(size) }) };
    if (size > max) return show(tooLarge);
    show({ kind: "loading" });
    try {
      const bytes = await this.host.readVersion(e.fileId, e.seq, { maxBytes: max });
      if (tok !== this.viewTok) return;
      if (kind === "image") return show({ kind: "image", url: this.urls.create(bytes, imageMime(path)) });
      const text = decodeText(bytes);
      show(text === null ? { kind: "info", text: t("hist.noPreview", { size: humanSize(size) }) } : { kind: "text", text });
    } catch (err) {
      if (tok !== this.viewTok) return;
      return show(isRecoveryError(err, "TOO_LARGE") ? tooLarge : { kind: "error", text: recoveryErrorText(err, this.host.paused()) });
    }
    if (this.comparing) await this.compare();
  }

  async setComparing(on: boolean): Promise<void> {
    if (this.closed) return;
    this.comparing = on;
    this.changes = null;
    if (on && this.canCompare) await this.compare();
    else this.changed("view");
  }

  private async compare(): Promise<void> {
    const h = this.head;
    if (!this.canCompare || !h || this.preview.kind !== "text") return;
    const tok = this.viewTok;
    const text = this.preview.text;
    const live = (): boolean => tok === this.viewTok && this.comparing;
    this.changes = { kind: "loading" };
    this.changed("view");
    let next: Changes;
    try {
      if (this.current?.seq !== h.seq) {
        const cur = decodeText(await this.host.readVersion(h.fileId, h.seq, { maxBytes: TEXT_PREVIEW_MAX }));
        if (!live()) return;
        this.current = cur === null ? null : { seq: h.seq, text: cur };
      }
      next = this.current ? { kind: "ready", view: diffView(text, this.current.text) } : { kind: "error", text: t("hist.cannotCompare") };
    } catch (e) {
      if (!live()) return;
      next = { kind: "error", text: isRecoveryError(e, "TOO_LARGE") ? t("hist.cannotCompare") : recoveryErrorText(e, this.host.paused()) };
    }
    this.changes = next;
    this.changed("view");
  }

  /** The text to copy, or null when the chosen version shows none. */
  copyable(): string | null {
    return this.preview.kind === "text" ? this.preview.text : null;
  }

  /** Once sent it cannot be taken back: after close() the outcome is still reported, as a notice. */
  async restore(e: HistoryEntry): Promise<void> {
    if (this.closed || this.restoring || !e.restorable) return;
    this.restoring = true;
    this.message = null;
    this.changed("view");
    let failed: unknown = null;
    let r: RestoreResult | null = null;
    const over = this.deleted ? { deletedSeq: this.head!.seq } : {};
    try {
      // Under the name the view was opened with, too: a local rename may not be synced yet.
      await this.host.saveOpen([...new Set([this.label, this.path])]);
      r = await this.host.restoreVersion(e.fileId, e.seq, over);
    } catch (err) {
      failed = err;
    }
    this.restoring = false;
    if (r) {
      this.host.notify(restoredText(r, localTime(e.ts)), 6000);
      this.onRestored(r);
      if (this.closed) return;
      if (r.status === "restored") await this.load();
      else this.changed("view");
      return;
    }
    const text = recoveryErrorText(failed, this.host.paused());
    if (this.closed) {
      this.host.notify(text, 10_000);
      return;
    }
    this.message = text;
    // The list is out of date, or may be: the message stays above the new one.
    if (isRecoveryError(failed, "CONFLICT") || isRecoveryError(failed, "OUTCOME_UNKNOWN")) await this.load();
    else this.changed("view");
  }

  private clearView(): void {
    this.viewTok++;
    if (this.preview.kind === "image") this.urls.revoke(this.preview.url);
    this.preview = { kind: "none" };
    this.changes = null;
    this.selected = null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listTok++;
    this.clearView();
    this.entries = [];
    this.current = null;
  }
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}
