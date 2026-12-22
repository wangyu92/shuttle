// Shared by the version history and deleted files views: what they need from the plugin, and the text
// for every way a request can fail. Obsidian-independent.

import { isRecoveryError } from "@shuttle/engine";
import type { DeletedPage, FileId, HistoryPage, RecoveryErrorCode, RestoreResult, Retention, Seq } from "@shuttle/protocol";
import { t } from "../i18n";
import { SaveOpenError } from "../platform/openEditors";
import { redact } from "../util/redact";

export interface RecoveryHost {
  /** `ref`: fileId or vault path. */
  history(ref: FileId | string, o?: { before?: Seq; limit?: number }): Promise<HistoryPage>;
  readVersion(fileId: FileId, seq: Seq, o?: { maxBytes?: number }): Promise<Uint8Array>;
  listDeleted(o?: { before?: Seq; limit?: number }): Promise<DeletedPage>;
  /** `deletedSeq`: the delete the view showed; CONFLICT when the file is back or was deleted anew. */
  restoreVersion(fileId: FileId, seq: Seq, o?: { deletedSeq?: Seq }): Promise<RestoreResult>;
  retention(): Retention | null;
  /** The user paused syncing, or a guard did: the reason behind NOT_CONNECTED. */
  paused(): boolean;
  /** Write unsaved editor text of these files to disk. Rejects when that fails. */
  saveOpen(paths: readonly string[]): Promise<void>;
  /** An outcome that must be seen even when the view is closed. */
  notify(text: string, ms: number): void;
}

/** Text key per code; `Record` makes a new engine code a compile error here. */
export const RECOVERY_TEXT: Readonly<Record<RecoveryErrorCode, string>> = Object.freeze({
  NOT_CONNECTED: "err.rec.notConnected",
  NOT_READY: "err.rec.notReady",
  PAUSED: "err.rec.paused",
  GUARD_OPEN: "err.rec.guardOpen",
  LOCKED: "err.rec.locked",
  TAMPERED: "err.rec.tampered",
  READ_ONLY: "err.rec.readOnly",
  NO_CONTENT: "err.rec.noContent",
  CONFIG_FILE: "err.rec.configFile",
  OUT_OF_SCOPE: "err.rec.outOfScope",
  INTEGRITY_HOLD: "err.rec.integrityHold",
  UNSYNCED_CHANGES: "err.rec.unsyncedChanges",
  VERSION_UNAVAILABLE: "err.rec.versionUnavailable",
  UNREADABLE: "err.rec.unreadable",
  CONFLICT: "err.rec.conflict",
  TOO_LARGE: "err.rec.tooLarge",
  QUOTA: "err.rec.quota",
  UNSUPPORTED: "err.rec.unsupported",
  OUTCOME_UNKNOWN: "err.rec.outcomeUnknown",
  REMOTE: "err.rec.remote",
});

export function recoveryErrorText(e: unknown, paused: boolean): string {
  if (e instanceof SaveOpenError) return t("err.rec.saveOpen");
  if (isRecoveryError(e)) return t(RECOVERY_TEXT[e.code === "NOT_CONNECTED" && paused ? "PAUSED" : e.code]);
  return t("err.unknown", { code: redact(e instanceof Error ? e.message : String(e)) });
}

/** The success text of one restore; null result time = not known (deleted files). */
export function restoredText(r: RestoreResult, time: string | null): string {
  if (r.status === "unchanged") return t("rec.unchanged");
  if (r.renamed) return t("rec.restoredAs", { path: r.path });
  return time === null ? t("rec.restored", { path: r.path }) : t("rec.restoredTo", { path: r.path, time });
}
