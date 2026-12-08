// session/tabStore.ts: this tab's sign-in kept across a reload (sessionStorage), voided by an explicit sign-out in any tab.
import {
  hash160, KeyPurpose, makeSession, publicKeyOf, randomBytes, SecurityLevel, SeedWallet, toBase58, type IdentityKeyInfo, type PlatformPort, type Session,
} from '@govhub/auth';
import { describe, expect, it, vi } from 'vitest';
import { createTabStore, LEFT_TTL_MS } from './tabStore.ts';

const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PROFILE = 'testnet:FORUM';
const zero = (b: Uint8Array) => b.every((x) => x === 0);

function memory(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
  };
}

const keyInfo = (id: number, securityLevel: number, priv: Uint8Array, o: Partial<IdentityKeyInfo> = {}): IdentityKeyInfo =>
  ({ id, purpose: KeyPurpose.AUTHENTICATION, securityLevel, type: 0, data: publicKeyOf(priv), disabled: false, bound: false, ...o }) as IdentityKeyInfo;

const SEED_ID = toBase58(randomBytes(32));
const KEY_ID = toBase58(randomBytes(32));
const WALLET_ID = toBase58(randomBytes(32));
const CONTRACT = toBase58(randomBytes(32));
const pasted = randomBytes(32);
const granted = randomBytes(32);

function chain(o: { walletKey?: Partial<IdentityKeyInfo> } = {}): Map<string, IdentityKeyInfo[]> {
  const w = SeedWallet.fromPhrase(PHRASE, 'testnet');
  const ids = new Map<string, IdentityKeyInfo[]>([
    [SEED_ID, [keyInfo(0, SecurityLevel.MASTER, w.identityKey(0, 0).privateKey), keyInfo(2, SecurityLevel.HIGH, w.identityKey(0, 2).privateKey)]],
    [KEY_ID, [keyInfo(1, SecurityLevel.CRITICAL, pasted)]],
    [WALLET_ID, [keyInfo(7, SecurityLevel.HIGH, granted, { bound: true, ...o.walletKey })]],
  ]);
  w.wipe();
  return ids;
}
function platform(ids = chain(), o: { failing?: boolean } = {}): () => Promise<PlatformPort> {
  const port = {
    network: 'testnet',
    identityKeys: async (id: string) => {
      if (o.failing) throw new Error('DAPI timed out');
      return ids.get(id) ?? null;
    },
    identityByUniqueKeyHash: async (h: Uint8Array) => {
      if (o.failing) throw new Error('DAPI timed out');
      for (const [id, keys] of ids) if (keys.some((k) => hash160(k.data).every((b, i) => b === h[i]))) return id;
      return null;
    },
    identitiesByNonUniqueKeyHash: async () => [],
  } as unknown as PlatformPort;
  return async () => port;
}

const seedSession = (source: 'seed' | 'passkey' = 'seed', credentialId?: Uint8Array): Session => {
  const wallet = SeedWallet.fromPhrase(PHRASE, 'testnet');
  return makeSession({ network: 'testnet', identityId: SEED_ID, identityIndex: 0, keyId: 2, securityLevel: SecurityLevel.HIGH, source, privateKey: wallet.identityKey(0, 2).privateKey, wallet, ...(credentialId && { credentialId }) });
};
const keySession = (): Session =>
  makeSession({ network: 'testnet', identityId: KEY_ID, identityIndex: null, keyId: 1, securityLevel: SecurityLevel.CRITICAL, source: 'key', privateKey: pasted.slice(), wallet: null });
const walletSession = (): Session =>
  makeSession({ network: 'testnet', identityId: WALLET_ID, identityIndex: null, keyId: 7, securityLevel: SecurityLevel.HIGH, source: 'wallet', privateKey: granted.slice(), wallet: null, boundContractId: CONTRACT });

/** A tab (its own sessionStorage) of a browser (one localStorage). */
function tabOf(shared: Storage, tab: Storage = memory(), now = () => Date.now(), navigation = () => 'reload') {
  const store = createTabStore(PROFILE, { tab, shared, now, navigation });
  return { tab, store, reload: (p = platform()) => (store.left(), store.restore(p)) };
}

