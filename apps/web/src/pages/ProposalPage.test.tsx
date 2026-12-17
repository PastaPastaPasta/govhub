// @vitest-environment happy-dom
// The proposal page for a lame duck (still on the network, nothing left that can pay it) against a proposal that has payments left.
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { Cycle, Proposal, Sourced, Tally } from '../data/types.ts';
import { formatDate } from '../lib/format.ts';
import { GOV_PARAMS } from '../lib/governance.ts';
import type { ChainReport } from '../verify/chain.ts';
import { render } from '../test/render.tsx';

const DAY = 86400;
const NOW = Date.UTC(2026, 9, 25) / 1000;
const prov = { kind: 'proof', source: 'test' } as const;

const hold = vi.hoisted(() => ({
  tally: null as unknown,
  report: null as unknown,
  funded: null as unknown,
  cycle: null as unknown,
  bridgeTallies: new Map() as unknown,
  keyring: 'open',
  contentOk: false,
  collateral: { verdict: null } as unknown,
  own: { verdict: null, loading: false, error: null } as unknown,
  post: { state: null, current: false } as unknown,
  moderationReady: true,
}));
vi.mock('../app/context.tsx', () => ({
  useApp: () => ({
    source: { now: () => NOW, bridgeDescriptor: () => null },
    gov: { cycle: { data: hold.cycle }, bridgeTallies: hold.bridgeTallies },
    params: GOV_PARAMS.mainnet,
    checks: { state: () => ({ status: 'passed' }) },
  }),
}));
vi.mock('../app/forum.tsx', () => ({ useForum: () => ({ session: null, moderation: { ready: hold.moderationReady } }) }));
vi.mock('../voting/KeyringContext.tsx', () => ({ useKeyring: () => ({ status: hold.keyring }) }));
vi.mock('../ui/Discussion.tsx', () => ({ Discussion: () => null }));
vi.mock('../ui/ReadError.tsx', () => ({ ReadError: () => null }));
vi.mock('../ui/WriteError.tsx', () => ({ WriteError: () => null }));
vi.mock('../ui/SignIn.tsx', () => ({ openSignIn: () => {} }));
vi.mock('../ui/trust/TrustBadge.tsx', () => ({ TrustBadge: () => null }));
vi.mock('../ui/trust/VerificationDrawer.tsx', () => ({ VerificationDrawer: () => null }));
vi.mock('../ui/VotePanel.tsx', () => ({ OfflineSign: () => null, ProposalVotePanel: () => <div data-testid="vote-panel" /> }));
vi.mock('../ui/Ownership.tsx', () => ({
  ClaimPanel: () => null,
  OwnerPost: () => null,
  OwnerValue: () => null,
  RejectedClaims: () => null,
  useOwnership: () => hold.own,
  useOwnerPost: () => hold.post,
}));
vi.mock('../ui/trust/useProposalTrust.ts', () => ({
  useProposalTrust: () => ({
    aggregate: { level: 'verified', reason: null },
    collateral: hold.collateral,
    chain: { report: hold.report, error: null, unavailable: false },
    funded: hold.funded,
  }),
}));
vi.mock('../verify/checks.ts', async (orig) => {
  const real = await orig<typeof import('../verify/checks.ts')>();
  // the About tests set URLs without re-encoding the data: they take the content check as passed unless they say otherwise
  return { ...real, contentFailure: (p: Proposal) => (hold.contentOk ? null : real.contentFailure(p)) };
});
vi.mock('../ui/hooks.ts', async (orig) => ({
  ...(await orig<typeof import('../ui/hooks.ts')>()),
  useAsync: () => ({ data: new Map([[(hold.tally as Sourced<Tally>).value.govHash, hold.tally]]), loading: false }),
}));

const { ProposalView } = await import('./ProposalPage.tsx');

const cycle = (estTime: number): Sourced<Cycle> => ({ value: { superblockHeight: 1, budget: 6000e8, allocated: 250e8, votingDeadlineHeight: 0, estTime, validWeighted: 3320, paid: 0 }, prov });
const proposal = (over: Partial<Proposal>): Sourced<Proposal> => ({
  value: { govHash: 'aa', parentHash: '0'.repeat(64), revision: 1, time: NOW - 30 * DAY, dataHex: '', name: 'pshenmic-dev-dash-desktop-november-2026', url: '', paymentAddress: 'X', paymentAmount: 100e8, startEpoch: 0, endEpoch: 2e9, collateralTxid: 'aa', collateralHeight: 0, ...over },
  prov,
});
const report = (over: { paid: number; remainingEstimate: number }): ChainReport =>
  ({
    schedule: { tip: 1, nextEstTime: NOW + 23 * DAY, deadlineEstTime: NOW + 20 * DAY, inMaturityWindow: false, votingDeadline: 1, next: 1 },
    payments: { checked: [1], paid: Array.from({ length: over.paid }, (_, i) => ({ height: i + 1, output: 0, time: 0 })), ambiguous: [], unread: [], remainingEstimate: over.remainingEstimate, othersComplete: true, anchor: { tip: 1, weak: null } },
    threshold: { value: 332, validWeighted: 3320, height: 1, status: 'verified', legacy: { valid: 0, proven: 0 } },
  }) as unknown as ChainReport;

