// Moderator elections (Platform's moderation charters system contract): a contract that declares elected moderation gets its
// moderators from a masternode vote. A team applies for a contract's seat with an `electedCharter` document; the documents of one target
// contract share a contested unique index, so a second team applying turns the applications into a vote, as a second registration of a
// username does. Pure logic here; reads are in source.ts.
import { base58 } from '@scure/base';
import type { Contender, ContestState } from '../contests/model.ts';

/** The moderation charters system contract: the same id on mainnet and testnet. */
export const CHARTERS_CONTRACT_ID = 'EG7RGfV8fDTayC2FyVr8HwdpJh3fXDbVztcfE94UmN88';

/** The contested index every moderator election lives under; its one value is the target contract's id (an Identifier). */
export const ELECTION_POLL = {
  dataContractId: CHARTERS_CONTRACT_ID,
  documentTypeName: 'electedCharter',
  indexName: 'byTargetContract',
} as const;

/** A contract id: base58 of 32 bytes. */
export function isContractId(s: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return false;
  try {
    return base58.decode(s).length === 32;
  } catch {
    return false;
  }
}

export const electionHref = (target: string) => `/moderators/${encodeURIComponent(target)}`;

/** The held-vote key (contests/held.ts `label`) of a vote in a moderator election. */
export const electionVoteKey = (target: string): string => `mod:${target}`;

export function parseElectionVoteKey(key: string): string | null {
  const target = key.startsWith('mod:') ? key.slice(4) : '';
  return isContractId(target) ? target : null;
}

/** One week: the window an elected declaration gets when it leaves one out. */
export const DEFAULT_WINDOW_S = 7 * 24 * 3600;

/** A contract's elected moderation, as it declared it when it was registered. */
export interface ElectedRules {
  /** how long other teams may apply after the first one, in seconds */
  joinWindowS: number;
  /** how long masternodes vote once a second team applied, in seconds */
  voteWindowS: number;
  /** seconds after the contract's creation before the first team may apply */
  electionDelayS: number | null;
  /** the document types the team moderates */
  moderatedTypes: string[];
}

export type Moderation = { kind: 'elected'; rules: ElectedRules } | { kind: 'other' } | { kind: 'none' };

/** What an election page needs of its target contract. `exists: false` when Platform has no such contract. */
export type TargetInfo = { exists: false } | { exists: true; ownerId: string | null; createdAt: number | null; moderation: Moderation };

/** The rules of a contract that elects its moderators; null for any other (or none, or one not read yet). */
export const electedRules = (info: TargetInfo | undefined): ElectedRules | null => (info?.exists && info.moderation.kind === 'elected' ? info.moderation.rules : null);

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

const count = (v: unknown): number | null => {
  const n = typeof v === 'bigint' ? Number(v) : typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};

/** A registered contract's JSON (`DataContract.toJSON`) as a target: its owner, creation time and moderation. Never throws. */
export function toTargetInfo(json: unknown): TargetInfo {
  const j = record(json);
  const moderators = record(record(record(j?.config)?.moderation)?.moderators);
  let moderation: Moderation = { kind: 'none' };
  if (moderators?.$type === 'elected') {
    const types = record(moderators.moderatedDocumentTypes);
    moderation = {
      kind: 'elected',
      rules: {
        joinWindowS: count(moderators.joinWindow) ?? DEFAULT_WINDOW_S,
        voteWindowS: count(moderators.voteWindow) ?? DEFAULT_WINDOW_S,
        electionDelayS: count(moderators.electionDelay) || null,
        moderatedTypes: types ? Object.keys(types).sort() : [],
      },
    };
  } else if (moderators) moderation = { kind: 'other' };
  // system contracts have no owner: their ownerId is 32 zero bytes
  const ownerId = typeof j?.ownerId === 'string' && !/^1+$/.test(j.ownerId) ? j.ownerId : null;
  return { exists: true, ownerId, createdAt: count(j?.createdAt) || null, moderation };
}

/**
 * When the first team may apply: the contract's creation plus its election delay; null when it declares no delay. A delay on a
 * contract with no recorded creation time never passes (Platform), which is +Infinity.
 */
