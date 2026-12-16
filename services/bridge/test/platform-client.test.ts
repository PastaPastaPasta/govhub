// PlatformClient without a network: the PV13 query lint on every bridge query, and the protocol version taken from proved metadata
// (the SDK's own version() can lag it), which decides the create id rule.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PlatformClient } from '../src/publish/platform.ts';

const CONTRACT = '3ueAfbVe8LvCxYWk7bKvXxc5uHe7E1TDJHzN3k3ZDehZ';
const IDENTITY = '9CVk5ytx8oD7WQq3R2s3PxDbpT5Skg13Xjbh2tTdmnbv';

function fakeClient(o: { sdkVersion: number; queryPv?: number; noncePv?: number }) {
  const sent: unknown[] = [];
  const createdIds: Uint8Array[] = [];
  const sdk = {
    version: () => o.sdkVersion,
    documents: {
      queryWithProof: async (req: unknown) => (sent.push(req), { data: new Map(), metadata: { protocolVersion: o.queryPv ?? o.sdkVersion } }),
      query: async (req: unknown) => (sent.push(req), new Map()),
      create: async ({ document }: { document: { $id: Uint8Array } }) => (createdIds.push(document.$id), { id: { toString: () => 'id' } }),
    },
    identities: { contractNonceWithProof: async () => ({ data: 1n, metadata: { protocolVersion: o.noncePv ?? o.sdkVersion } }) },
  };
  const w = { Document: { fromObject: (obj: unknown) => obj }, PlatformVersion: { latest: () => ({}) } };
  const c = new PlatformClient('mainnet', CONTRACT);
  Object.assign(c as unknown as Record<string, unknown>, { sdk, w, connected: true, identityId: IDENTITY });
  return { c, sent, createdIds };
}

describe('PlatformClient queries pass the PV13 lint', () => {
  it('sends the publisher shapes (G8, G8b, G1, G5b)', async () => {
    const { c, sent } = fakeClient({ sdkVersion: 13 });
    await c.query('talliesSet', { where: [['page', '>=', 0]], orderBy: [['page', 'asc']], limit: 8 });
    await c.query('talliesSet', { where: [['page', '==', 0]], limit: 2 });
    await c.query('proposal', { where: [['govHash', '==', Buffer.alloc(32, 1).toString('base64')]], limit: 2 });
    await c.query('tally', { where: [['govHash', '==', Buffer.alloc(32, 1).toString('base64')]], limit: 2 });
    expect(sent).toHaveLength(4);
  });

  it('refuses a shape PV13 would answer with a silent [] (or rc.8 could not verify) before it reaches the network', async () => {
    const { c, sent } = fakeClient({ sdkVersion: 13 });
    await expect(c.query('proposal', { where: [['govHash', '==', 'abcd'.repeat(16)]] })).rejects.toThrow(/PV13 query rules.*R6/);
    await expect(c.query('cycle', { where: [['superblockHeight', '>', 0]], orderBy: [['superblockHeight', 'desc']], startAfter: IDENTITY })).rejects.toThrow(/R8/);
    await expect(c.query('tally', { where: [['asOfHeight', '>', 0]], orderBy: [['asOfHeight', 'asc']] })).rejects.toThrow(/R1/);
    expect(sent).toHaveLength(0);
  });
});

describe('PlatformClient protocol version comes from proved metadata', () => {
  it('a proved query reporting 14 lifts the version above an SDK that still says 13', async () => {
    const { c } = fakeClient({ sdkVersion: 13, queryPv: 14 });
    expect(c.protocolVersion).toBe(13);
    await c.query('talliesSet', { where: [['page', '==', 0]], limit: 2 });
    expect(c.protocolVersion).toBe(14);
  });

  it('create derives the PV13 id on PV13 and leaves it to the SDK (zero id) once a proved read shows PV14', async () => {
    const pv13 = fakeClient({ sdkVersion: 13, noncePv: 13 });
    await pv13.c.create('cycle', {});
    expect(pv13.createdIds[0]!.some((b) => b !== 0)).toBe(true);
    const pv14 = fakeClient({ sdkVersion: 13, noncePv: 14 });
    await pv14.c.create('cycle', {});
    expect(pv14.createdIds[0]!.every((b) => b === 0)).toBe(true);
  });
});

describe('PlatformClient recovers from a nonce cache that ran ahead of Platform (40204)', () => {
  // The SDK's cache as in rs-sdk: the next nonce is max(cached, Platform) + 1, refreshIdentityNonce keeps the cached value, and
  // Platform refuses a nonce more than 24 ahead. Only a new instance (empty cache) takes Platform's nonce again.
  function world(chainNonce: bigint, cachedNonce: bigint) {
    const chain = { nonce: chainNonce };
    let instances = 0;
    const makeSdk = (start: bigint | null) => {
      let cached = start;
      return {
        connect: async () => {},
        version: () => 15,
        contracts: { fetchWithProof: async () => ({ data: {}, metadata: { protocolVersion: 15 } }) },
        wasm: { refreshIdentityNonce: async () => {} },
        documents: {
          replace: async () => {
            const next = (cached !== null && cached > chain.nonce ? cached : chain.nonce) + 1n;
            cached = next;
            if (next > chain.nonce + 24n) throw new Error(`The current identity nonce is ${chain.nonce}, we are setting ${next}, error is nonce too far in future [code 40204]`);
            chain.nonce = next;
          },
        },
      };
    };
    const w = {
      EvoSDK: { mainnetTrusted: () => (instances++, makeSdk(null)) },
      Document: { fromObject: (obj: unknown) => obj },
    };
    const c = new PlatformClient('mainnet', CONTRACT);
    Object.assign(c as unknown as Record<string, unknown>, { sdk: makeSdk(cachedNonce), w, connected: true, identityId: IDENTITY });
    return { c, chain, instances: () => instances };
  }

  afterEach(() => vi.useRealTimers());

  it('a replace refused with 40204 swaps in a new SDK instance and lands with the next Platform nonce', async () => {
    vi.useFakeTimers();
    const { c, chain, instances } = world(838n, 1476n);
    const run = c.withRetries('replace talliesSet 0 r557', () => c.replace('talliesSet', CONTRACT, 557, {}));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await run).toEqual({ value: undefined, attempts: 2 });
    expect(chain.nonce).toBe(839n);
    expect(instances()).toBe(1);
  });

  it('concurrent 40204s share one swap, and another waits 30 s', async () => {
    vi.useFakeTimers();
    const { c, instances } = world(838n, 1476n);
    await Promise.all([c.resetNonceCache(), c.resetNonceCache(), c.resetNonceCache()]);
    expect(instances()).toBe(1);
    await c.resetNonceCache();
    expect(instances()).toBe(1);
    vi.advanceTimersByTime(30_000);
    await c.resetNonceCache();
    expect(instances()).toBe(2);
  });
});
