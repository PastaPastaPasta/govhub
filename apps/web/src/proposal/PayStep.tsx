// Step 4: the fee. First the backup file (the fee is burned once paid, so the way back has to exist before any money moves), then
// one of two ways to pay: from any wallet through a one-time deposit address this browser watches (path b), or with Dash Core's own
// `gobject prepare` (path a), whose txid the browser then checks over DAPI.
import {
  addressOf, appKeyTag, coinType, PAY_CONTRACTS, MIN_COLLATERAL_DEPOSIT_DUFFS, newCollateralFunding, proposalDepositKey, proposalDepositPath, publicKeyOf, wipe, type CollateralFundingView, type DepositKey, type DepositKeySource,
} from '@govhub/auth';
import { duffsToDash, GOV_CHAIN_PARAMS, GOVERNANCE_PROPOSAL_FEE_DUFFS, gobjectPrepareCommand, isCollateralChangeAddress } from '@govhub/verify';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../app/context.tsx';
import { useForum } from '../app/forum.tsx';
import { useAuth } from '../auth/context.tsx';
import { demoWalletSessionOf } from '../auth/demoWalletSession.ts';
import { Qr } from '../auth/Qr.tsx';
import { errText } from '../lib/format.ts';
import { isStaleChunkError, reloadNow, STALE_TEXT } from '../lib/staleChunk.ts';
import { openSignIn } from '../ui/SignIn.tsx';
import { CopyButton } from '../ui/vote/common.tsx';
import { backupFile, backupMilestone, canUnlock, collateralTxid, depositArrived, draftStore, feeUnit, nextDepositIndex, payNowProblem, unlockDraft, type BackupMilestone, type ProposalDraft } from './draft.ts';
import { demoDepositKey, demoDepositSource, type CollateralCheck, type WizardServices } from './services.ts';

export interface PayProps {
  draft: ProposalDraft;
  /** Saves synchronously and throws when it could not (nothing is paid then). */
  commit(f: (d: ProposalDraft) => ProposalDraft): ProposalDraft;
  services: WizardServices;
}

