// This tab's sign-in, kept across a reload (sessionStorage: per tab, cleared by the browser when the tab closes).
//  - One entry per profile (Platform network + forum contract): what tabShare.ts hands another tab (a seed's entropy, else the key),
//    or a wallet (App Connect) grant's key, which the other tabs never get. A restored entry signs in again through the normal
//    sign-in path, checked on chain (a wallet key: still on the identity, enabled, bound, and this key).
//  - Only a reload restores it: a load the browser reports as a reload (Navigation Timing `type`), within LEFT_TTL_MS of the
//    `pagehide` that stamped the entry. Any other load drops it: a tab reopened from the browser's history ("reopen closed tab"),
//    tabs restored when the browser starts, a crash (no stamp), a duplicated tab (it copies sessionStorage while the original still
//    runs: no stamp), or a new navigation to the site in the same tab. A page shown again from the back/forward cache restores it
//    whatever its age: such a page never outlives its tab.
//  - An explicit sign-out removes it in the tab that signs out and in every open tab that hears it (tabShare.ts), and raises a
//    sign-out epoch in localStorage (a counter, no secret, no clock): an entry saved under an older epoch is never restored, also in a
//    tab that missed the message (asleep in the back/forward cache), nor is a restore that was under way when it rose.
//  - The masternode keyring's lock is not kept: a reloaded tab starts locked and opens it only when an open tab says unlocked.
// The material is never logged; bytes decoded from an entry are wiped once used. The browser may write sessionStorage to disk (see
// docs/privacy.md).
import { fromBase64, makeSession, privateKeyMatches, SignInError, toBase64, wipe, type PlatformPort, type Session, type SessionSource } from '@govhub/auth';
import { rebuild as rebuildShared, type Material } from './tabShare.ts';

