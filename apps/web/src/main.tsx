import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import '@fontsource-variable/archivo/wdth.css';
import './styles.css';
import { AppProvider, useApp } from './app/context.tsx';
import { ForumProvider } from './app/forum.tsx';
import { AuthProvider } from './auth/context.tsx';
import { BadgePage } from './badge/BadgePage.tsx';
import { BadgeProvider } from './badge/context.tsx';
import { FramedNotice, isFramed } from './app/frame.tsx';
import { Layout } from './app/Layout.tsx';
import { preloadSdk } from './data/platform.ts';
import { AboutPage } from './pages/AboutPage.tsx';
import { VerificationPage } from './pages/VerificationPage.tsx';
import { ActivePage } from './pages/ActivePage.tsx';
import { ContestVotesProvider } from './contests/ContestVotes.tsx';
import { GuestKeysProvider } from './contests/GuestKeys.tsx';
import { PastPage } from './pages/PastPage.tsx';
import { ProposalByHash, ProposalByName } from './pages/ProposalPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { TrustPage } from './pages/TrustPage.tsx';
import { MasternodesPage } from './pages/MasternodesPage.tsx';
import { MyVotesPage } from './pages/MyVotesPage.tsx';
import { KeyringProvider } from './voting/KeyringContext.tsx';
import { installStaleChunkHandlers } from './lib/staleChunk.ts';
import { Suspense, useEffect } from 'react';
import { retryLazy } from './lib/retryLazy.tsx';

// The wizard brings key derivation and transaction building (@govhub/auth): loaded when it is opened.
const NewProposalPage = retryLazy(() => import('./pages/NewProposalPage.tsx').then((m) => ({ default: m.NewProposalPage })));
// Username contests: loaded when /names is opened.
const ContestsPage = retryLazy(() => import('./pages/ContestsPage.tsx').then((m) => ({ default: m.ContestsPage })));
const ContestPage = retryLazy(() => import('./pages/ContestPage.tsx').then((m) => ({ default: m.ContestPage })));
// Moderator elections: loaded when /moderators is opened.
const ElectionsPage = retryLazy(() => import('./pages/ElectionsPage.tsx').then((m) => ({ default: m.ElectionsPage })));
const ElectionPage = retryLazy(() => import('./pages/ElectionPage.tsx').then((m) => ({ default: m.ElectionPage })));
// Masternode polls: loaded when /polls is opened.
const PollsPage = retryLazy(() => import('./pages/PollsPage.tsx').then((m) => ({ default: m.PollsPage })));
const PollPage = retryLazy(() => import('./pages/PollPage.tsx').then((m) => ({ default: m.PollPage })));
const NewPollPage = retryLazy(() => import('./pages/NewPollPage.tsx').then((m) => ({ default: m.NewPollPage })));

/** Starts downloading evo-sdk (big WASM chunk) once the first paint is done, in live mode only. */
function SdkWarmup() {
  const { mode, registry } = useApp();
  useEffect(() => {
    if (mode !== 'live') return;
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback ?? ((cb: () => void) => setTimeout(cb, 200));
    idle(() => preloadSdk(registry));
  }, [mode, registry]);
  return null;
}

function NotFoundPage() {
  return (
    <section className="page-narrow">
      <h1>Page not found</h1>
      <p>
        <Link to="/">Back to active proposals</Link>
      </p>
    </section>
  );
}

// before anything lazy is loaded: a tab older than the current deploy reloads (or says so) instead of failing
installStaleChunkHandlers();

createRoot(document.getElementById('root')!).render(
  // inside another page's frame: no app at all (no data, no storage, nothing to click), only a way out
  isFramed() ? (
    <FramedNotice />
  ) : (
  <StrictMode>
    <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}>
      <AppProvider>
        <ForumProvider>
          <AuthProvider>
            <KeyringProvider>
            <BadgeProvider>
            <ContestVotesProvider>
            <GuestKeysProvider>
            <SdkWarmup />
            <Routes>
              <Route element={<Layout />}>
                <Route index element={<ActivePage />} />
                <Route path="past" element={<PastPage />} />
                <Route path="p/h/:hash" element={<ProposalByHash />} />
                <Route path="p/:name" element={<ProposalByName />} />
                <Route path="p/:identity/:name" element={<ProposalByName />} />
                <Route
                  path="create"
                  element={
                    <Suspense fallback={<p className="page-narrow muted">Loading…</p>}>
                      <NewProposalPage />
                    </Suspense>
                  }
                />
                <Route path="names">
                  <Route index element={<Suspense fallback={<p className="page-narrow muted">Loading…</p>}><ContestsPage /></Suspense>} />
                  <Route path=":label" element={<Suspense fallback={<p className="page-narrow muted">Loading…</p>}><ContestPage /></Suspense>} />
                </Route>
                <Route path="moderators">
                  <Route index element={<Suspense fallback={<p className="page-narrow muted">Loading…</p>}><ElectionsPage /></Suspense>} />
                  <Route path=":target" element={<Suspense fallback={<p className="page-narrow muted">Loading…</p>}><ElectionPage /></Suspense>} />
                </Route>
                <Route path="polls">
                  <Route index element={<Suspense fallback={<p className="page-narrow muted">Loading…</p>}><PollsPage /></Suspense>} />
                  <Route path="new" element={<Suspense fallback={<p className="page-narrow muted">Loading…</p>}><NewPollPage /></Suspense>} />
                  <Route path=":id" element={<Suspense fallback={<p className="page-narrow muted">Loading…</p>}><PollPage /></Suspense>} />
                </Route>
                <Route path="settings" element={<SettingsPage />} />
                <Route path="masternodes" element={<MasternodesPage />} />
                <Route path="votes" element={<MyVotesPage />} />
                <Route path="badge" element={<BadgePage />} />
                <Route path="about" element={<AboutPage />} />
                <Route path="about/verification" element={<VerificationPage />} />
                <Route path="about/trust" element={<TrustPage />} />
                <Route path="*" element={<NotFoundPage />} />
              </Route>
            </Routes>
            </GuestKeysProvider>
            </ContestVotesProvider>
            </BadgeProvider>
            </KeyringProvider>
          </AuthProvider>
        </ForumProvider>
      </AppProvider>
    </BrowserRouter>
  </StrictMode>
  ),
);
