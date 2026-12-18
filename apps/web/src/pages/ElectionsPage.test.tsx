// @vitest-environment happy-dom
// Moderator elections on the fixture set: the list (open ones first, then past ones), and an election page in each phase: two teams
// voting, a sole team applying, a seated team, a contract nobody has applied for, and an address that is not a contract.
import { act, StrictMode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { FIXTURE_TARGETS } from '../moderators/fixtures.ts';
import { fixtureElections } from '../moderators/source.ts';
import { button, click, flush, render } from '../test/render.tsx';

const NOW_S = Date.UTC(2026, 9, 23) / 1000;
vi.mock('../data/fixtures.ts', () => ({ loadFixtures: async () => ({ now: NOW_S }) }));
vi.mock('../contests/useContests.ts', () => ({ useClockMs: () => NOW_S * 1000 }));
const src = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../moderators/useElections.ts', () => ({ useElectionSource: () => src.current }));
const forum = vi.hoisted(() => ({ forum: { names: async () => new Map([['9SSDEdRLYfTpGT6t293zeqzALtRKfgMzPsdRD6i8vpv8', 'alice.dash'], ['5Y9AgcmnCocAqKqkcQYawddDNxjS6CRm9DWvcwzn7P4t', 'apps.dash']]) }, moderation: { index: { identityHidden: () => false } } }));
vi.mock('../app/forum.tsx', () => ({ useForum: () => forum }));
vi.mock('../contests/ContestVotes.tsx', () => ({ useContestVotes: () => ({ held: [] }) }));
const panel = vi.hoisted(() => ({ options: [] as string[] }));
vi.mock('../contests/VotePanel.tsx', () => ({
  MasternodeVotePanel: ({ target }: { target: { options: { text: string }[]; key: string } }) => {
    panel.options = target.options.map((o) => o.text);
    return <section data-testid="contest-vote-panel" data-key={target.key} />;
  },
}));
src.current = fixtureElections();

const { ElectionsPage } = await import('./ElectionsPage.tsx');
const { ElectionPage } = await import('./ElectionPage.tsx');

const at = (path: string) => (
  <StrictMode>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/moderators">
          <Route index element={<ElectionsPage />} />
          <Route path=":target" element={<ElectionPage />} />
        </Route>
      </Routes>
    </MemoryRouter>
  </StrictMode>
);
const settle = async () => {
  for (let i = 0; i < 6; i++) await flush();
};
const cards = (el: ParentNode, scope: string) => [...el.querySelectorAll(`${scope} [data-testid="election-card"]`)].map((c) => (c as HTMLElement).dataset.target);

const failingOpen = () => {
  const real = fixtureElections();
  let fail = true;
  src.current = { ...real, open: async () => (fail ? Promise.reject(new Error('no node answered')) : real.open()) };
  return () => {
    fail = false;
  };
};

describe('ElectionsPage', () => {
  it('lists no past elections until it knows which are open', async () => {
    failingOpen();
    const { el } = await render(at('/moderators'));
    await settle();
    expect(el.textContent).toContain('The open elections could not be read');
    expect(el.querySelector('[data-testid="past-elections"]')).toBeNull();
    src.current = fixtureElections();
  });

  it('lists open elections soonest first, then past ones', async () => {
    const { el } = await render(at('/moderators'));
    await settle();
    expect(cards(el, '[data-testid="open-elections"]')).toEqual([FIXTURE_TARGETS.contested, FIXTURE_TARGETS.applying]);
    expect(cards(el, '[data-testid="past-elections"]')).toEqual([FIXTURE_TARGETS.seated]);
    expect(el.textContent).toContain('Voting, closes in 3.2 days');
    expect(el.textContent).toContain('Seated without a vote if no other team applies');
    expect(el.textContent).toContain('Won with 70% of the votes');
    // the contract owner's DPNS name, when it has one
    expect(el.querySelector('[data-testid="election-card-about"]')!.textContent).toBe('By apps.dash · Moderates post, reply, report');
  });
});

describe('ElectionPage', () => {
  it('two teams: their members, charters and tallies, and a vote for a team or abstain (no lock)', async () => {
    const { el } = await render(at(`/moderators/${FIXTURE_TARGETS.contested}`));
    await settle();
    expect(el.querySelector('[data-testid="election-page"]')!.getAttribute('data-phase')).toBe('voting');
    const teams = [...el.querySelectorAll('[data-testid="team"]')].map((t) => t.textContent);
    expect(teams[0]).toContain('alice.dash');
    expect(teams[0]).toContain('412');
    expect(teams[0]).toContain('Takes 60% of the moderators’ fee');
    expect(teams[0]).toContain('Spam and scams');
    expect(el.querySelectorAll('[data-testid="team-members"] [data-testid="identity-name"]')).toHaveLength(3);
    expect(el.querySelector('[data-testid="contest-vote-panel"]')!.getAttribute('data-key')).toBe(`mod:${FIXTURE_TARGETS.contested}`);
    expect(panel.options).toEqual(['alice.dash’s team', '4ownF…7Wy4f’s team', 'Abstain']);
    expect(el.querySelector('.e-target')!.textContent).toContain('Registered by apps.dash');
  });

  it('a sole team: when it is seated, and no vote', async () => {
    const { el } = await render(at(`/moderators/${FIXTURE_TARGETS.applying}`));
    await settle();
    expect(el.querySelector('[data-testid="election-status"]')!.textContent).toMatch(/^One team has applied\. If no other team applies by .* \(in 4 days\), it is seated without a vote\./);
    expect(el.querySelector('[data-testid="contest-vote-panel"]')).toBeNull();
  });

  it('decided: the winner is seated, with the team as it is now', async () => {
    const { el } = await render(at(`/moderators/${FIXTURE_TARGETS.seated}`));
    await settle();
    const [winner, loser] = [...el.querySelectorAll('[data-testid="team"]')];
    expect(winner!.textContent).toContain('Seated');
    expect(winner!.textContent).toContain('Members now:');
    expect(winner!.textContent).toContain('Moderation by the people who use it most.');
    expect(loser!.textContent).toContain('Platform keeps only the winning team’s application');
    expect(el.querySelector('[data-testid="contest-vote-panel"]')).toBeNull();
  });

  it('an elected contract nobody has applied for, one that does not exist, and an address that is not a contract', async () => {
    let { el } = await render(at(`/moderators/${FIXTURE_TARGETS.quiet}`));
    await settle();
    expect(el.querySelector('[data-testid="election-none"]')!.textContent).toContain('No team has applied for this contract’s moderator seat yet. Teams can apply now.');
    ({ el } = await render(at('/moderators/5areCHkFmg19oNEqyaiR6Mhy9hgFhHXQQKMt2EDjwMnq')));
    await settle();
    expect(el.querySelector('[data-testid="election-none"]')!.textContent).toContain('There is no contract with this ID on mainnet Platform.');
    ({ el } = await render(at('/moderators/hello')));
    await settle();
    expect(el.querySelector('h1')!.textContent).toBe('Not a contract ID');
  });

  it('when the end time cannot be read, says so and reads it again on request', async () => {
    const recover = failingOpen();
    const { el } = await render(at(`/moderators/${FIXTURE_TARGETS.contested}`));
    await settle();
    expect(el.querySelector('[data-testid="election-page"]')!.getAttribute('data-phase')).toBe('pending');
    expect(el.querySelector('[data-testid="contest-vote-panel"]')).toBeNull();
    recover();
    await click(button(el, /Try again/));
    await settle();
    expect(el.querySelector('[data-testid="election-page"]')!.getAttribute('data-phase')).toBe('voting');
    expect(el.querySelector('[data-testid="contest-vote-panel"]')).not.toBeNull();
    src.current = fixtureElections();
  });

  it('kept open across the end: says voting closed, and keeps reading until Platform records the winner', async () => {
    const real = fixtureElections();
    const T = FIXTURE_TARGETS.contested;
    const base = await real.state(T);
    let decided = false;
    let dropped = false;
    // the end passed a moment ago; the open list drops the election once read again, and the result lands two re-reads later
    let states = 0;
    src.current = {
      ...real,
      open: async () => (dropped ? [] : [{ target: T, endsAt: NOW_S * 1000 - 1000 }]),
      state: async () => {
        states++;
        return decided ? { ...base, outcome: { kind: 'won', identityId: base.contenders[0]!.identityId, at: NOW_S * 1000 } } : base;
      },
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const tick = async (ms: number) => {
        for (let i = 0; i < 10; i++) await act(async () => void (await vi.advanceTimersByTimeAsync(ms / 10)));
      };
      const { el } = await render(at(`/moderators/${T}`));
      await tick(100);
      const phase = () => el.querySelector('[data-testid="election-page"]')!.getAttribute('data-phase');
      expect(phase()).toBe('closing');
      dropped = true;
      await tick(21_000);
      // not in the open list any more: the end time shown stays, and so does "voting closed"
      expect(phase()).toBe('closing');
      expect(el.querySelector('[data-testid="election-status"]')!.textContent).toBe('Voting has closed. Platform records the winner in its next block.');
      decided = true;
      await tick(21_000);
      expect(phase()).toBe('decided');
      expect(states).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
      src.current = fixtureElections();
    }
  });
});