async function view(p: Sourced<Proposal>, opts: { estTime: number; report: ChainReport | null; inNextBudget?: boolean; bridgeInNextBudget?: boolean }) {
  hold.bridgeTallies = opts.bridgeInNextBudget === undefined ? new Map() : new Map([['aa', { value: { govHash: 'aa', asOfHeight: 120, yesWeighted: 900, noWeighted: 348, abstainWeighted: 0, yesCount: 310, noCount: 20, abstainCount: 0, voteSetHash: 'bb', rank: 1, inNextBudget: opts.bridgeInNextBudget, margin: 0 }, prov }]]);
  hold.tally = { value: { govHash: 'aa', asOfHeight: 100, yesWeighted: 852, noWeighted: 348, abstainWeighted: 0, yesCount: 300, noCount: 20, abstainCount: 0, voteSetHash: '', rank: 1, inNextBudget: opts.inNextBudget ?? false, margin: 0 }, prov };
  hold.report = opts.report;
  hold.funded = opts.bridgeInNextBudget === undefined ? (opts.inNextBudget ?? null) : null;
  hold.cycle = cycle(opts.estTime);
  return render(
    <MemoryRouter>
      <ProposalView sp={p} />
    </MemoryRouter>,
  );
}

// 852 yes, 348 no: passing by 172 over the 332 needed, as on mainnet
const pshenmic = proposal({ startEpoch: Date.UTC(2026, 8, 29) / 1000, endEpoch: Date.UTC(2026, 9, 27, 12) / 1000 });

describe('ProposalView for a lame duck', () => {
  it('says it is paid in full and drops the passing, budget and deadline lines (172 net yes, next budget full)', async () => {
    const { el } = await view(pshenmic, { estTime: NOW + 23 * DAY, report: report({ paid: 1, remainingEstimate: 0 }) });
    const status = el.querySelector('[data-testid="lameduck-status"]')!;
    expect(status.textContent).toContain('Paid in full');
    expect(status.textContent).toContain('1 of 1 payment made. No more payments are possible; it leaves the network on Oct 27, 2026.');
    const text = el.textContent ?? '';
    expect(text).not.toMatch(/Passing by|next budget is full|In the next budget|Voting closes|Voting for this payout/);
    expect(el.querySelector('[data-testid="summary"]')!.textContent).toContain('1, 0 more possible');
    // votes stay, de-emphasised
    const votes = el.querySelector('[data-testid="p-votes"]')!;
    expect(votes.className).toContain('p-votes-dim');
    expect(votes.textContent).toContain('852');
    expect(votes.textContent).toContain('These votes no longer affect payment.');
    // nobody is invited to vote on it
    expect(el.querySelector('[data-testid="vote-panel"]')).toBeNull();
  });

  it('before the chain check has run, it still says no payment is possible (from the estimated schedule) and claims no count', async () => {
    const { el } = await view(pshenmic, { estTime: NOW + 23 * DAY, report: null });
    const status = el.querySelector('[data-testid="lameduck-status"]')!;
    expect(status.textContent).toContain('No more payments possible');
    expect(status.textContent).not.toContain('Paid in full');
    expect(status.textContent).toContain('estimate');
  });
});

