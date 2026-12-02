// @vitest-environment happy-dom
// Passkey user naming and Signal API synchronization: passkeys use the user's DPNS username and/or profile name, never the identity id,
// and existing passkeys are updated via PublicKeyCredential.signalCurrentUserDetails on sign-in and whenever the profile name changes.
import { makeSession, SecurityLevel, type PlatformPort, type Session } from '@govhub/auth';
import { userHandleFor } from '@govhub/auth/webauthn';
import type { Profile } from '@govhub/forum';
import { act, createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session as AppSession } from '../session/session.ts';
import { flush, render } from '../test/render.tsx';
import { passkeyUserForCreate, resolvePasskeyUser, type PasskeyUser } from './passkeyUser.ts';
import type { useAuth as UseAuth } from './context.tsx';

const ID = 'GgZekwh38XcWQTyWWWvmw6CEYFnLU7yiZFPWZEjqKHit';

const h = vi.hoisted(() => ({
  mode: 'live' as 'live' | 'fixtures',
  useForum: null as unknown as () => unknown,
  dpns: new Map<string, string>(),
  dpnsGate: null as Promise<void> | null,
  dpnsError: false,
  store: null as object | null,
}));

vi.mock('../app/context.tsx', async () => {
  const { profileRegistry } = await import('../config/registry.ts');
  const registry = profileRegistry('mainnet');
  return { useApp: () => ({ registry, mode: h.mode }) };
});
vi.mock('../app/forum.tsx', () => ({ useForum: () => h.useForum() }));
vi.mock('./runtime.ts', async (orig) => ({
  ...(await orig<object>()),
  getPlatformPort: async () => ({ balance: async () => 0n }) as unknown as PlatformPort,
  getAuthDapi: () => ({}),
  rpId: () => 'govhub.org',
}));

const { AuthProvider, useAuth } = await import('./context.tsx');
const { profileRegistry } = await import('../config/registry.ts');
const FORUM_CONTRACT = profileRegistry('mainnet').forum.contractId;

