import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { staticRoutes } from '../../scripts/route-pages.ts';

describe('staticRoutes', () => {
  it('joins nested paths and leaves out parameters, the catch-all and the index', () => {
    const source = `
      const App = () => (
        <Routes>
          <Route element={<Layout />}>
            <Route index element={<Home />} />
            <Route path="polls">
              <Route index element={<Suspense fallback={<p />}><Polls /></Suspense>} />
              <Route path="new" element={<NewPoll />} />
              <Route path=":id" element={<Poll />} />
            </Route>
            <Route path="p/:name" element={<Proposal />} />
            <Route path="about/trust" element={<Trust />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      );`;
    expect(staticRoutes(source)).toEqual(['polls', 'polls/new', 'about/trust']);
  });

  it('refuses a path it cannot read', () => {
    expect(() => staticRoutes('<Route path={PAST} />')).toThrow(/plain string/);
  });

  it("finds the app's own routes", () => {
    const routes = staticRoutes(readFileSync(new URL('../main.tsx', import.meta.url), 'utf8'));
    expect(routes).toEqual(expect.arrayContaining(['past', 'names', 'masternodes', 'polls/new', 'about/trust']));
  });
});
