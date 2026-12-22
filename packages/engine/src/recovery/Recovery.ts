// Version history, deleted files and restore (design §2.7.1 "Restore").
//
// A restore is ONE `put` commit made outside the journal: base = the mirrored head (live or tombstone)
// of the same fileId, content of the old version, header and meta sealed anew. This device does not
// write the local file here. The server sends every commit back to the device that made it (server
// ws.ts Hub.onCommit fans out to all live sockets; catch-up reads heads after the cursor), and ingest
// queues it for apply because its cid is in no journal batch. So the new head is applied by the normal
// pull path, on this device exactly as on every other one:
//  - unchanged local file → S6 PULL; edited meanwhile → C2 MERGE or a conflict copy; a deleted file
//    whose index entry was forgotten → N2 PULL (N5 KEEP_BOTH when another file sits at the path);
//  - a crash after the commit loses nothing: the cursor is still below the new seq.
//
// No local text is lost because (1) unsynced edits of the file are pushed first and thereby become a
// version, or the restore is refused; (2) the server's CAS on `base` refuses the commit when anything
// was committed in between; (3) an edit made after that check meets the restored head like any other
// remote change.

import type {
  CommitRequest, DeletedEntry, DeletedPage, EngineHooks, FileId, FileMeta, HistoryEntry, HistoryPage, Keyring, LocalFs, LogEntry,
  OpResult, RecordHeader, RecoveryErrorCode, RemoteAdapter, RemoteError, RemoteHead, RestoreResult, RetentionClass, Scheduler, Scope,
  ConfigCategory, Seq, StateStore, VersionRecord,
} from "@shuttle/protocol";
import { isRemoteError } from "@shuttle/protocol";
import { chunkViews } from "../content/chunker";
import type { BlobPipeline } from "../content/BlobPipeline";
import { sha256Hex } from "../content/hash";
import { IntegrityError, RecoveryError, isEngineError } from "../errors";
import type { LocalEventQueue } from "../events/LocalEventQueue";
import type { FileIndex } from "../index/FileIndex";
import { Journal } from "../journal/Journal";
import { restoredPath } from "../merge/conflictName";
import { foldKey, normalizePath } from "../path/normalize";
import { hasFsCode } from "../platform/LocalFs";
import type { DirtySet } from "../reconcile/DirtySet";
import type { LocalRenames } from "../reconcile/LocalRenames";
import { decodeRecord, putMeta, type DecodedRecord } from "../remote/records";
import { crashPoint } from "../testing/crashPoint";
import type { DirtyKey, DirtyReason } from "../types";
import { KeyedMutex } from "../util/KeyedMutex";
import { uuidV4 } from "../util/uuid";

/** Longest wait for this file's local changes to be sent (and for catch-up) before a restore is refused. */
export const RESTORE_FLUSH_WAIT_MS = 15_000;
const FLUSH_POLL_MS = 200;
/** Loop iterations tried at least; all there are in manual mode, where no timer runs. */
const FLUSH_ROUNDS = 6;
const RATE_LIMIT_RETRIES = 5;
const PATH_TRIES = 5;
export const HISTORY_PAGE = 50;
export const DELETED_PAGE = 100;
/** Remote pages read for one listDeleted() call when most tombstones are hidden. */
const DELETED_SCAN_PAGES = 20;
const DEVICE_NAMES_TTL_MS = 60_000;

export interface RecoveryDeps {
  remote: RemoteAdapter;
  keyring(): Keyring | null;
  blobs: BlobPipeline;
  state: StateStore;
  index: FileIndex;
  events: LocalEventQueue;
  renames: LocalRenames;
  dirty: DirtySet;
  fs: LocalFs;
  scheduler: Scheduler;
  now(): number;
  monotonic(): number;
  hooks?: EngineHooks;
  /** Reads are possible (connected). */
  online(): boolean;
  /** Why this device may not commit a restore now, or null. Permanent-until-the-user-acts reasons only. */
  writeBlock(): RecoveryErrorCode | null;
  /** Caught up, no resync or vault-info check pending: the mirror is the remote's current state. */
  ready(): boolean;
  scopeOf(path: string, size?: number): Scope;
  isConfig(path: string): boolean;
  rcOf(path: string): RetentionClass;
  categoryOf(path: string): ConfigCategory | null;
  tzOffset(epochMs: number): number;
  markDirty(key: DirtyKey, reason: DirtyReason): void;
  /** One iteration of the sync loop (single-flight). */
  runOnce(): Promise<unknown>;
  /** The caller drives the loop and time (EngineOptions.manual): never wait on a timer. */
  manual: boolean;
  /** design §2.6.1: an acked seq counts as seen. */
  onCommitted(seq: Seq): void;
  onRemoteError(e: RemoteError): void;
  onKeyVersion(): void;
  log(e: { key: string; cat: LogEntry["cat"]; params?: LogEntry["params"]; path?: string; fileId?: FileId }): void;
}

