// The live election source against a fake SDK: which polls are elections, paging the contested contracts, the documents as teams and
// charters, and the check that a vote's poll carries an Identifier.
import { describe, expect, it, vi } from 'vitest';
import type { Registry } from '../config/registry.ts';
import { CHARTERS_CONTRACT_ID } from './model.ts';

const fake = vi.hoisted(() => ({ sdk: null as unknown }));
vi.mock('../data/platform.ts', () => ({ getSdk: async () => fake.sdk }));
const { electionVotePoll, liveElections, toApplication, toCharter } = await import('./source.ts');

const T = '9kKRoap1sWQDS1w54PHB4QX6HJB1R9QpW2J23Xa7BFCT';
const T2 = '63JuBhMjZKyBVJzj7ubCmGEacPsa8VtvgQomMsVrd36D';
const registry = () => ({ platformNetwork: 'testnet', platform: { trusted: true, addresses: [`t${Math.random()}`] } }) as unknown as Registry;

describe('liveElections', () => {
  it('lists only the charters contract’s elections from the end-date scan', async () => {
    const poll = (j: object) => ({ toJSON: () => j });
    const charter = (t: string) => poll({ contractId: CHARTERS_CONTRACT_ID, documentTypeName: 'electedCharter', indexName: 'byTargetContract', indexValues: [t] });
    const now = Date.now();
    fake.sdk = {
      voting: {
        votePollsByEndDateWithProof: async () => ({
          data: [
            { timestampMs: BigInt(now + 5000), votePolls: [charter(T), poll({ contractId: 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec', documentTypeName: 'domain', indexName: 'parentNameAndLabel', indexValues: ['dash', 'abc'] })] },
            { timestampMs: BigInt(now + 1000), votePolls: [charter(T2), poll({ contractId: CHARTERS_CONTRACT_ID, documentTypeName: 'electedCharter', indexName: 'byTargetContract', indexValues: ['not-an-id'] })] },
          ],
          metadata: {},
        }),
      },
    };
    expect(await liveElections(registry()).open()).toEqual([
      { target: T2, endsAt: now + 1000 },
      { target: T, endsAt: now + 5000 },
    ]);
  });

  it('pages every contested contract from the last one, as identifiers', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => Uint8Array.from({ length: 32 }, (_, j) => (j === 31 ? i : 1)));
    const page2 = [Uint8Array.from({ length: 32 }, () => 9)];
    const q = vi.fn(async (o: { startAtValue?: string }) => ({ data: o.startAtValue ? page2 : page1, metadata: {} }));
    fake.sdk = { group: { contestedResourcesWithProof: q } };
    const all = await liveElections(registry()).targets();
    expect(all).toHaveLength(101);
    expect(q).toHaveBeenLastCalledWith(expect.objectContaining({ dataContractId: CHARTERS_CONTRACT_ID, startAtValue: all[99], startAtValueIncluded: false }));
  });

  it('a contract Platform does not have is reported as such', async () => {
    fake.sdk = { contracts: { fetch: async () => undefined }, version: () => 15 };
    expect(await liveElections(registry()).info(T)).toEqual({ exists: false });
  });
});

describe('documents', () => {
  it('an application, as an electedCharter read from chain (testnet, 2026-12-18)', () => {
    expect(
      toApplication({
        $id: '3PSCQhGhUDwVXaUzBzyJ2NMyfUvXzBhp98v7jxmziC8K',
        $ownerId: 'CcgaYFrJW44g1ANN9CzG37LnS76YxWnWa1iB4Qn98uYB',
        members: ['31Q7gwikN11NcaTaeTDfLdeJVALajvKvAJxcnd8cACTM'],
        submittedCharterId: 'CvxAfrWfRpNZn1UTAgNgoM7mbzWgKYBPmcPGi3LnCJ7q',
        targetContractId: T,
        $createdAt: 1797621261610,
      }),
    ).toEqual({ id: '3PSCQhGhUDwVXaUzBzyJ2NMyfUvXzBhp98v7jxmziC8K', submittedCharterId: 'CvxAfrWfRpNZn1UTAgNgoM7mbzWgKYBPmcPGi3LnCJ7q', members: ['31Q7gwikN11NcaTaeTDfLdeJVALajvKvAJxcnd8cACTM'], appliedAt: 1797621261610 });
    expect(toApplication({ $id: '3PSCQhGhUDwVXaUzBzyJ2NMyfUvXzBhp98v7jxmziC8K' })).toBeNull();
  });
  it('a charter, with its split and the reasons it cites', () => {
    expect(
      toCharter({
        $id: 'DnC4TbUgxNATMyfVABH2BA7cQxQUesYbsXDdyRBjFMjZ',
        $ownerId: 'CcgaYFrJW44g1ANN9CzG37LnS76YxWnWa1iB4Qn98uYB',
        description: 'Testnet team',
        moderatorsShare: 60,
        reasons: ['13t3iszCtEt5niaY3A8MJ4v9sjQcKisN9sJkJCxfWYuV'],
        rewardSplit: { leader: 40, equal: 30, actions: 30 },
      }),
    ).toEqual({ id: 'DnC4TbUgxNATMyfVABH2BA7cQxQUesYbsXDdyRBjFMjZ', leaderId: 'CcgaYFrJW44g1ANN9CzG37LnS76YxWnWa1iB4Qn98uYB', description: 'Testnet team', moderatorsShare: 60, rewardSplit: { leader: 40, equal: 30, actions: 30 }, reasonIds: ['13t3iszCtEt5niaY3A8MJ4v9sjQcKisN9sJkJCxfWYuV'] });
    expect(toCharter({ $id: 'DnC4TbUgxNATMyfVABH2BA7cQxQUesYbsXDdyRBjFMjZ', $ownerId: 'CcgaYFrJW44g1ANN9CzG37LnS76YxWnWa1iB4Qn98uYB' })).toMatchObject({ moderatorsShare: 100, rewardSplit: null, reasonIds: [], description: '' });
  });
});

describe('electionVotePoll', () => {
  // the SDK's poll as it renders an Identifier value (bytes in toObject, base58 in toJSON) or a Text one (a string in both)
  const sdkPoll = (identifier: boolean) => {
    const p = {
      contractId: 'x',
      documentTypeName: 'choice',
      indexName: 'byProposal',
      free: vi.fn(),
      toObject: () => ({ indexValues: [identifier ? new Uint8Array(32) : T] }),
      toJSON: () => ({ contractId: p.contractId, documentTypeName: p.documentTypeName, indexName: p.indexName, indexValues: [T] }),
    };
    return p;
  };
  it('points the SDK’s Identifier-keyed poll at the election', () => {
    const p = sdkPoll(true);
    const got = electionVotePoll({ getMultipleChoiceProposalVotePoll: () => p as never }, T);
    expect(got).toBe(p);
    expect([p.contractId, p.documentTypeName, p.indexName]).toEqual([CHARTERS_CONTRACT_ID, 'electedCharter', 'byTargetContract']);
  });
  it('refuses (and frees) a poll whose value is not an Identifier: it would name a poll that does not exist', () => {
    const p = sdkPoll(false);
    expect(() => electionVotePoll({ getMultipleChoiceProposalVotePoll: () => p as never }, T)).toThrow(/cannot sign/);
    expect(p.free).toHaveBeenCalled();
  });
});
