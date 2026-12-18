// Fixture moderator elections (fixture mode, tests, screenshots): made-up contracts, teams and tallies. Times are relative to the
// snapshot's frozen clock.
import type { Charter, ElectedRules, Team } from './model.ts';

const H = 3_600_000;
const D = 24 * H;

export const FIXTURE_TARGETS = {
  /** two teams; new teams can no longer apply; masternodes vote */
  contested: 'BxLsaqdy4iUpfveRAQPt639FbRXbcxHeMgz5SyuE2fL9',
  /** one team applied; others may still apply */
  applying: '82j59Tfg95h2vbKPscRnD39i1hJEWBsG1e9byu9fWWdY',
  /** decided: a team holds the seat */
  seated: 'DwU8amxigcSdtVaHPQkL4vMnh8YJxfmYMfC6fFYDmxzj',
  /** declares elected moderation; nobody has applied */
  quiet: '96RpcGeux3mx7gFCmfRgwJ9ReHGVtQyjSrkmMWZF8f9d',
} as const;

const OWNER = '5Y9AgcmnCocAqKqkcQYawddDNxjS6CRm9DWvcwzn7P4t';
const [L1, L2, L3, L4] = ['9SSDEdRLYfTpGT6t293zeqzALtRKfgMzPsdRD6i8vpv8', '4ownFXgSapZb2T3odkbu1ZHVEtJnYopYwq4n7FC7Wy4f', 'E1aHVWTBmrdtcqm2Erg2tM9ogWkWaf3LR6DA4dymPYMx', 'E8AG9RbmDxPTPySRTZDCX7K1GupqEmCQ77TMEPrSyEv1'] as const;
const [M1, M2, M3] = ['SRrNaSLE45doJLPzC4zgZtuH8Ki6cy8xKuhCMmZASjq', 'EvX2a48UZM2P1Bp4hwJ56ZGXxv3FrFnuBxqznrWcaP6', '411zyftziFvXYJQxX47Dc5siPCuoW6D7uDoueznND7qH'] as const;
const [S1, S2, S3, S4] = ['EMGzMrMc99qJkQ6LJViy6rzxqNvBjkYLrkMn4JsBboKA', '5areCHkFmg19oNEqyaiR6Mhy9hgFhHXQQKMt2EDjwMnq', 'AnAZiPw2RpagnFspc5T7uNZLndPwLtCR65MB5MaVwzoF', 'A5bEjmAm443vUHwFPED3DTmcdSFXQffsfKZoKbGuB5DF'] as const;

const RULES: ElectedRules = { joinWindowS: 7 * 86_400, voteWindowS: 7 * 86_400, electionDelayS: 7 * 86_400, moderatedTypes: ['post', 'reply', 'report'] };

export interface FixtureElection {
  target: string;
  /** ms from the frozen clock until the contest ends; null when there is no open contest */
  endsInMs: number | null;
  teams: Array<Team & { appliedInMs?: number }>;
  abstain: number;
  /** ms ago the winner was recorded, for a decided election */
  wonAgoMs?: number;
  winner?: string;
}

export const FIXTURE_ELECTIONS: FixtureElection[] = [
  {
    target: FIXTURE_TARGETS.contested,
    endsInMs: 3 * D + 5 * H,
    teams: [
      { identityId: L1, votes: 412, application: { id: 'app-1', submittedCharterId: S1, members: [M1, M2], appliedAt: null }, appliedInMs: -11 * D },
      { identityId: L2, votes: 287, application: { id: 'app-2', submittedCharterId: S2, members: [M3], appliedAt: null }, appliedInMs: -9 * D },
    ],
    abstain: 36,
  },
  {
    target: FIXTURE_TARGETS.applying,
    endsInMs: 4 * D,
    teams: [{ identityId: L3, votes: 0, application: { id: 'app-3', submittedCharterId: S3, members: [], appliedAt: null }, appliedInMs: -3 * D }],
    abstain: 0,
  },
  {
    target: FIXTURE_TARGETS.seated,
    endsInMs: null,
    teams: [
      { identityId: L4, votes: 530 },
      { identityId: L1, votes: 210 },
    ],
    abstain: 12,
    wonAgoMs: 20 * D,
    winner: L4,
  },
];

export const FIXTURE_CONTRACT_OWNER = OWNER;
export const FIXTURE_RULES = RULES;
/** when each fixture contract was registered, ms before the frozen clock */
export const FIXTURE_CREATED_AGO_MS = 30 * D;

export const FIXTURE_SEATED = { target: FIXTURE_TARGETS.seated, leaderId: L4, submittedCharterId: S4, members: [M2, M3] };

export const FIXTURE_CHARTERS: Charter[] = [
  {
    id: S1,
    leaderId: L1,
    description: 'Volunteers who have moderated Dash community channels since 2019. We remove spam and illegal content within a day and publish a monthly log of every action.',
    moderatorsShare: 60,
    rewardSplit: { leader: 20, equal: 50, actions: 30 },
    reasons: [
      { id: 'r1', code: 'spam', label: 'Spam and scams' },
      { id: 'r2', code: 'illegal', label: 'Illegal content' },
    ],
    missingReasons: 0,
  },
  {
    id: S2,
    leaderId: L2,
    description: 'A small team that only acts on reports, never on its own. Every removal names its reason.',
    moderatorsShare: 40,
    rewardSplit: { leader: 10, equal: 70, actions: 20 },
    reasons: [{ id: 'r3', code: 'spam', label: 'Spam' }],
    missingReasons: 0,
  },
  { id: S3, leaderId: L3, description: 'Interim team until a larger one forms.', moderatorsShare: 100, rewardSplit: null, reasons: [], missingReasons: 0 },
  { id: S4, leaderId: L4, description: 'Moderation by the people who use it most.', moderatorsShare: 75, rewardSplit: { leader: 25, equal: 50, actions: 25 }, reasons: [{ id: 'r4', code: 'abuse', label: 'Harassment' }], missingReasons: 0 },
];
