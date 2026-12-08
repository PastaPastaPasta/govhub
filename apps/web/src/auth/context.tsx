// Sign-in state for the real sessions (@govhub/auth: seed, pasted key, passkey). The app has ONE signed-in session, held by
// ForumProvider as the app-level `Session` (session/session.ts); a real sign-in is wrapped by appSessionFromAuth and handed to it, so
// every write goes through @govhub/auth's document writer. This provider adds what only real sessions have (funding records, the
// sign-in sheet, top-ups and passkeys). The signing key is held in memory, shared with this browser's other open govhub tabs
// (session/tabShare.ts) as is the masternode keyring's lock, and kept for this tab in sessionStorage (session/tabStore.ts) so a reload
// stays signed in; closing the tab or the browser signs out. Keeping it across browser restarts is opt-in and goes through the passkey
// vault, never plain storage.
import { markStaleBusy } from '../lib/staleChunk.ts';
import { storageFundingStore, type FundingStore, type Network, type PlatformPort, type Session } from '@govhub/auth';
import { updatePasskeyUser, userHandleFor } from '@govhub/auth/webauthn';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import { useApp } from '../app/context.tsx';
import { appConnectEnabled, appConnectOverride } from '../config/registry.ts';
import { useForum } from '../app/forum.tsx';
import { appSessionFromAuth, type AppAuthSession } from '../session/authSession.ts';
import { createTabShare, type TabShare } from '../session/tabShare.ts';
import { createTabStore, type TabStore } from '../session/tabStore.ts';
import { resolvePasskeyUser, type PasskeyUser } from './passkeyUser.ts';
import { getAuthDapi, getPlatformPort, rpId } from './runtime.ts';

export type SheetView = 'choose' | 'create' | 'phrase' | 'key' | 'passkey' | 'wallet' | 'topup' | 'passkeys';

/** The masternode keyring's lock (voting/KeyringContext.tsx), one for the open tabs of the session (session/tabShare.ts, D-015). */
export interface KeyringLockCtl {
  /** Locked for `identityId`: its saved keyring opens with the phrase or a passkey only, never with the session's seed. */
  locked(identityId: string): boolean;
  /** Locks the keyring in every tab (Lock now, idle lock). */
  lock(): void;
  /** The phrase or a passkey opened `identityId`'s keyring in this tab: a tab that takes the session over may open it with the seed. */
  unlocked(identityId: string): void;
  /**
   * Wires this tab's keyring in: `locked` runs when another tab locks it, `beforeShare` before this tab hands the session to a new
   * tab (an idle lock that is due locks first, so the new tab never beats it). Both synchronous. Returns the unwire function.
   */
  attach(k: KeyringHooks): () => void;
}
export interface KeyringHooks {
  locked(): void;
  beforeShare(): void;
}

interface AuthCtx {
  /** The real auth session behind the app session, when the app is signed in through @govhub/auth. */
  session: Session | null;
  /** True while a session handed over by another tab is being signed in with. */
  restoring: boolean;
  /** Credits; null while unknown. */
  balance: bigint | null;
  network: Network;
  forumContractId: string;
  /** Resolved username / profile display name for passkey creation and Signal API updates; null when neither is known yet. */
  passkeyUser?: PasskeyUser | null;
  /** Sign-in with a Dash wallet (App Connect) is offered: the profile's flag or the `?appconnect=1` opt-in (config/registry.ts). */
  appConnect: boolean;
  /** Signs in this tab and the other open tabs of this profile. */
  signIn(s: Session): void;
  /** Signs out this tab and the other open tabs of this profile. */
  signOut(): void;
  /** A wallet (App Connect) session was signed out because its key was disabled on Platform (revoked in the wallet). */
  walletEnded: boolean;
  /** Opens the App Connect sign-in again (and clears `walletEnded`). */
  reconnectWallet(): void;
  dismissWalletEnded(): void;
  keyringLock: KeyringLockCtl;
  refreshBalance(): void;
  platform(): Promise<PlatformPort>;
  dapi(): ReturnType<typeof getAuthDapi>;
  store: FundingStore;
  sheet: SheetView | null;
  openSheet(v: SheetView): void;
  closeSheet(): void;
}