interface Version { rec: VersionRecord; head: RemoteHead; meta: FileMeta }

export class Recovery {
  /** One restore at a time per file. Not the engine's locks: the flush runs the loop, which takes those. */
  private readonly busy = new KeyedMutex();
  private names = new Map<string, string>();
  private namesAt: number | null = null;

  constructor(private readonly d: RecoveryDeps) {}

  // ---------- reads ----------

  /** The file a UI reference names: a known fileId, else a vault path (tracked, live or deleted). */
  fileIdOf(ref: string): FileId | null {
    const ix = this.d.index;
    if (ix.byFileId(ref) || ix.remote.byFileId(ref)) return ref;
    const p = normalizePath(ref);
    const fk = foldKey(p);
    return ix.byPath(p)?.fileId ?? ix.byFoldKey(fk)[0]?.fileId ?? ix.remote.headForFoldKey(fk)?.fileId ?? null;
  }

  async history(ref: string, o: { before?: Seq; limit?: number } = {}): Promise<HistoryPage> {
    const ring = this.readable();
    const r = this.d.remote;
    if (!r.listVersions) throw new RecoveryError("UNSUPPORTED", "the remote keeps no version list");
    const fileId = this.fileIdOf(ref);
    if (fileId === null) return { fileId: null, entries: [], next: null };
    const [page, names] = await this.asRecovery(() => Promise.all([
      r.listVersions!(fileId, { limit: o.limit ?? HISTORY_PAGE, ...(o.before !== undefined ? { before: o.before } : {}) }),
      this.deviceNames(),
    ]));
    // The newest put/del is the head. On a later page (or a first page full of archives) the mirror knows it.
    const newest = o.before === undefined ? page.records.find((x) => x.kind !== "archive")?.seq ?? 0 : 0;
    const headSeq = Math.max(newest, this.d.index.remote.byFileId(fileId)?.seq ?? 0);
    const entries: HistoryEntry[] = [];
    for (const rec of page.records) {
      const e: HistoryEntry = {
        fileId, seq: rec.seq, ts: rec.ts, kind: rec.kind, path: null, size: null, mtime: null,
        deviceId: rec.device, deviceName: names.get(rec.device) ?? null, isHead: rec.seq === headSeq, restorable: false, unreadable: false,
      };
      try {
        const dec = await this.decode(ring, rec, fileId);
        const h = dec.head as RemoteHead;
        e.path = h.path;
        if (!h.deleted) {
          e.size = h.size;
          e.mtime = h.mtime;
          e.restorable = !e.isHead;
        }
      } catch (err) {
        if (!(err instanceof IntegrityError)) throw err;
        e.unreadable = true;
      }
      entries.push(e);
    }
    return { fileId, entries, next: page.next };
  }

  async readVersion(fileId: FileId, seq: Seq, o: { maxBytes?: number } = {}): Promise<Uint8Array> {
    const ring = this.readable();
    const v = await this.fetchVersion(ring, fileId, seq);
    if (o.maxBytes !== undefined && v.head.size > o.maxBytes) throw new RecoveryError("TOO_LARGE", `version ${seq} has ${v.head.size} bytes`);
    return this.content(v);
  }

  async listDeleted(o: { before?: Seq; limit?: number } = {}): Promise<DeletedPage> {
    const d = this.d;
    if (d.keyring() === null) throw new RecoveryError("LOCKED", "vault is locked");
    const limit = Math.max(1, Math.floor(o.limit ?? DELETED_PAGE));
    if (!d.online() || !d.remote.listDeleted) return this.localDeleted(o.before, limit);
    try {
      return await this.remoteDeleted(o.before, limit);
    } catch (e) {
      if (isRemoteError(e) && e.retryable) return this.localDeleted(o.before, limit);
      throw this.toRecovery(e);
    }
  }

