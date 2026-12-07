// Create a proposal (replaces proposal.dash.org; PLAN 6.1). Step by step in plain words, the cost up front, technical detail behind
// "Details". Drafts stay in this browser (and in the backup file); nothing is published until the proposal is submitted.
import { useRouteTitle } from '../app/title.ts';
import { duffsToDash } from '@govhub/verify';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { keptSearch, Link } from '../ui/Link.tsx';
import { useApp } from '../app/context.tsx';
import { useForum } from '../app/forum.tsx';
import { useAuth } from '../auth/context.tsx';
import { formatDateTime, shortHash } from '../lib/format.ts';
import { superblockPhrase } from '../lib/governance.ts';
import { CostSummary, DetailsStep, PaymentsStep, ReviewStep, usePlan, type EditProps } from '../proposal/EditSteps.tsx';
import { BackupError, canDiscard, draftOwner, phraseLeftoverDuffs, closeHandoff, takeHandoff, draftOpenableBy, draftStage, draftVisibleTo, feeUnit, paymentTotalText, draftStore, mergeDraft, newDraft, readBackup, staleSaveProblem, type DraftInputs, type ProposalDraft } from '../proposal/draft.ts';
import { PayStep, PhraseLeftover } from '../proposal/PayStep.tsx';
import { demoServices, demoWalletSim, liveServices, type WizardServices } from '../proposal/services.ts';
import { SubmitStep } from '../proposal/SubmitStep.tsx';
import { openSignIn } from '../ui/SignIn.tsx';
import '../voting/voting.css';
import '../proposal/proposal.css';

const STEP_LABELS = ['Details', 'Payments', 'Review', 'Pay the fee', 'Submit'];
const MAX_BACKUP_BYTES = 64 * 1024;

export function NewProposalPage() {
  useRouteTitle('/create');
  const { source, mode } = useApp();
  const network = source.coreNetwork;
  const services = useMemo<WizardServices>(() => (mode === 'fixtures' ? demoServices(network) : liveServices(source)), [mode, network, source]);
  const store = useMemo(() => draftStore(localStorage), []);
  // demo only: a `?walletsim=` on the way in is kept for the tab before opening a draft replaces the query
  useState(() => mode === 'fixtures' && demoWalletSim());
  const [params, setParams] = useSearchParams();
  const id = params.get('d');
  const me = useForum().session?.identityId ?? null;
  const { restoring } = useAuth();
  const [nonce, setNonce] = useState(0);
  // drafts are private to the sign-in that started them: signed out, none is listed or opened
  const drafts = useMemo(() => store.list(network).filter((d) => draftVisibleTo(d, me)), [store, network, nonce, me]); // eslint-disable-line react-hooks/exhaustive-deps
  const found = id ? (drafts.find((d) => d.id === id) ?? store.load(id)) : null;
  const draft = found && draftOpenableBy(found, me) ? found : null;
  // a draft its owner handed over ("continue with a different sign-in") becomes this sign-in's own as soon as it is opened; the owner
  // opening it again closes the hand-off
  const [claimError, setClaimError] = useState<{ id: string; me: string; text: string } | null>(null);
  useEffect(() => {
    if (!me || !draft || draft.network !== network) return;
    const cur = store.load(draft.id) ?? draft;
    const next = takeHandoff(cur, me) ?? closeHandoff(cur, me);
    if (next) {
      try {
        store.save(next);
      } catch (e) {
        const text = `This browser could not save the proposal (${(e as Error).message}). Free some storage and reload the page.`;
        setClaimError((c) => (c?.id === cur.id && c.me === me && c.text === text ? c : { id: cur.id, me, text }));
        return;
      }
    }
    // saved, or not this sign-in's to show as its own (the hand-off expired or was taken since this render): show what storage has now
    if (next || !draftVisibleTo(draft, me) || closeHandoff(draft, me)) setNonce((n) => n + 1);
  }, [me, draft, store, network]);
  /** Opens a draft on the page's network, profile and demo mode (they live in the URL); the rest of the query, a demo `?walletsim=` included, is dropped. */
  const openDraft = (d: string) =>
    setParams((p) => {
      const n = new URLSearchParams(keptSearch(`?${p}`));
      n.set('d', d);
      return n;
    });
  /** Saves a new or restored draft and opens it. */
  const adopt = (d: ProposalDraft) => {
    store.save(d);
    setNonce((n) => n + 1);
    openDraft(d.id);
  };

  if (!me) return <SignedOut restoring={restoring} opening={!!id} />;
  if (id && found && !draft) {
    return (
      <section className="page-narrow" data-testid="p-not-yours">
        <h1 className="dh-page-header__title">Create a proposal</h1>
        <p className="notice-box dh-notice dh-notice--info">This proposal in progress belongs to another sign-in. Sign in with the identity that started it to continue it.</p>
        <p className="small" data-testid="p-not-yours-help">
          Started it with another sign-in of yours, such as your Dash wallet? Sign in that way again and open it: every sign-in can pay the fee and submit the
          proposal.
        </p>
        <p className="small">
          <Link to="/create" className="dh-link">← Your proposals in progress</Link>
        </p>
      </section>
    );
  }
  if (draft && draft.network !== network) {
    return (
      <section className="page-narrow">
        <h1 className="dh-page-header__title">Create a proposal</h1>
        <p className="notice-box dh-notice dh-notice--info">This draft is for Dash {draft.network}; Governance is set to {network}. Switch the network in the bar to continue it.</p>
      </section>
    );
  }
  if (!draft) {
    return (
      <Start
        drafts={drafts}
        demo={services.demo}
        onOpen={(d) => openDraft(d.id)}
        onNew={() => adopt({ ...newDraft(network, Date.now(), me), ...(services.demo ? { demo: true } : {}) })}
        onRestored={({ handoff: _h, ...d }) => adopt(mergeDraft(store.load(d.id), { ...d, owner: me }))}
        onDiscard={(d) => {
          try {
            return store.discard(d.id, me);
          } finally {
            setNonce((n) => n + 1);
          }
        }}
      />
    );
  }
  // handed over to this sign-in: the wizard opens once storage says it is this sign-in's own
  // and its owner coming back opens it once the closed hand-off is saved
  if (!draftVisibleTo(draft, me) || closeHandoff(draft, me)) {
    return (
      <section className="page-narrow" data-testid="p-claiming">
        <h1>Create a proposal</h1>
        {claimError?.id === draft.id && claimError.me === me ? <p className="error" role="alert">{claimError.text}</p> : <p className="muted">Opening the proposal…</p>}
      </section>
    );
  }
  return <Wizard key={`${draft.id}:${me}`} initial={draft} owner={me} services={services} onChange={() => setNonce((n) => n + 1)} />;
}

