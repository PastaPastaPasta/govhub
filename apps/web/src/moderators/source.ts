// Moderator election reads. Live: evo-sdk's proof-verifying queries on the profile's Platform network, through the same contest queries
// as username contests (an election is a contested resource of the charters contract). Fixtures: a small fixed set.
import type { Registry } from '../config/registry.ts';
import type { CoreNetwork } from '../data/types.ts';
import { getSdk, type Sdk } from '../data/platform.ts';
import { loadFixtures } from '../data/fixtures.ts';
import { contestVotes, openVotePolls, TtlCache } from '../contests/source.ts';
import { toOutcome } from '../contests/model.ts';
import { resourceChoice, signMasternodeVote, type Choice, type VoteToSign } from '../contests/vote.ts';
import { FIXTURE_CHARTERS, FIXTURE_CONTRACT_OWNER, FIXTURE_CREATED_AGO_MS, FIXTURE_ELECTIONS, FIXTURE_RULES, FIXTURE_SEATED, FIXTURE_TARGETS } from './fixtures.ts';
import { CHARTERS_CONTRACT_ID, ELECTION_POLL, idFromValue, toTargetInfo, type Application, type Charter, type ElectionState, type TargetInfo, type Team } from './model.ts';

type EvoModule = typeof import('@dashevo/evo-sdk');

/** An election with an open contest, and when it ends (ms of Platform block time). */
export interface OpenElection {
  target: string;
  endsAt: number;
}

/** The team holding a contract's seat: its leader, its members as they are now, and the proposal it was elected on. */
export interface SeatedTeam {
  leaderId: string;
  submittedCharterId: string;
  members: string[];
}

export type ElectionSigner = (mod: EvoModule, v: VoteToSign & { choice: Choice }) => Uint8Array;

export interface ElectionSource {
  readonly network: CoreNetwork;
  /** False in fixture mode: nothing is sent. */
  readonly live: boolean;
  /** Elections with an open contest, soonest ending first. `fresh` reads Platform again rather than the last minute's answer. */
  open(fresh?: boolean): Promise<OpenElection[]>;
  /** Every contract whose seat was ever contested (open or decided), in id order, up to a few thousand. */
  targets(): Promise<string[]>;
  /** Teams, tallies and outcome of one election. Cached for a minute. */
  state(target: string): Promise<ElectionState>;
  peek(target: string): ElectionState | undefined;
  forget(target: string): void;
  /** The target contract: whether it exists, its owner, and the moderation it declared. */
  info(target: string): Promise<TargetInfo>;
  /** A team's proposal and the reasons it cites; null when it no longer exists. */
  charter(submittedCharterId: string): Promise<Charter | null>;
  /** The team holding the seat; null when none does. */
  seated(target: string): Promise<SeatedTeam | null>;
  /** Each masternode's current vote, by proTxHash, proved: a choice, null for none, absent when it could not be told. */
  votesOf(target: string, proTxHashes: readonly string[]): Promise<Map<string, Choice | null>>;
  /** Reads what signing a vote in this election needs, then signs without awaiting. */
  signer(target: string): Promise<ElectionSigner>;
}

const TTL_MS = 60_000;
const TARGETS_PAGE = 100;
const TARGETS_MAX_PAGES = 30;

const caches = new Map<string, { state: TtlCache<ElectionState>; info: TtlCache<TargetInfo>; charter: TtlCache<Charter | null>; open: TtlCache<OpenElection[]> }>();
const cachesFor = (scope: string) => {
  let c = caches.get(scope);
  if (!c) caches.set(scope, (c = { state: new TtlCache(TTL_MS), info: new TtlCache(5 * TTL_MS), charter: new TtlCache(5 * TTL_MS), open: new TtlCache(TTL_MS) }));
  return c;
};