  private async remoteDeleted(before: Seq | undefined, limit: number): Promise<DeletedPage> {
    const ring = this.readable();
    const names = await this.deviceNames();
    const out: DeletedPage = { entries: [], next: null, source: "server", unreadable: 0 };
    let at = before;
    for (let i = 0; i < DELETED_SCAN_PAGES; i++) {
      const page = await this.d.remote.listDeleted!({ limit, ...(at !== undefined ? { before: at } : {}) });
      for (let k = 0; k < page.records.length; k++) {
        const rec = page.records[k] as VersionRecord;
        let h: RemoteHead;
        try {
          h = (await this.decode(ring, rec, rec.fileId)).head as RemoteHead;
        } catch (err) {
          if (!(err instanceof IntegrityError)) throw err;
          out.unreadable++;
          continue;
        }
        if (!h.deleted || !this.showDeleted(h)) continue;
        out.entries.push(this.deletedEntry(h, names));
        if (out.entries.length < limit) continue;
        out.next = k + 1 < page.records.length || page.next !== null ? rec.seq : null;
        return out;
      }
      out.next = page.next;
      if (page.next === null) return out;
      at = page.next;
    }
    return out;
  }

  private localDeleted(before: Seq | undefined, limit: number): DeletedPage {
    const all = [...this.d.index.remote.all()]
      .filter((h) => h.deleted && (before === undefined || h.seq < before) && this.showDeleted(h))
      .sort((a, b) => b.seq - a.seq);
    const page = all.slice(0, limit);
    return {
      entries: page.map((h) => this.deletedEntry(h, this.names)), source: "local", unreadable: 0,
      next: all.length > limit ? (page[page.length - 1] as RemoteHead).seq : null,
    };
  }

  private deletedEntry(h: RemoteHead, names: ReadonlyMap<string, string>): DeletedEntry {
    return {
      fileId: h.fileId, seq: h.seq, path: h.path, deletedAt: h.ts, deviceId: h.deviceId, deviceName: names.get(h.deviceId) ?? null, lastSeq: h.base,
    };
  }

  /** Not a settings file, in this device's scope, and neither the file nor its path is live again. */
  private showDeleted(h: RemoteHead): boolean {
    const d = this.d;
    if (d.isConfig(h.path) || d.scopeOf(h.path) !== "active") return false;
    const R = d.index.remote.byFileId(h.fileId);
    if (R && !R.deleted && R.seq > h.seq) return false;
    const fk = foldKey(h.path);
    return d.index.remote.liveByFoldKey(fk) === null && !d.index.byFoldKey(fk).some((e) => e.fileId !== h.fileId && e.scope === "active");
  }

  // ---------- restore ----------

  async restoreVersion(fileId: FileId, seq: Seq, o: { deletedSeq?: Seq } = {}): Promise<RestoreResult> {
    this.writable();
    const unlock = await this.busy.acquire(fileId);
    try {
      return await this.asRecovery(() => this.restoreLocked(fileId, seq, o.deletedSeq));
    } finally {
      unlock();
    }
  }

  private async restoreLocked(fileId: FileId, seq: Seq, deletedSeq?: Seq): Promise<RestoreResult> {
    const d = this.d;
    // Everything that can fail for good comes first: nothing is pushed for a restore that cannot work.
    // The content is fetched and checked in full, so a damaged version never becomes the head.
    const v = await this.fetchVersion(this.writable(), fileId, seq);
    this.checkTarget(this.headOf(fileId), v.head.size);
    const bytes = await this.content(v);

    await this.flushLocal(fileId);
    const R = this.headOf(fileId);
    this.checkTarget(R, v.head.size);
    // Asked for as a deleted file: a file that is back meanwhile keeps the text it has now.
    if (deletedSeq !== undefined && (!R.deleted || R.seq !== deletedSeq)) {
      throw new RecoveryError("CONFLICT", "the file is no longer deleted as it was shown");
    }
    if (!R.deleted && R.contentHash === v.head.contentHash) return { status: "unchanged", fileId, path: R.path, seq: R.seq, renamed: false };

    const taken = new Set<string>();
    for (let i = 0; i < PATH_TRIES; i++) {
      const path = R.deleted ? await this.freePath(R, taken) : R.path;
      const out = await this.commit(fileId, R, v, bytes, path);
      if (!out.ok) {
        // A live file keeps its own path, so nobody else can hold it: the mirror is behind.
        if (!R.deleted) break;
        taken.add(foldKey(path));
        continue;
      }
      const renamed = path !== R.path;
      d.onCommitted(out.seq);
      d.log({
        key: renamed ? "log.versionRestoredAs" : "log.versionRestored", cat: "general", path, fileId,
        params: { time: v.rec.ts, ...(renamed ? { from: R.path } : {}) },
      });
      return { status: "restored", fileId, path, seq: out.seq, renamed };
    }
    throw new RecoveryError("CONFLICT", "the path was taken on the server meanwhile");
  }