/** Signed out: proposals in progress are private, so none is shown; starting or continuing one needs a sign-in. */
function SignedOut({ restoring, opening }: { restoring: boolean; opening: boolean }) {
  const { params } = useApp();
  if (restoring) {
    return (
      <section className="page-narrow pw" data-testid="p-restoring">
        <p className="muted">
          <span className="spinner" aria-hidden="true" /> Signing in…
        </p>
      </section>
    );
  }
  return (
    <section className="page-narrow pw" aria-labelledby="pw-title" data-testid="p-signed-out">
      <h1 className="dh-page-header__title" id="pw-title">Create a proposal</h1>
      <p className="pw-lede">Ask the Dash treasury to fund your work. Masternodes vote on proposals; those with enough yes votes are paid at each {superblockPhrase(params)}.</p>
      <CostSummary />
      <p className="notice-box dh-notice dh-notice--info">
        {opening ? 'Sign in to continue this proposal.' : 'Sign in to start a proposal or continue one.'} Proposals in progress are private to the sign-in that started them, and
        they stay hidden while you are signed out.
      </p>
      <div className="form-actions">
        <button type="button" className="btn dh-btn btn-primary dh-btn--primary" onClick={openSignIn} data-testid="p-signin">
          Sign in
        </button>
      </div>
    </section>
  );
}

const STAGE_TEXT = { edit: 'Being written', pay: 'Fee not paid yet', submit: 'Paid; being submitted', done: 'Live' } as const;

interface StartProps {
  drafts: ProposalDraft[];
  demo: boolean;
  onOpen(d: ProposalDraft): void;
  onNew(): void;
  onRestored(d: ProposalDraft): void;
  /** False: it was already gone. Throws when it could not be discarded (money arrived meanwhile, or storage failed). */
  onDiscard(d: ProposalDraft): boolean;
}