const toBase64Url = (b: Uint8Array): string => {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const EXPECTED_USER_ID = toBase64Url(userHandleFor(ID, FORUM_CONTRACT));

const makePasskeySession = (): Session =>
  makeSession({
    network: 'mainnet',
    identityId: ID,
    identityIndex: null,
    keyId: 2,
    securityLevel: SecurityLevel.HIGH,
    source: 'passkey',
    privateKey: new Uint8Array(32).fill(1),
    wallet: null,
    credentialId: new Uint8Array(16).fill(9),
  });

const makeProfile = (displayName: string, revision = 1): Profile => ({
  id: 'prof1',
  ownerId: ID,
  revision,
  displayName,
  source: 'dashpay',
});

describe('resolvePasskeyUser & passkeyUserForCreate', () => {
  it('prefers DPNS username as name and profile displayName as displayName', () => {
    expect(resolvePasskeyUser('alice.dash', { displayName: 'Alice' })).toEqual({ name: 'alice.dash', displayName: 'Alice' });
  });

  it('uses DPNS username for both fields when no profile displayName exists', () => {
    expect(resolvePasskeyUser('alice.dash', null)).toEqual({ name: 'alice.dash', displayName: 'alice.dash' });
    expect(resolvePasskeyUser('alice.dash', { displayName: '   ' })).toEqual({ name: 'alice.dash', displayName: 'alice.dash' });
  });

  it('uses cleaned profile displayName for both fields when no DPNS username exists', () => {
    expect(resolvePasskeyUser(null, { displayName: '  Alice\u200b  Smith  ' })).toEqual({ name: 'Alice Smith', displayName: 'Alice Smith' });
  });

  it('returns null from resolvePasskeyUser when neither username nor profile name exists, and falls back only for creation', () => {
    expect(resolvePasskeyUser(null, null)).toBeNull();
    expect(resolvePasskeyUser('', { displayName: '\u200b  ' })).toBeNull();
    expect(passkeyUserForCreate(ID, null, null)).toEqual({ name: `govhub ${ID.slice(0, 10)}…`, displayName: `govhub ${ID.slice(0, 10)}…` });
    expect(passkeyUserForCreate(ID, 'alice.dash', { displayName: 'Alice' })).toEqual({ name: 'alice.dash', displayName: 'Alice' });
  });
});

describe('AuthProvider passkey name synchronization', () => {
  const signalCurrentUserDetails = vi.fn(async () => {});
  const ForumCtx = createContext<unknown>(null);
  h.useForum = () => useContext(ForumCtx);

  function mountProvider() {
    let auth!: ReturnType<typeof UseAuth>;
    let setProfile!: (p: Profile | null) => void;

    function FakeForum({ children }: { children: ReactNode }) {
      const [session, setS] = useState<AppSession | null>(null);
      const [myProfile, setMyProfile] = useState<Profile | null>(null);
      const ref = useRef<AppSession | null>(null);
      const set = useCallback((n: AppSession | null) => {
        if (ref.current === n) return;
        ref.current?.close();
        ref.current = n;
        setS(n);
      }, []);
      const signOut = useCallback(() => set(null), [set]);
      setProfile = setMyProfile;
      const forumObj = useMemo(
        () => ({
          store: h.store,
          names: async (ids: readonly string[]) => {
            if (h.dpnsGate) await h.dpnsGate;
            if (h.dpnsError) throw new Error('network error');
            return new Map(ids.filter((x) => h.dpns.has(x)).map((x) => [x, h.dpns.get(x)!]));
          },
        }),
        [],
      );
      const value = useMemo(
        () => ({ session, signIn: set, signOut, balance: null, refreshBalance: () => {}, myProfile, setMyProfile, forum: forumObj }),
        [session, set, signOut, myProfile, forumObj],
      );
      return <ForumCtx.Provider value={value}>{children}</ForumCtx.Provider>;
    }

    function Probe() {
      auth = useAuth();
      return null;
    }

    return render(
      <FakeForum>
        <AuthProvider>
          <Probe />
        </AuthProvider>
      </FakeForum>,
    ).then((r) => ({ r, auth: () => auth, setProfile: (p: Profile | null) => act(() => setProfile(p)) }));
  }

  beforeEach(() => {
    h.mode = 'live';
    h.dpns = new Map();
    h.dpnsGate = null;
    h.dpnsError = false;
    h.store = null;
    signalCurrentUserDetails.mockClear();
    Object.assign(globalThis, { PublicKeyCredential: { signalCurrentUserDetails } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('updates existing passkey with DPNS username and profile displayName on sign-in, and again when profile changes', async () => {
    h.dpns.set(ID, 'alice.dash');
    const { r, auth, setProfile } = await mountProvider();

    await act(async () => {
      auth().signIn(makePasskeySession());
    });
    await flush();

    expect(signalCurrentUserDetails).toHaveBeenCalledTimes(1);
    expect(signalCurrentUserDetails).toHaveBeenLastCalledWith({
      rpId: 'govhub.org',
      userId: EXPECTED_USER_ID,
      name: 'alice.dash',
      displayName: 'alice.dash',
    });
    expect(auth().passkeyUser).toEqual<PasskeyUser>({ name: 'alice.dash', displayName: 'alice.dash' });

    // Profile loads -> displayName updates to profile name while name stays the DPNS username
    setProfile(makeProfile('Alice', 1));
    await flush();
    expect(signalCurrentUserDetails).toHaveBeenCalledTimes(2);
    expect(signalCurrentUserDetails).toHaveBeenLastCalledWith({
      rpId: 'govhub.org',
      userId: EXPECTED_USER_ID,
      name: 'alice.dash',
      displayName: 'Alice',
    });
    expect(auth().passkeyUser).toEqual<PasskeyUser>({ name: 'alice.dash', displayName: 'Alice' });

    // User edits profile displayName -> passkey displayName updates immediately
    setProfile(makeProfile('Alice Dash', 2));
    await flush();
    expect(signalCurrentUserDetails).toHaveBeenCalledTimes(3);
    expect(signalCurrentUserDetails).toHaveBeenLastCalledWith({
      rpId: 'govhub.org',
      userId: EXPECTED_USER_ID,
      name: 'alice.dash',
      displayName: 'Alice Dash',
    });

    await r.unmount();
  });

  it('updates existing passkey with profile name when user has no DPNS username, waiting for DPNS lookup to finish first', async () => {
    let releaseDpns!: () => void;
    h.dpnsGate = new Promise<void>((res) => {
      releaseDpns = res;
    });
    const { r, auth, setProfile } = await mountProvider();

    await act(async () => {
      auth().signIn(makePasskeySession());
    });
    setProfile(makeProfile('Pasta'));
    await flush();
    // DPNS is still in flight: do not signal prematurely before knowing whether the user has a DPNS username
    expect(signalCurrentUserDetails).not.toHaveBeenCalled();

    releaseDpns();
    await flush();
    expect(signalCurrentUserDetails).toHaveBeenCalledTimes(1);
    expect(signalCurrentUserDetails).toHaveBeenLastCalledWith({
      rpId: 'govhub.org',
      userId: EXPECTED_USER_ID,
      name: 'Pasta',
      displayName: 'Pasta',
    });

    await r.unmount();
  });

  it('still signals profile name if the DPNS lookup fails', async () => {
    h.dpnsError = true;
    const { r, auth, setProfile } = await mountProvider();

    await act(async () => {
      auth().signIn(makePasskeySession());
    });
    setProfile(makeProfile('Pasta'));
    await flush();

    expect(signalCurrentUserDetails).toHaveBeenCalledTimes(1);
    expect(signalCurrentUserDetails).toHaveBeenLastCalledWith({
      rpId: 'govhub.org',
      userId: EXPECTED_USER_ID,
      name: 'Pasta',
      displayName: 'Pasta',
    });

    await r.unmount();
  });

  it('never signals an identity id when the user has neither DPNS username nor profile name', async () => {
    const { r, auth } = await mountProvider();

    await act(async () => {
      auth().signIn(makePasskeySession());
    });
    await flush();

    expect(auth().passkeyUser).toBeNull();
    expect(signalCurrentUserDetails).not.toHaveBeenCalled();

    await r.unmount();
  });

  it('never signals in fixture mode', async () => {
    h.mode = 'fixtures';
    h.dpns.set(ID, 'alice.dash');
    const { r, auth, setProfile } = await mountProvider();

    await act(async () => {
      auth().signIn(makePasskeySession());
    });
    setProfile(makeProfile('Alice'));
    await flush();

    expect(auth().passkeyUser).toBeNull();
    expect(signalCurrentUserDetails).not.toHaveBeenCalled();

    await r.unmount();
  });
});