const KEY = 'govhub.session.v2:';
const EPOCH = 'govhub.signOutEpoch:';
/** How long after leaving a page its reload may still restore the sign-in. */
export const LEFT_TTL_MS = 30_000;
const SOURCES: readonly SessionSource[] = ['seed', 'key', 'passkey', 'wallet'];
const BASE58_ID = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface Entry {
  v: 2;
  /** the sign-out epoch it was saved under */
  epoch: number;
  /** ms: when the page was left (pagehide); absent while it is open */
  leftAt?: number;
  source: SessionSource;
  identityId: string;
  keyId: number;
  identityIndex: number | null;
  /** base64 BIP39 entropy (seed sessions, also passkey-opened seeds) */
  entropy?: string;
  /** base64 sign-in key (key, passkey-opened key and wallet sessions) */
  privateKey?: string;
  credentialId?: string;
  /** wallet sessions: the contract its key is bound to (writes elsewhere are refused before they are sent) */
  boundContractId?: string;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Storage may be blocked (site data off): every access is inside a try, and a blocked store keeps nothing. */
const tabStorage = (): Store | null => {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
};
/** How this page was loaded (Navigation Timing): 'reload', 'navigate', 'back_forward' or 'prerender'; '' when unknown. */
const navigationType = (): string => {
  try {
    return (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type ?? '';
  } catch {
    return '';
  }
};
const sharedStorage = (): Store | null => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

export interface TabStore {
  /** Keeps `s` for this tab (replacing what was kept). Sessions that cannot be rebuilt (ended) are not kept. */
  save(s: Session): void;
  /** Whether this tab kept a sign-in it may restore now (not decoded: the first render shows "restoring" rather than "Sign in"). */
  has(o?: { fromCache?: boolean }): boolean;
  /** `pagehide`: stamps the entry with the time (only a reload soon after may restore it). */
  left(): void;
  /** Forgets this tab's copy (another tab signed out, a wallet key disabled, a restore that can no longer sign in). */
  forget(): void;
  /** Explicit sign-out: forgets this tab's copy and voids every copy saved before now, in any tab. */
  signedOut(): void;
  /**
   * The kept session signed in again (checked on chain), or null: none, voided, left too long ago, or it no longer signs in (then
   * forgotten). `fromCache`: the page came back from the back/forward cache (no time limit).
   */
  restore(platform: () => Promise<PlatformPort>, o?: { fromCache?: boolean }): Promise<Session | null>;
}

export function createTabStore(profile: string, o: { tab?: Store | null; shared?: Store | null; now?: () => number; navigation?: () => string } = {}): TabStore {
  const navigation = o.navigation ?? navigationType;
  const tab = o.tab === undefined ? tabStorage() : o.tab;
  const shared = o.shared === undefined ? sharedStorage() : o.shared;
  const now = o.now ?? Date.now;
  const key = KEY + profile;
  const epochKey = EPOCH + profile;
  const epoch = () => {
    try {
      const v = Number(shared?.getItem(epochKey) ?? 0);
      return Number.isSafeInteger(v) && v >= 0 ? v : 0;
    } catch {
      return 0;
    }
  };
  const forget = () => {
    try {
      tab?.removeItem(key);
    } catch {
      /* blocked: nothing was kept */
    }
  };
  const read = (): Entry | null => {
    let raw: string | null;
    try {
      raw = tab?.getItem(key) ?? null;
    } catch {
      return null;
    }
    return raw ? parseEntry(raw) : null;
  };
  /** Saved under the current epoch, and either shown again from the back/forward cache or reloaded (a browser reload) soon after it was left. */
  const fresh = (e: Entry, fromCache: boolean) =>
    e.epoch === epoch() && (fromCache || (navigation() === 'reload' && e.leftAt !== undefined && Math.abs(now() - e.leftAt) <= LEFT_TTL_MS));
  /** The entry, if this load may restore it; otherwise it is dropped. */
  const usable = (fromCache: boolean): Entry | null => {
    const e = read();
    if (!e || !fresh(e, fromCache)) {
      forget();
      return null;
    }
    return e;
  };

  return {
    save(s) {
      const e = entryOf(s, epoch());
      if (!e) return forget();
      try {
        tab?.setItem(key, JSON.stringify(e));
      } catch {
        forget(); // full or blocked: a reload signs out, as before
      }
    },
    has(opts) {
      const e = read();
      return !!e && fresh(e, !!opts?.fromCache);
    },
    left() {
      const e = read();
      if (!e) return;
      try {
        tab?.setItem(key, JSON.stringify({ ...e, leftAt: now() }));
      } catch {
        forget();
      }
    },
    forget,
    signedOut() {
      forget();
      try {
        shared?.setItem(epochKey, String(epoch() + 1));
      } catch {
        /* blocked: the open tabs still hear the sign-out */
      }
    },
    async restore(platform, opts) {
      const e = usable(!!opts?.fromCache);
      if (!e) return null;
      let s: Session;
      try {
        s = await rebuild(e, await platform());
      } catch (err) {
        // it no longer signs in (key disabled or replaced, identity gone, damaged): forgotten. A failed read keeps it for a reload.
        if (err instanceof SignInError) forget();
        return null;
      }
      // signed out (here or in another tab) while it was being checked
      if (e.epoch !== epoch() || !read()) {
        s.end();
        forget();
        return null;
      }
      return s;
    },
  };
}

function entryOf(s: Session, epoch: number): Entry | null {
  if (s.ended) return null;
  const base = { v: 2 as const, epoch, source: s.source, identityId: s.identityId, keyId: s.keyId, ...(s.credentialId && { credentialId: toBase64(s.credentialId) }) };
  if (s.source === 'wallet') return { ...base, identityIndex: null, privateKey: toBase64(s.privateKey), ...(s.boundContractId && { boundContractId: s.boundContractId }) };
  if (s.wallet && s.identityIndex !== null) {
    if (s.wallet.wiped) return null;
    const entropy = s.wallet.entropy();
    try {
      return { ...base, identityIndex: s.identityIndex, entropy: toBase64(entropy) };
    } finally {
      wipe(entropy);
    }
  }
  return { ...base, identityIndex: null, privateKey: toBase64(s.privateKey) };
}

const isIndex = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0 && (x as number) < 0x80000000;
const isB64 = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(x);

function parseEntry(raw: string): Entry | null {
  let x: Record<string, unknown>;
  try {
    x = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof x !== 'object' || x === null || x.v !== 2 || !Number.isSafeInteger(x.epoch) || (x.epoch as number) < 0) return null;
  if (x.leftAt !== undefined && (typeof x.leftAt !== 'number' || !Number.isFinite(x.leftAt))) return null;
  const { source, identityId, keyId, identityIndex, entropy, privateKey, credentialId, boundContractId } = x;
  if (!SOURCES.includes(source as SessionSource) || typeof identityId !== 'string' || !BASE58_ID.test(identityId) || !isIndex(keyId)) return null;
  if (credentialId !== undefined && !isB64(credentialId)) return null;
  if (boundContractId !== undefined && (typeof boundContractId !== 'string' || !BASE58_ID.test(boundContractId))) return null;
  // exactly one secret: a seed (with its identity index) or a key; a wallet grant is always a key
  const seed = isB64(entropy) && privateKey === undefined && isIndex(identityIndex) && source !== 'wallet';
  const key = isB64(privateKey) && entropy === undefined && identityIndex === null;
  return seed || key ? (x as unknown as Entry) : null;
}

const bytes = (b64: string, ...lengths: number[]): Uint8Array => {
  let b: Uint8Array;
  try {
    b = fromBase64(b64);
  } catch {
    throw new SignInError('The kept sign-in is damaged.');
  }
  if (!lengths.includes(b.length)) {
    wipe(b);
    throw new SignInError('The kept sign-in is damaged.');
  }
  return b;
};

/** Signs in with the entry: a wallet key checked against the identity on chain, else as tabShare.ts rebuilds a handed-over session. */
async function rebuild(e: Entry, port: PlatformPort): Promise<Session> {
  const credentialId = e.credentialId ? bytes(e.credentialId, ...Array.from({ length: 240 }, (_, i) => i + 16)) : undefined;
  if (e.source === 'wallet') {
    const privateKey = bytes(e.privateKey!, 32);
    try {
      const keys = await port.identityKeys(e.identityId);
      const k = keys?.find((x) => x.id === e.keyId);
      if (!k || k.disabled || !k.bound || !privateKeyMatches(privateKey, k)) throw new SignInError('The wallet no longer lets this key sign in.');
      return makeSession({ network: port.network, identityId: e.identityId, identityIndex: null, keyId: k.id, securityLevel: k.securityLevel, source: 'wallet', privateKey, wallet: null, boundContractId: e.boundContractId });
    } catch (err) {
      wipe(privateKey);
      throw err;
    }
  }
  const base = { source: e.source, identityId: e.identityId, keyId: e.keyId, ...(credentialId && { credentialId }) };
  const m: Material = e.entropy ? { ...base, identityIndex: e.identityIndex, entropy: bytes(e.entropy, 16, 32) } : { ...base, identityIndex: null, privateKey: bytes(e.privateKey!, 32) };
  try {
    return await rebuildShared(m, port);
  } catch (err) {
    wipe(m.entropy, m.privateKey, m.credentialId);
    throw err;
  }
}