const draftName = (d: ProposalDraft) => d.lock?.name || d.inputs.name || 'Untitled proposal';

function Start({ drafts, demo, onOpen, onNew, onRestored, onDiscard }: StartProps) {
  const { source, params } = useApp();
  const fileRef = useRef<HTMLInputElement>(null);
  const continueRef = useRef<HTMLHeadingElement>(null);
  const newRef = useRef<HTMLButtonElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [discarded, setDiscarded] = useState<{ text: string; n: number } | null>(null);
  /** Throws (the item shows why) when it could not be discarded. */
  const discard = (d: ProposalDraft) => {
    const gone = onDiscard(d);
    // a new node each time, so the same name twice is announced twice
    setDiscarded((p) => ({ text: gone ? `Discarded “${draftName(d)}”.` : `“${draftName(d)}” was already discarded.`, n: (p?.n ?? 0) + 1 }));
    // the button that had focus is gone: continue from the list, or from "Start a new proposal" once it is empty
    requestAnimationFrame(() => (continueRef.current ?? newRef.current)?.focus());
  };
  const restore = async (f: File) => {
    setError(null);
    if (f.size > MAX_BACKUP_BYTES) return setError('That file is too large to be a proposal backup.');
    try {
      onRestored(readBackup(await f.text(), source.coreNetwork));
    } catch (e) {
      setError(e instanceof BackupError ? e.message : `The file could not be read: ${(e as Error).message}`);
    }
  };
  return (
    <section className="page-narrow pw" aria-labelledby="pw-title" data-testid="p-start">
      <h1 className="dh-page-header__title" id="pw-title">Create a proposal</h1>
      <p className="pw-lede">Ask the Dash treasury to fund your work. Masternodes vote on proposals; those with enough yes votes are paid at each {superblockPhrase(params)}.</p>
      {demo && <p className="notice-box dh-notice dh-notice--info small">Demo data: payments and the relay are simulated, nothing is sent anywhere.</p>}
      <CostSummary />
      <ol className="pw-overview small">
        <li>Describe it: a short name, the address that gets paid, a link to the full description.</li>
        <li>Choose the amount and how many payments (one at each superblock).</li>
        <li>Review it against Dash Core's rules.</li>
        <li>Save a backup, then pay the fee from any wallet or from Dash Core.</li>
        <li>Governance sends it to the network once the payment is final (usually within a few minutes). It goes live after 6 confirmations (about 15 minutes).</li>
      </ol>
      {drafts.length > 0 && (
        <section aria-labelledby="pw-drafts-title">
          <h2 id="pw-drafts-title" ref={continueRef} tabIndex={-1}>
            Continue
          </h2>
          <ul className="pw-drafts" data-testid="p-drafts">
            {drafts.map((d) => (
              <DraftItem key={d.id} draft={d} onOpen={() => onOpen(d)} onDiscard={() => discard(d)} />
            ))}
          </ul>
        </section>
      )}
      <p role="status" className="muted small pw-discarded" data-testid="p-discarded">
        {discarded && <span key={discarded.n}>{discarded.text}</span>}
      </p>
      <div className="form-actions">
        <button type="button" ref={newRef} className="btn dh-btn btn-primary dh-btn--primary" onClick={onNew} data-testid="p-new">
          Start a new proposal
        </button>
        <button type="button" className="btn dh-btn" onClick={() => fileRef.current?.click()} data-testid="p-restore">
          Restore from a backup file
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          hidden
          data-testid="p-restore-file"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void restore(f);
          }}
        />
      </div>
      {error && (
        <p className="error" role="alert" data-testid="p-restore-error">
          {error}
        </p>
      )}
    </section>
  );
}

