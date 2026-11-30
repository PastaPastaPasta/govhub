// @vitest-environment happy-dom
// A multiple choice poll's page and the ended list when the open votes are read again, fail or come back (#91, #92): the close time is
// read again only for a vote that just opened, a failed read says so with a Retry and offers no choice meanwhile, an add that may have
// landed is not offered again, and the ended list stops paging until the open votes can be read.
import { UnconfirmedWriteError } from '@govhub/auth';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fixtureDecisions, type DecisionSource } from '../decisions/source.ts';
import { click, flush, render, type } from '../test/render.tsx';

const NOW_S = Date.UTC(2026, 10, 27) / 1000;
const OPEN_MC = '6Gne8CbK4x4cYz1nzpk7hpXS5PuCELMeURkeEfrJjbtj';
const ENDED_MC = '9ZQrCUi34TzLKqyE4jyMwQJbEJUjHdBArhu2D68bBocV';
vi.mock('../data/fixtures.ts', () => ({ loadFixtures: async () => ({ now: NOW_S }) }));
const hold = vi.hoisted(() => ({ src: null as unknown, write: null as unknown as (op: unknown) => Promise<unknown> }));
vi.mock('../decisions/useDecisions.ts', async (orig) => ({ ...(await orig<typeof import('../decisions/useDecisions.ts')>()), useDecisionSource: () => hold.src }));
vi.mock('../contests/useContests.ts', () => ({ useClockMs: () => NOW_S * 1000 }));
vi.mock('../app/context.tsx', () => ({ useApp: () => ({ mode: 'live' }) }));
vi.mock('../app/forum.tsx', () => ({
  useForum: () => ({ session: { identityId: 'eUJLdV1mRNVYAMdHYV3nSiwKu2EBB1jGfVKUuCDeUE2' }, balance: 10n ** 12n, write: (op: unknown) => hold.write(op), forum: { reader: { profiles: async () => new Map() } } }),
}));
vi.mock('../auth/context.tsx', () => ({ useAuth: () => ({ openSheet: () => {}, walletEnded: false }) }));
vi.mock('../ui/useCommentCounts.ts', () => ({ useCommentCounts: () => new Map() }));
vi.mock('../ui/useDpnsNames.ts', () => ({ useDpnsNames: () => new Map() }));
vi.mock('../ui/Discussion.tsx', () => ({ Discussion: () => null }));
vi.mock('../contests/ContestVotes.tsx', () => ({ useContestVotes: () => ({ held: [] }) }));
vi.mock('../decisions/PollVotePanel.tsx', () => ({ PollVotePanel: () => <section data-testid="poll-vote-panel" /> }));

const { PollPage } = await import('./PollPage.tsx');
const { PollsPage } = await import('./PollsPage.tsx');

let openChoices: ReturnType<typeof vi.fn>;
let choiceState: ReturnType<typeof vi.fn>;
let page: ReturnType<typeof vi.fn>;
beforeEach(() => {
  const base = fixtureDecisions();
  openChoices = vi.fn(base.openChoices);
  choiceState = vi.fn(base.choiceState);
  page = vi.fn(base.page);
  hold.src = { ...base, openChoices, choiceState, page };
  hold.write = async () => ({ id: 'x' });
});

const mount = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/polls" element={<PollsPage />} />
        <Route path="/polls/:id" element={<PollPage />} />
      </Routes>
    </MemoryRouter>,
  );
const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};
const q = (el: HTMLElement, id: string) => el.querySelector(`[data-testid="${id}"]`);

