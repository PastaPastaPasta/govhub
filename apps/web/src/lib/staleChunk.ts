// A tab opened before a deploy asks for code chunks the new deploy no longer has ("Failed to fetch dynamically imported module").
// Reloading loads the new build, and everything worth keeping survives it: proposals in progress and payments live in localStorage.
// A sign-in does too (session/tabStore.ts), but a signed-in tab may be in the middle of a write, and a recovery phrase being created in
// the sign-in sheet would be lost, so only an idle signed-out tab reloads by itself, once; otherwise the tab says what happened and
// offers the reload.
import { useSyncExternalStore } from 'react';

const STALE_CHUNK = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading (?:CSS )?chunk [^ ]+ failed/i;
const RELOADED_AT = 'govhub.staleReloadAt';
/** A second stale chunk this soon after the automatic reload is not fixed by reloading again (a cached page, a deploy in progress). */
const GUARD_MS = 60_000;

export const STALE_TEXT = 'This page is out of date: Governance was updated while it was open. Reload the page to continue. Your progress is saved in this browser.';

const message = (e: unknown): string =>
  e instanceof Error ? `${e.name}: ${e.message}` : typeof e === 'string' ? e : String((e as { message?: unknown } | null)?.message ?? '');

export function isStaleChunkError(e: unknown): boolean {
  return STALE_CHUNK.test(message(e));
}

/**
 * Whether the failed chunk is really gone (a deploy replaced it), not just unreachable (offline, a network blip): Chrome and Firefox
 * name the URL, which then answers 404 (or the Pages 404 page). Safari does not name it; there the browser's online flag decides.
 */
export async function chunkIsGone(e: unknown, fetcher: typeof fetch = fetch, online = () => navigator.onLine !== false): Promise<boolean> {
  const url = message(e).match(/https?:\/\/[^\s'"]+?\.(?:js|css|mjs)\b/)?.[0];
  if (!url) return online();
  try {
    const r = await fetcher(url, { method: 'HEAD', cache: 'no-store' });
    return r.status === 404 || (r.ok && (r.headers.get('content-type') ?? '').includes('text/html'));
  } catch {
    return false;
  }
}

/** What a reload would lose right now, marked by its owner the moment it starts or ends (not after a render). */
const busy = new Set<string>();
let reloading = false;
let stale = false;
const subs = new Set<() => void>();

/** `what` (a sign-in, an open sign-in sheet) holds something in memory a reload would lose, or no longer does. */
export function markStaleBusy(what: string, v: boolean): void {
  if (v) busy.add(what);
  else busy.delete(what);
}

/** Reloads unless this tab already reloaded for a stale chunk within the last minute. False: it did, or storage is blocked. */
export function reloadOnce(storage?: Pick<Storage, 'getItem' | 'setItem'>, now = Date.now(), reload = () => location.reload()): boolean {
  try {
    const s = storage ?? sessionStorage;
    const last = Number(s.getItem(RELOADED_AT));
    if (last && now - last < GUARD_MS) return false;
    s.setItem(RELOADED_AT, String(now));
  } catch {
    return false;
  }
  reload();
  return true;
}

/** The user asked for it: always reloads. */
export function reloadNow(): void {
  try {
    sessionStorage.setItem(RELOADED_AT, String(Date.now()));
  } catch {
    /* the reload still happens */
  }
  location.reload();
}

/** A stale chunk was seen: reload by itself when nothing would be lost, else show the reload notice. */
export function staleChunkSeen(): void {
  if (reloading) return;
  if (!busy.size && reloadOnce()) {
    reloading = true;
    return;
  }
  if (stale) return;
  stale = true;
  for (const f of subs) f();
}

/** A failed import: acts only once the chunk is confirmed gone (a network blip is left to the caller's own Try again). */
export function failedImport(e: unknown): void {
  if (!isStaleChunkError(e)) return;
  void chunkIsGone(e).then((gone) => gone && staleChunkSeen());
}

export function useStaleChunk(): boolean {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => void subs.delete(f);
    },
    () => stale,
  );
}

/** Vite reports every failed dynamic import or preload as `vite:preloadError` (the error in `payload`); others show as rejections. */
export function installStaleChunkHandlers(win: Window = window): void {
  win.addEventListener('vite:preloadError', (e) => failedImport((e as Event & { payload?: unknown }).payload));
  win.addEventListener('unhandledrejection', (e) => failedImport(e.reason));
}
