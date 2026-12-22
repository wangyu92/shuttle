// Engine public API and event payloads (design §3.13, §3.16, §3.17). Types only.
// They live here so the plugin, the headless client and the simulator can be written against the
// engine before it exists; @shuttle/engine implements `Engine` and re-exports these.

import type { Disposable, Clock, LocalFs, Scheduler } from "./platform";
import type { Keyring } from "./keyring";
import type { RemoteHead, Scope, StateStore } from "./state";
import type {
  AdapterStateStore, ConfigCategory, DeviceId, FileId, RecordKind, RemoteAdapter, RemoteCapabilities, RemoteErrorCode, Retention, Seq,
  VersionRecord,
} from "./types";

// ---------- settings (design §3.17) ----------

export type SyncMode = 'bidirectional' | 'push-only' | 'pull-only' | 'mirror-remote';
export type ConflictMode = 'merge' | 'conflictFile';
export type SelectiveClass = 'images' | 'audio' | 'videos' | 'pdfs' | 'other';

/** Per device, localStorage (never data.json). */
export interface DeviceSettings {
  deviceName: string;
  conflictMode: ConflictMode;
  selective: Record<SelectiveClass, boolean>;
  excludedFolders: string[];
  configCategories: Record<ConfigCategory, boolean>;
  maxFileBytes: number;
  deleteMode: 'trash' | 'delete';
  strictOverlap: boolean;
  mode: SyncMode;
}

// ---------- activity log (design §3.16) ----------

export type LogLevel = 'info' | 'error';
export type LogCategory = 'general' | 'error' | 'skipped' | 'merge' | 'network' | 'account';
/** i18n key + params, rendered by the UI (design §5.13). */
export interface LogEntry {
  ts: number; level: LogLevel; cat: LogCategory; key: string; params: Record<string, string | number | boolean | null>;
  path?: string; fileId?: FileId; groupId?: string;
}

// ---------- status (design §3.16) ----------

export type EngineStatusKind = 'synced' | 'syncing' | 'paused' | 'disconnected' | 'error';
export interface EngineStatus {
  status: EngineStatusKind;
  pendingUp: number; pendingDown: number; failed: number;
  locked: boolean; readOnly: boolean;
  /** Short machine-readable reason for `error`/`paused` (e.g. a RemoteErrorCode or guard kind). */
  reason?: RemoteErrorCode | GuardKind | (string & {});
}

// ---------- guards (design §3.13) ----------

export type GuardKind =
  | 'emptyVault' | 'massDeleteLocal' | 'massDeleteRemote' | 'massConflict' | 'rollback' | 'tampered' | 'integrity' | 'epoch';
export type GuardChoice = 'apply' | 'pause' | 'accept' | 'rebuild';
export interface GuardEvent { id: string; kind: GuardKind; n: number; sample: string[] }

// ---------- config sync (design §3.12) ----------

export interface ConfigAppliedEvent { categories: Set<ConfigCategory>; paths: string[]; needsReload: boolean; hot: string[] }

export interface EngineEventMap {
  status: EngineStatus;
  log: LogEntry;
  configApplied: ConfigAppliedEvent;
  guard: GuardEvent;
}
export type EngineEventName = keyof EngineEventMap;

// ---------- debug info (design §3.16) ----------

/** Never tokens, passphrase or keys. */
export interface DebugInfo {
  engineVersion: string; schemaVersion: number; platform: string;
  remote: { kind: string; capabilities: RemoteCapabilities | null; host: string | null };
  cursor: Seq | null;
  indexByScope: Partial<Record<Scope, number>>;
  journalByState: Record<string, number>; batchesByState: Record<string, number>;
  applyQueue: number; intents: number; quarantined: number;
  lastErrors: Partial<Record<LogCategory, string>>;
  filterFingerprint: string | null;
  budgets: Record<string, number>;
}

// ---------- version history and restore (design §2.7.1 "Restore") ----------

/** One retained version, decoded for display. `path`, `size` and `mtime` are null when unknown (tombstone, unreadable). */
export interface HistoryEntry {
  fileId: FileId; seq: Seq;
  /** Server receive time (ms). */
  ts: number;
  /** `archive` = a version that lost a conflict and was kept as history. */
  kind: RecordKind;
  path: string | null; size: number | null; mtime: number | null;
  deviceId: DeviceId; deviceName: string | null;
  /** The current version of the file (a tombstone when it is deleted). */
  isHead: boolean;
  /** Has content and is not the current version. Its content can still turn out to be unavailable. */
  restorable: boolean;
  /** The record does not decode on this device; nothing but seq, ts, kind and device is known. */
  unreadable: boolean;
}
/** Newest first. `next` goes into `before` of the next call; null = no more. */
export interface HistoryPage { fileId: FileId | null; entries: HistoryEntry[]; next: Seq | null }