describe('tabStore: a reload stays signed in', () => {
  it('a recovery-phrase sign-in comes back as the same seed session, checked on chain', async () => {
    const { store } = tabOf(memory());
    const s = seedSession();
    store.save(s);
    expect(store.has()).toBe(false); // an open page has nothing to restore
    store.left(); // pagehide
    s.end(); // the reload: the page's memory is gone
    expect(store.has()).toBe(true);
    const r = (await store.restore(platform()))!;
    expect(r).toMatchObject({ identityId: SEED_ID, keyId: 2, identityIndex: 0, source: 'seed' });
    expect(r.wallet && !r.wallet.wiped).toBe(true);
    r.end();
  });

  it('a pasted key and a passkey-opened seed come back with their source (and the passkey’s credential)', async () => {
    const shared = memory();
    const k = tabOf(shared);
    k.store.save(keySession());
    expect(await k.reload()).toMatchObject({ identityId: KEY_ID, keyId: 1, source: 'key', wallet: null });
    const p = tabOf(shared);
    const cred = randomBytes(32);
    p.store.save(seedSession('passkey', cred));
    const r = (await p.reload())!;
    expect(r.source).toBe('passkey');
    expect([...r.credentialId!]).toEqual([...cred]);
  });

  it('a Dash Wallet (App Connect) sign-in comes back bound to its contract, after checking the key is still the wallet’s', async () => {
    const t = tabOf(memory());
    t.store.save(walletSession());
    expect(await t.reload()).toMatchObject({ identityId: WALLET_ID, keyId: 7, source: 'wallet', boundContractId: CONTRACT, wallet: null });
  });

  it('a wallet key since disabled, unbound or replaced does not sign in, and is forgotten', async () => {
    for (const walletKey of [{ disabled: true }, { bound: false }, { data: publicKeyOf(randomBytes(32)) }]) {
      const t = tabOf(memory());
      t.store.save(walletSession());
      expect(await t.reload(platform(chain({ walletKey })))).toBeNull();
      expect(t.tab.data.size).toBe(0);
    }
  });

  it('a failed read keeps the copy for the next load (an outage is not a sign-out)', async () => {
    const t = tabOf(memory());
    t.store.save(keySession());
    expect(await t.reload(platform(chain(), { failing: true }))).toBeNull();
    expect(t.store.has()).toBe(true);
    expect(await t.reload()).toMatchObject({ identityId: KEY_ID });
  });

  it('a key no longer on the identity does not sign in, and is forgotten', async () => {
    const t = tabOf(memory());
    t.store.save(keySession());
    const ids = chain();
    ids.delete(KEY_ID);
    expect(await t.reload(platform(ids))).toBeNull();
    expect(t.tab.data.size).toBe(0);
  });

  it('a page loaded long after it was left (a closed tab reopened, the browser restoring its tabs) does not restore it, and drops it', async () => {
    let t = 0;
    const tab = tabOf(memory(), memory(), () => t);
    tab.store.save(keySession());
    tab.store.left();
    t += LEFT_TTL_MS + 1;
    expect(tab.store.has()).toBe(false);
    expect(await tab.store.restore(platform())).toBeNull();
    expect(tab.tab.data.size).toBe(0);
  });

  it('only a browser reload restores it: a closed tab reopened from history, or a new visit in the same tab, soon after, does not', async () => {
    for (const how of ['back_forward', 'navigate', 'prerender', '']) {
      const tab = tabOf(memory(), memory(), () => Date.now(), () => how);
      tab.store.save(keySession());
      tab.store.left();
      expect(tab.store.has()).toBe(false);
      expect(await tab.store.restore(platform())).toBeNull();
      expect(tab.tab.data.size).toBe(0);
    }
  });

  it('a page never left (a crash; a duplicated tab copying a live one) does not restore it; the back/forward cache does, whatever its age', async () => {
    let t = 0;
    const tab = tabOf(memory(), memory(), () => t);
    tab.store.save(keySession());
    expect(await tab.store.restore(platform())).toBeNull();
    tab.store.save(keySession());
    tab.store.left();
    t += 10 * LEFT_TTL_MS;
    expect(tab.store.has({ fromCache: true })).toBe(true);
    expect(await tab.store.restore(platform(), { fromCache: true })).toMatchObject({ identityId: KEY_ID });
  });
});

