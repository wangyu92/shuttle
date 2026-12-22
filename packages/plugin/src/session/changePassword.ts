// Change the encryption password (design §4.11.1, §5.6.10): the same vault keys wrapped under a new
// salt and KEK, sent as one compare-and-swap of the vault-info. The keys do not change, so every
// device that is already unlocked keeps syncing. Two ways in: with the current password, or, when it
// was forgotten, with the keys this device still holds.
// Nothing here logs or returns a password or key material; errors carry codes only.

import { isRemoteError, type RemoteErrorCode, type VaultInfo } from "@shuttle/protocol";
import {
  assertNewPassphrase, changePassphraseFromCache, fromCache, isCryptoError, unlock, type CachedSecrets, type Seen, type VaultInfo as CryptoVaultInfo,
} from "@shuttle/crypto";

export type ChangePasswordErrorCode =
  /** No running session, or it was stopped or switched before anything was sent. */
  | "NOT_RUNNING"
  | "BUSY"
  /** This device is locked: unlock it first. */
  | "LOCKED"
  /** The new password is shorter than 10 characters. */
  | "WEAK_PASSWORD"
  | "WRONG_PASSWORD"
  /** "I forgot it" needs every key version of the vault on this device; one is missing. */
  | "NO_KEYS"
  /** The vault uses features this build does not know. */
  | "UPDATE_REQUIRED"
  /** The vault-info on the server failed its checks (or the guard for that is already open). */
  | "TAMPERED" | "ROLLBACK" | "CORRUPT"
  /** The new vault-info did not open with the new password on this device; it was not sent. */
  | "SELF_CHECK"
  /** Another device changed the vault settings meanwhile (412); nothing was changed. */
  | "RACE"
  /** The server could not be reached; nothing was changed. */
  | "UNREACHABLE"
  /** The server answered no; nothing was changed. `detail` is its error code. */
  | "REFUSED"
  /** The change was sent and no answer came: either password may be the valid one. */
  | "UNCONFIRMED";

export class ChangePasswordError extends Error {
  constructor(readonly code: ChangePasswordErrorCode, readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ChangePasswordError";
  }
}

export function isChangePasswordError(e: unknown, code?: ChangePasswordErrorCode): e is ChangePasswordError {
  return e instanceof ChangePasswordError && (code === undefined || e.code === code);
}

export interface ChangePasswordInput {
  /** null: forgotten; the keys cached on this device are the proof instead. */
  current: string | null;
  next: string;
}

export interface ChangePasswordDeps {
  vaultId: string;
  keys(): CachedSecrets | null;
  seen(): Seen | null;
  getInfo(): Promise<{ info: VaultInfo; etag: string } | null>;
  updateInfo(info: VaultInfo, ifMatch: string): Promise<unknown>;
  /** False once the session was stopped or switched: nothing is sent any more. */
  alive(): boolean;
  /** The new vault-info is in force on the server. */
  onWritten?(info: VaultInfo): Promise<void>;
  /** Waits before each read that settles an unanswered write (tests shorten them). */
  confirmDelaysMs?: readonly number[];
}

export const CONFIRM_DELAYS_MS: readonly number[] = Object.freeze([0, 1000, 3000]);

/** The server said no before changing anything. Every other failure is settled by reading back. */
const REFUSALS: ReadonlySet<RemoteErrorCode> = new Set<RemoteErrorCode>([
  "UNAUTHENTICATED", "REVOKED", "FORBIDDEN", "NOT_FOUND", "VAULT_NOT_FOUND", "RATE_LIMITED", "TOO_LARGE", "UNSUPPORTED",
]);

const asCrypto = (i: VaultInfo): CryptoVaultInfo => i as unknown as CryptoVaultInfo;

function fromCrypto(e: unknown): unknown {
  if (!isCryptoError(e)) return e;
  switch (e.code) {
    case "WrongPassphrase": return new ChangePasswordError("WRONG_PASSWORD");
    case "Locked": return new ChangePasswordError("NO_KEYS");
    case "UpdateRequired": case "UnsupportedKdf": return new ChangePasswordError("UPDATE_REQUIRED");
    case "TamperedVaultInfo": return new ChangePasswordError("TAMPERED");
    case "VaultInfoRollback": return new ChangePasswordError("ROLLBACK");
    default: return new ChangePasswordError("CORRUPT", e.code);
  }
}

function sameKeys(a: CachedSecrets, b: CachedSecrets, kvs: readonly number[]): boolean {
  return a.vaultId === b.vaultId && kvs.every((kv) => a.kvs[kv] !== undefined && a.kvs[kv] === b.kvs[kv]);
}

