// Moderator election rules: the phase and its deadlines, a contract's declared moderation, and the held-vote key.
import { describe, expect, it } from 'vitest';
import { applicationsOpenAt, canVote, electionTiming, electionVoteKey, idFromValue, isContractId, parseElectionVoteKey, toTargetInfo, type ElectedRules } from './model.ts';

const T = '9kKRoap1sWQDS1w54PHB4QX6HJB1R9QpW2J23Xa7BFCT';
const H = 3_600_000;
const rules: ElectedRules = { joinWindowS: 1800, voteWindowS: 7 * 3600, electionDelayS: null, moderatedTypes: ['note'] };
const team = (identityId: string) => ({ identityId, votes: 0 });

describe('electionTiming', () => {
  const now = 1_000 * H;
  it('a sole team is seated at the end, with no vote', () => {
    const t = electionTiming({ contenders: [team('a')], outcome: null }, now + H, rules, now);
    expect(t).toEqual({ phase: 'applying', endsAt: now + H, joinClosesAt: now + H, teams: 1 });
    expect(canVote(t.phase)).toBe(false);
  });
  it('two teams: other teams may apply until one vote window before the end, and masternodes vote throughout', () => {
    const endsAt = now + 7 * H + 10 * 60_000;
    const t = electionTiming({ contenders: [team('a'), team('b')], outcome: null }, endsAt, rules, now);
    expect(t).toEqual({ phase: 'contested', endsAt, joinClosesAt: now + 10 * 60_000, teams: 2 });
    expect(canVote(t.phase)).toBe(true);
    expect(electionTiming({ contenders: [team('a'), team('b')], outcome: null }, endsAt, rules, now + 20 * 60_000).phase).toBe('voting');
    // without the contract's rules the application window is not known: only "voting" is claimed
    expect(electionTiming({ contenders: [team('a'), team('b')], outcome: null }, endsAt, null, now)).toEqual({ phase: 'voting', endsAt, joinClosesAt: null, teams: 2 });
  });
  it('past the end it is closing, without an end it is pending, and a winner decides it', () => {
    expect(electionTiming({ contenders: [team('a'), team('b')], outcome: null }, now - 1, rules, now).phase).toBe('closing');
    expect(electionTiming({ contenders: [team('a'), team('b')], outcome: null }, null, rules, now).phase).toBe('pending');
    expect(electionTiming({ contenders: [team('a'), team('b')], outcome: { kind: 'won', identityId: 'a', at: now } }, null, rules, now).phase).toBe('decided');
    // a result without a winner is not a seated team
    expect(electionTiming({ contenders: [team('a'), team('b')], outcome: { kind: 'none', at: now } }, null, rules, now).phase).toBe('ended');
    expect(electionTiming({ contenders: [], outcome: null }, null, rules, now).phase).toBe('none');
    expect(electionTiming(null, null, null, now).phase).toBe('none');
  });
});

describe('toTargetInfo', () => {
  it('reads an elected declaration as registered (testnet 63JuBh…, 2026-12-18)', () => {
    const info = toTargetInfo({
      ownerId: 'EphL37fJip7oKovywHW1rMZnSdLRz4KG6Sjf6NgQgDNg',
      createdAt: 1795156536887,
      config: { moderation: { banlist: true, moderators: { $type: 'elected', joinWindow: 3600, voteWindow: 3600, electionDelay: 3600, moderatedDocumentTypes: { reply: ['ban'], post: ['ban'] }, interim: { $type: 'notYetUsable' } } } },
    });
    expect(info).toEqual({ exists: true, ownerId: 'EphL37fJip7oKovywHW1rMZnSdLRz4KG6Sjf6NgQgDNg', createdAt: 1795156536887, moderation: { kind: 'elected', rules: { joinWindowS: 3600, voteWindowS: 3600, electionDelayS: 3600, moderatedTypes: ['post', 'reply'] } } });
    expect(applicationsOpenAt(info)).toBe(1795156536887 + 3600_000);
  });
  it('defaults missing windows to a week, and tells other moderation and none apart', () => {
    const elected = toTargetInfo({ config: { moderation: { moderators: { $type: 'elected' } } } });
    expect(elected.exists && elected.moderation).toEqual({ kind: 'elected', rules: { joinWindowS: 604800, voteWindowS: 604800, electionDelayS: null, moderatedTypes: [] } });
    expect(applicationsOpenAt(elected)).toBeNull();
    expect(toTargetInfo({ config: { moderation: { moderators: { $type: 'contractOwner' } } } })).toMatchObject({ moderation: { kind: 'other' } });
    expect(toTargetInfo({ config: {} })).toMatchObject({ moderation: { kind: 'none' } });
    // a system contract's owner is 32 zero bytes: nobody
    expect(toTargetInfo({ ownerId: '11111111111111111111111111111111', config: {} })).toMatchObject({ ownerId: null });
  });
  it('a delay on a contract with no recorded creation time never passes', () => {
    expect(applicationsOpenAt(toTargetInfo({ config: { moderation: { moderators: { $type: 'elected', electionDelay: 60 } } } }))).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('ids and keys', () => {
  it('round-trips the held-vote key and refuses anything else', () => {
    expect(parseElectionVoteKey(electionVoteKey(T))).toBe(T);
    expect(parseElectionVoteKey('a1pha')).toBeNull();
    expect(parseElectionVoteKey(`mc:${T}`)).toBeNull();
    expect(parseElectionVoteKey('mod:notanid')).toBeNull();
  });
  it('reads an identifier from each form the SDK gives', () => {
    const bytes = [124, 218, 92, 37, 48, 81, 156, 241, 75, 222, 214, 77, 189, 225, 165, 58, 25, 50, 102, 192, 51, 106, 177, 72, 2, 61, 222, 51, 186, 3, 168, 130];
    const b58 = idFromValue(bytes);
    expect(b58 && isContractId(b58)).toBe(true);
    expect(idFromValue(Uint8Array.from(bytes))).toBe(b58);
    expect(idFromValue(T)).toBe(T);
    expect(idFromValue({ toString: () => T })).toBe(T);
    expect(idFromValue('dash')).toBeNull();
    expect(idFromValue([1, 2, 3])).toBeNull();
  });
});
