// Step 4: the fee. First the backup file (the fee is burned once paid, so the way back has to exist before any money moves), then
// one of two ways to pay: from any wallet through a one-time deposit address this browser watches (path b), or with Dash Core's own
// `gobject prepare` (path a), whose txid the browser then checks over DAPI.
import {
  addressOf, bytesToHex, coinType, hexToBytes, MIN_COLLATERAL_DEPOSIT_DUFFS, newCollateralFunding, paymentPhraseTag, proposalDepositKey, proposalDepositPath, publicKeyOf, randomBytes, SeedWallet, wipe,
  type CollateralFundingView, type DepositKey, type DepositKeySource,
} from '@govhub/auth';
import { duffsToDash, GOV_CHAIN_PARAMS, GOVERNANCE_PROPOSAL_FEE_DUFFS, gobjectPrepareCommand, isCollateralChangeAddress } from '@govhub/verify';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../app/context.tsx';
import { useForum } from '../app/forum.tsx';
import { useAuth } from '../auth/context.tsx';
import { Qr } from '../auth/Qr.tsx';
import { errText } from '../lib/format.ts';
import { isStaleChunkError, reloadNow, STALE_TEXT } from '../lib/staleChunk.ts';
import { openSignIn } from '../ui/SignIn.tsx';
import { CopyButton } from '../ui/vote/common.tsx';
import { backupFile, backupMilestone, canUnlock, feePaid, phraseLeftoverDuffs, type DraftPayment, collateralTxid, depositArrived, draftStore, feeUnit, nextDepositIndex, payNowProblem, unlockDraft, type BackupMilestone, type ProposalDraft } from './draft.ts';
import { demoDepositKey, demoDepositSource, type CollateralCheck, type WizardServices } from './services.ts';

export interface PayProps {
  draft: ProposalDraft;
  /**
   * Signed in with a Dash wallet (App Connect): its key is temporary, so paying by QR code uses a recovery phrase govhub makes for this
   * payment (the user saves it first) instead of the sign-in's key.
   */
  walletSession?: boolean;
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
          className={done ? 'btn dh-btn btn-s dh-btn--sm' : 'btn dh-btn btn-primary dh-btn--primary'}
          data-testid="p-backup-download"
          onClick={() => {
            downloadBackup(draft);
            mark();
          }}
        >
          Download backup
        </button>
        <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-quiet dh-btn--quiet" onClick={() => setShowText((v) => !v)}>
          {showText ? 'Hide the text' : "Can't download? Copy it instead"}
        </button>
      </div>
      {showText && (
        <div className="pw-backup-text">
          <textarea className="dh-textarea" readOnly rows={6} value={backupFile(draft).text} aria-label="Backup file contents" />
          <span className="vwin-copy" onClick={mark}>
            Copy <CopyButton text={backupFile(draft).text} label="Copy the backup" />
          </span>
        </div>
      )}
    </section>
  );
}

export function PayStep({ draft, commit, services, walletSession = false }: PayProps) {
  const { gov, source } = useApp();
  const ready = !!draft.backup;
  const method = draft.payment?.method;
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
        <p className="notice-box dh-notice dh-notice--info small" data-testid="p-pay-final">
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
            <button type="button" className="choice" data-testid="p-pay-browser" onClick={() => commit((d) => ({ ...d, payment: { method: 'browser' } }))}>
              <b>From any Dash wallet</b>
              <span className="small muted">
                Scan a QR code with DashPay, Dash Core or any wallet. This page builds the fee transaction and sends what is left back to you.
                {walletSession && ' First you save a recovery phrase for this payment.'}
              </span>
            </button>
            <button type="button" className="choice" data-testid="p-pay-core" onClick={() => commit((d) => ({ ...d, payment: { method: 'core' } }))}>
              <b>With Dash Core</b>
              <span className="small muted">Run one command in Dash Core's console with a funded wallet, then paste the transaction id here.</span>
            </button>
          </div>
        )}
        {ready && !blocked && method === 'browser' && <BrowserPay draft={draft} commit={commit} services={services} walletSession={walletSession} />}
        {ready && !blocked && method === 'core' && <CorePay draft={draft} commit={commit} services={services} />}
        {ready && !blocked && method && !draft.payment?.funding && <ChangeMethod core={method === 'core'} clear={() => commit((d) => ({ ...d, payment: undefined }))} />}
      </section>
      <BackToReview draft={draft} commit={commit} />
    </div>
  );
}