/** The keys to wrap again, proven by the current password or taken from this device's cache. */
async function provenKeys(d: ChangePasswordDeps, info: VaultInfo, current: string | null): Promise<CachedSecrets> {
  const cached = d.keys();
  if (current === null) {
    if (!cached) throw new ChangePasswordError("NO_KEYS");
    return cached;                                  // validated by changePassphraseFromCache
  }
  const u = await unlock(current, asCrypto(info), d.seen());
  const held = info.keys.map((k) => k.kv).filter((kv) => cached?.kvs[kv] !== undefined);
  if (cached && !sameKeys(cached, u.cache, held)) throw new ChangePasswordError("CORRUPT", "cached keys differ");
  return u.cache;
}

/** What other devices will do with the new vault-info, tried here on its wire form before it is sent. */
async function selfCheck(base: VaultInfo, made: VaultInfo, next: string, keys: CachedSecrets, seen: Seen | null): Promise<void> {
  try {
    const wire = asCrypto(JSON.parse(JSON.stringify(made)) as VaultInfo);
    const u = await unlock(next, wire, seen);         // a new device joins
    await fromCache(keys, wire, seen);                // an unlocked device keeps running
    const kvs = base.keys.map((k) => k.kv);
    if (!sameKeys(u.cache, keys, kvs) || wire.keys.length !== kvs.length) throw new Error("keys differ");
    if (wire.infoRev !== base.infoRev + 1 || wire.epoch !== base.epoch || wire.activeKv !== base.activeKv) throw new Error("header differs");
  } catch (e) {
    throw new ChangePasswordError("SELF_CHECK", isCryptoError(e) ? e.code : undefined);
  }
}

/**
 * After a write without a clear answer: read the vault-info back. The salt is fresh random bytes, so a
 * valid vault-info that carries it has our change in force, also when another device wrote on top.
 */
async function readBack(d: ChangePasswordDeps, base: VaultInfo, sent: VaultInfo, keys: CachedSecrets): Promise<"ours" | "base" | "other" | "unknown"> {
  let last: "base" | "unknown" = "unknown";
  for (const ms of d.confirmDelaysMs ?? CONFIRM_DELAYS_MS) {
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    const live = await d.getInfo().catch(() => null);
    if (!live) { last = "unknown"; continue; }
    if (live.info.infoMac === base.infoMac) { last = "base"; continue; }   // the request may still land
    if (live.info.kdf.salt !== sent.kdf.salt) return "other";
    if (await fromCache(keys, asCrypto(live.info), d.seen()).then(() => true, () => false)) return "ours";
  }
  return last;
}

/** Returns the infoRev that was written. Throws ChangePasswordError; only UNCONFIRMED may have changed anything. */
export async function changeVaultPassword(d: ChangePasswordDeps, input: ChangePasswordInput): Promise<number> {
  try {
    assertNewPassphrase(input.next);
  } catch {
    throw new ChangePasswordError("WEAK_PASSWORD");
  }
  let got: Awaited<ReturnType<ChangePasswordDeps["getInfo"]>>;
  try {
    got = await d.getInfo();
  } catch (e) {
    if (!isRemoteError(e)) throw e;
    throw new ChangePasswordError(REFUSALS.has(e.code) ? "REFUSED" : "UNREACHABLE", e.code);
  }
  if (!got) throw new ChangePasswordError("REFUSED", "NOT_FOUND");
  const base = got.info;
  if (base.vaultId !== d.vaultId) throw new ChangePasswordError("TAMPERED");

  let keys: CachedSecrets;
  let made: VaultInfo;
  try {
    keys = await provenKeys(d, base, input.current);
    made = await changePassphraseFromCache(keys, asCrypto(base), d.seen(), input.next) as unknown as VaultInfo;
  } catch (e) {
    throw fromCrypto(e);
  }
  await selfCheck(base, made, input.next, keys, d.seen());
  if (!d.alive()) throw new ChangePasswordError("NOT_RUNNING");

  try {
    await d.updateInfo(made, got.etag);
  } catch (e) {
    const code = isRemoteError(e) ? e.code : undefined;
    if (code !== undefined && REFUSALS.has(code)) throw new ChangePasswordError("REFUSED", code);
    // A 412 can also be the answer to a repeat of our own write (a client or proxy that resent it).
    switch (await readBack(d, base, made, keys)) {
      case "ours": break;
      case "other": throw new ChangePasswordError("RACE");
      case "unknown": throw new ChangePasswordError("UNCONFIRMED", code);
      case "base":
        if (code === "PRECONDITION_FAILED") throw new ChangePasswordError("RACE");
        // A request that timed out may still be on its way.
        if (code === "TIMEOUT") throw new ChangePasswordError("UNCONFIRMED", code);
        throw new ChangePasswordError(code === "NETWORK" || code === "UNAVAILABLE" ? "UNREACHABLE" : "REFUSED", code);
    }
  }
  await d.onWritten?.(made);
  return made.infoRev;
}