/** One proposal in progress: open it, or discard it after a confirm (only while no money is on its way). */
function DraftItem({ draft: d, onOpen, onDiscard }: { draft: ProposalDraft; onOpen(): void; onDiscard(): void }) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = () => {
    setError(null);
    try {
      onDiscard();
    } catch (e) {
      setError(`It can't be discarded: ${(e as Error).message}.`);
      // the Discard button that had focus may be gone now
      requestAnimationFrame(() => keepRef.current?.focus());
    }
  };
  const askRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  useEffect(() => {
    if (asking) keepRef.current?.focus();
    else if (back.current) (askRef.current ?? openRef.current)?.focus();
    back.current = false;
  }, [asking]);
  const cancel = () => {
    back.current = true;
    setError(null);
    setAsking(false);
  };
  const name = draftName(d);
  const textId = `pw-discard-q-${d.id}`;
  const boxId = `pw-discard-box-${d.id}`;
  const metaId = `pw-draft-meta-${d.id}`;
  const method = d.payment?.method;
  return (
    <li data-testid="p-draft" data-draft={d.id}>
      <div className="pw-draft-row">
        <button type="button" ref={openRef} className="choice" onClick={onOpen}>
          <b>{name}</b>
          <span className="small muted" id={metaId}>
            {STAGE_TEXT[draftStage(d)]}
            {d.lock && ` · ${shortHash(d.lock.govHash, 6)}`} · {formatDateTime(Math.floor(d.updatedAt / 1000))}
          </span>
        </button>
        {canDiscard(d) && (
          <button
            type="button"
            ref={askRef}
            className="btn dh-btn btn-quiet dh-btn--quiet pw-discard"
            aria-label={`Discard ${name}`}
            aria-describedby={metaId}
            aria-expanded={asking}
            aria-controls={asking ? boxId : undefined}
            onClick={() => (asking ? cancel() : setAsking(true))}
            data-testid="p-discard"
          >
            <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
            </svg>
            <span className="pw-discard-l">Discard</span>
          </button>
        )}
      </div>
      {asking && (
        <div
          id={boxId}
          className="notice-box dh-notice dh-notice--info small pw-discard-confirm"
          role="group"
          aria-labelledby={textId}
          data-testid="p-discard-confirm"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              cancel();
            }
          }}
        >
          <p id={textId}>
            Discard “{name}”? It is deleted from this browser and can't be brought back here{d.backup ? ', though the backup file you saved still restores it' : ''}.
            {d.payment?.funding &&
              (d.payment.funding.source.kind === 'payment-phrase'
                ? " If you sent money to its payment address, keep it instead: this is how the page finds the payment (Settings → Recover funds also does, with the recovery phrase you saved for it)."
                : ' If you sent money to its payment address, keep it instead: this is how the page finds the payment (Settings → Recover funds also does).')}
            {method === 'core' && ' If you already ran the gobject prepare command, the fee is paid: keep it instead, to submit the proposal.'}
          </p>
          {error && (
            <p className="error" role="alert" data-testid="p-discard-error">
              {error}
            </p>
          )}
          <div className="form-actions">
            {canDiscard(d) && (
              <button type="button" className="btn dh-btn btn-s dh-btn--sm btn-danger dh-btn--destructive" onClick={confirm} data-testid="p-discard-yes">
                Discard
              </button>
            )}
            <button type="button" ref={keepRef} className="btn dh-btn btn-s dh-btn--sm" onClick={cancel} data-testid="p-discard-no">
              {canDiscard(d) ? 'Keep it' : 'OK'}
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