const num = (v: unknown): number | null => {
  const n = typeof v === 'bigint' ? Number(v) : typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

type Json = Record<string, unknown>;
const jsonOf = (d: unknown, ...args: unknown[]): Json | null => (d && typeof (d as { toJSON?: unknown }).toJSON === 'function' ? (((d as { toJSON(...a: unknown[]): Json }).toJSON(...args) ?? null) as Json | null) : null);
const free = (o: unknown) => {
  try {
    (o as { free?: () => void } | null)?.free?.();
  } catch {
    // consumed
  }
};

/** An `electedCharter` document (JSON) as a team's application; null when it lacks what it must have. */
export function toApplication(j: Json | null): Application | null {
  const id = idFromValue(j?.$id);
  const submittedCharterId = idFromValue(j?.submittedCharterId);
  if (!j || !id || !submittedCharterId) return null;
  const members = Array.isArray(j.members) ? j.members.map(idFromValue).filter((m): m is string => !!m) : [];
  return { id, submittedCharterId, members, appliedAt: num(j.$createdAt) };
}

/** A `submittedCharter` document (JSON) as a charter, without its reasons. */
export function toCharter(j: Json | null): Omit<Charter, 'reasons' | 'missingReasons'> & { reasonIds: string[] } | null {
  const id = idFromValue(j?.$id);
  const leaderId = idFromValue(j?.$ownerId);
  if (!j || !id || !leaderId) return null;
  const split = j.rewardSplit as Json | undefined;
  const [leader, equal, actions] = [num(split?.leader), num(split?.equal), num(split?.actions)];
  return {
    id,
    leaderId,
    description: typeof j.description === 'string' ? j.description : '',
    moderatorsShare: num(j.moderatorsShare) ?? 100,
    rewardSplit: leader !== null && equal !== null && actions !== null ? { leader, equal, actions } : null,
    reasonIds: Array.isArray(j.reasons) ? j.reasons.map(idFromValue).filter((x): x is string => !!x) : [],
  };
}

/**
 * The election's vote poll, for signing. Its one index value must be an Identifier: the SDK's `VotePoll` constructor makes any JS value
 * Text (and bytes a byte array), and a poll with a Text value is another poll, one that does not exist (40401). The SDK's own builder of
 * a multiple choice poll keys it by an Identifier, so that poll is taken and pointed at the charters index. The check below is what
 * tells the types apart in the SDK's output: an Identifier is bytes in `toObject()` and base58 in `toJSON()` (Text is a string in both,
 * bytes are base64 in JSON).
 */
export function electionVotePoll(w: { getMultipleChoiceProposalVotePoll(id: string): InstanceType<EvoModule['VotePoll']> }, target: string): InstanceType<EvoModule['VotePoll']> {
  const poll = w.getMultipleChoiceProposalVotePoll(target);
  try {
    poll.contractId = ELECTION_POLL.dataContractId;
    poll.documentTypeName = ELECTION_POLL.documentTypeName;
    poll.indexName = ELECTION_POLL.indexName;
    const obj = poll.toObject() as { indexValues?: unknown[] };
    const json = poll.toJSON() as { contractId?: unknown; documentTypeName?: unknown; indexName?: unknown; indexValues?: unknown[] };
    const ok =
      obj.indexValues?.length === 1 &&
      obj.indexValues[0] instanceof Uint8Array &&
      json.indexValues?.length === 1 &&
      json.indexValues[0] === target &&
      json.contractId === ELECTION_POLL.dataContractId &&
      json.documentTypeName === ELECTION_POLL.documentTypeName &&
      json.indexName === ELECTION_POLL.indexName;
    if (!ok) throw new Error('This version of the Platform SDK builds moderator election votes differently, so govhub cannot sign them.');
    return poll;
  } catch (e) {
    free(poll);
    throw e;
  }
}

export function liveElections(r: Registry): ElectionSource {
  const c = cachesFor(`elections:${r.platformNetwork}:${JSON.stringify(r.platform)}`);
  let chartersContract: Promise<unknown> | null = null;
  const charters = () => {
    chartersContract ??= getSdk(r).then((sdk) => sdk.contracts.fetch(CHARTERS_CONTRACT_ID));
    chartersContract.catch(() => (chartersContract = null));
    return chartersContract;
  };

  async function readOpen(fresh = false): Promise<OpenElection[]> {
    const out: OpenElection[] = [];
    for (const { poll: p, endsAt } of await openVotePolls(r, fresh)) {
      if (p.contractId !== CHARTERS_CONTRACT_ID || p.documentTypeName !== ELECTION_POLL.documentTypeName || p.indexName !== ELECTION_POLL.indexName) continue;
      const target = idFromValue(p.indexValues?.[0]);
      if (target && p.indexValues?.length === 1) out.push({ target, endsAt });
    }
    return out.sort((a, b) => a.endsAt - b.endsAt || a.target.localeCompare(b.target));
  }

  async function readState(target: string): Promise<ElectionState> {
    const sdk = await getSdk(r);
    const [res, contract, mod] = await Promise.all([
      sdk.voting.contestedResourceVoteStateWithProof({ ...ELECTION_POLL, indexValues: [target], resultType: 'documentsAndVoteTally', includeLockedAndAbstaining: true, limit: 100 }),
      charters().catch(() => undefined),
      import('@dashevo/evo-sdk'),
    ]);
    const st = res.data;
    const version = sdk.version();
    const contenders: Team[] = [];
    for (const raw of Array.from(st.contenders ?? [])) {
      const x = raw as { identityId?: { toString(): string }; voteTally?: number; serializedDocument?: Uint8Array };
      const identityId = x.identityId?.toString();
      if (!identityId) continue;
      let application: Application | null = null;
      // the team's application, decoded by the SDK against the charters contract (a decided contest no longer carries it)
      if (contract && x.serializedDocument) {
        let doc: unknown;
        try {
          doc = mod.Document.fromBytes(x.serializedDocument, contract as never, ELECTION_POLL.documentTypeName, version);
          application = toApplication(jsonOf(doc));
        } catch {
          // undecodable: the team is shown by its leader only
        } finally {
          free(doc);
        }
      }
      contenders.push({ identityId, votes: num(x.voteTally) ?? 0, ...(application ? { application } : {}) });
    }
    contenders.sort((a, b) => b.votes - a.votes || a.identityId.localeCompare(b.identityId));
    const abstain = num(st.abstainVoteTally) ?? 0;
    const lock = num(st.lockVoteTally) ?? 0;
    const w = st.winner;
    const outcome = w ? toOutcome(w.kind, w.identityId?.toString(), num(w.block?.timeMs)) : null;
    return { label: target, contenders, abstain, lock, total: contenders.reduce((s, t) => s + t.votes, 0) + abstain + lock, outcome, height: num(res.metadata?.height) };
  }

  async function readCharter(id: string): Promise<Charter | null> {
    const sdk = await getSdk(r);
    const doc = await sdk.moderationCharters.submittedCharter(id);
    if (!doc) return null;
    const base = toCharter(jsonOf(doc, sdk.version()));
    free(doc);
    if (!base) return null;
    const { reasonIds, ...rest } = base;
    const reasons: Charter['reasons'] = [];
    if (reasonIds.length) {
      const res = await sdk.documents.queryWithProof({
        dataContractId: CHARTERS_CONTRACT_ID,
        documentTypeName: 'reason',
        where: [['$id', 'in', reasonIds]],
        orderBy: [['$id', 'asc']],
        limit: Math.min(100, reasonIds.length),
      } as never);
      const byId = new Map<string, { code: string; label: string }>();
      for (const d of res.data.values()) {
        const j = jsonOf(d, sdk.version());
        const rid = idFromValue(j?.$id);
        if (rid && j) byId.set(rid, { code: typeof j.code === 'string' ? j.code : '', label: typeof j.label === 'string' ? j.label : '' });
        free(d);
      }
      for (const rid of reasonIds) {
        const x = byId.get(rid);
        if (x) reasons.push({ id: rid, ...x });
      }
    }
    return { ...rest, reasons, missingReasons: reasonIds.length - reasons.length };
  }

  const state = (target: string) => c.state.get(target, () => readState(target));

  return {
    network: r.platformNetwork,
    live: true,
    open(fresh = false) {
      if (fresh) c.open.delete('open');
      return c.open.get('open', () => readOpen(fresh));
    },
    async targets() {
      const sdk = await getSdk(r);
      const out: string[] = [];
      let after: string | undefined;
      for (let page = 0; page < TARGETS_MAX_PAGES; page++) {
        const res = await sdk.group.contestedResourcesWithProof({ ...ELECTION_POLL, limit: TARGETS_PAGE, ...(after ? { startAtValue: after, startAtValueIncluded: false } : {}) } as never);
        const raw = res.data as unknown[];
        const ids = raw.map(idFromValue).filter((x): x is string => !!x);
        out.push(...ids);
        if (raw.length < TARGETS_PAGE || !ids.length) break;
        after = ids.at(-1);
      }
      return out;
    },
    state,
    peek: (target) => c.state.peek(target),
    forget: (target) => c.state.delete(target),
    info: (target) =>
      c.info.get(target, async () => {
        const sdk = await getSdk(r);
        const contract = await sdk.contracts.fetch(target);
        if (!contract) return { exists: false };
        // read the version after the fetch: before the first proved read the SDK reports an older one
        const info = toTargetInfo(jsonOf(contract, sdk.version()));
        free(contract);
        return info;
      }),
    charter: (id) => c.charter.get(id, () => readCharter(id)),
    async seated(target) {
      const sdk = await getSdk(r);
      const team = await sdk.moderationCharters.team(target);
      if (!team) return null;
      try {
        const ids = [team.leaderId, team.submittedCharterId, ...team.members];
        const out = { leaderId: ids[0]!.toString(), submittedCharterId: ids[1]!.toString(), members: ids.slice(2).map(String) };
        ids.forEach(free);
        return out;
      } finally {
        free(team);
      }
    },
    async votesOf(target, proTxHashes) {
      const sdk = await getSdk(r);
      return contestVotes(sdk, { ...ELECTION_POLL, indexValues: [target] }, await state(target), proTxHashes, (p) => p.contractId === CHARTERS_CONTRACT_ID && p.documentTypeName === ELECTION_POLL.documentTypeName && idFromValue(p.indexValues?.[0]) === target);
    },
    async signer(target) {
      const w = await ((await getSdk(r)) as Sdk).getWasmSdkConnected();
      // checked once here, so a changed SDK fails before any key is copied
      free(electionVotePoll(w, target));
      return (mod, v) => {
        // the vote borrows its poll and choice: they are freed here once it is signed
        const poll = electionVotePoll(w, target);
        const choice = resourceChoice(mod, v.choice);
        try {
          return signMasternodeVote(mod, v, new mod.Vote(poll, choice));
        } finally {
          free(poll);
          free(choice);
        }
      };
    },
  };
}

/** Fixtures: times are relative to the snapshot's frozen clock. */
export function fixtureElections(): ElectionSource {
  const at = async () => (await loadFixtures()).now * 1000;
  const find = (t: string) => FIXTURE_ELECTIONS.find((e) => e.target === t);
  return {
    network: 'mainnet',
    live: false,
    async open() {
      const now = await at();
      return FIXTURE_ELECTIONS.filter((e) => e.endsInMs !== null)
        .map((e) => ({ target: e.target, endsAt: now + e.endsInMs! }))
        .sort((a, b) => a.endsAt - b.endsAt);
    },
    targets: async () => FIXTURE_ELECTIONS.map((e) => e.target).sort(),
    async state(target) {
      const now = await at();
      const e = find(target);
      if (!e) return { label: target, contenders: [], abstain: 0, lock: 0, total: 0, outcome: null, height: null };
      const contenders = e.teams.map(({ appliedInMs, ...t }) => (t.application ? { ...t, application: { ...t.application, appliedAt: appliedInMs === undefined ? null : now + appliedInMs } } : t));
      const outcome = e.winner ? toOutcome('WonByIdentity', e.winner, e.wonAgoMs === undefined ? null : now - e.wonAgoMs) : null;
      return { label: target, contenders, abstain: e.abstain, lock: 0, total: contenders.reduce((s, t) => s + t.votes, 0) + e.abstain, outcome, height: 459_350 };
    },
    peek: () => undefined,
    forget: () => {},
    async info(target) {
      const known = find(target) || target === FIXTURE_TARGETS.quiet;
      if (!known) return { exists: false };
      return { exists: true, ownerId: FIXTURE_CONTRACT_OWNER, createdAt: (await at()) - FIXTURE_CREATED_AGO_MS, moderation: { kind: 'elected', rules: FIXTURE_RULES } };
    },
    charter: async (id) => FIXTURE_CHARTERS.find((x) => x.id === id) ?? null,
    seated: async (target) => (target === FIXTURE_SEATED.target ? { leaderId: FIXTURE_SEATED.leaderId, submittedCharterId: FIXTURE_SEATED.submittedCharterId, members: FIXTURE_SEATED.members } : null),
    votesOf: async (_t, proTxHashes) => new Map(proTxHashes.map((p) => [p, null])),
    signer: async () => () => new Uint8Array(),
  };
}