export function downloadBackup(d: ProposalDraft): void {
  const f = backupFile(d);
  const url = URL.createObjectURL(new Blob([f.text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = f.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const BACKUP_HAS_TX = 'It now includes the fee transaction. With it, this proposal can be submitted from any device, or with Dash Core, even if this browser forgets it.';
const BACKUP_WHY: Record<BackupMilestone, string> = {
  locked: 'Once the fee is paid it is gone. This file holds everything needed to submit the proposal from any device, or with Dash Core, even if this browser forgets it. It contains no keys.',
  deposit: 'It now includes the deposit address, so a payment to it can be found from any device.',
  signed: BACKUP_HAS_TX,
  paid: BACKUP_HAS_TX,
};

export function BackupBox({ draft, commit, compact = false }: Pick<PayProps, 'draft' | 'commit'> & { compact?: boolean }) {
  const [showText, setShowText] = useState(false);
  const mark = () => commit((d) => ({ ...d, backup: { at: Date.now(), milestone: backupMilestone(d) } }));
  const milestone = backupMilestone(draft);
  // a backup from an earlier step lacks what came after (the deposit address, the signed fee transaction, its txid)
  const done = draft.backup?.milestone === milestone;
  return (
    <section className={`pw-backup${done ? ' pw-backup-done' : ''}`} aria-labelledby="pw-backup-title" data-testid="p-backup">
      <h3 id="pw-backup-title">{done ? '✓ Backup saved' : draft.backup ? 'Save the backup again' : 'First, save a backup'}</h3>
      {!compact && !done && <p className="small">{BACKUP_WHY[milestone]}</p>}
      <div className="form-actions">
        <button
          type="button"
          className={done ? 'btn btn-s' : 'btn btn-primary'}
          data-testid="p-backup-download"
          onClick={() => {
            downloadBackup(draft);
            mark();
          }}
        >
          Download backup
        </button>
        <button type="button" className="btn btn-s btn-quiet" onClick={() => setShowText((v) => !v)}>
          {showText ? 'Hide the text' : "Can't download? Copy it instead"}
        </button>
      </div>
      {showText && (
        <div className="pw-backup-text">
          <textarea readOnly rows={6} value={backupFile(draft).text} aria-label="Backup file contents" />
          <span className="vwin-copy" onClick={mark}>
            Copy <CopyButton text={backupFile(draft).text} label="Copy the backup" />
          </span>
        </div>
      )}
    </section>
  );
}

export function PayStep({ draft, commit, services }: PayProps) {
  const { gov, source } = useApp();
  const ready = !!draft.backup;
  // a Dash wallet sign-in pays by QR code with the app key its wallet granted (appkey.ts); one whose wallet sent none pays with Dash Core
  const session = useAuth().session;
  const demoWallet = demoWalletSessionOf(useForum().session);
  const noAppKey = services.demo ? !!demoWallet && !demoWallet.appKey : session?.source === 'wallet' && !session.appKey;
  const method = noAppKey && draft.payment?.method === 'browser' && !draft.payment.funding ? undefined : draft.payment?.method;
  const problem = payNowProblem(draft.lock!, gov.height.data?.value ?? null, source.now(), GOV_CHAIN_PARAMS[services.network].maturityWindow);
  // only before a way to pay is under way: once a deposit address is shown, or Dash Core's `gobject prepare` may have run, money may
  // already have moved, and the txid must stay enterable
  const gate = useRelayGate(services, !draft.payment?.funding && method !== 'core');
  const [override, setOverride] = useState(false);
  const blocked = !override && !draft.payment?.funding && method !== 'core' ? gate.blocked : null;
  const recheck = gate.recheck;
  if (problem && !draft.payment?.funding) {
    return (
      <div className="pw-form" data-testid="p-pay">
        <p className="error" role="alert" data-testid="p-pay-too-late">
          Don't pay for this proposal: {problem} Nothing has been paid. Start a new proposal (it is free until you pay) with later dates.
        </p>
        <BackupBox draft={draft} commit={commit} />
        <BackToReview draft={draft} commit={commit} />
      </div>
    );
  }
  return (
    <div className="pw-form" data-testid="p-pay">
      {canUnlock(draft) && (
        <p className="notice-box small" data-testid="p-pay-final">
          After you pay, the proposal can't be edited. To change anything, go back to Review now.
        </p>
      )}
      <BackupBox draft={draft} commit={commit} />
      <section className={`pw-methods${ready ? '' : ' pw-locked'}`} aria-labelledby="pw-pay-title" aria-disabled={!ready}>
        <h3 id="pw-pay-title">Pay the fee</h3>
        {method !== 'core' && !draft.payment?.funding && <FeeExplainer unit={feeUnit(services.network)} />}
        {!ready && <p className="muted small">Save the backup first.</p>}
        {ready && blocked && <RelayDown reason={blocked} recheck={recheck} checking={gate.checking} override={() => setOverride(true)} />}
        {ready && !blocked && !method && (
          <div className="pw-choices">
            {noAppKey ? (
              <div className="choice pw-choice-note" data-testid="p-pay-wallet-nokey">
                <b>From any Dash wallet</b>
                <span className="small muted">
                  {PAY_CONTRACTS[source.registry.platformNetwork] || services.demo
                    ? "Not available with this sign-in: your Dash wallet did not share govhub's payment key, which the one-time payment address comes from (so the money can always be recovered). Pay with Dash Core, or sign in again with an up-to-date Dash wallet or your recovery phrase."
                    : 'Not available yet with a Dash wallet sign-in: the one-time payment address has to come from a key govhub can derive again, so the money can always be recovered. Pay with Dash Core, or sign in with your recovery phrase.'}
                </span>
              </div>
            ) : (
              <button type="button" className="choice" data-testid="p-pay-browser" onClick={() => commit((d) => ({ ...d, payment: { method: 'browser' } }))}>
                <b>From any Dash wallet</b>
                <span className="small muted">Scan a QR code with DashPay, Dash Core or any wallet. This page builds the fee transaction and sends what is left back to you.</span>
              </button>
            )}
            <button type="button" className="choice" data-testid="p-pay-core" onClick={() => commit((d) => ({ ...d, payment: { method: 'core' } }))}>
              <b>With Dash Core</b>
              <span className="small muted">Run one command in Dash Core's console with a funded wallet, then paste the transaction id here.</span>
            </button>
          </div>
        )}
        {ready && !blocked && method === 'browser' && <BrowserPay draft={draft} commit={commit} services={services} />}
        {ready && !blocked && method === 'core' && <CorePay draft={draft} commit={commit} services={services} />}
        {ready && !blocked && method && !draft.payment?.funding && (
          <button type="button" className="btn btn-s btn-quiet" onClick={() => commit((d) => ({ ...d, payment: undefined }))} data-testid="p-pay-change">
            Choose another way to pay
          </button>
        )}
      </section>
      <BackToReview draft={draft} commit={commit} />
    </div>
  );
}

/**
 * Back to Review while no fee transaction exists. Once a deposit address was shown, or Dash Core may have paid, it asks first: money
 * may already be on its way for these exact details.
 */
function BackToReview({ draft, commit }: Pick<PayProps, 'draft' | 'commit'>) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = canUnlock(draft);
  const funding = draft.payment?.funding;
  const risky = !!funding || draft.payment?.method === 'core';
  const back = () => {
    setError(null);
    try {
      commit(unlockDraft);
    } catch (e) {
      setError(errText(e));
    }
  };
  return (
    <div className="pw-back" data-testid="p-pay-back-box">
      {asking && open && (
        <div className="notice-box small" role="alert" data-testid="p-pay-back-confirm">
          <p>
            {funding ? (
              <>
                Only go back if you have not sent anything to <span className="break">{funding.address}</span>. Money sent there is not lost (Settings → Recover funds returns it), but
                it would not pay for the changed proposal.
              </>
            ) : (
              <>Only go back if you have not run the gobject prepare command: once it has run, the fee is paid for these exact details.</>
            )}{' '}
            Going back also needs a new backup.
          </p>
          <div className="form-actions">
            <button type="button" className="btn btn-s" onClick={back} data-testid="p-pay-back-confirm-yes">
              Go back to Review
            </button>
            <button type="button" className="btn btn-s btn-quiet" onClick={() => setAsking(false)}>
              Stay here
            </button>
          </div>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
      {!(asking && open) && (
        <div className="form-actions">
          <button type="button" className="btn" disabled={!open} onClick={() => (risky ? setAsking(true) : back())} data-testid="p-pay-back">
            Back
          </button>
          {!open && (
            <span className="muted small" data-testid="p-pay-back-locked">
              {collateralTxid(draft) || draft.payment?.funding?.state === 'broadcast'
                ? 'The fee transaction exists and commits to these exact details, so they can no longer be changed.'
                : depositArrived(draft)
                  ? 'Money arrived at the deposit address for these exact details, so they can no longer be changed here. To start over instead, Settings → Recover funds returns it.'
                  : null}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

/** Polls the relays (every minute while none is ready): `blocked` is why paying now would strand the proposal, null when fine. */
function useRelayGate(services: WizardServices, active: boolean): { blocked: string | null; checking: boolean; recheck(): void } {
  const [blocked, setBlocked] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!active) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      setChecking(true);
      try {
        const r = await services.relaysReady();
        if (!live) return;
        setBlocked(r.ok ? null : r.reason);
        if (!r.ok) timer = setTimeout(() => void run(), 60_000);
      } catch {
        // a check that could not run does not block (the submit step still offers Dash Core)
        if (live) setBlocked(null);
      } finally {
        if (live) setChecking(false);
      }
    };
    void run();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [services, active, nonce]);
  return { blocked, checking, recheck: () => setNonce((n) => n + 1) };
}

function RelayDown({ reason, recheck, checking, override }: { reason: string; recheck(): void; checking: boolean; override(): void }) {
  return (
    <div className="pw-form" data-testid="p-relay-down">
      <div className="auth-error" role="alert">
        <p>
          <b>Don't pay yet:</b> {reason}, so your proposal could not be sent to the network after you pay. Nothing has been paid. This page checks again every minute.
        </p>
        <div className="form-actions">
          <button type="button" className="btn btn-s" onClick={recheck} disabled={checking} data-testid="p-relay-recheck">
            {checking ? 'Checking…' : 'Check again'}
          </button>
        </div>
      </div>
      <details className="pw-details">
        <summary>Advanced: already paid, or submitting with your own Dash Core?</summary>
        <p className="small">
          If you already paid this fee, or you run Dash Core and will submit the proposal yourself (the next step shows the command), you can continue. Without a working relay, nothing
          submits it for you.
        </p>
        <button type="button" className="btn btn-s" onClick={override} data-testid="p-relay-override">
          Continue anyway
        </button>
      </details>
    </div>
  );
}

/** The total to send: the burn alone is not enough, the network fee comes on top. */
function FeeExplainer({ unit }: { unit: string }) {
  return (
    <p className="small" data-testid="p-fee-explain">
      Total <b data-testid="p-fee-recommended">{duffsToDash(MIN_COLLATERAL_DEPOSIT_DUFFS)} {unit}</b>: {duffsToDash(GOVERNANCE_PROPOSAL_FEE_DUFFS)} {unit} is burned, plus a tiny
      network fee.
    </p>
  );
}

/** The deposit key for this draft from whoever is signed in (seed, pasted key, or the demo), and its default refund address. */
function useDepositSigner(services: WizardServices) {
  const { session: forumSession } = useForum();
  const auth = useAuth();
  const { source } = useApp();
  const network = services.network;
  const s = auth.session;
  return useMemo(() => {
    // a Dash wallet sign-in: from the app key, which the same wallet grants again on every connect and its phrase derives
    const demoApp = services.demo ? demoWalletSessionOf(forumSession)?.appKey : undefined;
    const app = demoApp ?? (s && !s.ended ? s.appKey : undefined);
    const identityId = demoApp ? forumSession?.identityId : s?.identityId;
    if (app && identityId) {
      if (!demoApp && (s!.network !== network || source.registry.platformNetwork !== network)) return { error: 'network' as const };
      const tag = appKeyTag(app.publicKey);
      const key = (src: DepositKeySource): DepositKey => proposalDepositKey(src, { appKey: app }, network);
      const fresh = (index: number): DepositKeySource => ({ kind: 'appkey', index, identityId, contractId: app.contractId, tag });
      // no default: the change goes straight to the wallet, never to an address the (shareable) app key derives
      return { key, fresh, refund: '', refundLabel: '' };
    }
    if (services.demo) {
      const id = forumSession?.identityId;
      if (!id) return { error: 'sign-in' as const };
      const key = (src: DepositKeySource) => demoDepositKey(id, src.index);
      const fresh = (index: number) => demoDepositSource(id, index);
      return { key, fresh, refund: addressOf(demoDepositKey(id, 999).publicKey, network), refundLabel: 'your demo address' };
    }
    if (!s || s.ended) return { error: 'sign-in' as const };
    if (s.network !== network || source.registry.platformNetwork !== network) return { error: 'network' as const };
    const secret = { wallet: s.wallet, sessionKey: s.privateKey };
    const key = (src: DepositKeySource): DepositKey => proposalDepositKey(src, secret, network);
    const fresh = (index: number): DepositKeySource => (s.wallet ? { kind: 'seed', index } : { kind: 'session', index, identityId: s.identityId });
    let refund: string;
    let refundLabel: string;
    if (s.wallet) {
      const k = s.wallet.derive(`m/44'/${coinType(network)}'/0'/0/0`);
      refund = addressOf(k.publicKey, network);
      wipe(k.privateKey);
      refundLabel = "your recovery phrase's first wallet address (m/44'/…/0'/0/0, which DashPay and Dash Core find when they restore it)";
    } else {
      refund = addressOf(publicKeyOf(s.privateKey), network);
      refundLabel = 'the address of the key you signed in with (import that key into a wallet to spend it). That key is public on Dash Platform, so this ties the payment to your identity on chain; enter another address to avoid that';
    }
    return { key, fresh, refund, refundLabel };
  }, [services.demo, forumSession, s, network, source.registry.platformNetwork]);
}

function BrowserPay({ draft, commit, services }: PayProps) {
  const signer = useDepositSigner(services);
  const phraseSignIn = !!useAuth().session?.wallet;
  const funding = draft.payment?.funding;
  const [refund, setRefund] = useState('');
  const [view, setView] = useState<CollateralFundingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [stale, setStale] = useState(false);
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const network = services.network;
  const { gov, source } = useApp();
  // read when the fee transaction is about to be built (a payment can arrive much later than the address was shown)
  const problemRef = useRef<() => string | null>(() => null);
  problemRef.current = () => payNowProblem(draft.lock!, gov.height.data?.value ?? null, source.now(), GOV_CHAIN_PARAMS[network].maturityWindow);

  const keyMismatch = useMemo(() => {
    if (!funding || 'error' in signer) return false;
    let k: DepositKey;
    try {
      k = signer.key(funding.source);
    } catch {
      return true; // this sign-in cannot derive it at all (another kind of sign-in, or a Dash wallet that did not share the key)
    }
    try {
      return addressOf(k.publicKey, network) !== funding.address;
    } finally {
      wipe(k.privateKey);
    }
  }, [funding, signer, network]);

  // run (or resume) the deposit watcher and the collateral, once a record exists and the signer matches it
  useEffect(() => {
    if (!funding || (funding.state === 'broadcast' && draft.payment?.txid)) return;
    if ('error' in signer || keyMismatch) return;
    const ac = new AbortController();
    const key = signer.key(funding.source);
    setError(null);
    services
      .fundCollateral({
        record: structuredClone(funding),
        key,
        signal: ac.signal,
        guard: () => problemRef.current(),
        onUpdate: (v) => !ac.signal.aborted && setView(v),
        // throws (so nothing is broadcast) once the proposal went back to Review: a fee for the old details must not be paid
        save: (r) =>
          void commitRef.current((d) => {
            // another tab may have taken it back to Review: the stored copy must still be this lock and this deposit
            const stored = draftStore(localStorage).load(d.id) ?? d;
            for (const x of [d, stored]) {
              if (x.lock?.govHashRaw !== r.govHashRaw || x.payment?.funding?.address !== r.address) throw new Error('the proposal was changed; this payment was stopped');
            }
            return { ...d, payment: { ...d.payment!, funding: structuredClone(r) } };
          }),
      })
      .then(({ txid }) => {
        if (!ac.signal.aborted) commitRef.current((d) => ({ ...d, payment: { ...d.payment!, txid } }));
      })
      .catch((e) => {
        if (ac.signal.aborted) return;
        // a tab older than the current deploy: retrying fetches the same missing code, only a reload helps
        setStale(isStaleChunkError(e));
        setError(isStaleChunkError(e) ? STALE_TEXT : errText(e));
      })
      .finally(() => wipe(key.privateKey));
    return () => ac.abort();
    // the record changes on every save; the run is keyed by its address (and an explicit retry)
  }, [funding?.address, keyMismatch, attempt, 'error' in signer]); // eslint-disable-line react-hooks/exhaustive-deps

  if ('error' in signer) {
    return signer.error === 'network' ? (
      <p className="notice-box small" data-testid="p-pay-network">
        Paying from the browser needs a network profile whose Platform and Core networks match (Testnet or Mainnet in Settings). Pay with Dash Core instead.
      </p>
    ) : (
      <div className="notice-box" data-testid="p-pay-signin">
        <p className="small">
          Paying from the browser needs a govhub sign-in: the one-time deposit address is derived from your recovery phrase (or signed-in key), so whatever is sent to it can
          always be recovered, on any device.
        </p>
        <button type="button" className="btn btn-s" onClick={openSignIn}>
          Sign in
        </button>
      </div>
    );
  }
  if (funding && keyMismatch) {
    return (
      <p className="error" data-testid="p-pay-wrong-key">
        This payment was started with another sign-in (deposit address {funding.address}).{' '}
        {funding.source.kind === 'appkey'
          ? phraseSignIn
            ? 'This recovery phrase does not hold the Dash wallet key it came from. Connect that Dash wallet to continue it.'
            : 'Connect the same Dash wallet (an up-to-date one that shares govhub\'s payment key), or sign in with its recovery phrase, to continue it.'
          : `Sign in with the same ${funding.source.kind === 'seed' ? 'recovery phrase' : 'key'} to continue it.`}
      </p>
    );
  }
  if (!funding) {
    const value = refund || signer.refund;
    const refundOk = isCollateralChangeAddress(value.trim(), network);
    const start = () => {
      setError(null);
      try {
        const store = draftStore(localStorage);
        const addressAt = (i: number) => {
          const k = signer.key(signer.fresh(i));
          try {
            return addressOf(k.publicKey, network);
          } finally {
            wipe(k.privateKey);
          }
        };
        const index = nextDepositIndex(store.list(network), addressAt, 20, Math.random, store.reserved());
        const depositSource = signer.fresh(index);
        const k = signer.key(depositSource);
        try {
          const rec = newCollateralFunding({ network, source: depositSource, key: k, govHashRaw: draft.lock!.govHashRaw, refundAddress: value.trim() });
          commit((d) => ({ ...d, payment: { method: 'browser', funding: rec } }));
        } finally {
          wipe(k.privateKey);
        }
      } catch (e) {
        setError(errText(e));
      }
    };
    return (
      <div className="pw-form">
        <p data-testid="p-pay-how">
          Next you get a one-time payment address and a QR code. Scan it with DashPay or any Dash wallet on your phone, or copy the address, and send the total above.
        </p>
        <div className="pw-field">
          <label htmlFor="p-refund">
            Your change comes back to <span className="muted">(this is not where you pay)</span>
          </label>
          <input id="p-refund" data-testid="p-refund" value={value} spellCheck={false} autoComplete="off" onChange={(e) => setRefund(e.target.value)} />
          {refundOk ? (
            <p className="muted small">{value === signer.refund ? `Default: ${signer.refundLabel}.` : 'Your address.'} Anything above the fee comes back here in the same transaction.</p>
          ) : !value.trim() ? (
            <p className="muted small" data-testid="p-refund-ask">Paste a receive address from your Dash wallet (in DashPay: Receive). Anything above the fee comes back there in the same transaction.</p>
          ) : (
            <p className="error small">Enter an ordinary Dash address of this network (one starting with {network === 'mainnet' ? 'X' : 'y'}): Dash Core refuses a fee transaction that pays any other kind.</p>
          )}
        </div>
        {error && <p className="error">{error}</p>}
        <div className="form-actions">
          <button type="button" className="btn btn-primary" disabled={!refundOk} onClick={start} data-testid="p-pay-start">
            Show the payment address and QR code
          </button>
        </div>
      </div>
    );
  }
  return <Deposit draft={draft} view={view} error={error} stale={stale} retry={() => setAttempt((a) => a + 1)} services={services} />;
}

const STEPS: Array<{ id: string; label: string }> = [
  { id: 'awaiting-deposit', label: 'Waiting for your payment' },
  { id: 'building', label: 'Payment received; fee transaction built and saved' },
  { id: 'broadcast', label: 'Fee transaction sent to the network' },
];

function Deposit(p: { draft: ProposalDraft; view: CollateralFundingView | null; error: string | null; stale: boolean; retry(): void; services: WizardServices }) {
  const { draft, view, error, stale, retry, services } = p;
  const f = draft.payment!.funding!;
  const unit = feeUnit(services.network);
  const fmt = (d: bigint) => `${duffsToDash(d)} ${unit}`;
  const at = STEPS.findIndex((s) => s.id === (view?.state ?? f.state));
  if (!view && !error) {
    return (
      <p className="muted" data-testid="p-pay-connecting">
        <span className="spinner" aria-hidden="true" /> Getting your payment address… It appears once this page is watching the Dash network for your payment, so the payment
        is seen within seconds.
      </p>
    );
  }
  const seen = view ? view.receivedDuffs + view.pendingDuffs : 0n;
  return (
    <div className="funding" aria-live="polite" data-testid="p-deposit" data-state={view?.state ?? f.state}>
      {view && view.state === 'awaiting-deposit' && (
        <div className="pw-deposit" data-testid="p-deposit-pay">
          {/* what to send first, then where (QR and address together), then the fine print; the change address last, never next to the pay-to one */}
          {seen > 0n && view.remainingDuffs > 0n ? (
            <p className="pw-deposit-lead" data-testid="p-underpaid">
              Received <b>{fmt(seen)}</b>, still need <b>{fmt(view.remainingDuffs)}</b>. Send the rest to the same one-time address.
            </p>
          ) : seen > 0n ? (
            <p className="pw-deposit-lead">
              Received <b>{fmt(seen)}</b>: enough. Waiting for InstantSend or a block.
            </p>
          ) : (
            <p className="pw-deposit-lead" data-testid="p-deposit-lead">
              Send <b data-testid="p-deposit-amount">{fmt(view.remainingDuffs)}</b> to this one-time address
            </p>
          )}
          <div className="deposit">
            <Qr text={view.uri} label={`Dash payment request to ${view.address}`} />
            <div className="deposit-addr">
              <p className="address" data-testid="p-deposit-address">
                {view.address}
              </p>
              <div className="form-actions">
                <button type="button" className="btn btn-s" onClick={() => navigator.clipboard?.writeText(view.address)}>
                  Copy address
                </button>
                <a className="btn btn-s" href={view.uri}>
                  Open in wallet
                </a>
                {services.simulatePayment && (
                  <button type="button" className="btn btn-s btn-primary" onClick={services.simulatePayment} data-testid="p-demo-pay">
                    Simulate the payment (demo)
                  </button>
                )}
              </div>
              <p className="muted small">Scan the QR code with DashPay or any Dash wallet, or copy the address.</p>
            </div>
          </div>
          <p className="muted small">Keep this page open until the fee transaction is sent (a few seconds after your payment is confirmed by InstantSend).</p>
          <p className="muted small pw-change-note" data-testid="p-change-note">
            Any extra comes back to: <span className="break">{f.refundAddress}</span>
          </p>
        </div>
      )}
      <ol className="fund-steps">
        {STEPS.map((s, i) => (
          <li key={s.id} data-status={f.state === 'broadcast' || i < at ? 'done' : i === at ? 'now' : 'todo'}>
            <span className="fund-dot" aria-hidden="true" />
            {s.label}
          </li>
        ))}
      </ol>
      {view?.note && <p className="muted small">{view.note}</p>}
      {f.tx && (
        <p className="muted small break" data-testid="p-fee-tx">
          Fee transaction {f.tx.txid}: burns {fmt(BigInt(f.tx.burnDuffs))}, network fee {fmt(BigInt(f.tx.feeDuffs))}
          {BigInt(f.tx.changeDuffs) > 0n && <>, {fmt(BigInt(f.tx.changeDuffs))} back to {f.refundAddress}</>}.
        </p>
      )}
      {view && view.lateDuffs > 0n && (
        <p className="notice-box small">
          {fmt(view.lateDuffs)} arrived after the fee transaction was made and is still at {view.address}. Your sign-in controls it: Settings → Recover funds finds it and sends it back.
        </p>
      )}
      {error && (
        <div className="auth-error" role="alert" data-testid="p-pay-error">
          <p>{error}</p>
          {!view && (
            <p className="small">
              The payment address and QR code appear once this page is watching the Dash network for your payment.
              {f.state === 'awaiting-deposit' && !f.deposits.length && !f.tx
                ? ' Nothing has been paid from this page. If you sent money to this address in an earlier visit, it is found as soon as the page reconnects.'
                : ' Your payment was already recorded and is picked up again as soon as the page reconnects.'}
            </p>
          )}
          <p className="muted small">
            {stale
              ? 'Reloading keeps your progress: this proposal opens again at this step (sign in again if asked). If govhub was not updated, a network problem can look the same: try again.'
              : 'Progress is saved. Trying again continues where it stopped; the fee is never paid twice.'}
          </p>
          <div className="form-actions">
            {stale && (
              <button type="button" className="btn" onClick={reloadNow} data-testid="p-pay-reload">
                Reload
              </button>
            )}
            <button type="button" className={stale ? 'btn btn-quiet' : 'btn'} onClick={retry} data-testid="p-pay-retry">
              Try again
            </button>
          </div>
        </div>
      )}
      <details className="pw-details">
        <summary>Details</summary>
        <p className="small muted">
          The deposit address is derived from your{' '}
          {f.source.kind === 'seed'
            ? `recovery phrase at ${proposalDepositPath(services.network, f.source.index)}`
            : f.source.kind === 'appkey'
              ? `Dash wallet's govhub payment key (govhub derivation, index ${f.source.index}); connecting the same wallet, or its recovery phrase, derives it again`
              : `signed-in key (govhub derivation, index ${f.source.index})`}
          .
          Only payments that InstantSend locked or a block confirmed are spent. The fee transaction is [OP_RETURN with the proposal hash, worth {duffsToDash(GOVERNANCE_PROPOSAL_FEE_DUFFS)} {unit}] plus your change, and it is saved in this
          browser before it is sent.
        </p>
      </details>
    </div>
  );
}

function CorePay({ draft, commit, services }: PayProps) {
  const lock = draft.lock!;
  const [txid, setTxid] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CollateralCheck | null>(null);
  const prepare = gobjectPrepareCommand(lock);
  const clean = txid.trim().toLowerCase();
  const valid = /^[0-9a-f]{64}$/.test(clean);
  const check = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await services.checkCollateral(lock, clean);
      setResult(r);
      if (r.state === 'mempool' || r.state === 'mined') commit((d) => ({ ...d, payment: { method: 'core', txid: clean } }));
    } catch (e) {
      setResult({ state: 'error', confirmations: 0, basis: 'reported', final: false, message: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="pw-form" data-testid="p-core">
      <ol className="pw-howto">
        <li>Open Dash Core with a wallet holding at least {duffsToDash(GOVERNANCE_PROPOSAL_FEE_DUFFS + 10_000n)} {feeUnit(services.network)} (Window → Console, or dash-cli).</li>
        <li>
          Run this command. It pays the fee and prints a transaction id.
          <pre className="pw-code" data-testid="p-prepare">
            {prepare}
          </pre>
          <span className="vwin-copy">
            Copy <CopyButton text={prepare} label="Copy the gobject prepare command" />
          </span>
        </li>
        <li>
          Paste the transaction id:
          <div className="pw-inline">
            <input aria-label="Collateral transaction id" data-testid="p-txid" value={txid} onChange={(e) => setTxid(e.target.value)} spellCheck={false} autoComplete="off" placeholder="64 hex characters" />
            <button type="button" className="btn btn-primary" disabled={!valid || busy} onClick={() => void check()} data-testid="p-txid-check">
              {busy ? 'Checking…' : 'Check'}
            </button>
          </div>
        </li>
      </ol>
      {result && result.state === 'invalid' && (
        <p className="error" role="alert" data-testid="p-txid-invalid">
          This transaction does not pay the fee for this proposal: {result.message}. Run the exact command above: any change to the time or the data is a different proposal.
        </p>
      )}
      {result && result.state === 'not-found' && <p className="notice-box small">No DAPI node knows this transaction yet. Wait a few seconds and check again, or check the id.</p>}
      {result && result.state === 'error' && <p className="error small">Could not check it: {result.message}</p>}
      <p className="muted small">
        Dash Core keeps the proposal too: <code>gobject list-prepared</code> shows it, with the time and data, if you lose this page and the backup.
      </p>
    </div>
  );
}
