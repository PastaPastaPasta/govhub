// @vitest-environment happy-dom
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Profile } from '@govhub/forum';
import { flush, render } from '../test/render.tsx';

const ID = 'ATWqrABCDEFGHJKLMNPQRSTUVWXYZabcdefghiXi8rs';
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const h = vi.hoisted(() => ({
  profile: null as Profile | null,
  myProfile: null as Profile | null,
  session: null as { identityId: string; label: string } | null,
  writes: [] as unknown[],
}));

const forum = {
  names: async () => new Map<string, string>(),
  reader: {
    profiles: async (ids: string[]) => new Map(h.profile && ids.includes(h.profile.ownerId) ? [[h.profile.ownerId, h.profile]] : []),
  },
  ops: {
    profile: (fields: Record<string, unknown>, existing?: { id: string; revision: number }) => ({ action: existing ? 'replace' : 'create', type: 'profile', data: fields }),
  },
};

vi.mock('../app/forum.tsx', () => ({
  useForum: () => ({
    forum,
    session: h.session,
    balance: 5_000_000_000n,
    myProfile: h.myProfile,
    setMyProfile: (p: Profile | null) => {
      h.myProfile = p;
    },
    write: async (op: unknown) => {
      h.writes.push(op);
      return { id: 'doc1', revision: (h.profile?.revision ?? 0) + 1 };
    },
    moderation: { index: { identityHidden: () => false } },
  }),
}));
vi.mock('../auth/context.tsx', () => ({
  OPEN_SIGNIN_EVENT: 'x',
  useAuth: () => ({ session: null, restoring: false, openSheet: () => {}, signOut: () => {} }),
}));
vi.mock('../app/context.tsx', () => ({ useApp: () => ({ theme: 'system', setTheme: () => {} }) }));

const { Avatar } = await import('./Identity.tsx');
const { SessionControl } = await import('./SignIn.tsx');

afterEach(() => {
  h.profile = null;
  h.myProfile = null;
  h.session = null;
  h.writes = [];
  document.body.innerHTML = '';
});

describe('Avatar fallback behavior', () => {
  it('renders a valid inline data: image and falls back to Identicon if the image fails to decode', async () => {
    const profile: Profile = { id: 'p1', ownerId: ID, revision: 1, displayName: 'Alice', avatarUrl: TINY_PNG };
    const r = await render(<Avatar id={ID} profile={profile} size={28} />);
    const img = r.el.querySelector('img.avatar') as HTMLImageElement | null;
    expect(img).not.toBeNull();
    expect(img!.src).toBe(TINY_PNG);

    // Simulate broken/undecodable image data
    img!.dispatchEvent(new Event('error'));
    await flush();
    expect(r.el.querySelector('img.avatar')).toBeNull();
    expect(r.el.querySelector('svg.avatar')).not.toBeNull();
    await r.unmount();
  });

  it('rejects a truncated 512-char PNG data URI and renders the Identicon instead of a broken <img>', async () => {
    const truncated = `data:image/png;base64,${'A'.repeat(490)}`;
    expect(truncated.length).toBe(512);
    const profile: Profile = { id: 'p1', ownerId: ID, revision: 1, displayName: 'Alice', avatarUrl: truncated };
    const r = await render(<Avatar id={ID} profile={profile} size={28} />);
    expect(r.el.querySelector('img.avatar')).toBeNull();
    expect(r.el.querySelector('svg.avatar')).not.toBeNull();
    await r.unmount();
  });
});

describe('SessionControl topbar avatar and Edit Profile dialog', () => {
  it('renders the signed-in user avatar in the topbar button instead of always showing an identicon', async () => {
    h.session = { identityId: ID, label: 'recovery phrase' };
    h.profile = { id: 'p1', ownerId: ID, revision: 1, displayName: 'Alice', avatarUrl: TINY_PNG };
    const r = await render(
      <MemoryRouter>
        <SessionControl />
      </MemoryRouter>,
    );
    await flush();
    const topImg = r.el.querySelector('#session-button img.avatar') as HTMLImageElement | null;
    expect(topImg).not.toBeNull();
    expect(topImg!.src).toBe(TINY_PNG);
    await r.unmount();
  });

  it('does not close Edit Profile when a drag starts inside an input and finishes on the dialog backdrop', async () => {
    h.session = { identityId: ID, label: 'recovery phrase' };
    h.profile = { id: 'p1', ownerId: ID, revision: 1, displayName: 'Alice' };
    const r = await render(
      <MemoryRouter>
        <SessionControl />
      </MemoryRouter>,
    );
    await flush();

    const dialog = r.el.querySelector('dialog.dialog') as HTMLDialogElement;
    const closeSpy = vi.fn();
    dialog.close = closeSpy;
    dialog.getBoundingClientRect = () => ({ left: 200, right: 600, top: 100, bottom: 500, width: 400, height: 400, x: 200, y: 100, toJSON: () => ({}) });

    // Start dragging inside the URL input, release outside the dialog (synthetic click lands on <dialog>)
    const urlInput = r.el.querySelector('[data-testid="avatar-url-input"]') as HTMLInputElement;
    urlInput.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300, clientY: 350 }));
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 350 }));
    await flush();
    expect(closeSpy).not.toHaveBeenCalled();

    // A genuine click that both starts and ends on the backdrop DOES close it
    dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 50, clientY: 350 }));
    dialog.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 350 }));
    await flush();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    await r.unmount();
  });
});