describe('ProposalView for a proposal with payments left', () => {
  // 90 days, started 40 days ago, one payment behind it and another to come
  const partly = proposal({ startEpoch: NOW - 40 * DAY, endEpoch: NOW + 50 * DAY });

  it('keeps its normal funding status, deadline and vote panel', async () => {
    const { el } = await view(partly, { estTime: NOW + 5 * DAY, report: report({ paid: 1, remainingEstimate: 2 }) });
    expect(el.querySelector('[data-testid="lameduck-status"]')).toBeNull();
    const text = el.textContent ?? '';
    expect(text).toContain('Passing, but the next budget is full');
    expect(text).toContain('Voting closes in');
    expect(el.querySelector('[data-testid="p-votes"]')!.className).not.toContain('p-votes-dim');
    expect(el.querySelector('[data-testid="vote-panel"]')).not.toBeNull();
  });

  it('is not a lame duck when the verified chain still counts a payment possible (the page never contradicts its own summary)', async () => {
    const { el } = await view(pshenmic, { estTime: NOW + 23 * DAY, report: report({ paid: 1, remainingEstimate: 1 }) });
    expect(el.querySelector('[data-testid="lameduck-status"]')).toBeNull();
    expect(el.querySelector('[data-testid="summary"]')!.textContent).toContain('1, 1 more possible');
  });

  it("a newer bridge tally's inNextBudget never decides whether voting is offered (Platform's flag does)", async () => {
    const off = await view(pshenmic, { estTime: NOW + 23 * DAY, report: report({ paid: 1, remainingEstimate: 0 }), inNextBudget: false, bridgeInNextBudget: true });
    expect(off.el.querySelector('[data-testid="p-votes"]')!.textContent).toContain('900');
    expect(off.el.querySelector('[data-testid="lameduck-status"]')).not.toBeNull();
    expect(off.el.querySelector('[data-testid="vote-panel"]')).toBeNull();
    const on = await view(pshenmic, { estTime: NOW + 23 * DAY, report: report({ paid: 1, remainingEstimate: 0 }), inNextBudget: true, bridgeInNextBudget: false });
    expect(on.el.querySelector('[data-testid="p-votes"]')!.textContent).toContain('900');
    expect(on.el.querySelector('[data-testid="lameduck-status"]')).toBeNull();
    expect(on.el.querySelector('[data-testid="vote-panel"]')).not.toBeNull();
  });

  it('is not a lame duck when the next superblock is flagged to pay it', async () => {
    const { el } = await view(pshenmic, { estTime: NOW + 23 * DAY, report: report({ paid: 1, remainingEstimate: 0 }), inNextBudget: true });
    expect(el.querySelector('[data-testid="lameduck-status"]')).toBeNull();
    expect(el.textContent).toContain('In the next budget');
  });
});

describe('ProposalView for a proposal that starts paying at a later superblock', () => {
  // Dash-Pay-name-registration-rules: Jan 3 to Feb 1, 2027; the next superblock is Nov 20, 2026, the one that can pay it ~Jan 19
  const NEXT = Date.UTC(2026, 10, 20, 12) / 1000;
  const later = proposal({ startEpoch: 1798946946, endEpoch: 1801522426, paymentAmount: 1e8, name: 'Dash-Pay-name-registration-rules' });

  it('explains when the first payment is, judges by votes, and has no "budget is full" or voting-deadline line', async () => {
    const { el } = await view(later, { estTime: NEXT, report: null });
    const status = el.querySelector('[data-testid="startslater-status"]')!;
    expect(status.textContent).toContain('Starts paying ~Jan 2027');
    // the first superblock is NEXT plus two cycles (~Jan 19 23:00 UTC); the day shown follows the reader's timezone
    const first = Math.round(NEXT + 2 * GOV_PARAMS.mainnet.superblockCycle * GOV_PARAMS.mainnet.blockSeconds);
    expect(status.textContent).toContain(`Its first payment is the superblock around ${formatDate(first)}. Votes count then; it isn't eligible for the ${formatDate(NEXT)} budget.`);
    const text = el.textContent ?? '';
    expect(text).toContain('Passing by 172'); // 852 yes, 348 no against 332: by votes alone
    expect(el.querySelector('[data-testid="funding-meter"]')!.className).toContain('meter-pass');
    expect(text).not.toMatch(/next budget is full|In the next budget|Voting closes|Voting for this payout/);
    expect(el.querySelector('[data-testid="lameduck-status"]')).toBeNull();
    // votes still count, so masternode owners can still vote
    expect(el.querySelector('[data-testid="vote-panel"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="p-votes"]')!.className).not.toContain('p-votes-dim');
  });

  it('a proof that the next superblock pays it takes the usual "In the next budget"', async () => {
    const { el } = await view(later, { estTime: NEXT, report: null, inNextBudget: true });
    expect(el.querySelector('[data-testid="startslater-status"]')).toBeNull();
    expect(el.textContent).toContain('In the next budget');
  });
});

