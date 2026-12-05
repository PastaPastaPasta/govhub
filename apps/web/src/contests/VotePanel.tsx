// Masternode voting on Platform: one username contest (ContestVotePanel) or one masternode poll (decisions/PollVotePanel.tsx), both on
// MasternodeVotePanel: pick a choice and masternodes, then send now or spread the votes out. The keys come from the open keyring, or
// (without an account) from voting keys pasted into this tab (GuestKeys.tsx). Either way they are copied for the signing only
// (voting/gate.ts castKeys: wiped right after, and by a sign-out), so the keyring's lock rules (D-015, D-029) hold as for proposal
// votes. What leaves the signing is signed votes, never keys.
import { base64 } from '@scure/base';
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from '../ui/Link.tsx';
import { useApp } from '../app/context.tsx';
import { SecretField } from '../auth/SecretField.tsx';
import { errText, formatInt } from '../lib/format.ts';
import { useAsync } from '../ui/hooks.ts';
import { Badge, fmtTime, mnName, useLabels, useNow } from '../ui/vote/common.tsx';
import { castKeys } from '../voting/gate.ts';
import { useKeyring } from '../voting/KeyringContext.tsx';
import { assertUsableKey, type OwnedMasternode, type VotingKeyInfo } from '../voting/masternodes.ts';
import { cryptoRand32 } from '../voting/plan.ts';
import type { Tone } from '../voting/status.ts';
import { useContestVotes } from './ContestVotes.tsx';
import { useGuestKeys } from './GuestKeys.tsx';
import { DEFAULT_SPREAD_MS, GUEST_OWNER, nextNonce, releaseTimes, spreadWindow, type HeldVote } from './held.ts';
import { VOTE_CHANGES, type ContestState } from './model.ts';
import { useContestSource } from './useContests.ts';
import { choiceKey, NONCE_MASK, NONCE_WINDOW, sameChoice, signVote, voterIdOf, votingKeyHash, type Choice, type VoteToSign } from './vote.ts';
import '../voting/voting.css';

/** Where the keys come from: the open keyring, or keys pasted into this tab. */
interface Signer {
  kind: 'keyring' | 'guest';
  owned: readonly OwnedMasternode[];
  keyInfos: readonly VotingKeyInfo[];
  /** fresh copies for one signing; null when the keys are gone (locked, forgotten) */
  copyKeys(): ReturnType<typeof castKeys> | null;
}

type EvoModule = typeof import('@dashevo/evo-sdk');

export interface VoteOption {
  c: Choice;
  text: string;
  sub: string;
}

/** What one vote panel votes on. Its functions must be stable (memoized): they are read again when they change. */
export interface VoteTarget {
  /** the held-vote key (held.ts `label`): a contest's label, or a poll's key */
  key: string;
  /** the panel's heading (default: a name contest's) */
  title?: string;
  /** what a profile with different Core and Platform networks cannot vote on */
  things: string;
  options: readonly VoteOption[];
  /** ms, when voting closes (null: not known) */
  endsAt: number | null;
  /** an answer in words */
  choiceText(c: Choice): string;
  /** the hint while nothing is chosen */
  prompt: string;
  /** the rules line at the bottom */
  rules: string;
  /** current answers of these masternodes, by proTxHash: a choice, null for none (left out: not known) */
  current(mns: readonly { proTxHash: string; voterId: string }[]): Promise<Map<string, Choice | null>>;
  /** Reads what signing needs (live only), then returns a signer that never awaits. */
  prepare(): Promise<(mod: EvoModule, v: VoteToSign & { choice: Choice }) => Uint8Array>;
}

function answerText(c: Choice | null | undefined, text: (c: Choice) => string): string {
  if (c === undefined) return 'unknown';
  if (!c) return 'No vote';
  return text(c);
}

function heldLine(v: HeldVote, now: number): { badge: string; tone: Tone } {
  if (v.status === 'sent') return { badge: v.note ?? 'Sent', tone: 'ok' };
  if (v.status === 'failed') return { badge: v.note ?? 'Not sent', tone: 'bad' };
  if (v.status === 'waiting' && v.nextTryAt && v.nextTryAt > now) return { badge: `${v.note ? `${v.note} ` : ''}Trying again at ${fmtTime(v.nextTryAt / 1000)}`, tone: 'wait' };
  if (v.status === 'waiting' && v.releaseAt > now) return { badge: `Goes out at ${fmtTime(v.releaseAt / 1000)}`, tone: 'wait' };
  return { badge: 'Sending…', tone: 'progress' };
}