/** "Choose another way to pay". Leaving Dash Core asks first: once `gobject prepare` has run, the fee is paid and only its txid is needed. */
function ChangeMethod({ core, clear }: { core: boolean; clear(): void }) {
  const [asking, setAsking] = useState(false);
  if (asking) {
    return (
      <div className="notice-box dh-notice dh-notice--info small" role="alert" data-testid="p-pay-change-confirm">
        <p>Only choose another way if you have not run the gobject prepare command: once it has run, the fee is paid. Paste its transaction id above instead.</p>
        <div className="form-actions">
          <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={clear} data-testid="p-pay-change-confirm-yes">
            I have not run it
          </button>
          <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-quiet dh-btn--quiet" onClick={() => setAsking(false)}>
            Stay here
          </button>
        </div>
      </div>
    );
  }
  return (
    <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-quiet dh-btn--quiet" onClick={() => (core ? setAsking(true) : clear())} data-testid="p-pay-change">
      Choose another way to pay
    </button>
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
        <div className="notice-box dh-notice dh-notice--info small" role="alert" data-testid="p-pay-back-confirm">
          <p>
            {funding ? (
              <>
                Only go back if you have not sent anything to <span className="break">{funding.address}</span>. Money sent there is not lost (Settings → Recover funds returns it
                {funding.source.kind === 'payment-phrase' ? ', with the recovery phrase you saved for this payment' : ''}), but it would not pay for the changed proposal.
              </>
            ) : (
              <>Only go back if you have not run the gobject prepare command: once it has run, the fee is paid for these exact details.</>
            )}{' '}
            Going back also needs a new backup.
          </p>
          <div className="form-actions">
            <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={back} data-testid="p-pay-back-confirm-yes">
              Go back to Review
            </button>
            <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-quiet dh-btn--quiet" onClick={() => setAsking(false)}>
              Stay here
            </button>
          </div>
        </div>
      )}
      {error && <p className="error small">{error}</p>}
      {!(asking && open) && (
        <div className="form-actions">
          <button type="button" className="btn dh-btn" disabled={!open} onClick={() => (risky ? setAsking(true) : back())} data-testid="p-pay-back">
            Back
          </button>
          {!open && (
            <span className="muted small" data-testid="p-pay-back-locked">
              {collateralTxid(draft) || draft.payment?.funding?.state === 'broadcast'
                ? 'The fee transaction exists and commits to these exact details, so they can no longer be changed.'
                : depositArrived(draft)
                  ? `Money arrived at the deposit address for these exact details, so they can no longer be changed here. To start over instead, Settings → Recover funds returns it${draft.payment?.funding?.source.kind === 'payment-phrase' ? ' (with the recovery phrase you saved for this payment)' : ''}.`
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
          <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={recheck} disabled={checking} data-testid="p-relay-recheck">
            {checking ? 'Checking…' : 'Check again'}
          </button>
        </div>
      </div>
      <details className="pw-details dh-disclosure">
        <summary>Advanced: already paid, or submitting with your own Dash Core?</summary>
        <p className="small">
          If you already paid this fee, or you run Dash Core and will submit the proposal yourself (the next step shows the command), you can continue. Without a working relay, nothing
          submits it for you.
        </p>
        <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={override} data-testid="p-relay-override">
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

/** A new recovery phrase for one payment: 12 words (BIP39, 128 bits). Only its entropy and tag are kept, with the proposal. */
function newPaymentPhrase(network: WizardServices['network']): { entropy: string; tag: string } {
  const e = randomBytes(16);
  const w = SeedWallet.fromEntropy(e, network);
  try {
    return { entropy: bytesToHex(e), tag: paymentPhraseTag(w) };
  } finally {
    w.wipe();
    wipe(e);
  }
}

/**
 * Runs `f` with the payment phrase whose entropy is `entropy` (hex), wiped right after. Null when it is missing or unreadable, or (with
 * `tag`) another phrase. No wallet object outlives one use, so nothing a re-render or StrictMode cleanup wipes is used later.
 */
function withPaymentPhrase<T>(entropy: string | undefined, network: WizardServices['network'], f: (w: SeedWallet) => T, tag?: string): T | null {
  if (!entropy) return null;
  let w: SeedWallet;
  try {
    const e = hexToBytes(entropy);
    w = SeedWallet.fromEntropy(e, network);
    wipe(e);
  } catch {
    return null;
  }
  try {
    if (tag !== undefined && paymentPhraseTag(w) !== tag) return null;
    return f(w);
  } finally {
    w.wipe();
  }
}

/** Index of the phrase's fallback change address (when the payer's address is not known): within a recovery scan's reach, never a deposit. */
export const PHRASE_CHANGE_INDEX = 20;

/**
 * The deposit key for this draft, and its default refund address: from the payment's own recovery phrase (`phrase`: a Dash wallet
 * sign-in, or a payment started that way), else from whoever is signed in (seed, pasted key, or the demo).
 */
function useDepositSigner(services: WizardServices, phrase: { entropy?: string; tag?: string } | null) {
  const { session: forumSession } = useForum();
  const auth = useAuth();
  const { source } = useApp();
  const network = services.network;
  const s = auth.session;
  const usesPhrase = !!phrase;
  const entropy = phrase?.entropy;
  const tag = phrase?.tag;
  return useMemo(() => {
    if (usesPhrase) {
      const t = tag;
      const refund = t ? withPaymentPhrase(entropy, network, (w) => {
        const k = w.derive(proposalDepositPath(network, PHRASE_CHANGE_INDEX));
        wipe(k.privateKey);
        return addressOf(k.publicKey, network);
      }, t) : null;
      if (!t || !refund) return { error: 'phrase' as const };
      const key = (src: DepositKeySource): DepositKey => {
        const k = withPaymentPhrase(entropy, network, (w) => proposalDepositKey(src, { paymentPhrase: w }, network), t);
        if (!k) throw new Error('The recovery phrase for this payment is not in this browser.');
        return k;
      };
      const fresh = (index: number): DepositKeySource => ({ kind: 'payment-phrase', index, tag: t });
      /** Several derivations from one opening of the phrase (each opening is a PBKDF2 run). */
      const batch = <T,>(f: (k: (src: DepositKeySource) => DepositKey) => T): T => {
        const r = withPaymentPhrase(entropy, network, (w) => ({ v: f((src) => proposalDepositKey(src, { paymentPhrase: w }, network)) }), t);
        if (!r) throw new Error('The recovery phrase for this payment is not in this browser.');
        return r.v;
      };
      return { key, fresh, batch, refund, refundLabel: 'an address of the recovery phrase you saved for this payment', phrase: true as const };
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
  }, [usesPhrase, entropy, tag, services.demo, forumSession?.identityId, s, network, source.registry.platformNetwork]);
}

/** The two words a user types back to show they saved the phrase: fixed per phrase (from its tag), never the same one. */
function checkWords(tag: string): [number, number] {
  const i = parseInt(tag.slice(0, 2), 16) % 12;
  return [i, (i + 1 + (parseInt(tag.slice(2, 4), 16) % 11)) % 12];
}

/** The words of the phrase kept with the draft, or null when it is missing or unreadable. */
const phraseWords = (draft: ProposalDraft, network: WizardServices['network']): string[] | null =>
  withPaymentPhrase(draft.paymentPhrase?.entropy, network, (w) => w.phrase().split(' '), draft.paymentPhrase?.tag);

/** Before any deposit address: the payment's recovery phrase, which the user saves (writes down or downloads), then types two words of. */
function SavePhrase({ draft, commit, network }: Pick<PayProps, 'draft' | 'commit'> & { network: WizardServices['network'] }) {
  const p = draft.paymentPhrase;
  const words = useMemo(() => phraseWords(draft, network), [p?.entropy, p?.tag, network]); // eslint-disable-line react-hooks/exhaustive-deps
  const [checking, setChecking] = useState(false);
  const [a, setA] = useState('');
  const [b, setB] = useState('');
  const [error, setError] = useState<string | null>(null);
  // made once (a stored one that cannot be read is replaced: no address was shown from it, it never got this far)
  useEffect(() => {
    if (words) return;
    try {
      commit((d) => (d.paymentPhrase && phraseWords(d, network) ? d : { ...d, paymentPhrase: newPaymentPhrase(network) }));
    } catch (e) {
      setError(errText(e));
    }
  }, [words, commit, network]);
  if (!p || !words) return error ? <p className="error">{error}</p> : null;
  const [i, j] = checkWords(p.tag);
  const ok = a.trim().toLowerCase() === words[i] && b.trim().toLowerCase() === words[j];
  const download = () => {
    const text = [
      `Dash Governance: recovery phrase for paying the fee of proposal "${draft.lock?.name ?? ''}" (${network}).`,
      '',
      words.join(' '),
      '',
      'This phrase is not an account and never signs in. The one-time payment address for this proposal fee comes from it, and so does',
      'the address any change goes to when Governance cannot tell which address paid.',
      'If money sent to those addresses was not used for the fee (for example, the browser data was cleared before the fee was paid),',
      'open Governance (gov.dashhq.org) > Settings > Recover funds, choose "A recovery phrase", and enter these words to send it to your wallet.',
      'Dash wallets that restore these words do not show those addresses: use Governance\'s Recover funds.',
      'Keep it private: anyone with these words can take money still waiting at those addresses.',
    ].join('\n');
    const url = URL.createObjectURL(new Blob([text + '\n'], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `govhub-payment-phrase-${(draft.lock?.name ?? 'proposal').replace(/[^-_a-zA-Z0-9]/g, '').slice(0, 40) || 'proposal'}.txt`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const confirm = () => {
    try {
      commit((d) => ({ ...d, paymentPhrase: { ...d.paymentPhrase!, savedAt: Date.now() } }));
    } catch (e) {
      setError(errText(e));
    }
  };
  return (
    <div className="pw-form pw-phrase" data-testid="p-phrase">
      <h4>Save a recovery phrase for this payment</h4>
      {!checking ? (
        <>
          <p className="small">
            Your Dash wallet sign-in can't keep the key for the one-time payment address, so Governance made these 12 words just for this payment. They are not an
            account and never sign in. Write them down or download them: if your payment doesn't end up paying the fee (for example, this browser's data is cleared
            first), Settings → Recover funds with these words returns it. Governance also keeps them in this browser until the fee is paid; after that, only
            your copy finds money that arrives late.
          </p>
          <ol className="pw-words" data-testid="p-phrase-words">
            {words.map((x, n) => (
              <li key={n}>{x}</li>
            ))}
          </ol>
          <div className="form-actions">
            <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={download} data-testid="p-phrase-download">
              Download the words
            </button>
          </div>
          <div className="form-actions">
            <button type="button" className="btn dh-btn btn-primary dh-btn--primary" onClick={() => setChecking(true)} data-testid="p-phrase-next">
              I saved them
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="small">To check you saved them, enter two of the words from your copy.</p>
          <div className="pw-phrase-check">
            <div className="pw-field">
              <label className="dh-field__label" htmlFor="p-phrase-a">Word {i + 1}</label>
              <input className="dh-input" id="p-phrase-a" value={a} onChange={(e) => setA(e.target.value)} autoComplete="off" spellCheck={false} data-testid="p-phrase-a" />
            </div>
            <div className="pw-field">
              <label className="dh-field__label" htmlFor="p-phrase-b">Word {j + 1}</label>
              <input className="dh-input" id="p-phrase-b" value={b} onChange={(e) => setB(e.target.value)} autoComplete="off" spellCheck={false} data-testid="p-phrase-b" />
            </div>
          </div>
          {error && <p className="error small">{error}</p>}
          <div className="form-actions">
            <button type="button" className="btn dh-btn btn-primary dh-btn--primary" disabled={!ok} onClick={confirm} data-testid="p-phrase-saved">
              Continue
            </button>
            <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-quiet dh-btn--quiet" onClick={() => setChecking(false)} data-testid="p-phrase-show">
              Show the words again
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** A payment made with a phrase this browser does not have (its backup was restored elsewhere): the user enters the saved words. */
function EnterPhrase({ tag, commit, network }: { tag: string; commit: PayProps['commit']; network: WizardServices['network'] }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    setError(null);
    let w: SeedWallet;
    try {
      w = SeedWallet.fromPhrase(text, network);
    } catch {
      setError('Those are not 12 or 24 recovery-phrase words.');
      return;
    }
    try {
      if (paymentPhraseTag(w) !== tag) {
        setError('These words are not the recovery phrase this payment was made with.');
        return;
      }
      const e = w.entropy();
      const entropy = bytesToHex(e);
      wipe(e);
      commit((d) => ({ ...d, paymentPhrase: { entropy, tag, savedAt: Date.now() } }));
    } catch (e) {
      setError(errText(e));
    } finally {
      w.wipe();
    }
  };
  return (
    <div className="pw-form" data-testid="p-phrase-enter">
      <p className="small">This payment was made with the recovery phrase you saved for it. Enter those words to continue it in this browser.</p>
      <div className="pw-field">
        <label className="dh-field__label" htmlFor="p-phrase-input">Recovery phrase saved for this payment</label>
        <textarea className="dh-textarea" id="p-phrase-input" rows={3} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" spellCheck={false} data-testid="p-phrase-input" />
      </div>
      {error && <p className="error small">{error}</p>}
      <div className="form-actions">
        <button type="button" className="btn dh-btn btn-primary dh-btn--primary" disabled={!text.trim()} onClick={submit} data-testid="p-phrase-continue">
          Continue
        </button>
      </div>
    </div>
  );
}

/** While this browser keeps the payment's phrase (until the fee is paid), its words can be shown again, for a user who lost their copy. */
function ShowPhrase({ draft, network, note = 'This browser keeps it until the fee is paid. Keep your own copy: after that, only it finds money that arrives late.' }: { draft: ProposalDraft; network: WizardServices['network']; note?: string }) {
  const [open, setOpen] = useState(false);
  const words = useMemo(() => (open ? phraseWords(draft, network) : null), [open, draft.paymentPhrase?.entropy, network]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!draft.paymentPhrase) return null;
  return (
    <details className="pw-details dh-disclosure" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)} data-testid="p-phrase-show-again">
      <summary>Show the recovery phrase for this payment</summary>
      {words && (
        <ol className="pw-words" data-testid="p-phrase-again-words">
          {words.map((x, n) => (
            <li key={n}>{x}</li>
          ))}
        </ol>
      )}
      <p className="small muted">{note}</p>
    </details>
  );
}

/**
 * After the fee: money this browser knows is still at an address of the payment's phrase (a late payment, or change that had no
 * ordinary payer to go back to). The phrase is kept for it; this says how much, where, and shows the words.
 */
export function PhraseLeftover({ draft, services }: { draft: ProposalDraft; services: WizardServices }) {
  const left = phraseLeftoverDuffs(draft);
  const f = draft.payment?.funding;
  if (!left || !f) return null;
  const changeAt = f.changeToPayer && !f.deposits.some((x) => x.from) && f.tx && BigInt(f.tx.changeDuffs) > 0n ? f.refundAddress : null;
  return (
    <div className="notice-box dh-notice dh-notice--info small" data-testid="p-phrase-leftover">
      <p>
        {duffsToDash(left)} {feeUnit(services.network)} from this payment is still waiting
        {changeAt ? (
          <>
            {' '}
            at <span className="break">{changeAt}</span>
          </>
        ) : null}
        {f.lateDeposits?.length ? (
          <>
            {changeAt ? ' and' : ''} at <span className="break">{f.address}</span>
          </>
        ) : null}
        . Settings → Recover funds with the recovery phrase you saved for this payment sends it to your wallet.
      </p>
      {draft.paymentPhrase && <ShowPhrase draft={draft} network={services.network} note="This browser keeps it while money is waiting there. Keep your own copy too." />}
    </div>
  );
}

/** Where a payment's change goes: the address that paid (when asked and known), else its refund address. */
// once the fee transaction is built (before it, more payments can still arrive and change which one pays): its spent payments are the
// deposits, largest first, and the change went to the first known payer among them
const changeAddressOf = (f: NonNullable<DraftPayment['funding']>): string => (f.changeToPayer ? (f.deposits.find((d) => d.from)?.from ?? f.refundAddress) : f.refundAddress);

function BrowserPay({ draft, commit, services, walletSession = false }: PayProps) {
  const funding = draft.payment?.funding;
  // a Dash wallet sign-in, or a payment started with a phrase made for it, pays from that phrase
  const usesPhrase = funding ? funding.source.kind === 'payment-phrase' : walletSession;
  const phraseTag = funding?.source.kind === 'payment-phrase' ? funding.source.tag : draft.paymentPhrase?.tag;
  const phraseOk = useMemo(
    () => !!phraseTag && draft.paymentPhrase?.tag === phraseTag && !!phraseWords(draft, services.network),
    [phraseTag, draft.paymentPhrase?.entropy, draft.paymentPhrase?.tag, services.network], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const signer = useDepositSigner(services, usesPhrase ? { entropy: phraseOk ? draft.paymentPhrase?.entropy : undefined, tag: phraseTag } : null);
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
      return true; // this sign-in cannot derive it at all (a phrase-funded payment, signed in with a Dash wallet)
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
        if (ac.signal.aborted) return;
        commitRef.current((d) => feePaid(d, txid));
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

  if (usesPhrase && !funding && (!draft.paymentPhrase?.savedAt || !phraseOk)) return <SavePhrase draft={draft} commit={commit} network={network} />;
  if (funding?.source.kind === 'payment-phrase' && !phraseOk) return <EnterPhrase tag={funding.source.tag} commit={commit} network={network} />;
  if ('error' in signer) {
    return signer.error === 'network' ? (
      <p className="notice-box dh-notice dh-notice--info small" data-testid="p-pay-network">
        Paying from the browser needs a network profile whose Platform and Core networks match (Testnet or Mainnet in Settings). Pay with Dash Core instead.
      </p>
    ) : (
      <div className="notice-box dh-notice dh-notice--info" data-testid="p-pay-signin">
        <p className="small">
          Paying from the browser needs a sign-in here: the one-time deposit address is derived from your recovery phrase (or signed-in key), so whatever is sent to it can
          always be recovered, on any device.
        </p>
        <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={openSignIn}>
          Sign in
        </button>
      </div>
    );
  }
  if (funding && keyMismatch) {
    return (
      <p className="error" data-testid="p-pay-wrong-key">
        This payment was started with another sign-in (deposit address {funding.address}).{' '}
        {funding.source.kind === 'payment-phrase'
          ? 'Settings → Recover funds with the recovery phrase you saved for this payment finds the money.'
          : `Sign in with the same ${funding.source.kind === 'seed' ? 'recovery phrase' : 'key'} to continue it, or find the money with Settings → Recover funds.`}
      </p>
    );
  }
  if (!funding) {
    // a payment phrase: left empty, the change goes back to the address that pays (else to the phrase's own address)
    const toPayer = 'phrase' in signer && !refund.trim();
    const value = toPayer ? '' : refund || signer.refund;
    const refundOk = toPayer || isCollateralChangeAddress(value.trim(), network);
    const start = () => {
      setError(null);
      try {
        const store = draftStore(localStorage);
        type Batch = <T>(f: (k: (src: DepositKeySource) => DepositKey) => T) => T;
        const direct: Batch = (f) => f(signer.key);
        const batch: Batch = ('batch' in signer && signer.batch) || direct;
        const { depositSource, k } = batch((keyOf) => {
          const addressAt = (i: number) => {
            const x = keyOf(signer.fresh(i));
            try {
              return addressOf(x.publicKey, network);
            } finally {
              wipe(x.privateKey);
            }
          };
          // a payment phrase's fallback change address is never handed out as its deposit address
          const index = nextDepositIndex(store.list(network), addressAt, 20, Math.random, 'phrase' in signer ? [...store.reserved(), signer.refund] : store.reserved());
          const src = signer.fresh(index);
          return { depositSource: src, k: keyOf(src) };
        });
        try {
          const rec = newCollateralFunding({ network, source: depositSource, key: k, govHashRaw: draft.lock!.govHashRaw, refundAddress: toPayer ? signer.refund : value.trim(), changeToPayer: toPayer });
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
          <label className="dh-field__label" htmlFor="p-refund">
            Your change comes back to <span className="muted">(this is not where you pay)</span>
          </label>
          <input
            className="dh-input"
            id="p-refund"
            data-testid="p-refund"
            value={value}
            placeholder={'phrase' in signer ? 'Leave empty: change goes back to the address you pay from' : undefined}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setRefund(e.target.value)}
          />
          {toPayer ? (
            <p className="muted small" data-testid="p-refund-payer">
              Left empty, anything above the fee goes back to the address you pay from, in the same transaction (if Governance can't tell which, to {signer.refundLabel}).
              Paying from an exchange? Enter your own address: change sent back to an exchange may not reach you.
            </p>
          ) : refundOk ? (
            <p className="muted small">{value === signer.refund ? `Default: ${signer.refundLabel}.` : 'Your address.'} Anything above the fee comes back here in the same transaction.</p>
          ) : (
            <p className="error small">Enter an ordinary Dash address of this network (one starting with {network === 'mainnet' ? 'X' : 'y'}): Dash Core refuses a fee transaction that pays any other kind.</p>
          )}
        </div>
        {error && <p className="error">{error}</p>}
        <div className="form-actions">
          <button type="button" className="btn dh-btn btn-primary dh-btn--primary" disabled={!refundOk} onClick={start} data-testid="p-pay-start">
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
                <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={() => navigator.clipboard?.writeText(view.address)}>
                  Copy address
                </button>
                <a className="btn dh-btn btn-s dh-btn--sm" href={view.uri}>
                  Open in wallet
                </a>
                {services.simulatePayment && (
                  <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-primary dh-btn--primary" onClick={services.simulatePayment} data-testid="p-demo-pay">
                    Simulate the payment (demo)
                  </button>
                )}
              </div>
              <p className="muted small">Scan the QR code with DashPay or any Dash wallet, or copy the address.</p>
            </div>
          </div>
          <p className="muted small">Keep this page open until the fee transaction is sent (a few seconds after your payment is confirmed by InstantSend).</p>
          <p className="muted small pw-change-note" data-testid="p-change-note">
            {f.changeToPayer && !f.tx ? (
              <>Any extra goes back to the address you pay from (if Governance can't tell which: <span className="break">{f.refundAddress}</span>).</>
            ) : (
              <>
                Any extra comes back to: <span className="break">{changeAddressOf(f)}</span>
              </>
            )}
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
          {BigInt(f.tx.changeDuffs) > 0n && <>, {fmt(BigInt(f.tx.changeDuffs))} back to {changeAddressOf(f)}</>}.
        </p>
      )}
      {view && view.lateDuffs > 0n && (
        <p className="notice-box dh-notice dh-notice--info small">
          {fmt(view.lateDuffs)} arrived after the fee transaction was made and is still at {view.address}.{' '}
          {f.source.kind === 'payment-phrase'
            ? 'Settings → Recover funds with the recovery phrase you saved for this payment finds it and sends it back.'
            : 'Your sign-in controls it: Settings → Recover funds finds it and sends it back.'}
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
              ? 'Reloading keeps your progress: this proposal opens again at this step (sign in again if asked). If Governance was not updated, a network problem can look the same: try again.'
              : 'Progress is saved. Trying again continues where it stopped; the fee is never paid twice.'}
          </p>
          <div className="form-actions">
            {stale && (
              <button type="button" className="btn dh-btn" onClick={reloadNow} data-testid="p-pay-reload">
                Reload
              </button>
            )}
            <button type="button" className={stale ? 'btn dh-btn btn-quiet dh-btn--quiet' : 'btn dh-btn'} onClick={retry} data-testid="p-pay-retry">
              Try again
            </button>
          </div>
        </div>
      )}
      {f.source.kind === 'payment-phrase' && <ShowPhrase draft={draft} network={services.network} />}
      <details className="pw-details dh-disclosure">
        <summary>Details</summary>
        <p className="small muted">
          The deposit address is derived from{' '}
          {f.source.kind === 'seed'
            ? `your recovery phrase at ${proposalDepositPath(services.network, f.source.index)}`
            : f.source.kind === 'payment-phrase'
              ? `the recovery phrase you saved for this payment, at ${proposalDepositPath(services.network, f.source.index)} (Settings → Recover funds with that phrase finds it)`
              : `your signed-in key (Governance derivation, index ${f.source.index})`}
          .{f.changeToPayer && ' What is left after the fee goes back to the address that paid, when it is an ordinary Dash address.'}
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
      if (r.state === 'mempool' || r.state === 'mined') commit((d) => feePaid({ ...d, payment: undefined }, clean, 'core'));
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
            <input className="dh-input" aria-label="Collateral transaction id" data-testid="p-txid" value={txid} onChange={(e) => setTxid(e.target.value)} spellCheck={false} autoComplete="off" placeholder="64 hex characters" />
            <button type="button" className="btn dh-btn btn-primary dh-btn--primary" disabled={!valid || busy} onClick={() => void check()} data-testid="p-txid-check">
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
      {result && result.state === 'not-found' && <p className="notice-box dh-notice dh-notice--info small">No DAPI node knows this transaction yet. Wait a few seconds and check again, or check the id.</p>}
      {result && result.state === 'error' && <p className="error small">Could not check it: {result.message}</p>}
      <p className="muted small">
        Dash Core keeps the proposal too: <code>gobject list-prepared</code> shows it, with the time and data, if you lose this page and the backup.
      </p>
    </div>
  );
}
