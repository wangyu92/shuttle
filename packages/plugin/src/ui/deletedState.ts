// State of the deleted files view (design §5.2.2 item 4): list with paging and a filter, selection,
// restore one after the other. No DOM and no Obsidian; DeletedFilesModal only draws it.

import { isRecoveryError } from "@shuttle/engine";
import type { DeletedEntry, FileId, RecoveryErrorCode, Seq } from "@shuttle/protocol";
import { t } from "../i18n";
import { recoveryErrorText, restoredText, type RecoveryHost } from "./recovery";

/** Reasons that hold for every other file as well: the rest of the queue is not tried. */
const STOPS_QUEUE: ReadonlySet<RecoveryErrorCode> = new Set<RecoveryErrorCode>([
  "NOT_CONNECTED", "NOT_READY", "PAUSED", "GUARD_OPEN", "LOCKED", "TAMPERED", "READ_ONLY", "QUOTA", "UNSUPPORTED",
]);
/** New names listed in the summary. */
const RENAMES_SHOWN = 10;

export type DeletedPart = "list" | "actions";

const norm = (s: string): string => s.normalize("NFC").toLowerCase();

export class DeletedState {
  entries: DeletedEntry[] = [];
  next: Seq | null = null;
  loading = false;
  listError: string | null = null;
  /** Answered from this device's own records (not connected): no restore. */
  offline = false;
  /** Deleted files whose name does not decode on this device. */
  unreadable = 0;
  filter = "";
  readonly selected = new Set<FileId>();
  /** Why a file was not restored, by fileId. */
  readonly failures = new Map<FileId, string>();
  progress: { done: number; total: number } | null = null;
  /** Lines of the last restore's outcome. */
  summary: string[] = [];

  private closed = false;
  private stopping = false;
  private tok = 0;

  constructor(private readonly host: RecoveryHost, private readonly changed: (part: DeletedPart) => void) {}

  get visible(): DeletedEntry[] {
    const q = norm(this.filter.trim());
    return q === "" ? this.entries : this.entries.filter((e) => norm(e.path).includes(q));
  }
  /** Selected files that the filter hides: they are restored too, so the view says so. */
  get hiddenSelected(): number {
    const shown = new Set(this.visible.map((e) => e.fileId));
    return [...this.selected].filter((id) => !shown.has(id)).length;
  }
  get restoring(): boolean {
    return this.progress !== null;
  }
  get canRestore(): boolean {
    return !this.restoring && !this.loading && !this.offline && this.selected.size > 0;
  }

  async load(): Promise<void> {
    if (this.closed || this.restoring) return;
    this.selected.clear();
    this.failures.clear();
    this.summary = [];
    this.reset();
    await this.page(undefined);
  }

  private reset(): void {
    this.entries = [];
    this.next = null;
    this.unreadable = 0;
    this.offline = false;
  }

  /** Read the list again as far as it was loaded. Marks stay on files whose delete is still the same one. */
  private async reload(): Promise<void> {
    const old = new Map(this.entries.map((e) => [e.fileId, e.seq]));
    const last = Math.min(...old.values());
    this.reset();
    await this.page(undefined);
    while (!this.closed && this.listError === null && this.next !== null && this.next > last) await this.page(this.next);
    if (this.closed) return;
    const same = new Set(this.entries.filter((e) => old.get(e.fileId) === e.seq).map((e) => e.fileId));
    for (const id of [...this.selected]) if (!same.has(id)) this.selected.delete(id);
    for (const id of [...this.failures.keys()]) if (!same.has(id)) this.failures.delete(id);
    this.changed("list");
    this.changed("actions");
  }

  async more(): Promise<void> {
    if (this.closed || this.loading || this.restoring || this.next === null) return;
    await this.page(this.next);
  }