export function applicationsOpenAt(info: TargetInfo): number | null {
  if (!info.exists || info.moderation.kind !== 'elected' || !info.moderation.rules.electionDelayS) return null;
  if (info.createdAt === null) return Number.POSITIVE_INFINITY;
  return info.createdAt + info.moderation.rules.electionDelayS * 1000;
}

/** A team's application (`electedCharter`), as the contest carries it while it runs. */
export interface Application {
  id: string;
  submittedCharterId: string;
  members: string[];
  /** ms */
  appliedAt: number | null;
}

/** A team in the election: its leader is the contender. */
export interface Team extends Contender {
  /** absent once the election is decided (Platform keeps only the winner's, as the seated charter) or when it could not be decoded */
  application?: Application;
}

export interface ElectionState extends ContestState {
  /** `label` is the target contract's id */
  contenders: Team[];
}

/** A team's proposal (`submittedCharter`) and the reasons it cites. */
export interface Charter {
  id: string;
  leaderId: string;
  description: string;
  /** percent of the contract's moderators fee the team takes */
  moderatorsShare: number;
  rewardSplit: { leader: number; equal: number; actions: number } | null;
  reasons: Array<{ id: string; code: string; label: string }>;
  /** cited reasons that could not be read */
  missingReasons: number;
}

/**
 * Where an election stands:
 * - none: no team has applied
 * - applying: one team applied; it is seated when the window closes unless another team applies
 * - contested: two or more teams applied and other teams may still apply; masternodes vote
 * - voting: the window for new teams has closed; masternodes vote until the end
 * - closing: voting ended; Platform records the result in its next block
 * - pending: teams applied, but the end time is not known (the open list could not be read or does not have it)
 * - decided: a team won the seat
 * - ended: Platform recorded a result without a winner
 */
export type ElectionPhase = 'none' | 'applying' | 'contested' | 'voting' | 'closing' | 'pending' | 'decided' | 'ended';

export interface ElectionTiming {
  phase: ElectionPhase;
  /** ms: when the contest ends (a sole team is seated then) */
  endsAt: number | null;
  /** ms: when new teams can no longer apply, for a contest with two or more teams and known rules */
  joinClosesAt: number | null;
  /** how many teams applied */
  teams: number;
}

/**
 * The phase and its deadlines. A second team moves the contest's end to the first application plus the join and vote windows, so
 * with two or more teams the join window closes one vote window before the end.
 */
export function electionTiming(state: Pick<ElectionState, 'contenders' | 'outcome'> | null, endsAt: number | null, rules: ElectedRules | null, nowMs: number): ElectionTiming {
  const teams = state?.contenders.length ?? 0;
  const at = (phase: ElectionPhase, end: number | null = null, joinClosesAt: number | null = null): ElectionTiming => ({ phase, endsAt: end, joinClosesAt, teams });
  if (state?.outcome) return at(state.outcome.kind === 'won' ? 'decided' : 'ended');
  if (teams === 0) return at('none');
  if (endsAt === null) return at('pending');
  if (endsAt <= nowMs) return at('closing', endsAt);
  if (teams === 1) return at('applying', endsAt, endsAt);
  const joinClosesAt = rules ? endsAt - rules.voteWindowS * 1000 : null;
  return at(joinClosesAt !== null && nowMs < joinClosesAt ? 'contested' : 'voting', endsAt, joinClosesAt);
}

/** Whether masternodes vote in this phase: only once two teams compete (a sole team needs no vote). */
export const canVote = (phase: ElectionPhase): boolean => phase === 'contested' || phase === 'voting';

/** An identifier in base58, from any form the SDK gives one in (base58 text, 32 bytes, a byte array, an Identifier). */
export function idFromValue(v: unknown): string | null {
  if (typeof v === 'string') return isContractId(v) ? v : null;
  if (v instanceof Uint8Array || (Array.isArray(v) && v.every((n) => Number.isInteger(n) && n >= 0 && n < 256))) {
    const bytes = v instanceof Uint8Array ? v : Uint8Array.from(v as number[]);
    return bytes.length === 32 ? base58.encode(bytes) : null;
  }
  if (v && typeof v === 'object' && typeof (v as { toString?: unknown }).toString === 'function') {
    const s = String(v);
    return isContractId(s) ? s : null;
  }
  return null;
}