export function ContestVotePanel({ label, state, endsAt, nameOf }: { label: string; state: ContestState; endsAt: number | null; nameOf: (identityId: string) => string }) {
  const src = useContestSource();
  // the options follow the contenders and their names (DPNS names and profiles arrive after the contest)
  const names = state.contenders.map((x) => `${x.identityId}=${nameOf(x.identityId)}`).join('\n');
  const current = useCallback(
    async (mns: readonly { proTxHash: string; voterId: string }[]) => {
      const byVoter = await src.votesOf(label, mns.map((m) => m.voterId));
      const out = new Map<string, Choice | null>();
      for (const m of mns) if (byVoter.has(m.voterId)) out.set(m.proTxHash, byVoter.get(m.voterId)!);
      return out;
    },
    [src, label],
  );
  const prepare = useCallback(async () => (mod: EvoModule, v: VoteToSign & { choice: Choice }) => signVote(mod, { ...v, label }), [label]);
  const target = useMemo<VoteTarget>(
    () => ({
      key: label,
      things: 'contests',
      endsAt,
      options: [
        ...state.contenders.map((x) => ({ c: { kind: 'contender', identityId: x.identityId } as Choice, text: nameOf(x.identityId), sub: x.requested ? `Asked for ${x.requested}` : 'Contender' })),
        { c: { kind: 'abstain' }, text: 'Abstain', sub: 'Counted, but for nobody' },
        { c: { kind: 'lock' }, text: 'Lock', sub: 'Nobody gets the name' },
      ],
      choiceText(c) {
        switch (c.kind) {
          case 'contender':
            return nameOf(c.identityId);
          case 'abstain':
            return 'Abstain';
          case 'lock':
            return 'Lock';
          default:
            return c.kind;
        }
      },
      prompt: 'Choose who gets the name, abstain or lock.',
      rules: `Each masternode can change its vote on a name up to ${VOTE_CHANGES} times; its last vote counts. Its vote is public on Platform.`,
      current,
      prepare,
    }),
    // nameOf is a new function on every render of the page: `names` stands for what it returns
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [label, endsAt, names, current, prepare],
  );
  return <MasternodeVotePanel target={target} />;
}