describe('tabStore: signing out', () => {
  it('an explicit sign-out forgets this tab’s copy and voids the copies other tabs saved before it', async () => {
    const shared = memory();
    const a = tabOf(shared);
    const b = tabOf(shared); // another tab, asleep in the back/forward cache: it never hears the sign-out
    a.store.save(keySession());
    b.store.save(keySession());
    b.store.left();
    a.store.signedOut();
    expect(a.tab.data.size).toBe(0);
    expect(b.store.has({ fromCache: true })).toBe(false);
    expect(await b.store.restore(platform(), { fromCache: true })).toBeNull();
    expect(b.tab.data.size).toBe(0);
  });

  it('a sign-out (in any tab) while a restore is being checked on chain: the restored session is ended, not returned', async () => {
    const shared = memory();
    const b = tabOf(shared);
    b.store.save(keySession());
    b.store.left();
    let resume!: () => void;
    const slow = async () => {
      await new Promise<void>((r) => (resume = r));
      return platform()();
    };
    const pending = b.store.restore(slow);
    await Promise.resolve();
    tabOf(shared).store.signedOut(); // another tab
    resume();
    expect(await pending).toBeNull();
    expect(b.tab.data.size).toBe(0);
  });

  it('the copy forgotten in this tab while it is checked (another tab signed out, heard here): not returned', async () => {
    const b = tabOf(memory());
    b.store.save(keySession());
    b.store.left();
    let resume!: () => void;
    const pending = b.store.restore(async () => {
      await new Promise<void>((r) => (resume = r));
      return platform()();
    });
    await Promise.resolve();
    b.store.forget();
    resume();
    expect(await pending).toBeNull();
  });

  it('a sign-in after a sign-out is kept (no clock involved: the clock going back changes nothing)', async () => {
    const shared = memory();
    let t = 1_000_000;
    const a = tabOf(shared, memory(), () => t);
    const b = tabOf(shared, memory(), () => t);
    b.store.save(keySession()); // saved with the clock ahead
    t -= 600_000; // corrected backwards
    a.store.signedOut();
    a.store.save(keySession());
    expect(await a.reload()).toMatchObject({ identityId: KEY_ID });
    b.store.left();
    expect(await b.store.restore(platform())).toBeNull();
  });

  it('another profile’s copy is its own', async () => {
    const shared = memory();
    const tab = memory();
    const mainnet = createTabStore('mainnet:FORUM', { tab, shared, navigation: () => 'reload' });
    const testnet = createTabStore(PROFILE, { tab, shared, navigation: () => 'reload' });
    testnet.save(keySession());
    mainnet.signedOut();
    testnet.left();
    expect(await testnet.restore(platform())).toMatchObject({ identityId: KEY_ID });
  });
});

describe('tabStore: what is kept', () => {
  it('only the identity, the key id and one secret, encoded; nothing for an ended session', () => {
    const { tab, store } = tabOf(memory());
    const s = keySession();
    s.end();
    store.save(s);
    expect(tab.data.size).toBe(0);
    store.save(seedSession());
    const e = JSON.parse([...tab.data.values()][0]!) as Record<string, unknown>;
    expect(Object.keys(e).sort()).toEqual(['entropy', 'epoch', 'identityId', 'identityIndex', 'keyId', 'source', 'v']);
  });

  it('a damaged or tampered entry is ignored and forgotten', async () => {
    const ok = { v: 2, epoch: 0, leftAt: Date.now(), identityIndex: null };
    for (const bad of [
      '{',
      '{"v":2}',
      JSON.stringify({ ...ok, source: 'key', identityId: KEY_ID, keyId: 1, privateKey: 'AAAA' }), // too short
      JSON.stringify({ ...ok, source: 'key', identityId: KEY_ID, keyId: 1, privateKey: 'AAAAA' }), // not base64
      JSON.stringify({ ...ok, source: 'wallet', identityId: WALLET_ID, keyId: 7, identityIndex: 0, entropy: 'AAAA' }), // a wallet seed
    ]) {
      const tab = memory();
      tab.setItem(`govhub.session.v2:${PROFILE}`, bad);
      const store = createTabStore(PROFILE, { tab, shared: memory(), navigation: () => 'reload' });
      expect(await store.restore(platform())).toBeNull();
      expect(tab.data.size).toBe(0);
    }
  });

  it('blocked storage keeps nothing and throws nothing', async () => {
    const blocked = { getItem: vi.fn(() => { throw new Error('SecurityError'); }), setItem: vi.fn(() => { throw new Error('SecurityError'); }), removeItem: vi.fn(() => { throw new Error('SecurityError'); }) };
    const store = createTabStore(PROFILE, { tab: blocked, shared: blocked });
    expect(() => store.save(keySession())).not.toThrow();
    expect(() => store.signedOut()).not.toThrow();
    expect(store.has()).toBe(false);
    expect(await store.restore(platform())).toBeNull();
  });

  it('the bytes it decodes are wiped when a restore fails', async () => {
    const { store, reload } = tabOf(memory());
    store.save(keySession());
    const ids = chain();
    ids.delete(KEY_ID);
    const fills: Uint8Array[] = [];
    const real = Uint8Array.prototype.fill;
    const spy = vi.spyOn(Uint8Array.prototype, 'fill').mockImplementation(function (this: Uint8Array, ...a: Parameters<Uint8Array['fill']>) {
      fills.push(this);
      return real.apply(this, a);
    });
    try {
      expect(await reload(platform(ids))).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(fills.some((b) => b.length === 32 && zero(b))).toBe(true);
  });
});
