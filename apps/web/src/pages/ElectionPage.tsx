// /moderators/<contract id>: one contract's moderator election, laid out like a username contest: where it stands, the teams (leader,
// members, their charter and reasons), the tally and the vote. The address works for any contract, so an app can link to it before
// anyone applies: then the page says what the contract declares and when teams can apply. Reads are proof-verified by the SDK.
import { EVONODE_WEIGHT } from '@govhub/verify';
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ErrorBoundary } from '../ui/ErrorBoundary.tsx';
import { ReadError } from '../ui/ReadError.tsx';
import { useAsync } from '../ui/hooks.ts';
import { AuthorName, Avatar, IdentityName } from '../ui/Identity.tsx';
import { useDpnsNames } from '../ui/useDpnsNames.ts';
import { CopyButton } from '../ui/vote/common.tsx';
import { formatDateTime, formatDuration, formatInt, shortHash } from '../lib/format.ts';
import { contractExplorerUrl, identityExplorerUrl } from '../lib/explorer.ts';
import { BallotBar, contenderClass, Tally } from '../contests/ui.tsx';
import { VOTE_CHANGES } from '../contests/model.ts';
import { useContestVotes } from '../contests/ContestVotes.tsx';
import { useClockMs } from '../contests/useContests.ts';
import { applicationsOpenAt, canVote, electedRules, electionTiming, electionVoteKey, isContractId, type Charter, type ElectedRules, type ElectionState, type TargetInfo, type Team } from '../moderators/model.ts';
import type { ElectionSource, SeatedTeam } from '../moderators/source.ts';
import { ElectionVotePanel, moderatesText, statusLine } from '../moderators/ui.tsx';
import { useElectionSource } from '../moderators/useElections.ts';
import type { CoreNetwork } from '../data/types.ts';
import '../voting/voting.css';

/** How long after voting closes the page reads the election again, for the result. */
const CLOSING_REREAD_MS = 20_000;
/** After a vote from here, how often and how many times the tally is read again while Platform still answers from before it. */
const AFTER_VOTE_RETRY_MS = 4000;
const AFTER_VOTE_TRIES = 5;

export function ElectionPage() {
  const { target = '' } = useParams();
  if (!isContractId(target))
    return (
      <section className="page-narrow">
        <h1>Not a contract ID</h1>
        <p>
          “{target}” is not the ID of a Dash Platform contract. <Link to="/moderators">All moderator elections</Link>
        </p>
      </section>
    );
  return <ElectionView key={target} target={target} />;
}

