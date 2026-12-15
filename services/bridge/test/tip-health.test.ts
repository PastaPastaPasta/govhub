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
  it('reads the tip block time once per tip and reports its age and staleness', async () => {
    const b = await fixtureBridge();
    const headers: string[] = [];
    let tipTime = nowS() - 26 * 3600;
    (b as { rpc: CoreRpc }).rpc = {
      getBlockHeader: async (hash: string) => {
        headers.push(hash);
        return { hash, height: 1, time: tipTime, mediantime: tipTime, confirmations: 1 };
      },
    } as unknown as CoreRpc;
    const app = createApi(b);
    const status = async () => ((await (await app.request('/v1/status')).json()) as { core: { tipTime: number | null; tipAgeS: number | null; tipStale: boolean } }).core;

    expect(await status()).toMatchObject({ tipTime: null, tipAgeS: null, tipStale: false });

    b.ingest.tipHash = 'aa'.repeat(32);
    await b.checkTip();
    await b.checkTip();
    expect(headers).toEqual(['aa'.repeat(32)]);
    const stale = await status();
    expect(stale.tipStale).toBe(true);
    expect(stale.tipAgeS).toBeGreaterThanOrEqual(26 * 3600);

    tipTime = nowS() - 60;
    b.ingest.tipHash = 'bb'.repeat(32);
    await b.checkTip();
    expect(await status()).toMatchObject({ tipStale: false });
  });
});