const Ctx = createContext<AuthCtx | null>(null);

export function useAuth(): AuthCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useAuth outside AuthProvider');
  return c;
}

/** Fired by `openSignIn()` (ui/SignIn.tsx): "Sign in to comment" buttons open the sheet. */
export const OPEN_SIGNIN_EVENT = 'govhub:signin';

/**
 * Every tab of an origin hears the tab-sharing channel, so the session is shared only where govhub has its origin to itself: not
 * from a sub-path (GitHub Pages before the custom domain, where the account's other Pages sites share the origin).
 */
const SHARE_TABS = import.meta.env.BASE_URL === '/';
/** A reloaded tab gives the open tabs this long to hand it the session (with their keyring state) before it uses its kept copy. */
const KEPT_WAIT_MS = 350;

export function AuthProvider({ children }: { children: ReactNode }) {
  const { registry, mode } = useApp();
  const forum = useForum();
  const [sheet, setSheetState] = useState<SheetView | null>(null);
  // an open sheet may hold a new recovery phrase or a pairing: marked the moment it opens, so a stale chunk never reloads it away
  const setSheet = useCallback((v: SetStateAction<SheetView | null>) => {
    if (typeof v !== 'function') markStaleBusy('sheet', v !== null);
    setSheetState(v);
  }, []);
  useEffect(() => markStaleBusy('sheet', sheet !== null), [sheet]);
  // a session handed over by another tab, or this tab's kept one (a reloaded tab starts with it: "Signing in…", not "Sign in")
  const [shareRestoring, setShareRestoring] = useState(false);
  const [keptRestoring, setKeptRestoring] = useState(() => SHARE_TABS && mode === 'live' && createTabStore(`${registry.platformNetwork}:${registry.forum.contractId}`).has());
  const restoring = shareRestoring || keptRestoring;
  const [walletEnded, setWalletEnded] = useState(false);
  const [override] = useState(() => appConnectOverride());
  const appConnect = appConnectEnabled(registry, override);
  const share = useRef<TabShare | null>(null);
  const keyringHooks = useRef<KeyringHooks | null>(null);
  // No sharing (a sub-path): this tab's own lock (voting/gate.ts KeyringLock) is the only one. Sharing but no channel yet: locked.
  const keyringLock = useMemo<KeyringLockCtl>(
    () => ({
      locked: (id) => (share.current ? share.current.keyringLocked(id) : SHARE_TABS),
      lock: () => share.current?.lockKeyring(),
      unlocked: (id) => share.current?.unlockKeyring(id),
      attach(k) {
        keyringHooks.current = k;
        return () => {
          if (keyringHooks.current === k) keyringHooks.current = null;
        };
      },
    }),
    [],
  );
  const store = useMemo(() => storageFundingStore(localStorage), []);
  // this tab's kept sign-in, per profile, live data only (fixture sessions are demos); not from a sub-path, whose origin other sites share
  const profile = `${registry.platformNetwork}:${registry.forum.contractId}`;
  const kept = useMemo<TabStore | null>(() => (SHARE_TABS && mode === 'live' ? createTabStore(profile) : null), [profile, mode]);
  const keptRef = useRef(kept);
  keptRef.current = kept;
  const platform = useCallback(() => getPlatformPort(registry), [registry]);
  const dapi = useCallback(() => getAuthDapi(registry), [registry]);

  const session = (forum.session as Partial<AppAuthSession> | null)?.auth ?? null;
  const { signIn: forumSignIn, signOut: forumSignOut } = forum;
  const signOutHere = useCallback(() => {
    sessionGen.current++;
    forumSignOut(); // closes the app session, which ends the auth session (wipes the key and the seed)
    setSheet(null);
  }, [forumSignOut]);
  const current = useRef(session);
  useEffect(() => {
    current.current = session;
  }, [session]);
  // Bumped, synchronously, by every sign-in, sign-out and session drop in this tab: a kept sign-in still being restored from before
  // one of them is dropped (`current` above only follows the render).
  const sessionGen = useRef(0);
  const cancelKept = useRef<() => void>(() => {});
  // A wallet key disabled on Platform ends that session, in this tab only (wallet sessions are never shared with other tabs). A
  // session already replaced or signed out was ended synchronously then, so its late failure changes nothing; a sign-in the user
  // has started in the sheet meanwhile stays open.
  const keyDisabled = useCallback(
    (s: Session) => {
      if (s.ended) return;
      sessionGen.current++;
      keptRef.current?.forget();
      forumSignOut();
      setSheet((v) => (v === 'topup' || v === 'passkeys' ? null : v));
      setWalletEnded(true);
    },
    [forumSignOut],
  );
  const signInHere = useCallback(
    (s: Session) => {
      sessionGen.current++;
      setWalletEnded(false);
      forumSignIn(appSessionFromAuth(s, platform, () => keyDisabled(s)));
      keptRef.current?.save(s);
    },
    [forumSignIn, platform, keyDisabled],
  );
  const reconnectWallet = useCallback(() => {
    setWalletEnded(false);
    setSheet('wallet');
  }, []);
  const dismissWalletEnded = useCallback(() => setWalletEnded(false), []);
  // another network or data mode signs out anyway: the banner was about a session of the old one
  useEffect(() => setWalletEnded(false), [registry.platformNetwork, registry.forum.contractId, mode]);
  const signIn = useCallback((s: Session) => {
    signInHere(s);
    share.current?.announce(s);
  }, [signInHere]);
  const signOut = useCallback(() => {
    share.current?.signOut();
    keptRef.current?.signedOut();
    signOutHere();
  }, [signOutHere]);

  // The other open tabs of this profile share the session (live data only: fixture tabs neither send nor adopt). A new channel per
  // profile asks the open tabs for theirs, so a new tab, or a profile switch to one another tab is signed in to, comes up signed in.
  // another tab signed out: the views that need the session close, a sign-in in progress here stays
  const drop = useCallback(() => {
    sessionGen.current++;
    forumSignOut();
    setSheet((v) => (v === 'topup' || v === 'passkeys' ? null : v));
  }, [forumSignOut]);
  // another tab signed out: the kept copy goes too, and so does a restore of it under way (also with no session here yet)
  const heardSignOut = useCallback(() => {
    sessionGen.current++;
    cancelKept.current();
    keptRef.current?.forget();
  }, []);
  // A reloaded tab (or one shown again from the back/forward cache) signs in again with what it kept, showing "Signing in…". It waits
  // out the open tabs' answer first (tabShare.ts REPLY_WAIT_MS): a session handed over wins, with the keyring state its tab sends,
  // and so does any sign-in or sign-out meanwhile; the kept one is then ended unused.
  const restoreKept = useCallback(
    (fromCache: boolean) => {
      cancelKept.current();
      const k = keptRef.current;
      if (!k || (current.current && !current.current.ended)) return setKeptRestoring(false);
      const g = sessionGen.current;
      let live = true;
      const cancel = () => {
        live = false;
        setKeptRestoring(false);
      };
      cancelKept.current = cancel;
      setKeptRestoring(true);
      void Promise.all([k.restore(platform, { fromCache }), new Promise((r) => setTimeout(r, KEPT_WAIT_MS))]).then(([s]) => {
        const wanted = live && keptRef.current === k && sessionGen.current === g;
        if (live) cancel();
        if (!s) return;
        if (!wanted) return s.end();
        signInHere(s);
      });
    },
    [platform, signInHere],
  );
  const restoreRef = useRef(restoreKept);
  restoreRef.current = restoreKept;
  useEffect(() => {
    restoreRef.current(false);
    return () => cancelKept.current();
  }, [kept]);

  useEffect(() => {
    if (!SHARE_TABS) return;
    const s = createTabShare({
      profile,
      live: () => mode === 'live',
      current: () => current.current,
      platform,
      adopt: signInHere,
      drop,
      heardSignOut,
      restoring: setShareRestoring,
      keyringLocked: () => keyringHooks.current?.locked(),
      beforeAnswer: () => keyringHooks.current?.beforeShare(),
    });
    share.current = s;
    s.request();
    return () => {
      share.current = null;
      s.close();
    };
  }, [profile, mode, platform, signInHere, drop, heardSignOut]);

  // Leaving the page wipes this tab's session in memory (the other tabs keep theirs: nothing is announced), so a page shown again from
  // the back/forward cache never shows a session whose key bytes are already zero (they would derive keys anyone can compute). The kept
  // copy stays in sessionStorage, stamped with the time (only a reload soon after, or the cached page, restores it), so the secret is
  // still in this tab's storage while the page sits in the cache. A page shown again signs in with it and asks the open tabs.
  useEffect(() => {
    const onHide = () => {
      cancelKept.current();
      keptRef.current?.left();
      share.current?.suspend();
      signOutHere();
    };
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      signOutHere();
      share.current?.resume();
      restoreRef.current(true);
    };
    addEventListener('pagehide', onHide);
    addEventListener('pageshow', onShow);
    return () => {
      removeEventListener('pagehide', onHide);
      removeEventListener('pageshow', onShow);
    };
  }, [signOutHere]);
  useEffect(() => {
    const open = () => setSheet('choose');
    addEventListener(OPEN_SIGNIN_EVENT, open);
    return () => removeEventListener(OPEN_SIGNIN_EVENT, open);
  }, []);

  // Keep passkey labels in sync with the signed-in user's DPNS username and profile name (WebAuthn Signal API).
  // Only live Platform data is used: fixture mode sample names must never overwrite a real passkey.
  const liveId = mode === 'live' && !forum.forum?.store ? (session?.identityId ?? null) : null;
  const [dpnsState, setDpnsState] = useState<{ identityId: string; ready: boolean; name: string | null }>({ identityId: '', ready: false, name: null });
  useEffect(() => {
    if (!liveId || typeof forum.forum?.names !== 'function') {
      setDpnsState({ identityId: liveId ?? '', ready: !!liveId, name: null });
      return;
    }
    let live = true;
    setDpnsState({ identityId: liveId, ready: false, name: null });
    forum.forum.names([liveId]).then(
      (m) => live && setDpnsState({ identityId: liveId, ready: true, name: m.get(liveId) ?? null }),
      () => live && setDpnsState({ identityId: liveId, ready: true, name: null }),
    );
    return () => {
      live = false;
    };
  }, [liveId, forum.forum]);

  const myProfile = forum.myProfile && forum.myProfile.ownerId === liveId ? forum.myProfile : null;
  const dpns = dpnsState.identityId === liveId ? dpnsState.name : null;
  const dpnsReady = dpnsState.identityId === liveId && dpnsState.ready;
  const passkeyUser = useMemo(() => (liveId ? resolvePasskeyUser(dpns, myProfile) : null), [liveId, dpns, myProfile]);

  const lastSignaled = useRef<string | null>(null);
  useEffect(() => {
    if (!liveId) {
      lastSignaled.current = null;
      return;
    }
    if (!dpnsReady || !passkeyUser) return;
    const contractId = registry.forum.contractId;
    const key = `${contractId}:${liveId}:${passkeyUser.name}\0${passkeyUser.displayName}`;
    if (lastSignaled.current === key) return;
    let userHandle: Uint8Array;
    try {
      userHandle = userHandleFor(liveId, contractId);
    } catch {
      return;
    }
    lastSignaled.current = key;
    void updatePasskeyUser({ rpId: rpId(), userHandle, name: passkeyUser.name, displayName: passkeyUser.displayName });
  }, [liveId, dpnsReady, passkeyUser, registry.forum.contractId]);

  const value = useMemo<AuthCtx>(
    () => ({
      session, restoring: restoring && !session, balance: session ? forum.balance : null, network: registry.platformNetwork, forumContractId: registry.forum.contractId, passkeyUser, appConnect, signIn, signOut, walletEnded, reconnectWallet, dismissWalletEnded, keyringLock,
      refreshBalance: forum.refreshBalance, platform, dapi, store, sheet, openSheet: setSheet, closeSheet: () => setSheet(null),
    }),
    [session, restoring, forum.balance, forum.refreshBalance, registry.platformNetwork, registry.forum.contractId, passkeyUser, appConnect, signIn, signOut, walletEnded, reconnectWallet, dismissWalletEnded, keyringLock, platform, dapi, store, sheet],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