  /** The head this device knows: the base of the restore. Anything newer on the server is a CONFLICT there. */
  private headOf(fileId: FileId): RemoteHead {
    const R = this.d.index.remote.byFileId(fileId);
    if (!R) throw new RecoveryError("VERSION_UNAVAILABLE", "the file is not in the remote vault");
    return R;
  }

  private checkTarget(R: RemoteHead, size: number): void {
    const d = this.d;
    const e = d.index.byFileId(R.fileId);
    if (d.isConfig(R.path)) throw new RecoveryError("CONFIG_FILE", "settings files cannot be restored");
    if (e?.integrityHold) throw new RecoveryError("INTEGRITY_HOLD", "the file is held after an integrity error");
    if (d.scopeOf(R.path, size) !== "active" || (e && e.scope !== "active")) {
      throw new RecoveryError("OUT_OF_SCOPE", "this device does not sync that path or size");
    }
  }

  /**
   * Push this file's unsynced local changes, so they become a version in history before the head moves.
   * Returns when the disk holds exactly the mirrored head (or nothing local is left of the file).
   */
  private async flushLocal(fileId: FileId): Promise<void> {
    const d = this.d;
    const deadline = d.monotonic() + RESTORE_FLUSH_WAIT_MS;
    for (let round = 0; ; round++) {
      this.writable();
      const ready = d.ready();
      const clean = ready && (await this.isClean(fileId));
      // Re-checked: isClean reads the disk, and the loop may have moved on meanwhile.
      if (clean && d.ready()) return;
      const left = deadline - d.monotonic();
      if (round >= FLUSH_ROUNDS && (d.manual || left <= 0)) {
        throw ready ? new RecoveryError("UNSYNCED_CHANGES", "local changes of the file could not be synced first")
          : new RecoveryError("NOT_READY", "still catching up with the server");
      }
      await this.within(d.runOnce(), left);
      if (round >= 1 && !d.manual) await this.sleep(Math.min(FLUSH_POLL_MS, Math.max(1, left)));
    }
  }

  /** False: something local is not on the remote yet; the file was marked for the next iteration. */
  private async isClean(fileId: FileId): Promise<boolean> {
    const d = this.d;
    const pendingOp = await d.state.tx(["journal"], (tx) => Journal.slotOp(tx, fileId), "readonly");
    const e = d.index.byFileId(fileId);
    if (!e) return pendingOp === undefined;
    const key: DirtyKey = { fileId, path: e.path };
    // A held delete may be half of a rename: wait for its hold instead of pushing a delete.
    d.events.flushFile(e.path);
    if (d.events.isPending(e.path)) return false;
    const R = d.index.remote.byFileId(fileId);
    const settled = pendingOp === undefined && !d.dirty.has(key) && !d.renames.isPendingSource(fileId) &&
      e.synced !== null && R !== null && !R.deleted && e.synced.version === R.seq && e.path === R.path;
    if (settled) {
      // The bytes themselves, not the fast path: an edit that kept size and mtime counts too.
      const hash = await this.hashAt(e.path);
      if (hash === e.synced!.hash) return d.index.remote.byFileId(fileId)?.seq === R!.seq;
      if (hash !== null) {
        await d.index.update(fileId, (x) => { if (x.obs) x.obs = { ...x.obs, hash: null }; });
      }
    }
    d.markDirty(key, "event");
    return false;
  }

  private async hashAt(path: string): Promise<string | null> {
    try {
      return await sha256Hex(await this.d.fs.read(path));
    } catch (e) {
      if (hasFsCode(e, "ENOENT") || hasFsCode(e, "ENOTDIR")) return null;
      throw e;
    }
  }

  /** The deleted file's own path, or a free name next to it when anything live sits there. */
  private async freePath(R: RemoteHead, taken: Set<string>): Promise<string> {
    const d = this.d;
    if (!(await this.isTaken(R.path, R.fileId, taken))) return R.path;
    const now = d.now();
    for (let i = 0; i < 1000; i++) {
      const p = restoredPath(R.path, now, d.tzOffset(now), (x) => taken.has(foldKey(x)));
      if (!(await this.isTaken(p, R.fileId, taken))) return p;
    }
    throw new RecoveryError("CONFLICT", "no free name for the restored file");
  }

