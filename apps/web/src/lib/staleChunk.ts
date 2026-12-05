// A tab opened before a deploy asks for code chunks the new deploy no longer has ("Failed to fetch dynamically imported module").
// Reloading loads the new build, and everything worth keeping survives it: proposals in progress and payments live in localStorage.
// Sign-ins do not (their keys are kept in memory only, session/tabShare.ts), so a signed-out tab reloads by itself, once, and a
// signed-in one says what happened and offers the reload instead of signing the user out unasked.
import { useSyncExternalStore } from 'react';

const STALE_CHUNK = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|Loading (?:CSS )?chunk [^ ]+ failed/i;
const RELOADED_AT = 'govhub.staleReloadAt';
/** A second stale chunk this soon after the automatic reload is not fixed by reloading again (a cached page, a deploy in progress). */
const GUARD_MS = 60_000;

export const STALE_TEXT = 'This page is out of date: govhub was updated while it was open. Reload the page to continue. Your progress is saved in this browser.';

export function isStaleChunkError(e: unknown): boolean {
  const m = e instanceof Error ? `${e.name}: ${e.message}` : typeof e === 'string' ? e : String((e as { message?: unknown } | null)?.message ?? '');
  return STALE_CHUNK.test(m);
}

let signedIn = false;
let stale = false;
const subs = new Set<() => void>();

/** Kept up to date by the layout: whether reloading now would sign someone out. */
export function setStaleSignedIn(v: boolean): void {
  signedIn = v;
}

/** Reloads unless this tab already reloaded for a stale chunk within the last minute. False: it did, or storage is blocked. */
export function reloadOnce(storage: Pick<Storage, 'getItem' | 'setItem'> = sessionStorage, now = Date.now(), reload = () => location.reload()): boolean {
  try {
    const last = Number(storage.getItem(RELOADED_AT));
    if (last && now - last < GUARD_MS) return false;
    storage.setItem(RELOADED_AT, String(now));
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

/** A stale chunk was seen: reload by itself when nobody is signed in, else show the reload notice. */
export function staleChunkSeen(): void {
  if (!signedIn && reloadOnce()) return;
  if (stale) return;
  stale = true;
  for (const f of subs) f();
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

/** Vite reports every failed dynamic import or preload as `vite:preloadError`; anything else that escapes shows as a rejection. */
export function installStaleChunkHandlers(win: Window = window): void {
  win.addEventListener('vite:preloadError', () => staleChunkSeen());
  win.addEventListener('unhandledrejection', (e) => {
    if (isStaleChunkError(e.reason)) staleChunkSeen();
  });
}
