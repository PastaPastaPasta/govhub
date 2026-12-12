// Topbar identity control. Signed out: opens the sign-in sheet (auth/AuthSheet.tsx: Dash wallet, passkey, and other ways: new
// identity, recovery phrase, pasted key; sample identities in fixture mode). Signed in: identity, balance, profile editing, top-up and passkeys, and sign-out.
import { useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { cleanName, COSTS, DASHPAY_AVATAR_URL_MAX, DASHPAY_DISPLAY_NAME_MAX, nameProblem, type Profile } from '@govhub/forum';
import { useApp, type Theme } from '../app/context.tsx';
import { useForum } from '../app/forum.tsx';
import { OPEN_SIGNIN_EVENT, useAuth } from '../auth/context.tsx';
import { errText, formatCredits, shortHash, urlHost } from '../lib/format.ts';
import { bytesToHex, importAvatarFile, importAvatarUrl, type ImportedAvatar } from './avatarImage.ts';
import { Avatar, useVerifiedAvatar } from './Identity.tsx';
import { useDpnsNames } from './useDpnsNames.ts';
import { useAction } from './useAction.ts';
import { WriteError } from './WriteError.tsx';

/** Opens the sign-in sheet from anywhere ("Sign in to comment"). */
export const openSignIn = () => window.dispatchEvent(new Event(OPEN_SIGNIN_EVENT));

const THEMES: Array<{ id: Theme; label: string }> = [
  { id: 'system', label: 'System' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
];

export function ThemeSwitch() {
  const { theme, setTheme } = useApp();
  // the menu and Settings can both show one: each needs its own radio group
  const group = useId();
  return (
    <fieldset className="seg theme-switch">
      <legend className="visually-hidden">Theme</legend>
      {THEMES.map((t) => (
        <label key={t.id} className={theme === t.id ? 'on' : ''}>
          <input type="radio" name={group} value={t.id} checked={theme === t.id} onChange={() => setTheme(t.id)} />
          {t.label}
        </label>
      ))}
    </fieldset>
  );
}

/**
 * The account control. Signed out: "Sign in" (opens the sheet) and a small menu for settings. Signed in: the identity, which opens
 * the account menu (balance, profile, top-up, passkeys, settings, theme, sign out).
 */
export function SessionControl() {
  const { forum, session, balance, myProfile, setMyProfile } = useForum();
  const auth = useAuth();
  const menu = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const backdropDown = useRef(false);
  const saveSeq = useRef(0);
  const [loadedProfile, setLoadedProfile] = useState<Profile | null>(null);
  const id = session?.identityId ?? '';
  const dpns = useDpnsNames([id]).get(id) ?? null;
  const activeProfile = myProfile && myProfile.ownerId === id ? myProfile : loadedProfile;
  const name = cleanName(activeProfile?.displayName ?? '') || null;
  const close = () => dialog.current?.close();
  const hide = () => menu.current?.hidePopover?.();
  const onBackdrop = (e: { target: EventTarget | null; clientX: number; clientY: number }) => {
    const r = dialog.current?.getBoundingClientRect();
    return e.target === dialog.current && !!r && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
  };
  // Signing out from elsewhere (leaving the page, another network) closes the panels.
  useEffect(() => {
    if (!session) {
      close();
      hide();
      setLoadedProfile(null);
      return;
    }
    let live = true;
    const seq = saveSeq.current;
    forum.reader.profiles([session.identityId]).then(
      (m) => {
        if (!live || saveSeq.current !== seq) return;
        const p = m.get(session.identityId) ?? null;
        setLoadedProfile(p);
        setMyProfile?.(p);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [session, forum, setMyProfile]);
  const onSaved = (p: Profile) => {
    saveSeq.current++;
    setLoadedProfile(p);
    setMyProfile?.(p);
  };
  const item = (label: string, onClick: () => void, testId?: string) => (
    <button
      type="button"
      className="menu-item"
      onClick={() => {
        hide();
        onClick();
      }}
      data-testid={testId}
    >
      {label}
    </button>
  );
  return (
    <div className="account">
      {session ? (
        <button type="button" className="account-btn" popoverTarget="account-menu" id="session-button" data-testid="session-button" title={`Identity ${session.identityId}`}>
          <Avatar id={session.identityId} profile={activeProfile ?? undefined} size={22} />
          <bdi className="account-name" data-testid="session-name">
            {dpns ?? name ?? shortHash(session.identityId, 4)}
          </bdi>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="m2 3.5 3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        </button>
      ) : (
        <>
          <button type="button" className="btn btn-primary" onClick={openSignIn} id="session-button" data-testid="session-button">
            {auth.restoring ? 'Signing in…' : 'Sign in'}
          </button>
          <button type="button" className="icon-btn" popoverTarget="account-menu" aria-label="Menu: settings, theme, about" data-testid="menu-button">
            <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
              <path d="M3 5h12M3 9h12M3 13h12" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </>
      )}
      <div ref={menu} id="account-menu" popover="auto" className="account-menu" aria-label="Account and settings">
        {session && (
          <div className="menu-id">
            <p className="menu-name">
              <bdi>{dpns ?? name ?? 'Your identity'}</bdi>
              {dpns && name && <span className="author-alias">{name}</span>}
            </p>
            <p className="small muted break mono-ish" data-testid="session-identity">
              {session.identityId}
            </p>
            <p className="small">
              Balance <b data-testid="session-balance">{balance === null ? 'reading…' : formatCredits(balance)}</b>{' '}
              <span className="muted">(pays for posts and votes on Platform)</span>
            </p>
            <p className="small muted">Signed in with {session.label}. This tab keeps the key in its session storage, and shares it with your other open govhub tabs: reloading keeps you signed in, closing the browser (or the last govhub tab) signs you out. On a shared computer, sign out.</p>
          </div>
        )}
        {session && item('Edit profile', () => dialog.current?.showModal())}
        {session && auth.session && auth.session.source !== 'wallet' && item('Top up', () => auth.openSheet('topup'))}
        {session && auth.session && auth.session.source !== 'wallet' && item('Add passkey', () => auth.openSheet('passkeys'))}
        {!session && item('Sign in or create an account', openSignIn)}
        {session && (
          <Link className="menu-item" to="/masternodes#mn-badge" onClick={hide} data-testid="menu-badge">
            Masternode badge
          </Link>
        )}
        <Link className="menu-item" to="/settings" onClick={hide}>
          Settings
        </Link>
        <Link className="menu-item" to="/about" onClick={hide}>
          About govhub
        </Link>
        <div className="menu-theme">
          <span className="small muted">Theme</span>
          <ThemeSwitch />
        </div>
        {session && item('Sign out', auth.signOut)}
      </div>
      <dialog
        ref={dialog}
        className="dialog"
        aria-labelledby="session-title"
        onPointerDown={(e) => {
          backdropDown.current = onBackdrop(e);
        }}
        onMouseDown={(e) => {
          backdropDown.current = onBackdrop(e);
        }}
        onClick={(e) => {
          // Only close when the click both started and ended on the backdrop (dragging text out of an input never closes it).
          const started = backdropDown.current;
          backdropDown.current = false;
          if (started && onBackdrop(e)) close();
        }}
      >
        <div className="dialog-body">{session && <SessionPanel onDone={close} onSaved={onSaved} />}</div>
      </dialog>
    </div>
  );
}

function SessionPanel({ onDone, onSaved }: { onDone(): void; onSaved(profile: Profile): void }) {
  const { forum, session, write } = useForum();
  const auth = useAuth();
  const walletBound = auth.session?.source === 'wallet';
  /** Existing DashPay profile on Platform (null = none yet, undefined = loading). */
  const [profile, setProfile] = useState<Profile | null | undefined>(undefined);
  const [name, setName] = useState('');
  /** Current draft picture: either existing DashPay triplet or a freshly imported URL/file. */
  const [draftAvatar, setDraftAvatar] = useState<{
    avatarUrl: string;
    avatarHash?: Uint8Array;
    avatarFingerprint?: Uint8Array;
    previewSrc?: string;
    fresh?: boolean;
  } | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [importing, setImporting] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [picError, setPicError] = useState<string | null>(null);
  const { busy, error, needsTopUp, run } = useAction();
  const [saved, setSaved] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const importAbort = useRef<AbortController | null>(null);
  const dragDepth = useRef(0);
  const urlId = useId();
  const fileId = useId();

  useEffect(() => {
    if (!session) return;
    let live = true;
    const readDashPay = typeof forum.reader.dashpayProfile === 'function' ? forum.reader.dashpayProfile(session.identityId).catch(() => null) : Promise.resolve(null);
    const readAny = forum.reader.profiles([session.identityId]).then((m) => m.get(session.identityId) ?? null, () => null);
    void Promise.all([readDashPay, readAny]).then(([dp, anyP]) => {
      if (!live) return;
      const existing = dp ?? (anyP?.source === 'dashpay' ? anyP : null);
      setProfile(existing);
      const initialName = (existing?.displayName || anyP?.displayName || '').slice(0, DASHPAY_DISPLAY_NAME_MAX);
      setName(initialName);
      if (existing?.avatarUrl) {
        setDraftAvatar({
          avatarUrl: existing.avatarUrl,
          avatarHash: existing.avatarHash,
          avatarFingerprint: existing.avatarFingerprint,
        });
      } else {
        setDraftAvatar(null);
      }
    });
    return () => {
      live = false;
      importAbort.current?.abort();
    };
  }, [forum, session]);

  const verifiedExisting = useVerifiedAvatar(
    draftAvatar && !draftAvatar.fresh ? draftAvatar.avatarUrl : undefined,
    draftAvatar && !draftAvatar.fresh ? draftAvatar.avatarFingerprint : undefined,
    draftAvatar && !draftAvatar.fresh ? draftAvatar.avatarHash : undefined,
  );

  if (!session) return null;

  const startImport = async (task: (signal: AbortSignal) => Promise<ImportedAvatar>, clearUrl = false) => {
    importAbort.current?.abort();
    const ac = new AbortController();
    importAbort.current = ac;
    setImporting(true);
    setPicError(null);
    setSaved(false);
    try {
      const imp = await task(ac.signal);
      if (ac.signal.aborted) return;
      setDraftAvatar({
        avatarUrl: imp.avatarUrl,
        avatarHash: imp.avatarHash,
        avatarFingerprint: imp.avatarFingerprint,
        previewSrc: imp.previewSrc,
        fresh: true,
      });
      if (clearUrl) setUrlInput('');
    } catch (err) {
      if (ac.signal.aborted) return;
      setPicError(errText(err));
    } finally {
      if (importAbort.current === ac) setImporting(false);
    }
  };

  const handleFile = (file: File | undefined | null) => {
    if (!file) return;
    void startImport(() => importAvatarFile(file), true);
  };

  const handleLoadUrl = (raw = urlInput) => {
    if (!raw.trim()) return;
    void startImport((signal) => importAvatarUrl(raw, signal), true);
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      handleFile(file);
      return;
    }
    const text = (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')).trim();
    if (text && (text.startsWith('https://') || text.startsWith('data:image/'))) {
      setUrlInput(text);
      handleLoadUrl(text);
    }
  };

  const handlePaste = (e: ClipboardEvent) => {
    if (walletBound) return;
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const it of items) {
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) {
          e.preventDefault();
          handleFile(f);
          return;
        }
      }
    }
  };

  const handleUrlKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleLoadUrl();
    }
  };

  const handleUrlPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData?.getData('text')?.trim();
    if (text && text.startsWith('data:image/')) {
      e.preventDefault();
      setUrlInput(text);
      handleLoadUrl(text);
    }
  };

  const cancelImport = () => {
    importAbort.current?.abort();
    importAbort.current = null;
    setImporting(false);
  };

  const clearPicture = () => {
    cancelImport();
    setDraftAvatar(null);
    setUrlInput('');
    setPicError(null);
    setSaved(false);
    if (fileInput.current) fileInput.current.value = '';
  };

  // Invisible or text-direction characters and badge text are refused (D-035): they let a name pass for another or for a label.
  const problem = name.trim() ? nameProblem(name) : null;
  const hasPendingUrl = !!urlInput.trim();
  const hasAnyContent = !!name.trim() || !!draftAvatar || !!profile?.about || !!profile?.extra;
  const incompleteLegacyAvatar = !!draftAvatar && (!draftAvatar.avatarHash || !draftAvatar.avatarFingerprint);

  const previewProfile: Profile | undefined = draftAvatar
    ? {
        id: profile?.id ?? '',
        ownerId: session.identityId,
        revision: profile?.revision ?? 1,
        displayName: name || 'You',
        avatarUrl: draftAvatar.avatarUrl,
        avatarHash: draftAvatar.avatarHash,
        avatarFingerprint: draftAvatar.avatarFingerprint,
        source: 'dashpay',
      }
    : undefined;

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (walletBound || problem || importing || !hasAnyContent) return;
    if (hasPendingUrl) {
      setPicError('Click Load to import that image URL first, or clear the URL box.');
      return;
    }
    if (incompleteLegacyAvatar) {
      setPicError('Reload or replace this picture so its DashPay semantic hash can be saved.');
      return;
    }
    setSaved(false);
    setPicError(null);
    void run(async () => {
      const r = await write(
        forum.ops.profile(
          {
            displayName: name.trim() || undefined,
            ...(profile?.about ? { about: profile.about } : {}),
            ...(draftAvatar
              ? {
                  avatarUrl: draftAvatar.avatarUrl,
                  avatarHash: draftAvatar.avatarHash,
                  avatarFingerprint: draftAvatar.avatarFingerprint,
                }
              : {}),
            ...(profile?.extra ? { extra: profile.extra } : {}),
          },
          profile ?? undefined,
        ),
      );
      const nextProfile: Profile = {
        id: r.id,
        ownerId: session.identityId,
        revision: r.revision ?? 1,
        displayName: name.trim(),
        ...(profile?.about ? { about: profile.about } : {}),
        ...(draftAvatar
          ? {
              avatarUrl: draftAvatar.avatarUrl,
              avatarHash: draftAvatar.avatarHash,
              avatarFingerprint: draftAvatar.avatarFingerprint,
            }
          : {}),
        source: 'dashpay',
        ...(profile?.extra ? { extra: profile.extra } : {}),
      };
      setProfile(nextProfile);
      setDraftAvatar(
        draftAvatar
          ? {
              avatarUrl: draftAvatar.avatarUrl,
              avatarHash: draftAvatar.avatarHash,
              avatarFingerprint: draftAvatar.avatarFingerprint,
            }
          : null,
      );
      onSaved(nextProfile);
      setSaved(true);
    });
  };

  const renderStatus = () => {
    if (importing) {
      return (
        <p className="small muted" role="status">
          <span className="spinner" aria-hidden="true" /> Loading picture &amp; computing semantic hash…
        </p>
      );
    }
    if (!draftAvatar) {
      return (
        <p className="small muted" data-testid="avatar-status">
          Using your identity pattern.
        </p>
      );
    }
    const fpHex = draftAvatar.avatarFingerprint?.length === 8 ? bytesToHex(draftAvatar.avatarFingerprint) : null;
    const isExternal = !draftAvatar.avatarUrl.startsWith('data:');
    const host = isExternal ? urlHost(draftAvatar.avatarUrl) : null;

    if (draftAvatar.fresh) {
      return (
        <>
          <p className="small" data-testid="avatar-status">
            {isExternal ? (
              <>
                External picture from <b>{host ?? 'URL'}</b>
              </>
            ) : (
              <>
                Inline picture ready <span className="muted">({draftAvatar.avatarUrl.length} / {DASHPAY_AVATAR_URL_MAX} chars)</span>
              </>
            )}
          </p>
          {fpHex && (
            <p className="small avatar-verify-line avatar-verify-ok" data-testid="avatar-dhash">
              ✓ Semantic hash (dHash) <code className="mono-ish">{fpHex}</code>
            </p>
          )}
        </>
      );
    }

    // Existing saved DashPay avatar: show live semantic-hash verification result
    if (verifiedExisting.status === 'loading') {
      return (
        <p className="small muted" data-testid="avatar-status">
          <span className="spinner" aria-hidden="true" /> Checking DashPay semantic hash…
        </p>
      );
    }
    if (verifiedExisting.status === 'verified') {
      return (
        <>
          <p className="small" data-testid="avatar-status">
            {isExternal ? (
              <>
                DashPay picture from <b>{host ?? 'URL'}</b>
              </>
            ) : (
              <>
                Inline DashPay picture <span className="muted">({draftAvatar.avatarUrl.length} / {DASHPAY_AVATAR_URL_MAX} chars)</span>
              </>
            )}
          </p>
          <p className="small avatar-verify-line avatar-verify-ok" data-testid="avatar-dhash">
            {verifiedExisting.via === 'sha256' ? (
              <>
                ✓ Verified by SHA-256
                {fpHex ? (
                  <>
                    {' '}
                    · dHash <code className="mono-ish">{fpHex}</code>
                  </>
                ) : null}
              </>
            ) : (
              <>
                ✓ Semantic hash verified · dHash <code className="mono-ish">{verifiedExisting.actualHex}</code>{' '}
                <span className="muted">(distance {verifiedExisting.distance}/64)</span>
              </>
            )}
          </p>
        </>
      );
    }
    if (verifiedExisting.status === 'mismatch') {
      return (
        <>
          <p className="error small" data-testid="avatar-status">
            Picture hidden: external image no longer matches its DashPay semantic hash.
          </p>
          <p className="error small avatar-verify-line" data-testid="avatar-dhash">
            ✕ dHash mismatch (distance {verifiedExisting.distance}/64; expected <code className="mono-ish">{verifiedExisting.expectedHex}</code>)
          </p>
        </>
      );
    }
    if (verifiedExisting.status === 'unverified-cors') {
      return (
        <>
          <p className="small" data-testid="avatar-status">
            DashPay picture from <b>{host ?? 'external host'}</b>
          </p>
          <p className="small muted avatar-verify-line" data-testid="avatar-dhash">
            ○ Semantic hash not checked (host blocks cross-site reads){fpHex ? <> · dHash <code className="mono-ish">{fpHex}</code></> : null}
          </p>
        </>
      );
    }
    return (
      <p className="error small" data-testid="avatar-status">
        Saved picture could not be loaded ({verifiedExisting.status === 'error' ? verifiedExisting.reason : 'unsupported'}). Set a new one or remove it.
      </p>
    );
  };

  return (
    <form className="form" onSubmit={save} onPaste={handlePaste}>
      <h2 id="session-title">Your profile</h2>
      <p className="small muted">Uses your DashPay profile on Dash Platform (shared with DashPay and Dash Evo Tool). Anyone can read it.</p>
      {walletBound ? (
        <>
          <div className="avatar-preview-row">
            <div className="avatar-preview-box" data-testid="avatar-preview">
              <Avatar id={session.identityId} profile={previewProfile} size={48} />
            </div>
            <div className="avatar-preview-meta">
              <p className="small">
                <b>{name || 'No display name set'}</b>
              </p>
              {renderStatus()}
            </div>
          </div>
          <p className="notice-box small" data-testid="wallet-profile-note">
            You signed in with your Dash Wallet, whose session key is scoped to govhub’s forum contract. Edit your DashPay profile in your Dash Wallet — updates
            there appear here automatically.
          </p>
          <div className="form-actions">
            <button type="button" className="btn btn-primary" onClick={onDone}>
              Close
            </button>
          </div>
        </>
      ) : (
        <>
          <label>
            <span>
              Display name <span className="small muted">(up to {DASHPAY_DISPLAY_NAME_MAX} characters)</span>
            </span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={DASHPAY_DISPLAY_NAME_MAX} aria-describedby="name-problem" />
          </label>
          {problem && (
            <p className="error small" id="name-problem" data-testid="name-problem">
              {problem}
            </p>
          )}
          <div className="avatar-field">
            <span className="avatar-field-label">Picture</span>
            <div className="avatar-preview-row">
              <div className="avatar-preview-box" data-testid="avatar-preview">
                <Avatar id={session.identityId} profile={previewProfile} previewSrc={draftAvatar?.previewSrc} size={48} />
              </div>
              <div className="avatar-preview-meta">
                {renderStatus()}
                {draftAvatar && (
                  <button type="button" className="btn btn-quiet avatar-remove-btn" onClick={clearPicture} disabled={importing} data-testid="avatar-remove">
                    Remove picture
                  </button>
                )}
              </div>
            </div>
            <div className="avatar-url-row">
              <label htmlFor={urlId} className="visually-hidden">
                Image URL
              </label>
              <input
                id={urlId}
                type="text"
                inputMode="url"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  setPicError(null);
                }}
                onKeyDown={handleUrlKeyDown}
                onPaste={handleUrlPaste}
                placeholder="Paste an image URL (https://…)"
                spellCheck={false}
                autoComplete="off"
                disabled={importing}
                data-testid="avatar-url-input"
              />
              <button
                type="button"
                className="btn"
                onClick={() => (importing ? cancelImport() : handleLoadUrl())}
                disabled={!importing && !urlInput.trim()}
                data-testid="avatar-url-load"
              >
                {importing ? 'Cancel' : 'Load'}
              </button>
            </div>
            <label
              htmlFor={fileId}
              className={`avatar-drop${dragging ? ' avatar-drop-over' : ''}`}
              data-testid="avatar-dropzone"
              onDragEnter={(e) => {
                e.preventDefault();
                dragDepth.current++;
                setDragging(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (dragDepth.current === 0) setDragging(false);
              }}
              onDrop={handleDrop}
            >
              <input
                ref={fileInput}
                id={fileId}
                type="file"
                accept="image/*"
                className="visually-hidden"
                disabled={importing}
                onChange={(e) => {
                  handleFile(e.target.files?.[0]);
                  e.target.value = '';
                }}
                data-testid="avatar-file-input"
              />
              <span className="avatar-drop-title">Or drop an image here / choose a file</span>
              <span className="small muted">Stored inline on your DashPay profile (no external host needed; you can also paste an image).</span>
            </label>
            {picError && (
              <p className="error small" role="alert" data-testid="avatar-error">
                {picError}
              </p>
            )}
          </div>
          <p className="muted small">Saving updates your DashPay profile (~{formatCredits(profile ? COSTS.profileReplace : COSTS.profileCreate, true)}).</p>
          {saved && <p className="notice">DashPay profile saved on Platform.</p>}
          <WriteError error={error} needsTopUp={needsTopUp} onTopUp={onDone} />
          <div className="form-actions">
            <button type="submit" className="btn btn-primary" disabled={busy || importing || profile === undefined || !hasAnyContent || !!problem}>
              {busy ? 'Saving…' : profile ? 'Save profile' : 'Create profile'}
            </button>
            <button type="button" className="btn btn-quiet" onClick={onDone}>
              Close
            </button>
          </div>
        </>
      )}
    </form>
  );
}