/** The vote panel of one contest or poll: who can vote, the composer, and the votes this browser holds for it. */
export function MasternodeVotePanel({ target }: { target: VoteTarget }) {
  const { registry } = useApp();
  const k = useKeyring();
  const guest = useGuestKeys();
  const votes = useContestVotes();
  const labels = useLabels();
  const now = useNow(10_000);
  const mine = votes.held.filter((v) => v.label === target.key);
  const shell = (body: ReactNode) => (
    <section className="panel dh-card mnvote" aria-labelledby="cvote-title" data-testid="contest-vote-panel">
      <header className="mnvote-head">
        <h2 id="cvote-title">{target.title ?? 'Vote on this name'}</h2>
        {k.demo && k.status === 'open' && <span className="tag dh-badge tag-demo">Demo: votes aren't sent</span>}
      </header>
      {body}
      {mine.length > 0 && <KeptVotes votes={mine} now={now} text={target.choiceText} labels={labels} onCancel={(id) => void votes.cancel(id)} onSendNow={(ids) => void votes.sendNow(ids)} />}
    </section>
  );

  if (registry.coreNetwork !== registry.platformNetwork) {
    return shell(<p className="muted">This profile reads masternodes from {registry.coreNetwork} but {target.things} from {registry.platformNetwork} Platform, so its masternodes cannot vote here. Switch to the Mainnet or Testnet profile in Settings to vote.</p>);
  }

  const keyring: Signer | null =
    k.status === 'open' && k.keyring
      ? {
          kind: 'keyring',
          owned: k.mns.owned,
          keyInfos: k.keyInfos,
          copyKeys: () => (k.keyring ? castKeys(k.keyring.content.keys, k.mns.owned) : null),
        }
      : null;
  const pasted: Signer | null = guest.status === 'ready' ? { kind: 'guest', owned: guest.owned, keyInfos: guest.keyInfos, copyKeys: guest.copyKeys } : null;
  const signer = keyring ?? pasted;

  if (!signer) {
    // signed out, the way that needs nothing more comes first: the masternode's voting key, for this tab only
    if (k.status === 'signed-out')
      return shell(
        <>
          <GuestKeyForm open />
          <p className="small muted" data-testid="vote-cta">
            Or keep your voting keys in an account, so they’re back next time: <Link to="/masternodes">ways to vote</Link>.
          </p>
        </>,
      );
    return shell(
      <>
        <div className="vempty dh-empty" data-testid="vote-cta">
          <p>Unlock your masternode keyring to vote here.</p>
          <Link className="btn dh-btn" to="/masternodes">
            My masternodes
          </Link>
        </div>
        {k.status !== 'open' && <GuestKeyForm />}
      </>,
    );
  }
  if (signer.kind === 'keyring' && !signer.owned.some((m) => m.valid)) {
    const finding = k.mns.phase === 'loading' || k.mns.phase === 'idle';
    return shell(
      <div className="vempty dh-empty" data-testid="vote-none">
        {finding ? (
          <p>
            <span className="spinner" aria-hidden="true" /> Finding your masternodes…
          </p>
        ) : k.mns.phase === 'error' ? (
          <p className="error">Your masternodes could not be looked up: {k.mns.error}</p>
        ) : (
          <p>None of your keyring’s masternodes can vote.</p>
        )}
        <Link className="btn dh-btn btn-s dh-btn--sm" to="/masternodes">
          My masternodes
        </Link>
      </div>,
    );
  }
  return shell(<Composer target={target} signer={signer} />);
}

function Composer({ target, signer }: { target: VoteTarget; signer: Signer }) {
  const { key: label, endsAt } = target;
  const { registry } = useApp();
  const k = useKeyring();
  const guest = useGuestKeys();
  const src = useContestSource();
  const votes = useContestVotes();
  const labels = useLabels();
  const now = useNow(10_000);
  const network = registry.platformNetwork;
  const signerRef = useRef(signer);
  signerRef.current = signer;

  const mine = votes.held.filter((v) => v.label === label);
  const sentCount = mine.filter((v) => v.status === 'sent').length;
  const usable = useMemo(() => signer.owned.filter((m) => m.valid), [signer.owned]);
  // the voting identity of each masternode, from its key's public hash (no private key): compressed keys only
  const voterOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const mn of usable) {
      const info = signer.keyInfos[mn.keyIndex];
      if (info?.compressed) m.set(mn.proTxHash, voterIdOf(mn.proTxHash, info.pubKeyHash));
    }
    return m;
  }, [usable, signer.keyInfos]);
  const voterKey = [...voterOf].map(([pro, voter]) => `${pro}:${voter}`).join(',');
  // a vote that went out from here re-reads them (the sender dropped the cached state)
  const current = useAsync(
    () => (voterOf.size ? target.current([...voterOf].map(([proTxHash, voterId]) => ({ proTxHash, voterId }))) : Promise.resolve(new Map<string, Choice | null>())),
    [target.current, voterKey, sentCount],
  );

  const [choice, setChoice] = useState<Choice | null>(null);
  const [selected, setSelected] = useState<Set<string> | null>(null); // null = all
  const [mode, setMode] = useState<'now' | 'spread'>('now');
  const [withinH, setWithinH] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sel = (m: OwnedMasternode) => (selected ? selected.has(m.proTxHash) : true);
  const chosen = usable.filter(sel);
  const waitingFor = (m: OwnedMasternode) => mine.find((v) => v.proTxHash === m.proTxHash && (v.status === 'waiting' || v.status === 'sending'));
  // a masternode whose current vote (or the one waiting here) already is this choice is left out: it would spend one of its changes
  const already = (m: OwnedMasternode) => {
    if (!choice) return false;
    const w = waitingFor(m);
    if (w) return sameChoice(w.choice, choice);
    const cur = current.data?.get(m.proTxHash);
    return !!cur && sameChoice(cur, choice);
  };
  const toSend = choice ? chosen.filter((m) => voterOf.has(m.proTxHash) && !already(m)) : [];
  const uncompressed = chosen.filter((m) => !voterOf.has(m.proTxHash));
  const win = spreadWindow(now, endsAt, network);
  const latest = win ? Math.min(win.latest, now + (withinH ? Number(withinH) * 3_600_000 : DEFAULT_SPREAD_MS)) : null;

  const hint = (() => {
    if (!choice) return target.prompt;
    if (!chosen.length) return 'Select at least one masternode.';
    if (current.loading) return 'Reading your masternodes’ current votes…';
    if (!toSend.length) return 'Your selected masternodes already vote this way.';
    if (mode === 'spread' && !(win && latest !== null && latest > win.earliest)) return 'Voting closes too soon to spread votes out. Send them now instead.';
    return null;
  })();

  const go = async () => {
    if (!choice || !toSend.length) return;
    setBusy(true);
    setError(null);
    try {
      // what is held before the reads: a vote of ours that goes out during them leaves storage but keeps its nonce taken
      const before = votes.snapshot();
      const t0 = Date.now();
      const times = mode === 'spread' && win && latest ? releaseTimes(toSend.length, { earliest: win.earliest, latest }, cryptoRand32) : toSend.map(() => t0);
      // Platform's nonces are read before any key is touched
      const onChain = new Map<string, bigint>();
      if (src.live) await Promise.all(toSend.map(async (m) => onChain.set(m.proTxHash, await src.nonceOf(voterOf.get(m.proTxHash)!))));
      const mod = src.live ? await import('@dashevo/evo-sdk') : null;
      const sign = mod ? await target.prepare() : null;
      // from here on nothing awaits until the votes are signed and the copies wiped
      const keys = signerRef.current.copyKeys();
      if (!keys) throw new Error(signer.kind === 'keyring' ? 'The keyring locked. Unlock it and vote again.' : 'The pasted keys were forgotten. Paste them again to vote.');
      const held = votes.snapshot();
      const signed: HeldVote[] = [];
      const skipped: string[] = [];
      try {
        toSend.forEach((m, i) => {
          const key = keys.keyOf(m);
          if (!key) throw new Error(`No key for masternode ${m.proTxHash.slice(0, 12)}…`);
          assertUsableKey(key.privateKey);
          // the voter the nonce was read for must be the one this key signs as (the keys may have changed during the reads)
          const voterId = voterIdOf(m.proTxHash, votingKeyHash(key.privateKey));
          if (voterId !== voterOf.get(m.proTxHash)) throw new Error('Your voting keys changed while the votes were being prepared. Vote again.');
          const nonce = src.live ? nextNonce(onChain.get(m.proTxHash) ?? 0n, [...before, ...held, ...signed], voterId, NONCE_WINDOW, NONCE_MASK) : 0n;
          if (nonce === null) return void skipped.push(mnName(m, labels));
          signed.push({
            id: crypto.randomUUID(),
            network,
            owner: votes.owner,
            label,
            proTxHash: m.proTxHash,
            voterId,
            choice,
            st: mod && sign ? base64.encode(sign(mod, { proTxHash: m.proTxHash, privateKey: key.privateKey, compressed: key.compressed, choice, nonce })) : '',
            nonce: nonce.toString(),
            mode,
            releaseAt: times[i]!,
            endsAt,
            status: 'waiting',
            tries: 0,
          });
        });
      } finally {
        keys.wipe();
      }
      if (signed.length) {
        try {
          await votes.add(signed);
        } catch {
          throw new Error('Your browser could not store the signed votes, so nothing was sent. Free some storage for this site and vote again.');
        }
      }
      if (skipped.length) setError(`${skipped.join(', ')}: has too many votes waiting in this browser (Platform takes ${NONCE_WINDOW} at most). Send or cancel some of them first.`);
      setChoice(null);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (m: OwnedMasternode, on: boolean) => {
    const s = new Set(selected ?? usable.map((x) => x.proTxHash));
    if (on) s.add(m.proTxHash);
    else s.delete(m.proTxHash);
    setSelected(s);
  };
  const n = toSend.length;
  const buttonText = busy ? 'Signing…' : [mode === 'spread' ? 'Schedule' : 'Sign and send', n || null, n === 1 ? 'vote' : 'votes'].filter(Boolean).join(' ');

  return (
    <>
      <fieldset className="cvote-choices" data-testid="contest-choice">
        <legend className="visually-hidden">Your vote</legend>
        {target.options.map((o) => (
          <label key={choiceKey(o.c)} className={[`cvote-opt${choice && sameChoice(choice, o.c) ? ' on' : ''}`, "dh-field__label"].join(" ")}>
            <input type="radio" name={`cvote-${label}`} checked={!!choice && sameChoice(choice, o.c)} onChange={() => setChoice(o.c)} />
            <span>
              <b>{o.text}</b>
              <span className="small muted">{o.sub}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <details className="vcomp-mns dh-disclosure" data-testid="vote-mns">
        <summary>
          <span>{chosen.length === usable.length ? `With ${usable.length === 1 ? 'your masternode' : usable.length === 2 ? 'both your masternodes' : `all ${usable.length} of your masternodes`}` : `With ${chosen.length} of ${usable.length} masternodes`}</span>
          <span className="vcomp-change">Change</span>
        </summary>
        {usable.length > 1 && (
          <label className="check vcomp-all dh-field__label">
            <input type="checkbox" checked={chosen.length === usable.length} onChange={(e) => setSelected(e.target.checked ? null : new Set())} /> All masternodes
          </label>
        )}
        <ul className="vmn-list">
          {usable.map((m) => {
            const w = waitingFor(m);
            return (
              <li key={m.proTxHash} className={`vmn${sel(m) ? ' vmn-on' : ''}`} data-testid="vote-mn-row" data-protx={m.proTxHash}>
                <label className="vmn-pick dh-field__label">
                  <input type="checkbox" checked={sel(m)} onChange={(e) => toggle(m, e.target.checked)} aria-label={`Vote with ${mnName(m, labels)}`} />
                  <span className="vmn-name">{mnName(m, labels)}</span>
                  {m.type === 'evo' && <span className="chip vmn-evo">Evonode ×4</span>}
                </label>
                {window.dashhq && <a className="small" href={window.dashhq.href('radar', '/mn/' + m.proTxHash, { network: k.coreNetwork })}>View in Radar</a>}
                <div className="vmn-state">
                  <span className="vmn-cur" data-testid="current-vote">
                    <span className="vmn-k">Now</span> {current.loading ? <span className="muted">…</span> : current.error ? <span className="muted">unknown</span> : answerText(current.data?.get(m.proTxHash), target.choiceText)}
                  </span>
                  {w && (
                    <span className="vmn-pend" data-testid="pending-vote">
                      <span className="vmn-k">Waiting</span> {target.choiceText(w.choice)}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {current.error && <p className="small error">Their current votes could not be read: {current.error}</p>}
        {signer.kind === 'guest' && (
          <p className="small muted">
            From voting keys pasted into this tab.{' '}
            <button type="button" className="linkish dh-btn dh-btn--link" onClick={guest.forget} data-testid="guest-forget">
              Forget the keys
            </button>
          </p>
        )}
      </details>

      <details className="vwhen dh-disclosure">
        <summary>
          <span>{mode === 'spread' ? 'Spread out over time' : 'Send now'}</span>
          <span className="vcomp-change">Options</span>
        </summary>
        <fieldset className="vwhen-opts">
          <legend className="visually-hidden">When to send</legend>
          <label className={[`vwhen-opt${mode === 'now' ? ' on' : ''}`, "dh-field__label"].join(" ")}>
            <input type="radio" name={`cvote-when-${label}`} checked={mode === 'now'} onChange={() => setMode('now')} />
            <span>
              <b>Now</b>
              <span className="small muted">Platform counts each vote within seconds.</span>
            </span>
          </label>
          <label className={[`vwhen-opt${mode === 'spread' ? ' on' : ''}${win ? '' : ' off'}`, "dh-field__label"].join(" ")}>
            <input type="radio" name={`cvote-when-${label}`} checked={mode === 'spread'} onChange={() => setMode('spread')} disabled={!win} data-testid="vote-spread" />
            <span>
              <b>Spread out (more private)</b>
              <span className="small muted">
                {win
                  ? 'Each masternode votes at its own random time, so the votes do not land on Platform together. There is no relay for these votes: this browser sends them, so they only go out while govhub is open here.'
                  : 'Voting closes too soon to spread votes out.'}
              </span>
            </span>
          </label>
        </fieldset>
        {mode === 'spread' && win && (
          <div className="vwhen-more">
            <label className="dh-field__label">
              Send within the next{' '}
              <input type="number" min={0.1} step={0.1} value={withinH} onChange={(e) => setWithinH(e.target.value)} placeholder={String(Math.round((Math.min(win.latest - now, DEFAULT_SPREAD_MS) / 3_600_000) * 10) / 10)} className="vote-hours dh-input" data-testid="vote-within" /> hours
            </label>
            <p className="small muted">
              The longer the window, the harder they are to link. The signed votes wait in this browser’s storage until they go out, even if you sign out; one whose time passes while govhub is closed goes out soon after you open it again, before voting closes. The Platform node your browser sends through still sees all of them come from you.
            </p>
          </div>
        )}
      </details>

      <div className="vgo">
        {src.network === 'mainnet' && <p className="small muted">Mainnet · real DASH</p>}
        <button type="button" className="btn dh-btn btn-primary dh-btn--primary vgo-btn" disabled={busy || !!hint} onClick={go} data-testid="vote-send">
          {buttonText}
        </button>
        {!hint && (
          <p className="vgo-sum small muted" data-testid="vote-summary">
            {k.demo && signer.kind === 'keyring'
              ? 'Signed in your browser. In demo mode nothing is sent.'
              : mode === 'spread' && latest
                ? `Signed now, sent at random times before ${fmtTime(latest / 1000)} while govhub is open in this browser.`
                : 'Signed in your browser and sent straight to Platform.'}
          </p>
        )}
        {hint && (
          <p className="small muted" data-testid="vote-send-hint">
            {hint}
          </p>
        )}
        {uncompressed.length > 0 && <p className="small muted">{formatInt(uncompressed.length)} of these masternodes use an old uncompressed voting key, which Platform does not accept for votes.</p>}
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
      </div>
      <p className="small muted">{target.rules}</p>
    </>
  );
}

/** Pasting voting keys without an account, as vote.dashhq.org allowed. */
function GuestKeyForm({ open: startOpen = false }: { open?: boolean }) {
  const guest = useGuestKeys();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(startOpen);
  if (!open)
    return (
      <p className="small muted">
        No account?{' '}
        <button type="button" className="linkish dh-btn dh-btn--link" onClick={() => setOpen(true)} data-testid="guest-open">
          Vote with a voting key instead
        </button>
      </p>
    );
  const find = async () => {
    await guest.add(text);
    setText('');
  };
  return (
    <div className={`form cvote-guest${startOpen ? ' cvote-guest-lead' : ''}`} data-testid="guest-form">
      {startOpen && <p className="small">Masternodes vote with their voting key. No account needed: paste it here.</p>}
      <SecretField label="Voting keys" what="voting key" value={text} onChange={setText} testId="guest-key" placeholder="One voting private key per line (WIF or hex)" />
      <p className="small muted">The keys stay in this tab’s memory only: never saved, never sent. They are forgotten after 15 minutes without use, when you close the tab, or when you click Forget.</p>
      <div className="cvote-acts">
        <button type="button" className="btn dh-btn" onClick={() => void find()} disabled={guest.status === 'looking' || !text.trim()} data-testid="guest-find">
          {guest.status === 'looking' ? 'Finding your masternodes…' : 'Find my masternodes'}
        </button>
      </div>
      {guest.error && (
        <p className="error small" role="alert">
          {guest.error}
        </p>
      )}
    </div>
  );
}

function KeptVotes({ votes, now, text, labels, onCancel, onSendNow }: { votes: readonly HeldVote[]; now: number; text: (c: Choice) => string; labels: ReadonlyMap<string, string>; onCancel(id: string): void; onSendNow(ids: readonly string[]): void }) {
  const waiting = votes.filter((v) => v.status === 'waiting' && v.releaseAt > now);
  return (
    <div className="cvote-kept" data-testid="kept-votes">
      <h3 className="small">Votes from this browser{votes[0]?.owner === GUEST_OWNER ? ' (pasted keys)' : ''}</h3>
      <ul className="vmn-list">
        {votes.map((v) => {
          const l = heldLine(v, now);
          return (
            <li key={v.id} className="vmn" data-testid="kept-vote">
              <span className="vmn-name">{mnName({ proTxHash: v.proTxHash }, labels)}</span>
              <span>{text(v.choice)}</span>
              <Badge tone={l.tone}>{l.badge}</Badge>
              {v.status === 'waiting' && (
                <span className="cvote-acts">
                  {v.releaseAt > now && (
                    <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={() => onSendNow([v.id])}>
                      Send now
                    </button>
                  )}
                  <button type="button" className="btn dh-btn btn-s dh-btn--sm" onClick={() => onCancel(v.id)}>
                    Cancel
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {waiting.length > 1 && (
        <button type="button" className="linkish dh-btn dh-btn--link small" onClick={() => onSendNow(waiting.map((v) => v.id))}>
          Send all {waiting.length} now
        </button>
      )}
    </div>
  );
}