  private async isTaken(path: string, fileId: FileId, taken: Set<string>): Promise<boolean> {
    const d = this.d;
    const fk = foldKey(path);
    const live = d.index.remote.liveByFoldKey(fk);
    const hit = taken.has(fk) || (live !== null && live.fileId !== fileId) || d.index.byFoldKey(fk).some((e) => e.fileId !== fileId) ||
      (await d.fs.stat(path).catch(() => null)) !== null;
    if (hit) taken.add(fk);
    return hit;
  }

  /** One put of `v`'s content over `R` at `path`. `ok: false` = PATH_TAKEN. */
  private async commit(fileId: FileId, R: RemoteHead, v: Version, bytes: Uint8Array, path: string): Promise<{ ok: true; seq: Seq } | { ok: false }> {
    const d = this.d;
    const ring = this.writable();
    const blobs = [...v.head.blobs];
    const h: RecordHeader = { fileId, kv: ring.activeKv, kind: "put", base: R.seq, rc: d.rcOf(path), blobs, pathKey: await ring.pathKey(path) };
    const inline = blobs.length === 0;
    const p = d.blobs.params();
    const body = inline ? await ring.sealInline(bytes, h, { compress: p.compression !== "none", pad: p.padding === "padme" }) : null;
    const meta: FileMeta = {
      ...v.meta,            // unknown fields are preserved (design §2.4)
      ...putMeta({
        path, size: v.head.size, mtime: d.now(), ctime: v.head.ctime ?? d.now(), hash: v.head.contentHash as string, chunkSizes: v.head.chunkSizes,
        inline, z: body?.z ?? false, p: body?.p ?? false, cat: d.categoryOf(path),
      }),
      chunker: v.meta.chunker,
    };
    // One cid per commit attempt group: a resend after a lost answer returns the first result.
    const req: CommitRequest = {
      cid: uuidV4(),
      ops: [{ op: "put", fileId, base: R.seq, pathKey: h.pathKey, rc: h.rc, kv: h.kv, meta: await ring.sealMeta(meta, h), blobs, ...(body ? { inline: body.ct } : {}) }],
    };
    this.writable();
    let r = await this.send(req);
    if (!r.ok && r.code === "MISSING_BLOB" && blobs.length > 0) {
      // The server dropped a blob this device still had (chunk cache), or doomed it just now: the
      // verified content is here, so upload it again and resend the same commit.
      await d.blobs.upload({ blobs, chunks: chunkViews(bytes, v.head.chunkSizes) }, new Set(r.missing));
      r = await this.send(req);
    }
    if (r.ok) return { ok: true, seq: r.seqs[r.seqs.length - 1] as Seq };
    switch (r.code) {
      case "PATH_TAKEN": return { ok: false };
      case "CONFLICT": throw new RecoveryError("CONFLICT", "the file changed on another device meanwhile");
      case "MISSING_BLOB": throw new RecoveryError("VERSION_UNAVAILABLE", "content of the version is gone from the server");
      case "KEY_VERSION":
        d.onKeyVersion();
        throw new RecoveryError("NOT_READY", "the vault's key version changed");
      case "TOO_LARGE": case "QUOTA": throw new RecoveryError(r.code, r.message ?? r.code);
      default: throw new RecoveryError("REMOTE", `the server refused the restore: ${r.code}`);
    }
  }

  private async send(req: CommitRequest): Promise<OpResult> {
    const d = this.d;
    for (let limited = 0, lost = 0; ;) {
      try {
        const resp = await d.remote.commit(req);
        await crashPoint(d.hooks, "restore:committed");
        const r = resp.results[0];
        if (!r) throw new RecoveryError("REMOTE", "commit answer without a result");
        return r;
      } catch (e) {
        if (!isRemoteError(e)) throw e;
        if (e.code === "RATE_LIMITED") {
          // Refused before it was evaluated (a bulk restore above the server's commit rate).
          if (!d.manual && limited++ < RATE_LIMIT_RETRIES) {
            await this.sleep(Math.min(5000, Math.max(50, e.retryAfterMs ?? 1000)));
            continue;
          }
        } else if (e.retryable && e.code !== "QUOTA") {
          // The answer was lost, the commit maybe not. Same cid once more; then the feed will tell.
          if (e.code !== "TIMEOUT" && lost++ === 0) continue;
          throw new RecoveryError("OUTCOME_UNKNOWN", "the connection was lost while restoring", { cause: e });
        }
        if (lost > 0) throw new RecoveryError("OUTCOME_UNKNOWN", "the connection was lost while restoring", { cause: e });
        throw e;
      }
    }
  }