export interface DeletedEntry {
  fileId: FileId;
  /** Seq of the tombstone (paging key). */
  seq: Seq;
  path: string;
  deletedAt: number;
  deviceId: DeviceId; deviceName: string | null;
  /** The last live version: what restoreVersion() takes. null when the tombstone names none. */
  lastSeq: Seq | null;
}
export interface DeletedPage {
  entries: DeletedEntry[]; next: Seq | null;
  /** `local`: offline, answered from this device's mirror. */
  source: 'server' | 'local';
  /** Tombstones on this page that did not decode (their paths are unknown). */
  unreadable: number;
}

export interface RestoreResult {
  status: 'restored' | 'unchanged';
  fileId: FileId;
  /** Where the file is now. */
  path: string;
  /** The new head, or the current one when `unchanged`. */
  seq: Seq;
  /** The original path was taken: `path` is a free name next to it. */
  renamed: boolean;
}

export type RecoveryErrorCode =
  | 'NOT_CONNECTED'        // offline or the request failed; nothing was changed
  | 'NOT_READY'            // still catching up, or a resync is running: try again
  | 'PAUSED' | 'GUARD_OPEN' | 'LOCKED' | 'TAMPERED'
  | 'READ_ONLY'            // the device mode is not bidirectional, or the vault needs a newer plugin
  | 'NO_CONTENT'           // the version is a delete
  | 'CONFIG_FILE'          // settings files have no restore yet
  | 'OUT_OF_SCOPE'         // excluded, too large or an illegal name on this device
  | 'INTEGRITY_HOLD'       // the file waits for repair()
  | 'UNSYNCED_CHANGES'     // local edits could not be sent first; nothing was changed
  | 'VERSION_UNAVAILABLE'  // record or blob gone (retention)
  | 'UNREADABLE'           // the version does not decrypt or its hash does not match
  | 'CONFLICT'             // the file changed on another device meanwhile; nothing was changed
  | 'TOO_LARGE' | 'QUOTA' | 'UNSUPPORTED'
  | 'OUTCOME_UNKNOWN'      // the connection was lost after sending: the restore may still show up
  | 'REMOTE';              // any other refusal of the server

// ---------- the engine (design §3.17) ----------

export interface Engine {
  start(): Promise<void>;
  /** Unregister, finish the current transaction. */
  stop(): Promise<void>;
  pause(): void;
  resume(): void;
  /** Drop cached keys, enter Locked (§4.11.7). */
  lock(): Promise<void>;
  unlock(passphrase: string): Promise<void>;
  kick(reason: string): void;
  onVisibility(visible: boolean): void;
  /** Re-fingerprint filters, live (UX-D3). */
  updateSettings(patch: Partial<DeviceSettings>): Promise<void>;
  status(): EngineStatus;
  on<E extends EngineEventName>(ev: E, cb: (payload: EngineEventMap[E]) => void): Disposable;
  answerGuard(id: string, choice: GuardChoice): void;
  /** §4.14: re-commit local content with base = current head. */
  repair(fileId: FileId): Promise<void>;
  debugInfo(): DebugInfo;
  // History, deleted files and restore, backed by the v1 format:
  versions?(fileId: FileId): Promise<VersionRecord[]>;
  deletedFiles?(): RemoteHead[];
  /** By fileId or vault path. Rejects with a RecoveryError (code RecoveryErrorCode), like the next three. */
  history?(ref: FileId | string, o?: { before?: Seq; limit?: number }): Promise<HistoryPage>;
  /** Verified plaintext of one version. TOO_LARGE above `maxBytes` (nothing is downloaded then). */
  readVersion?(fileId: FileId, seq: Seq, o?: { maxBytes?: number }): Promise<Uint8Array>;
  listDeleted?(o?: { before?: Seq; limit?: number }): Promise<DeletedPage>;
  /** `deletedSeq`: the tombstone the user saw; CONFLICT when that is not the current version any more. */
  restoreVersion?(fileId: FileId, seq: Seq, o?: { deletedSeq?: Seq }): Promise<RestoreResult>;
  /** Retention of the connected vault (vault-info); null until it was read once. */
  retention?(): Retention | null;
}

/** Test hooks compiled out of release builds (design §3.1 testing/crashPoint.ts, ops-spec §3). */
export interface EngineHooks { crashPoint(name: string): void | Promise<void> }

/** Everything injected into `createEngine` (design §3: LocalFs, StateStore, RemoteAdapter, Keyring, Clock, Scheduler). */
export interface EngineDeps {
  fs: LocalFs;
  state: StateStore;
  remote: RemoteAdapter;
  /** null while Locked; the engine collects events but never seals, opens or commits. */
  keyring: Keyring | null;
  clock: Clock;
  scheduler: Scheduler;
  adapterState?: AdapterStateStore;
  hooks?: EngineHooks;
}