describe('About this proposal without a description posted here', () => {
  const OWNED = { verdict: { owner: { identityId: 'Owner1' } }, loading: false, error: null };
  const CHECKED = { verdict: { ok: true, steps: [], inputKeys: [] } };
  const about = async (url: string, o: { contentOk?: boolean; collateral?: unknown; own?: unknown; post?: unknown; moderationReady?: boolean } = {}) => {
    hold.contentOk = o.contentOk ?? true;
    hold.collateral = o.collateral ?? CHECKED;
    hold.own = o.own ?? { verdict: null, loading: false, error: null };
    hold.post = o.post ?? { state: null, current: false };
    hold.moderationReady = o.moderationReady ?? true;
    try {
      const { el } = await view(proposal({ url, startEpoch: NOW - 40 * DAY, endEpoch: NOW + 50 * DAY }), { estTime: NOW + 5 * DAY, report: null });
      const status = el.querySelector('.p-about [role="status"]')?.textContent?.trim() ?? null;
      return { text: el.querySelector('[data-testid="about-none"]')?.textContent ?? null, status, el };
    } finally {
      hold.contentOk = false;
      hold.collateral = { verdict: null };
      hold.own = { verdict: null, loading: false, error: null };
      hold.post = { state: null, current: false };
      hold.moderationReady = true;
    }
  };
  const SELF = 'https://gov.dashhq.org/p/3se3Awm1ZUtig5zP9gxaS599HqkPuFHw7vBMVE3JbR3L/1-DSHSTL-FieldSales_EfficiencyEngine';
  const OUTSIDE = 'https://www.dashcentral.org/p/some-proposal';

  it('a link back to this page on gov.dashhq.org: says the owner set no description, with no link anywhere', async () => {
    const { text, el } = await about(SELF);
    expect(text).toBe('The owner set no description.');
    expect(el.textContent).not.toContain('their own page');
    expect(el.querySelector('a.ext')).toBeNull();
    expect(el.textContent).not.toContain('Website');
  });

  it('no link at all: says the owner set no description', async () => {
    const { text, el } = await about('');
    expect(text).toBe('The owner set no description.');
    expect(el.querySelector('a.ext')).toBeNull();
  });

  it('a real outside page: points to it, in About and as the Website', async () => {
    const { text, el } = await about(OUTSIDE);
    expect(text).toBe('The owner describes it on their own page: www.dashcentral.org (opens another site)');
    const links = [...el.querySelectorAll('a.ext')].map((a) => a.getAttribute('href'));
    expect(links).toEqual([OUTSIDE, OUTSIDE]);
    expect(el.textContent).toContain('Website');
  });

  it('a collateral check that failed for a reason of its own rules out a method-3 owner', async () => {
    expect((await about(SELF, { collateral: { verdict: { ok: false, steps: [{ id: 'collateral', status: 'fail' }] } } })).text).toBe('The owner set no description.');
  });

  it('a claimed proposal whose owner posted nothing: says so once the read is done', async () => {
    expect((await about(SELF, { own: OWNED, post: { state: { post: null, body: null }, current: true } })).text).toBe('The owner set no description.');
  });

  it('shows loading until ownership, the current post and moderation are ready', async () => {
    const post = { state: { post: {}, body: 'Our plan' }, current: true };
    for (const pending of [
      { own: { verdict: null, loading: true, error: null } },
      { collateral: { verdict: null } },
      { own: OWNED },
      { own: OWNED, post: { ...post, current: false } },
      { own: OWNED, post, moderationReady: false },
    ]) {
      const { status, text } = await about(SELF, pending);
      expect(status).toBe('Loading description…');
      expect(text).toBeNull();
    }
    expect((await about(SELF, { own: OWNED, post, collateral: { verdict: null } })).status).toBeNull();
    const outside = await about(OUTSIDE, { own: OWNED });
    expect(outside.status).toBe('Loading description…');
    expect(outside.text).toContain('www.dashcentral.org');
  });

  it('shows neither loading nor an empty description after a failed or inconclusive read', async () => {
    for (const failed of [
      { collateral: { verdict: null, error: 'boom' } },
      { collateral: { verdict: { ok: false, inconclusive: true, steps: [] } } },
      { collateral: { verdict: { ok: false, steps: [{ id: 'crosscheck', status: 'fail' }] } } },
      { own: { verdict: null, loading: false, error: 'offline' }, collateral: { verdict: null } },
      { own: OWNED, post: { state: { post: null, body: null, error: 'timeout' }, current: true } },
      { own: OWNED, post: { state: { post: {}, body: null, error: 'could not be decoded' }, current: true } },
    ]) {
      const { status, text } = await about(SELF, failed);
      expect(status).toBeNull();
      expect(text).toBe('\u00a0');
    }
  });

  it('a link that is no web address says so', async () => {
    expect((await about('www.example.org/my-proposal')).text).toBe('The proposal’s link isn’t a web address.');
  });

  it('a link that failed the hash check is not shown, and not mistaken for no description', async () => {
    const { text, el } = await about(OUTSIDE, { contentOk: false });
    expect(text).toBe('The proposal’s link isn’t shown: its data didn’t pass the hash check.');
    expect(el.querySelector('a.ext')).toBeNull();
  });
});