  // ---------- helpers ----------

  private readable(): Keyring {
    const ring = this.d.keyring();
    if (ring === null) throw new RecoveryError("LOCKED", "vault is locked");
    if (!this.d.online()) throw new RecoveryError("NOT_CONNECTED", "not connected");
    return ring;
  }

  private writable(): Keyring {
    const b = this.d.writeBlock();
    if (b !== null) throw new RecoveryError(b, `restore refused: ${b}`);
    return this.readable();
  }

  /** decodeRecord plus the check that the remote answered about the file that was asked for. */
  private async decode(ring: Keyring, rec: VersionRecord, fileId: FileId): Promise<DecodedRecord> {
    if (rec.fileId !== fileId) throw new IntegrityError(`record ${rec.seq}: another file's record`, "identity");
    return decodeRecord(ring, rec, { archiveAsHead: true });
  }

  private async fetchVersion(ring: Keyring, fileId: FileId, seq: Seq): Promise<Version> {
    return this.asRecovery(async () => {
      const rec = await this.d.remote.getVersion(fileId, seq);
      if (!rec) throw new RecoveryError("VERSION_UNAVAILABLE", `version ${seq} is not kept any more`);
      if (rec.seq !== seq) throw new IntegrityError(`asked for version ${seq}, got ${rec.seq}`, "identity");
      const dec = await this.decode(ring, rec, fileId);
      const head = dec.head as RemoteHead;
      if (head.deleted) throw new RecoveryError("NO_CONTENT", `version ${seq} is a delete`);
      return { rec, head, meta: dec.meta as FileMeta };
    });
  }

  /** Verified plaintext (size and SHA-256 against the authenticated meta). */
  private content(v: Version): Promise<Uint8Array> {
    return this.asRecovery(() => this.d.blobs.download(v.head, v.rec.rc));
  }

  private async deviceNames(): Promise<ReadonlyMap<string, string>> {
    const d = this.d;
    if (d.remote.listDevices && (this.namesAt === null || d.monotonic() - this.namesAt >= DEVICE_NAMES_TTL_MS)) {
      try {
        this.names = new Map((await d.remote.listDevices()).map((x) => [x.deviceId, x.name]));
        this.namesAt = d.monotonic();
      } catch {
        // Names are a nicety: the page is shown without them.
      }
    }
    return this.names;
  }

  private async asRecovery<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw this.toRecovery(e);
    }
  }

  private toRecovery(e: unknown): unknown {
    if (e instanceof RecoveryError) return e;
    if (e instanceof IntegrityError) return new RecoveryError("UNREADABLE", e.message, { cause: e });
    if (isEngineError(e, "LOCKED")) return new RecoveryError("LOCKED", e.message, { cause: e });
    if (isEngineError(e, "OOM")) return new RecoveryError("TOO_LARGE", e.message, { cause: e });
    if (!isRemoteError(e)) return e;
    const as = (c: RecoveryErrorCode): RecoveryError => new RecoveryError(c, e.message, { cause: e });
    switch (e.code) {
      case "NOT_FOUND": return as("VERSION_UNAVAILABLE");
      case "SNAPSHOT_REQUIRED": return as("NOT_READY");
      case "TOO_LARGE": case "QUOTA": case "UNSUPPORTED": return as(e.code);
      case "UNAUTHENTICATED": case "REVOKED": case "FORBIDDEN":
        this.d.onRemoteError(e);
        return as("NOT_CONNECTED");
      default: return as(e.retryable ? "NOT_CONNECTED" : "REMOTE");
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => { this.d.scheduler.setTimer(ms, r); });
  }

  /** Wait for `p`, at most `ms` (not limited in manual mode). `p` itself goes on. */
  private async within(p: Promise<unknown>, ms: number): Promise<void> {
    if (this.d.manual) {
      await p;
      return;
    }
    let timer: number | null = null;
    try {
      await Promise.race([p, new Promise<void>((r) => { timer = this.d.scheduler.setTimer(Math.max(1, ms), r); })]);
    } finally {
      if (timer !== null) this.d.scheduler.clearTimer(timer);
      p.catch(() => undefined);
    }
  }
}