function Wizard({ initial, owner, services, onChange }: { initial: ProposalDraft; owner: string; services: WizardServices; onChange(): void }) {
  const store = useMemo(() => draftStore(localStorage), []);
  const { session } = useForum();
  const [draft, setDraft] = useState(initial);
  const ref = useRef(initial);
  const [saveError, setSaveError] = useState<string | null>(null);
  /** Applies `f` to the latest draft and saves it synchronously; throws when it could not be saved (callers then stop). */
  const commit = useCallback(
    (f: (d: ProposalDraft) => ProposalDraft): ProposalDraft => {
      // the owner is written out (a draft from before owners is claimed by the sign-in that changes it)
      const cur = ref.current;
      const next = { ...f({ ...cur, owner: cur.owner ?? draftOwner(cur) ?? owner }), updatedAt: Date.now() };
      // the owner carrying on here closes a hand-off they started earlier (handOff itself sets a new one)
      if (next.handoff && next.handoff === cur.handoff) delete next.handoff;
      // another tab or window may have moved on: never take over another owner's draft, and never drop a fee transaction or a
      // deposit (another tab paid) by saving an older copy
      const stored = store.load(next.id);
      const refuse = (why: string) => {
        setSaveError(`${why} Reload the page to continue.`);
        throw new Error(why);
      };
      const problem = staleSaveProblem(stored, cur, next);
      if (problem) refuse(problem);
      // a payment phrase another tab saved stays: only a tab that had it may drop it (once the fee is paid)
      if (stored?.paymentPhrase && !next.paymentPhrase && (!next.payment?.txid || phraseLeftoverDuffs(next) > 0n) && cur.paymentPhrase?.tag !== stored.paymentPhrase.tag) next.paymentPhrase = stored.paymentPhrase;
      // a deposit address another tab showed stays reserved even when this save drops it
      const keep = new Set([...(next.retiredDeposits ?? []), ...(next.payment?.funding ? [next.payment.funding.address] : [])]);
      const dropped = [stored?.payment?.funding?.address, ...(stored?.retiredDeposits ?? [])].filter((a): a is string => !!a && !keep.has(a));
      if (dropped.length) next.retiredDeposits = [...(next.retiredDeposits ?? []), ...dropped];
      try {
        store.save(next);
      } catch (e) {
        setSaveError(`This browser could not save the proposal (${(e as Error).message}). Nothing was paid; free some storage and try again.`);
        throw e;
      }
      setSaveError(null);
      ref.current = next;
      setDraft(next);
      onChange();
      return next;
    },
    [store, onChange, owner],
  );
  const plan = usePlan(draft);
  const stage = draftStage(draft);
  // a Dash wallet sign-in's key is temporary: paying by QR code uses a recovery phrase made for the payment instead (PayStep)
  const auth = useAuth();
  const walletSession = services.demo ? !!session && demoWalletSim() : auth.session?.source === 'wallet';
  const step = stage === 'edit' ? draft.editStep : stage === 'pay' ? 3 : 4;
  // each step starts at the top of the page
  useEffect(() => {
    // newer browsers return a Promise from scrollTo: never hand it to React as a cleanup
    window.scrollTo({ top: 0 });
  }, [step]);
  const edit: EditProps = {
    draft,
    plan,
    setInputs: (patch: Partial<DraftInputs>) => commit((d) => ({ ...d, inputs: { ...d.inputs, ...patch }, ...(session && d.inputs.urlMode === 'govhub' ? { identityId: session.identityId } : {}) })),
    setStep: (s) => commit((d) => ({ ...d, editStep: s })),
    lock: (l) => commit((d) => ({ ...d, lock: l, identityId: session?.identityId ?? d.identityId })),
  };
  return (
    <section className="page-narrow pw" aria-labelledby="pw-title" data-testid="p-wizard" data-stage={stage}>
      <p className="small">
        <Link to="/create" className="dh-link">← All proposals in progress</Link>
      </p>
      <h1 className="dh-page-header__title" id="pw-title">{draft.lock?.name ?? (draft.inputs.name || 'Create a proposal')}</h1>
      {services.demo && <p className="notice-box dh-notice dh-notice--info small">Demo: payments and the relay are simulated, nothing is sent anywhere.</p>}
      <ol className="pw-steps dh-steps" aria-label="Steps">
        {STEP_LABELS.map((l, i) => (
          <li key={l} data-status={i < step || stage === 'done' ? 'done' : i === step ? 'now' : 'todo'} aria-current={i === step ? 'step' : undefined}>
            <span className="pw-step-l">{l}</span>
          </li>
        ))}
      </ol>
      {saveError && (
        <p className="error" role="alert">
          {saveError}
        </p>
      )}
      {stage === 'edit' && draft.editStep === 0 && <DetailsStep {...edit} />}
      {stage === 'edit' && draft.editStep === 1 && <PaymentsStep {...edit} />}
      {stage === 'edit' && draft.editStep === 2 && <ReviewStep {...edit} />}
      {stage === 'pay' && <PayStep draft={draft} commit={commit} services={services} walletSession={walletSession} />}
      {(stage === 'submit' || stage === 'done') && <PhraseLeftover draft={draft} services={services} />}
      {(stage === 'submit' || stage === 'done') && <SubmitStep draft={draft} commit={commit} services={services} />}
      {stage !== 'edit' && draft.lock && (
        <p className="muted small pw-foot">
          {draft.lock.name}: {paymentTotalText(BigInt(draft.lock.paymentDuffs), draft.lock, feeUnit(draft.network))}, hash {shortHash(draft.lock.govHash, 8)}
        </p>
      )}
    </section>
  );
}