  private async page(before: Seq | undefined): Promise<void> {
    const tok = ++this.tok;
    this.loading = true;
    this.listError = null;
    this.changed("list");
    this.changed("actions");
    try {
      const p = await this.host.listDeleted(before === undefined ? {} : { before });
      if (tok !== this.tok) return;
      const known = new Set(this.entries.map((e) => e.fileId));
      this.entries.push(...p.entries.filter((e) => !known.has(e.fileId)));
      this.next = p.next;
      this.unreadable += p.unreadable;
      this.offline = p.source === "local";
    } catch (e) {
      if (tok !== this.tok) return;
      this.listError = recoveryErrorText(e, this.host.paused());
    }
    this.loading = false;
    this.changed("list");
    this.changed("actions");
  }

  setFilter(s: string): void {
    if (this.closed) return;
    this.filter = s;
    this.changed("list");
    this.changed("actions");
  }

  toggle(e: DeletedEntry, on: boolean): void {
    if (this.closed || this.restoring || e.lastSeq === null) return;
    if (on) this.selected.add(e.fileId);
    else this.selected.delete(e.fileId);
    this.changed("actions");
  }

  /** Every file the filter shows, or none at all. */
  selectAll(on: boolean): void {
    if (this.closed || this.restoring) return;
    if (!on) this.selected.clear();
    else for (const e of this.visible) if (e.lastSeq !== null) this.selected.add(e.fileId);
    this.changed("list");
    this.changed("actions");
  }

  /** Restored elsewhere (from the file's version history). */
  drop(fileId: FileId): void {
    if (this.closed) return;
    this.remove(fileId);
    this.changed("list");
    this.changed("actions");
  }

  private remove(fileId: FileId): void {
    this.entries = this.entries.filter((e) => e.fileId !== fileId);
    this.selected.delete(fileId);
    this.failures.delete(fileId);
  }

  /** Stop after the file that is being restored now. */
  stop(): void {
    this.stopping = true;
  }

  /** One file after the other. Closing the view stops the queue; the outcome is then a notice. */
  async restoreSelected(): Promise<void> {
    if (this.closed || !this.canRestore) return;
    const queue = this.entries.filter((e) => this.selected.has(e.fileId) && e.lastSeq !== null);
    this.stopping = false;
    this.failures.clear();
    this.summary = [];
    this.progress = { done: 0, total: queue.length };
    this.changed("list");
    this.changed("actions");
    let restored = 0;
    let stale = false;
    const renames: string[] = [];
    const reasons = new Map<string, number>();
    for (const e of queue) {
      if (this.stopping) break;
      if (!this.selected.has(e.fileId)) {               // restored from its history meanwhile
        this.progress.done++;
        continue;
      }
      try {
        await this.host.saveOpen([e.path]);
        const r = await this.host.restoreVersion(e.fileId, e.lastSeq as Seq, { deletedSeq: e.seq });
        restored++;
        if (r.renamed) renames.push(restoredText(r, null));
        this.remove(e.fileId);
      } catch (err) {
        const conflict = isRecoveryError(err, "CONFLICT");
        // The list is out of date, or may be.
        if (conflict || isRecoveryError(err, "OUTCOME_UNKNOWN")) stale = true;
        const text = conflict ? t("del.conflict") : recoveryErrorText(err, this.host.paused());
        this.failures.set(e.fileId, text);
        reasons.set(text, (reasons.get(text) ?? 0) + 1);
        if (isRecoveryError(err) && STOPS_QUEUE.has(err.code)) this.stopping = true;
      }
      this.progress.done++;
      if (this.closed) continue;
      this.changed("list");
      this.changed("actions");
    }
    const left = queue.length - this.progress.done;
    this.progress = null;
    const lines = [t("del.done", { n: restored })];
    for (const [reason, k] of reasons) lines.push(t("del.failed", { k, reason }));
    if (left > 0) lines.push(t("del.notTried", { n: left }));
    lines.push(...renames.slice(0, RENAMES_SHOWN));
    if (renames.length > RENAMES_SHOWN) lines.push(t("guard.more", { k: renames.length - RENAMES_SHOWN }));
    if (this.closed) {
      this.host.notify(lines.join("\n"), 10_000);
      return;
    }
    this.summary = lines;
    if (stale) return this.reload();
    this.changed("list");
    this.changed("actions");
  }

  close(): void {
    this.closed = true;
    this.stopping = true;
    this.tok++;
    if (!this.restoring) this.entries = [];
  }
}
