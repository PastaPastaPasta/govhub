// A Core node that rejects the network's blocks (an outdated release after a fork) still answers RPC and says it is synced: the
// bridge flags its tip as stale by the tip block's age, in /v1/status and the container health check.
import { describe, expect, it } from 'vitest';
import { tipHealth } from '../src/bridge.ts';
import { createApi } from '../src/api/server.ts';
import type { CoreRpc } from '../src/core/rpc.ts';
import { nowS } from '../src/log.ts';
import { loadConfig } from '../src/config.ts';
import { fixtureBridge } from './world.ts';

describe('tipHealth', () => {
  it('is stale only past the limit, and never when the limit is 0 or the tip time is unknown', () => {
    expect(tipHealth(1000, 1000 + 3600, 3600)).toEqual({ tipAgeS: 3600, tipStale: false });
    expect(tipHealth(1000, 1000 + 3601, 3600)).toEqual({ tipAgeS: 3601, tipStale: true });
    expect(tipHealth(1000, 1000 + 99_999, 0)).toEqual({ tipAgeS: 99_999, tipStale: false });
    expect(tipHealth(null, 5000, 3600)).toEqual({ tipAgeS: null, tipStale: false });
    expect(tipHealth(2000, 1000, 3600)).toEqual({ tipAgeS: 0, tipStale: false });
  });

  it('defaults to an hour, off on regtest', () => {
    expect(loadConfig({ CORE_NETWORK: 'mainnet', PUBLISH: '0' }).core.staleTipSec).toBe(3600);
    expect(loadConfig({ CORE_NETWORK: 'regtest', PUBLISH: '0' }).core.staleTipSec).toBe(0);
    expect(loadConfig({ CORE_NETWORK: 'mainnet', PUBLISH: '0', CORE_STALE_TIP_S: '600' }).core.staleTipSec).toBe(600);
  });
});

describe('Core tip in /v1/status', () => {
  it('samples the tip on its own, reads each tip header once, and keeps ageing the last tip while Core is unreachable', async () => {
    const b = await fixtureBridge();
    const headers: string[] = [];
    let tip = { hash: 'aa'.repeat(32), time: nowS() - 26 * 3600 };
    let up = true;
    (b as { rpc: CoreRpc }).rpc = {
      getBlockCount: async () => {
        if (!up) throw new Error('fetch failed');
        return 1;
      },
      getBlockHash: async () => tip.hash,
      getBlockHeader: async (hash: string) => {
        headers.push(hash);
        return { hash, height: 1, time: tip.time, mediantime: tip.time, confirmations: 1 };
      },
    } as unknown as CoreRpc;
    const app = createApi(b);
    const status = async () => ((await (await app.request('/v1/status')).json()) as { core: { tipTime: number | null; tipAgeS: number | null; tipStale: boolean } }).core;

    expect(await status()).toMatchObject({ tipTime: null, tipAgeS: null, tipStale: false });

    await b.sampleTip();
    await b.sampleTip();
    expect(headers).toEqual(['aa'.repeat(32)]);
    const stale = await status();
    expect(stale.tipStale).toBe(true);
    expect(stale.tipAgeS).toBeGreaterThanOrEqual(26 * 3600);

    tip = { hash: 'bb'.repeat(32), time: nowS() - 60 };
    await b.sampleTip();
    expect(await status()).toMatchObject({ tipStale: false });

    // Core goes away: the last tip time stays and keeps ageing
    up = false;
    await b.sampleTip();
    expect((await status()).tipTime).toBe(tip.time);
  });
});

describe('refreshHeight', () => {
  it('commits a height only with its block hash, so a failed hash lookup is retried at the same height', async () => {
    const b = await fixtureBridge();
    let fail = true;
    (b.ingest as unknown as { rpc: CoreRpc }).rpc = {
      getBlockCount: async () => b.ingest.height + 1,
      getBlockHash: async () => {
        if (fail) throw new Error('fetch failed');
        return 'cc'.repeat(32);
      },
    } as unknown as CoreRpc;
    const before = b.ingest.height;
    b.ingest.tipHash = '';
    await expect(b.ingest.refreshHeight()).rejects.toThrow('fetch failed');
    expect(b.ingest.height).toBe(before);
    fail = false;
    expect(await b.ingest.refreshHeight()).toBe(before + 1);
    expect(b.ingest.tipHash).toBe('cc'.repeat(32));
  });
});
