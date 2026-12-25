import { expect, it } from 'vitest';
import { createApi } from '../src/api/server.ts';
import type { CoreRpc } from '../src/core/rpc.ts';
import { fixtureBridge } from './world.ts';

it('reports the new Core version in /v1/status after dashd is upgraded under a running bridge', async () => {
  const b = await fixtureBridge();
  let version = '/Dash Core:24.0.6/';
  let up = true;
  let versionReadable = true;
  (b as { rpc: CoreRpc }).rpc = {
    mnsyncStatus: async () => {
      if (!up) throw new Error('fetch failed');
      return { IsBlockchainSynced: true, IsSynced: true };
    },
    getNetworkInfo: async () => {
      if (!versionReadable) throw new Error('fetch failed');
      return { version: 0, subversion: version };
    },
    getIndexInfo: async () => ({ txindex: { synced: true, best_block_height: 1 } }),
  } as unknown as CoreRpc;
  const app = createApi(b);
  const core = async () => ((await (await app.request('/v1/status')).json()) as { core: { version: string | null; reachable: boolean } }).core;

  expect(await b.probeCore()).toBe(true);
  expect(await core()).toMatchObject({ reachable: true, version: '/Dash Core:24.0.6/' });

  up = false;
  expect(await b.probeCore()).toBe(false);
  expect(await core()).toMatchObject({ reachable: false, version: '/Dash Core:24.0.6/' });

  version = '/Dash Core:24.0.7/';
  up = true;
  versionReadable = false;
  expect(await b.probeCore()).toBe(true);
  expect(await core()).toMatchObject({ reachable: true, version: '/Dash Core:24.0.6/' });

  versionReadable = true;
  expect(await b.probeCore()).toBe(true);
  expect(await core()).toMatchObject({ reachable: true, version: '/Dash Core:24.0.7/' });
});