describe('the close time of a multiple choice vote', () => {
  it('is read once when the open votes list it', async () => {
    const { el, unmount } = await mount(`/polls/${OPEN_MC}`);
    await settle();
    expect(q(el, 'poll-status-line')!.textContent).toMatch(/Voting closes in 12 days/);
    expect(openChoices.mock.calls).toEqual([[false]]);
    await unmount();
  });

  it('is read again, past the cache, when the vote has just opened and is not listed yet', async () => {
    openChoices.mockResolvedValueOnce(new Map());
    const { el, unmount } = await mount(`/polls/${OPEN_MC}`);
    await settle();
    expect(openChoices.mock.calls).toEqual([[false], [true]]);
    expect(q(el, 'poll-status-line')!.textContent).toMatch(/Voting closes in 12 days/);
    await unmount();
  });

  it('is not read again for a vote that ended (an ended vote is never among the open ones)', async () => {
    const { el, unmount } = await mount(`/polls/${ENDED_MC}`);
    await settle();
    expect(q(el, 'poll-status-line')!.textContent).toMatch(/was kept/);
    expect(openChoices).toHaveBeenCalledTimes(1);
    await unmount();
  });

  it('that could not be read says so, offers no choice meanwhile, and Retry reads it again (#91)', async () => {
    openChoices.mockRejectedValueOnce(new Error('no available addresses to use'));
    const { el, unmount } = await mount(`/polls/${OPEN_MC}`);
    await settle();
    expect(q(el, 'read-error')!.textContent).toMatch(/When voting closes could not be read/);
    expect(q(el, 'add-choice-open')).toBeNull();
    // the tally is still shown
    expect(el.querySelectorAll('[data-testid="poll-choice"]')).toHaveLength(3);
    // while Retry reads, the tally stays and still no choice is offered
    let answer!: (m: Map<string, number>) => void;
    openChoices.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await click(q(el, 'read-retry') as HTMLButtonElement);
    await settle();
    expect(q(el, 'ends-rereading')).not.toBeNull();
    expect(el.querySelectorAll('[data-testid="poll-choice"]')).toHaveLength(3);
    expect(q(el, 'add-choice-open')).toBeNull();
    // a read that succeeds never shows the error again, not even for one render
    const flashed: Node[] = [];
    const watch = new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => n instanceof Element && (n.matches('[data-testid="read-error"]') || n.querySelector('[data-testid="read-error"]')) && flashed.push(n))));
    watch.observe(el, { childList: true, subtree: true });
    answer(await fixtureDecisions().openChoices());
    await settle();
    watch.disconnect();
    expect(flashed).toEqual([]);
    expect(openChoices.mock.calls.at(-1)).toEqual([true]);
    expect(q(el, 'read-error')).toBeNull();
    expect(q(el, 'poll-status-line')!.textContent).toMatch(/Voting closes in 12 days/);
    expect(q(el, 'add-choice-open')).not.toBeNull();
    await unmount();
  });
});

describe('adding a choice', () => {
  it('after an add that may have landed, offers no second paid add and reads the choices again', async () => {
    hold.write = async () => Promise.reject(new UnconfirmedWriteError('Platform did not confirm this write (timeout). It may still appear; reload before trying again.'));
    const { el, unmount } = await mount(`/polls/${OPEN_MC}`);
    await settle();
    await click(q(el, 'add-choice-open') as HTMLButtonElement);
    await settle();
    await type(q(el, 'add-choice-title') as HTMLInputElement, 'Porto');
    const reads = choiceState.mock.calls.length;
    await click(q(el, 'add-choice-send') as HTMLButtonElement);
    await settle();
    expect(q(el, 'add-choice-send')).toBeNull();
    expect(q(el, 'add-choice')!.textContent).toMatch(/It may still have been added/);
    expect(choiceState.mock.calls.length).toBeGreaterThan(reads);
    await unmount();
  });

  it('locks on the type of the error, not its words', async () => {
    hold.write = async () => Promise.reject(new UnconfirmedWriteError('Platform answered too late'));
    const { el, unmount } = await mount(`/polls/${OPEN_MC}`);
    await settle();
    await click(q(el, 'add-choice-open') as HTMLButtonElement);
    await settle();
    await type(q(el, 'add-choice-title') as HTMLInputElement, 'Porto');
    await click(q(el, 'add-choice-send') as HTMLButtonElement);
    await settle();
    expect(q(el, 'add-choice-send')).toBeNull();
    await unmount();
  });

  it('a plain refusal leaves the button for another try, even when its words say it may still appear', async () => {
    hold.write = async () => Promise.reject(new Error('Document already present; it may still appear'));
    const { el, unmount } = await mount(`/polls/${OPEN_MC}`);
    await settle();
    await click(q(el, 'add-choice-open') as HTMLButtonElement);
    await settle();
    await type(q(el, 'add-choice-title') as HTMLInputElement, 'Porto');
    await click(q(el, 'add-choice-send') as HTMLButtonElement);
    await settle();
    expect(q(el, 'add-choice-send')).not.toBeNull();
    expect(q(el, 'write-error')!.textContent).toMatch(/already present/);
    expect(q(el, 'add-choice')!.textContent).not.toMatch(/It may still have been added/);
    await unmount();
  });
});

describe('the ended list', () => {
  it('without the open votes, says so and reads no pages; Retry brings the list', async () => {
    openChoices.mockRejectedValueOnce(new Error('no available addresses to use'));
    const { el, unmount } = await mount('/polls?show=ended');
    await settle();
    expect(q(el, 'read-error')!.textContent).toMatch(/open votes could not be read/);
    expect(page).not.toHaveBeenCalled();
    expect(q(el, 'ended-polls')).toBeNull();
    await click(q(el, 'read-retry') as HTMLButtonElement);
    await settle();
    expect(q(el, 'read-error')).toBeNull();
    expect(el.querySelectorAll('[data-testid="ended-polls"] [data-testid="poll-card"]')).toHaveLength(2);
    await unmount();
  });
});
