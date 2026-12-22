// changeVaultPassword against a scripted remote: every way the write can end (design §4.11.1, §5.6.10),
// what is sent and what is not, and that errors carry codes only. The two-device run against the real
// server is in changePassword.e2e.test.ts.
import { beforeAll, describe, expect, it } from "vitest";
import { remoteError, type VaultInfo } from "@shuttle/protocol";
import { changePassphraseFromCache, createVault, markRebuild, unlock, type CachedSecrets, type Seen, type SxKeyring, type VaultInfo as CryptoVaultInfo } from "@shuttle/crypto";
import { changeVaultPassword, isChangePasswordError, type ChangePasswordDeps, type ChangePasswordError } from "../src/session/changePassword";
import { unlockLatest } from "../src/session/Session";
import { guardOutput } from "../../testkit/test/outputGuard";

const OLD = "throwaway old password";
const NEW = "throwaway new password";
const TIMEOUT = 60_000;
// design §7.2 H3: the console is scanned for these after the suite.
guardOutput({ name: "old password", value: OLD }, { name: "new password", value: NEW });
let base: VaultInfo;
let keys: CachedSecrets;
let ring: SxKeyring;

beforeAll(async () => {
  const v = await createVault(OLD);
  base = v.info as unknown as VaultInfo;
  keys = v.cache;
  ring = v.ring;
}, TIMEOUT);

const c = (i: VaultInfo) => i as unknown as CryptoVaultInfo;

/** A remote holding one vault-info. `onPut` decides what a PUT does; default: apply it. */
function remote(o: { onPut?(r: { live: VaultInfo }, sent: VaultInfo): void; reads?: Array<() => void>; deps?: Partial<ChangePasswordDeps> } = {}) {
  const r = { live: base, puts: [] as VaultInfo[], etags: [] as string[], reads: 0 };
  const deps: ChangePasswordDeps = {
    vaultId: base.vaultId, keys: () => keys, seen: () => ({ epoch: 1, infoRev: 1, activeKv: 1, maxSeq: 5 }), alive: () => true, confirmDelaysMs: [0, 5, 5],
    getInfo: async () => { o.reads?.[r.reads++]?.(); return { info: r.live, etag: `"${r.live.infoMac.slice(0, 8)}"` }; },
    updateInfo: async (info, etag) => {
      r.puts.push(info);
      r.etags.push(etag);
      if (o.onPut) o.onPut(r, info);
      else r.live = info;
    },
    ...o.deps,
  };
  return { r, deps };
}

const fails = async (p: Promise<unknown>): Promise<ChangePasswordError> => {
  const e = await p.then(() => null, (x: unknown) => x);
  if (!isChangePasswordError(e)) throw new Error(`expected a ChangePasswordError, got ${String(e)}`);
  for (const s of [OLD, NEW, ...Object.values(keys.kvs)]) expect(`${e.message} ${e.stack ?? ""} ${JSON.stringify(e)}`).not.toContain(s);
  return e;
};

