// This tab's sign-in, kept across a reload. The browser keeps sessionStorage per tab and clears it when the tab closes, so a reload
// (or a page restored from the back/forward cache) comes back signed in, and closing the tab or the browser still signs out. A browser
// set to restore its tabs on start may restore this with them, as it restores the tabs themselves.
//  - One entry per profile (Platform network + forum contract): what tabShare.ts hands another tab (a seed's entropy, else the key),
//    plus a wallet (App Connect) grant's key, which the other tabs never get. A restored entry signs in again through the normal
//    sign-in path, checked on chain (a wallet key: still on the identity, enabled, bound, and this key).
//  - An explicit sign-out removes it in the tab that signs out and in every open tab that hears it (tabShare.ts), and marks the time
//    in localStorage (`signedOutAt`, no secret): an entry saved before it is never restored, so a tab that missed the message (asleep
//    in the back/forward cache) stays signed out too.
//  - The masternode keyring's lock is not kept: a reloaded tab starts locked and opens it only when an open tab says unlocked.
// The material is never logged; bytes decoded from an entry are wiped once used.
import { fromBase64, makeSession, privateKeyMatches, SignInError, toBase64, wipe, type PlatformPort, type Session, type SessionSource } from '@govhub/auth';
import { rebuild as rebuildShared, type Material } from './tabShare.ts';

const KEY = 'govhub.session.v1:';
const SIGNED_OUT = 'govhub.signedOutAt:';
const SOURCES: readonly SessionSource[] = ['seed', 'key', 'passkey', 'wallet'];
const BASE58_ID = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

interface Entry {
  v: 1;
  /** ms: when it was saved (an explicit sign-out after this time voids it) */
  at: number;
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
  /** Whether this tab kept a sign-in (not read further: the first render shows "restoring" rather than "Sign in" for it). */
  has(): boolean;
  /** Forgets this tab's copy (a wallet key disabled, a restore that can no longer sign in). */
  forget(): void;
  /** Explicit sign-out: forgets this tab's copy and voids every copy saved before now, in any tab. */
  signedOut(): void;
  /** The kept session signed in again (checked on chain), or null: none, voided, or it no longer signs in (then forgotten). */
  restore(platform: () => Promise<PlatformPort>): Promise<Session | null>;
}

export function createTabStore(profile: string, o: { tab?: Store | null; shared?: Store | null; now?: () => number } = {}): TabStore {
  const tab = o.tab === undefined ? tabStorage() : o.tab;
  const shared = o.shared === undefined ? sharedStorage() : o.shared;
  const now = o.now ?? Date.now;
  const key = KEY + profile;
  const outKey = SIGNED_OUT + profile;
  const signedOutAt = () => {
    try {
      const v = Number(shared?.getItem(outKey));
      return Number.isFinite(v) ? v : 0;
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

  return {
    save(s) {
      const e = entryOf(s, Math.max(now(), signedOutAt() + 1));
      if (!e) return forget();
      try {
        tab?.setItem(key, JSON.stringify(e));
      } catch {
        forget(); // full or blocked: a reload signs out, as before
      }
    },
    has() {
      try {
        return !!tab?.getItem(key);
      } catch {
        return false;
      }
    },
    forget,
    signedOut() {
      forget();
      try {
        shared?.setItem(outKey, String(Math.max(now(), signedOutAt() + 1)));
      } catch {
        /* blocked: the open tabs still hear the sign-out */
      }
    },
    async restore(platform) {
      let raw: string | null;
      try {
        raw = tab?.getItem(key) ?? null;
      } catch {
        return null;
      }
      if (!raw) return null;
      const e = parseEntry(raw);
      if (!e || e.at <= signedOutAt()) {
        forget();
        return null;
      }
      try {
        return await rebuild(e, await platform());
      } catch (err) {
        // it no longer signs in (key disabled or replaced, identity gone): forgotten. A failed read keeps it for the next load.
        if (err instanceof SignInError) forget();
        return null;
      }
    },
  };
}

function entryOf(s: Session, at: number): Entry | null {
  if (s.ended) return null;
  const base = { v: 1 as const, at, source: s.source, identityId: s.identityId, keyId: s.keyId, ...(s.credentialId && { credentialId: toBase64(s.credentialId) }) };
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
  if (typeof x !== 'object' || x === null || x.v !== 1 || typeof x.at !== 'number' || !Number.isFinite(x.at)) return null;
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
  const b = fromBase64(b64);
  if (!lengths.includes(b.length)) {
    wipe(b);
    throw new SignInError('The kept sign-in is damaged.');
  }
  return b;
};

/** Signs in with the entry: a wallet key checked against the identity on chain, else as tabShare.ts rebuilds a handed-over session. */
async function rebuild(e: Entry, port: PlatformPort): Promise<Session> {
  const credentialId = e.credentialId ? fromBase64(e.credentialId) : undefined;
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