function ElectionView({ target }: { target: string }) {
  const src = useElectionSource();
  const nowMs = useClockMs();
  const [attempt, setAttempt] = useState(0);
  const state = useAsync(() => {
    if (attempt) src.forget(target);
    return src.state(target);
  }, [src, target, attempt]);
  const info = useAsync(() => src.info(target), [src, target, attempt]);
  // when the open list cannot be read, the end time is unknown (not "no election"): the page says so and offers to read it again
  const [openAttempt, setOpenAttempt] = useState(0);
  const open = useAsync(() => src.open(openAttempt > 0), [src, attempt, openAttempt]);
  // re-reads in the background (after a vote from here, or once voting closes) replace the shown state, and the end time with it (a
  // second team moves the end), without a spinner
  const [fresh, setFresh] = useState<{ src: ElectionSource; s: ElectionState; endsAt?: number | null } | null>(null);
  const [rereads, setRereads] = useState(0);
  const current = fresh?.src === src && state.data ? fresh : null;
  const s = current ? current.s : state.data;
  const endsAt = current?.endsAt !== undefined ? current.endsAt : (open.data?.find((e) => e.target === target)?.endsAt ?? null);
  const rules = electedRules(info.data);
  const timing = electionTiming(s ?? null, endsAt, rules, nowMs);
  const phase = s ? timing.phase : null;
  /** Shows a re-read, unless what is shown is from a later block (two re-reads can answer out of order). */
  const accept = (x: ElectionState, end?: number | null) =>
    setFresh((prev) => {
      const mine = prev?.src === src ? prev : null;
      if (mine && mine.s.height !== null && x.height !== null && x.height < mine.s.height) return prev;
      return { src, s: x, endsAt: end !== undefined ? end : mine?.endsAt };
    });
  useEffect(() => {
    if (phase !== 'closing') return;
    let live = true;
    const t = setTimeout(() => {
      src.forget(target);
      // the open list keeps an election only until its end: absent, the end time shown stays; listed later, a second team moved it.
      // Every answer, even one older than what is shown, arms the next re-read until the result is recorded.
      Promise.all([src.state(target), src.open(true)]).then(
        ([x, list]) => {
          if (!live) return;
          accept(x, list.find((e) => e.target === target)?.endsAt);
          setRereads((n) => n + 1);
        },
        () => live && setRereads((n) => n + 1),
      );
    }, CLOSING_REREAD_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, src, target, fresh, rereads]);
  const sentHere = useContestVotes().held.filter((v) => v.label === electionVoteKey(target) && v.status === 'sent').length;
  const shownHeight = useRef<number | null>(null);
  shownHeight.current = s?.height ?? null;
  useEffect(() => {
    if (!sentHere) return;
    let live = true;
    let t: ReturnType<typeof setTimeout> | undefined;
    // the vote is in a block newer than what is shown: a node that answers from that same height (or not at all) has not shown it yet,
    // so ask again, a few times
    const before = shownHeight.current;
    const read = (tries: number) => {
      const again = () => tries < AFTER_VOTE_TRIES && (t = setTimeout(() => read(tries + 1), AFTER_VOTE_RETRY_MS));
      src.forget(target);
      src.state(target).then(
        (x) => {
          if (!live) return;
          if (before !== null && x.height !== null && x.height <= before && again()) return;
          accept(x);
        },
        () => live && again(),
      );
    };
    read(1);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sentHere, src, target]);
  const seated = useAsync(() => (phase === 'decided' ? src.seated(target).catch(() => null) : Promise.resolve(null)), [src, target, phase]);
  const leaders = s?.contenders.map((c) => c.identityId) ?? [];
  const names = useDpnsNames(leaders);
  const nameOf = (id: string) => names.get(id) ?? shortHash(id, 5);

  if (state.loading || info.loading || open.loading)
    return (
      <p className="muted center pad" aria-busy="true">
        <span className="spinner" aria-hidden="true" /> Reading the election from Platform…
      </p>
    );
  if (!s || !info.data) return <ReadError error={state.error ?? info.error ?? 'no answer'} what="Platform" lead="The election could not be read" onRetry={() => setAttempt((n) => n + 1)} />;

  const winner = s.outcome?.kind === 'won' ? s.outcome.identityId : null;
  return (
    <article className="proposal contest election" data-testid="election-page" data-phase={timing.phase}>
      <p className="crumbs">
        <Link to="/moderators">‹ Moderator elections</Link>
      </p>
      <header className="p-hero">
        <div className="p-title">
          <h1>Moderators of contract {shortHash(target, 6)}</h1>
        </div>
        <TargetLine network={src.network} target={target} info={info.data} />
      </header>

      <div className="p-layout">
        <div className="p-main">
          {timing.phase === 'none' ? (
            <NoElection network={src.network} info={info.data} nowMs={nowMs} />
          ) : (
            <section className="panel c-ballot" aria-labelledby="e-teams-title">
              <h2 id="e-teams-title" className="panel-title">
                {s.contenders.length === 1 ? 'Team' : 'Teams'}
              </h2>
              <p className={`c-status c-status-${timing.phase === 'decided' || timing.phase === 'ended' ? 'decided' : timing.phase === 'closing' ? 'closing' : 'open'}`} data-testid="election-status">
                {statusLine(timing, s, nowMs)}
              </p>
              {open.error && timing.phase === 'pending' && (
                <p className="small" role="alert">
                  <span className="error">When voting ends could not be read: {open.error}</span>{' '}
                  <button type="button" className="linkish" onClick={() => setOpenAttempt((n) => n + 1)} data-testid="election-open-retry">
                    Try again
                  </button>
                </p>
              )}
              {s.contenders.length > 1 && <BallotBar state={s} />}
              <ol className="c-choices" data-testid="teams">
                {s.contenders.map((c, i) => (
                  <TeamRow key={c.identityId} src={src} team={c} rank={i} total={s.total} showTally={s.contenders.length > 1} won={winner === c.identityId} seated={winner === c.identityId ? seated.data ?? null : null} dpns={names.get(c.identityId)} />
                ))}
                {s.contenders.length > 1 && (
                  <li className="c-choice">
                    <span className="c-swatch cb-abstain" aria-hidden="true" />
                    <div className="c-who">
                      <b>Abstain</b>
                      <span className="small muted">Counted, but for no team.</span>
                    </div>
                    <Tally n={s.abstain} total={s.total} />
                  </li>
                )}
              </ol>
              {s.contenders.length > 1 && (
                <p className="small muted">
                  Each masternode can change its vote up to {VOTE_CHANGES} times; its last vote counts. Evonode votes count {EVONODE_WEIGHT} times. There is always a winner: masternodes cannot lock a seat.
                </p>
              )}
            </section>
          )}

          {canVote(timing.phase) && (
            <ErrorBoundary what="masternode voting">
              <ElectionVotePanel target={target} state={s} endsAt={endsAt} nameOf={nameOf} src={src} />
            </ErrorBoundary>
          )}
        </div>

        <aside className="p-side" aria-label="Summary">
          <section className="panel">
            <h2 className="panel-title">Summary</h2>
            <dl className="kv" data-testid="summary">
              {timing.phase === 'decided' || timing.phase === 'ended' ? (
                <div>
                  <dt>Decided</dt>
                  <dd>{s.outcome?.at ? formatDateTime(s.outcome.at / 1000) : 'Yes'}</dd>
                </div>
              ) : (
                <>
                  {timing.joinClosesAt !== null && timing.joinClosesAt > nowMs && (
                    <div>
                      <dt>Applications close</dt>
                      <dd>{formatDateTime(timing.joinClosesAt / 1000)}</dd>
                    </div>
                  )}
                  {timing.endsAt !== null && (
                    <div>
                      <dt>{timing.phase === 'applying' ? 'Seated if alone' : 'Voting closes'}</dt>
                      <dd>{formatDateTime(timing.endsAt / 1000)}</dd>
                    </div>
                  )}
                </>
              )}
              {timing.phase !== 'none' && (
                <div>
                  <dt>Teams</dt>
                  <dd>{formatInt(s.contenders.length)}</dd>
                </div>
              )}
              {s.contenders.length > 1 && (
                <div>
                  <dt>Votes</dt>
                  <dd>{formatInt(s.total)}</dd>
                </div>
              )}
              {rules && <RulesRows rules={rules} />}
            </dl>
            <p className="small muted">{s.height !== null ? `Read from Dash Platform with proofs, at Platform block ${formatInt(s.height)}.` : 'Read from Dash Platform with proofs.'}</p>
          </section>
        </aside>
      </div>
    </article>
  );
}

function RulesRows({ rules }: { rules: ElectedRules }) {
  return (
    <>
      <div>
        <dt>Application window</dt>
        <dd>{formatDuration(rules.joinWindowS)}</dd>
      </div>
      <div>
        <dt>Voting window</dt>
        <dd>{formatDuration(rules.voteWindowS)}</dd>
      </div>
    </>
  );
}

function TargetLine({ network, target, info }: { network: CoreNetwork; target: string; info: TargetInfo }) {
  const moderates = moderatesText(info);
  return (
    <div className="e-target small">
      <span className="c-id" data-testid="target-id">
        <span className="muted">Contract</span>{' '}
        <a className="c-id-link mono-ish" href={contractExplorerUrl(network, target)} target="_blank" rel="noopener noreferrer" aria-label={`Contract ${target} on Platform Explorer (${network}), opens in a new tab`}>
          {target}
        </a>
        <CopyButton text={target} label="Copy contract ID" />
      </span>
      {info.exists && info.ownerId && (
        <span>
          <span className="muted">Registered by</span> <IdentityName id={info.ownerId} />
        </span>
      )}
      {moderates && <span className="muted">{moderates}</span>}
    </div>
  );
}

/** The page of a contract without an election: why there is none, and when teams can apply. */
function NoElection({ network, info, nowMs }: { network: CoreNetwork; info: TargetInfo; nowMs: number }) {
  let body: string;
  if (!info.exists) body = `There is no contract with this ID on ${network} Platform.`;
  else if (info.moderation.kind !== 'elected') body = 'This contract does not elect its moderators, so it has no moderator election.';
  else {
    const opens = applicationsOpenAt(info);
    const { joinWindowS, voteWindowS } = info.moderation.rules;
    const when =
      opens === Number.POSITIVE_INFINITY
        ? 'This contract declares an election delay but has no recorded creation time, so teams can never apply.'
        : opens !== null && opens > nowMs
          ? `Teams can apply from ${formatDateTime(opens / 1000)}.`
          : 'Teams can apply now.';
    body = `No team has applied for this contract’s moderator seat yet. ${when} Once one applies, other teams have ${formatDuration(joinWindowS)} to apply too; if any does, masternodes vote for ${formatDuration(voteWindowS)}, and this page shows the vote.`;
  }
  return (
    <section className="panel" aria-labelledby="e-none-title" data-testid="election-none">
      <h2 id="e-none-title" className="panel-title">
        No election yet
      </h2>
      <p>{body}</p>
      {info.exists && info.moderation.kind === 'elected' && <p className="small muted">Teams form and apply in the app that uses this contract. Once one applies, its team shows here.</p>}
    </section>
  );
}

function TeamRow({ src, team, rank, total, showTally, won, seated, dpns }: { src: ElectionSource; team: Team; rank: number; total: number; showTally: boolean; won: boolean; seated: SeatedTeam | null; dpns?: string | undefined }) {
  // the winner's application is gone once decided: its charter and members are the seated team's
  const charterId = team.application?.submittedCharterId ?? (seated?.leaderId === team.identityId ? seated.submittedCharterId : null);
  const members = team.application?.members ?? (seated?.leaderId === team.identityId ? seated.members : null);
  const charter = useAsync(() => (charterId ? src.charter(charterId) : Promise.resolve(null)), [src, charterId]);
  const { network } = src;
  return (
    <li className={`c-choice${won ? ' c-won' : ''}`} data-testid="team">
      <span className={`c-swatch ${contenderClass(rank)}`} aria-hidden="true" />
      <div className="c-who">
        <span className="c-ident">
          <Avatar id={team.identityId} size={22} />
          <AuthorName id={team.identityId} dpns={dpns} />
          <span className="small muted">leader</span>
          {won && <span className="tag ctag-won">Seated</span>}
        </span>
        <span className="c-id small">
          <a className="c-id-link mono-ish" href={identityExplorerUrl(network, team.identityId)} target="_blank" rel="noopener noreferrer" data-full={team.identityId} aria-label={`Identity ${shortHash(team.identityId, 5)} on Platform Explorer (${network}), opens in a new tab`}>
            {shortHash(team.identityId, 5)}
          </a>
          <CopyButton text={team.identityId} label="Copy identity ID" />
        </span>
        {members && (
          <span className="small e-members" data-testid="team-members">
            <span className="muted">{members.length ? (won && !team.application ? 'Members now:' : 'Members:') : 'No other members'}</span>
            {members.map((m) => (
              <IdentityName key={m} id={m} />
            ))}
          </span>
        )}
        {charterId === null ? (
          <span className="small muted">{won ? 'The seated charter could not be read.' : 'Platform keeps only the winning team’s application once an election is decided.'}</span>
        ) : charter.loading ? (
          <span className="small muted">Reading the charter…</span>
        ) : charter.data ? (
          <CharterView charter={charter.data} />
        ) : (
          <span className="small muted">{charter.error ? `The charter could not be read: ${charter.error}` : 'Its charter no longer exists.'}</span>
        )}
      </div>
      {showTally ? <Tally n={team.votes} total={total} /> : <span />}
    </li>
  );
}

function CharterView({ charter }: { charter: Charter }) {
  return (
    <div className="e-charter" data-testid="charter">
      {charter.description && <p className="e-desc">{charter.description}</p>}
      <p className="small muted">
        Takes {charter.moderatorsShare}% of the moderators’ fee
        {charter.rewardSplit && `, split ${charter.rewardSplit.leader}% to the leader, ${charter.rewardSplit.equal}% equally, ${charter.rewardSplit.actions}% by moderation actions`}.
      </p>
      {(charter.reasons.length > 0 || charter.missingReasons > 0) && (
        <ul className="e-reasons small" aria-label="Reasons the team acts on">
          {charter.reasons.map((r) => (
            <li key={r.id}>
              <span className="chip">{r.code}</span> {r.label}
            </li>
          ))}
          {charter.missingReasons > 0 && <li className="muted">{charter.missingReasons} more could not be read</li>}
        </ul>
      )}
    </div>
  );
}
