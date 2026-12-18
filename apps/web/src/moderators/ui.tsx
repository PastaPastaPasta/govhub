// Moderator election pieces shared by the list and the election page: names, status wording, the list card and the vote panel.
import { EVONODE_WEIGHT } from '@govhub/verify';
import { useCallback, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { formatDate, formatDateTime, formatDuration, formatInt, shortHash } from '../lib/format.ts';
import { useAsync } from '../ui/hooks.ts';
import { useDpnsNames } from '../ui/useDpnsNames.ts';
import { BallotBar, type Tone } from '../contests/ui.tsx';
import { percent, VOTE_CHANGES } from '../contests/model.ts';
import { MasternodeVotePanel, type VoteTarget } from '../contests/VotePanel.tsx';
import type { Choice } from '../contests/vote.ts';
import { electedRules, electionHref, electionTiming, electionVoteKey, type ElectionPhase, type ElectionState, type ElectionTiming, type TargetInfo } from './model.ts';
import type { ElectionSource } from './source.ts';
import { useElectionSource } from './useElections.ts';
import '../contests/contests.css';
import './moderators.css';

/** A target contract in a heading: "Contract 9kKRoa…7BFCT". */
export const contractTitle = (target: string) => `Contract ${shortHash(target, 6)}`;

/** The rules of an elected contract in a line: what its team moderates. */
export function moderatesText(info: TargetInfo | undefined): string | null {
  const t = electedRules(info)?.moderatedTypes;
  return t?.length ? `Moderates ${t.join(', ')}` : null;
}

/** Short status for a card. */
export function phaseTag(t: ElectionTiming, nowMs: number): { text: string; tone: Tone } {
  const left = (ms: number) => formatDuration((ms - nowMs) / 1000);
  switch (t.phase) {
    case 'decided':
      return { text: 'Team seated', tone: 'won' };
    case 'ended':
      return { text: 'No team seated', tone: 'done' };
    case 'applying':
      return { text: `One team, ${left(t.endsAt!)} left to apply`, tone: 'open' };
    case 'contested':
    case 'voting': {
      const soon = t.endsAt! - nowMs < 86_400_000;
      return { text: `Voting, closes in ${left(t.endsAt!)}`, tone: soon ? 'soon' : 'open' };
    }
    case 'closing':
      return { text: t.teams === 1 ? 'Applications closed' : 'Voting closed', tone: 'done' };
    case 'pending':
      return { text: 'No result yet', tone: 'done' };
    case 'none':
      return { text: 'No team yet', tone: 'done' };
  }
}

/** Who is ahead (or who won), in a few words. */
export function leadText(s: ElectionState, phase: ElectionPhase): string {
  if (phase === 'ended') return 'Ended with no winner';
  if (phase === 'decided') {
    const o = s.outcome;
    const w = o?.kind === 'won' ? s.contenders.find((c) => c.identityId === o.identityId) : undefined;
    if (w && s.total) return `Won with ${percent(w.votes, s.total)} of the votes`;
    return s.contenders.length === 1 ? 'Seated without a vote' : 'Won with no votes cast';
  }
  if (s.contenders.length === 1) return 'Seated without a vote if no other team applies';
  if (s.total === 0) return 'No votes yet';
  const [a, b] = s.contenders;
  return `Leader ${percent(a!.votes, s.total)}, next ${percent(b!.votes, s.total)}`;
}

export function ElectionCard({ target, endsAt, state, nowMs }: { target: string; endsAt: number | null; state: ElectionState | 'error' | undefined; nowMs: number }) {
  const src = useElectionSource();
  const info = useAsync(() => src.info(target), [src, target]);
  const s = typeof state === 'object' ? state : null;
  const timing = electionTiming(s, endsAt, electedRules(info.data), nowMs);
  const tag = s ? phaseTag(timing, nowMs) : { text: state === 'error' ? 'Could not be read' : ' ', tone: 'done' as Tone };
  const moderates = moderatesText(info.data);
  const ownerId = info.data?.exists ? info.data.ownerId : null;
  const owner = useDpnsNames([ownerId]).get(ownerId ?? '');
  return (
    <article className={`prow crow crow-${tag.tone}`} data-target={target} data-testid="election-card">
      <div className="prow-main">
        <h3 className="prow-title">
          <Link to={electionHref(target)}>{contractTitle(target)}</Link>
        </h3>
        <p className="small muted" data-testid="election-card-about">
          {owner && (
            <>
              By{' '}
              <bdi className="author-dpns-name" title={`${owner}, identity ${ownerId}`}>
                {owner}
              </bdi>
              {moderates ? ' · ' : ''}
            </>
          )}
          {moderates ?? (owner ? '' : ' ')}
        </p>
      </div>
      <div className="crow-status">
        <span className={`tag ctag-${tag.tone}`}>{tag.text}</span>
        {s?.outcome?.at ? <p className="small muted">{formatDate(s.outcome.at / 1000)}</p> : null}
      </div>
      <div className="crow-bar">
        {s ? (
          <>
            {s.contenders.length > 1 && <BallotBar state={s} size="s" />}
            <p className="small muted">{leadText(s, timing.phase)}</p>
          </>
        ) : state === 'error' ? (
          <p className="small muted">The election could not be read</p>
        ) : (
          <span className="cbar cbar-s cbar-loading">
            <span className="visually-hidden">Loading the tally</span>
          </span>
        )}
      </div>
      <p className="prow-meta small">
        <span className="muted">{s ? `${formatInt(s.contenders.length)} ${s.contenders.length === 1 ? 'team' : 'teams'} · ${formatInt(s.total)} ${s.total === 1 ? 'vote' : 'votes'}` : ''}</span>
      </p>
    </article>
  );
}

/** The phase in a sentence, with its deadlines. */
export function statusLine(t: ElectionTiming, s: ElectionState, nowMs: number): string {
  const when = (ms: number) => `${formatDateTime(ms / 1000)} (in ${formatDuration((ms - nowMs) / 1000)})`;
  switch (t.phase) {
    case 'decided':
      return s.outcome?.at ? `Decided on ${formatDateTime(s.outcome.at / 1000)}. The winning team holds the seat.` : 'Decided. The winning team holds the seat.';
    case 'ended':
      return `Ended${s.outcome?.at ? ` on ${formatDateTime(s.outcome.at / 1000)}` : ''} with no winner, so no team was seated.`;
    case 'applying':
      return `One team has applied. If no other team applies by ${when(t.endsAt!)}, it is seated without a vote. A second team would start a masternode vote.`;
    case 'contested':
      return `Masternodes are voting. Other teams can still apply until ${t.joinClosesAt ? when(t.joinClosesAt) : 'the application window closes'}; voting closes ${when(t.endsAt!)}.`;
    case 'voting':
      return `Masternodes are voting. Voting closes ${when(t.endsAt!)}.`;
    case 'closing':
      return t.teams === 1 ? 'Applications have closed. Platform seats the team in its next block.' : 'Voting has closed. Platform records the winner in its next block.';
    case 'pending':
      return 'Teams have applied, but when voting ends could not be read.';
    case 'none':
      return 'No team has applied.';
  }
}

/** The vote panel of one election: a team, or abstain. Platform refuses Lock here (the index takes no lock votes). */
export function ElectionVotePanel({ target, state, endsAt, nameOf, src }: { target: string; state: ElectionState; endsAt: number | null; nameOf: (identityId: string) => string; src: ElectionSource }) {
  const names = state.contenders.map((c) => `${c.identityId}=${nameOf(c.identityId)}:${c.application?.members.length ?? '-'}`).join('\n');
  const current = useCallback(
    async (mns: readonly { proTxHash: string }[]) => src.votesOf(target, mns.map((m) => m.proTxHash)),
    [src, target],
  );
  const prepare = useCallback(() => src.signer(target), [src, target]);
  const voteTarget = useMemo<VoteTarget>(
    () => ({
      key: electionVoteKey(target),
      things: 'elections',
      endsAt,
      options: [
        ...state.contenders.map((c) => ({ c: { kind: 'contender', identityId: c.identityId } as Choice, text: `${nameOf(c.identityId)}’s team`, sub: c.application ? `Leader and ${c.application.members.length === 1 ? '1 member' : `${c.application.members.length} members`}` : 'A team' })),
        { c: { kind: 'abstain' }, text: 'Abstain', sub: 'Counted, but for no team' },
      ],
      choiceText(c) {
        if (c.kind === 'contender') return `${nameOf(c.identityId)}’s team`;
        if (c.kind === 'abstain') return 'Abstain';
        return c.kind;
      },
      prompt: 'Choose a team, or abstain.',
      rules: `Each masternode can change its vote up to ${VOTE_CHANGES} times; its last vote counts. An evonode's vote counts ${EVONODE_WEIGHT} times. Votes are public on Platform.`,
      current,
      prepare,
    }),
    // nameOf is a new function on every render: `names` stands for what it returns
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [target, endsAt, names, current, prepare],
  );
  return <MasternodeVotePanel target={voteTarget} />;
}