describe("changing the encryption password", () => {
  it("works with the current password and without it; the vault keys stay the same", async () => {
    for (const current of [OLD, null]) {
      const { r, deps } = remote();
      expect(await changeVaultPassword(deps, { current, next: NEW })).toBe(2);
      expect(r.puts).toHaveLength(1);
      expect(r.etags).toEqual([`"${base.infoMac.slice(0, 8)}"`]);
      expect((await unlock(NEW, c(r.live), null)).cache).toEqual(keys);
      await expect(unlock(OLD, c(r.live), null)).rejects.toMatchObject({ code: "WrongPassphrase" });
    }
  }, TIMEOUT);

  it("sends nothing when the input, the keys or the vault-info are not right", async () => {
    const seen = (infoRev: number): Seen => ({ epoch: 1, infoRev, activeKv: 1, maxSeq: 5 });
    const cases: Array<[string, string | null, string, Partial<ChangePasswordDeps>]> = [
      ["WEAK_PASSWORD", OLD, "short", {}],
      ["WRONG_PASSWORD", "not the password", NEW, {}],
      ["WRONG_PASSWORD", "", NEW, {}],
      ["NO_KEYS", null, NEW, { keys: () => null }],
      ["CORRUPT", OLD, NEW, { keys: () => ({ ...keys, kvs: { 1: "A".repeat(43) } }) }],
      ["ROLLBACK", OLD, NEW, { seen: () => seen(2) }],
      ["ROLLBACK", null, NEW, { seen: () => seen(2) }],
      ["TAMPERED", null, NEW, { getInfo: async () => ({ info: { ...base, epoch: 3 }, etag: '"x"' }) }],
      ["TAMPERED", null, NEW, { vaultId: "AAAAAAAAAAAAAAAAAAAAAA" }],
      ["REFUSED", null, NEW, { getInfo: async () => null }],
      ["UNREACHABLE", null, NEW, { getInfo: async () => { throw remoteError("NETWORK", "down"); } }],
      ["REFUSED", null, NEW, { getInfo: async () => { throw remoteError("REVOKED", "gone"); } }],
      ["NOT_RUNNING", null, NEW, { alive: () => false }],
    ];
    for (const [code, current, next, deps] of cases) {
      const x = remote({ deps });
      expect((await fails(changeVaultPassword(x.deps, { current, next }))).code, code).toBe(code);
      expect(x.r.puts, code).toHaveLength(0);
    }
    // The self-check runs on the finished vault-info: here `seen` moves on after it was built.
    let n = 0;
    const x = remote({ deps: { seen: () => seen(++n > 1 ? 99 : 1) } });
    expect((await fails(changeVaultPassword(x.deps, { current: null, next: NEW }))).code).toBe("SELF_CHECK");
    expect(x.r.puts).toHaveLength(0);
  }, TIMEOUT);

  it("counts a lost answer as done when the new vault-info is there", async () => {
    for (const code of ["TIMEOUT", "NETWORK", "UNAVAILABLE", "PROTOCOL", "PRECONDITION_FAILED"] as const) {
      const { r, deps } = remote({ onPut: (s, sent) => { s.live = sent; throw remoteError(code, "x"); } });
      expect(await changeVaultPassword(deps, { current: null, next: NEW }), code).toBe(2);
      expect(r.puts).toHaveLength(1);
    }
    // It lands only after the first read-back.
    const late = remote({ onPut: () => { throw remoteError("TIMEOUT", "x"); }, reads: [() => undefined, () => undefined, () => { late.r.live = late.r.puts[0]!; }] });
    expect(await changeVaultPassword(late.deps, { current: null, next: NEW })).toBe(2);
    // Another device wrote on top of it (a rebuild keeps the wrapped keys).
    const over = remote({ onPut: (s, sent) => { s.live = sent; throw remoteError("TIMEOUT", "x"); }, reads: [] });
    const put = over.deps.updateInfo;
    over.deps.updateInfo = async (info, etag) => {
      const next = await markRebuild(ring, c(info)) as unknown as VaultInfo;
      return put(info, etag).finally(() => { over.r.live = next; });
    };
    expect(await changeVaultPassword(over.deps, { current: null, next: NEW })).toBe(2);
  }, TIMEOUT);

  it("tells a race, an unchanged vault and an unknown outcome apart", async () => {
    const theirs = await changePassphraseFromCache(keys, c(base), null, "the other device's choice") as unknown as VaultInfo;
    const run = async (code: Parameters<typeof remoteError>[0], after?: VaultInfo | "down") => {
      const x = remote({ onPut: (s) => { if (after && after !== "down") s.live = after; throw remoteError(code, "x"); } });
      if (after === "down") {
        const get = x.deps.getInfo;
        let n = 0;
        x.deps.getInfo = () => (n++ === 0 ? get() : Promise.reject(remoteError("NETWORK", "down")));
      }
      const e = await fails(changeVaultPassword(x.deps, { current: null, next: NEW }));
      expect(x.r.puts).toHaveLength(1);
      return e.code;
    };
    expect(await run("PRECONDITION_FAILED", theirs)).toBe("RACE");
    expect(await run("TIMEOUT", theirs)).toBe("RACE");
    expect(await run("NETWORK")).toBe("UNREACHABLE");
    expect(await run("SERVER")).toBe("REFUSED");
    expect(await run("RATE_LIMITED")).toBe("REFUSED");
    expect(await run("TIMEOUT")).toBe("UNCONFIRMED");
    expect(await run("NETWORK", "down")).toBe("UNCONFIRMED");
    // A vault-info that carries our salt but does not verify proves nothing.
    const x = remote({ onPut: (s, sent) => { s.live = { ...sent, epoch: 9 }; throw remoteError("TIMEOUT", "x"); } });
    expect((await fails(changeVaultPassword(x.deps, { current: null, next: NEW }))).code).toBe("UNCONFIRMED");
  }, TIMEOUT);
});

describe("unlocking after a change on another device", () => {
  it("uses the newer vault-info of the server, and the known one when offline or when the server has nothing newer", async () => {
    const newer = await changePassphraseFromCache(keys, c(base), null, NEW) as unknown as VaultInfo;
    const go = (pass: string, have: VaultInfo, live: () => Promise<VaultInfo | null>) => unlockLatest(pass, have, null, live, 1000).then((u) => u.cache);
    expect(await go(NEW, base, async () => newer)).toEqual(keys);
    await expect(go(OLD, base, async () => newer)).rejects.toMatchObject({ code: "WrongPassphrase" });
    expect(await go(OLD, base, async () => { throw new Error("offline"); })).toEqual(keys);
    expect(await go(NEW, newer, async () => base)).toEqual(keys);
    expect(await go(OLD, base, async () => null)).toEqual(keys);
  }, TIMEOUT);
});
