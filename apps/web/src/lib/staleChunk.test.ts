// A tab older than the current deploy: its missing code chunks are recognised in every browser's wording, and the automatic reload
// happens once, never in a loop.
import { describe, expect, it, vi } from 'vitest';
import { chunkIsGone, isStaleChunkError, reloadOnce } from './staleChunk.ts';

function memStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

describe('stale chunks', () => {
  it.each([
    'Failed to fetch dynamically imported module: https://gov.dashhq.org/assets/watch-BICwK73i.js',
    'Importing a module script failed.',
    'error loading dynamically imported module: https://gov.dashhq.org/assets/x.js',
    'Unable to preload CSS for /assets/x.css',
  ])('recognises %s', (m) => {
    expect(isStaleChunkError(new TypeError(m))).toBe(true);
    expect(isStaleChunkError(m)).toBe(true);
  });

  it('leaves other errors alone', () => {
    for (const m of ['Failed to fetch', 'Failed to fetch identity: not found', 'timed out', '']) expect(isStaleChunkError(new Error(m))).toBe(false);
    expect(isStaleChunkError(null)).toBe(false);
  });

  it('reloads once, then not again within a minute', () => {
    const s = memStorage();
    const reload = vi.fn();
    expect(reloadOnce(s, 1_000_000, reload)).toBe(true);
    expect(reloadOnce(s, 1_030_000, reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadOnce(s, 1_100_000, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload when storage is blocked (no guard against a loop)', () => {
    const reload = vi.fn();
    const blocked = {
      getItem: () => {
        throw new DOMException('denied', 'SecurityError');
      },
      setItem: () => {},
    };
    expect(reloadOnce(blocked, 1, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('acts only when the chunk is really gone, not on a network blip', async () => {
    const e = new TypeError('Failed to fetch dynamically imported module: https://gov.dashhq.org/assets/watch-BICwK73i.js');
    const answer = (status: number, type = 'text/javascript') => (async () => new Response(null, { status, headers: { 'content-type': type } })) as unknown as typeof fetch;
    expect(await chunkIsGone(e, answer(404))).toBe(true);
    // the Pages 404 page served with 200 by some caches is HTML, not code
    expect(await chunkIsGone(e, answer(200, 'text/html; charset=utf-8'))).toBe(true);
    expect(await chunkIsGone(e, answer(200))).toBe(false);
    const offline = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    expect(await chunkIsGone(e, offline)).toBe(false);
    // Safari names no URL: the online flag decides
    expect(await chunkIsGone(new TypeError('Importing a module script failed.'), offline, () => true)).toBe(true);
    expect(await chunkIsGone(new TypeError('Importing a module script failed.'), offline, () => false)).toBe(false);
  });
});

