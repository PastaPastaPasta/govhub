// End-to-end in fixture mode: the mainnet snapshot, recorded mainnet DAPI responses replayed
// through the real grpc-web client inside the verification worker, synthetic signed votes.
import { expect, test } from '@playwright/test';
import { cspViolations, gotoFixtures, openDrawer, openGroup, watchPage } from './helpers.ts';

test.describe('fixture mode', () => {
  test('list -> proposal -> collateral and votes checked, never shown as verified (demo data)', async ({ page }) => {
    const errors = await watchPage(page);
    await gotoFixtures(page);

    // Budget summary (DashCentral parity, in plain words).
    await expect(page.getByRole('heading', { name: /Next payout in 27 days/ })).toBeVisible();
    await expect(page.getByText(/^Voting closes in .+, on /)).toBeVisible();
    await expect(page.locator('.budget-facts')).toContainText('To pass');
    await expect(page.locator('.budget-facts')).toContainText('332');

    // Cards sorted by rank; the best-ranked one is DCG operations (net yes 687).
    const cards = page.locator('article.prow');
    await expect(cards.first()).toContainText('DCG-Operations-Aug-Nov-26');
    await expect(cards.first()).toContainText('Passing by 355');
    await expect(cards.first()).toContainText('per month');
    const failing = page.locator('article.prow', { hasText: 'GEG-PPP-30M-Film-On-Chain' });

    // Infinite scroll: 12 first, the rest after scrolling.
    await expect(cards).toHaveCount(12);
    await page.locator('.sentinel').scrollIntoViewIfNeeded();
    // 28 proposals, 7 of them lame ducks (nothing left that can pay them): those wait in a collapsed section at the end.
    await expect(cards).toHaveCount(21);
    await expect(failing).toContainText(/Needs 585 more yes/);
    const lameToggle = page.getByTestId('toggle-lameduck');
    await expect(lameToggle).toHaveText('Finished, still on the network (7)');
    await expect(lameToggle).toHaveAttribute('aria-expanded', 'false');
    await lameToggle.click();
    await expect(cards).toHaveCount(28);
    const pshenmic = page.locator('[data-testid="lameduck-section"] article.prow', { hasText: 'pshenmic-dev-dash-desktop-november-2026' });
    await expect(pshenmic).toContainText('No more payments possible');
    await expect(pshenmic).not.toContainText(/Passing by|next budget/);
    await lameToggle.click();
    await expect(cards).toHaveCount(21);

    // Open a proposal.
    await page.getByRole('link', { name: 'OrchardPay', exact: true }).click();
    await expect(page).toHaveURL(url => url.pathname === '/p/OrchardPay' && url.searchParams.get('fixtures') === '1');
    await expect(page.getByRole('heading', { level: 1, name: 'OrchardPay' })).toBeVisible();
    await expect(page.getByTestId('p-votes')).toContainText('197 yes22 no9 abstain');
    await expect(page.getByTestId('p-voters')).toHaveText('228 masternodes voted; evonodes count 4 times');

    // Fixture data is "Demo data", never "Verified", whatever the checks find.
    const badge = page.getByTestId('trust-badge');
    await expect(badge).toHaveAttribute('data-trust', 'demo');
    // No provenance marks on the page itself any more.
    await expect(page.locator('[data-prov]')).toHaveCount(0);

    // Every check runs on its own; the detail is in the drawer.
    const drawer = await openDrawer(page);
    const collateral = drawer.getByTestId('collateral-check');
    // Demo data: the collateral matches the recorded transaction, but nothing in the drawer is drawn as verified (D-021).
    await expect(collateral.locator('[data-verdict]')).toHaveAttribute('data-verdict', 'demo');
    await expect(collateral).toContainText('Content matches the recorded collateral transaction (demo data');
    await expect(drawer.locator('.glyph-verified')).toHaveCount(0);
    for (const step of ['hash', 'fields', 'tx', 'collateral', 'confirmations', 'chainlock']) {
      await expect(collateral.locator(`[data-step="${step}"]`)).toHaveAttribute('data-status', 'ok');
    }
    await expect(collateral).toContainText('recorded.dapi.invalid');
    // The recorded replay carries node claims only: confirmations and ChainLock are "reported", not "verified".
    for (const step of ['confirmations', 'chainlock']) await expect(collateral.locator(`[data-step="${step}"]`)).toHaveAttribute('data-basis', 'reported');
    await expect(collateral.locator('[data-step="chainlock"]')).toContainText('a node reports');
    // ...so the collateral check is only "reported" in the aggregate, even though its verdict is ok.
    await expect(drawer.locator('[data-check="content"]')).toHaveAttribute('data-state', 'proven');
    await expect(drawer.locator('[data-check="collateral"]')).toHaveAttribute('data-state', 'reported');
    // Recorded data has no header chain: the chain facts say so instead of claiming anything.
    await expect(drawer.getByTestId('chain-check').locator('[data-chain]')).toHaveAttribute('data-chain', 'unavailable');
    await expect(drawer.locator('[data-check="chain"]')).toHaveAttribute('data-state', 'reported');
    await expect(collateral.locator('[data-step="block"]')).toHaveCount(0);
    await expect(collateral.locator('[data-step="hash"]')).toHaveAttribute('data-status', 'ok');
    await expect(collateral.locator('[data-step="hash"] .glyph-fixture')).toHaveCount(1);

    // The vote recount runs on its own, against the fixture bridge.
    const votes = drawer.getByTestId('votes-check');
    await expect(votes.locator('[data-votes]')).toHaveAttribute('data-votes', 'keys-reported', { timeout: 30_000 });
    await expect(votes).toContainText('Recount matches the Platform tally: 229 of 229 votes counted');
    await expect(votes).toContainText('fixture data service (synthetic voters)');
    await expect(votes.locator('table.compare td.bad')).toHaveCount(0);
    // Keys as the fixture bridge reports them: not proven.
    await expect(drawer.locator('[data-check="votes"]')).toHaveAttribute('data-state', 'reported');
    await expect(drawer.getByTestId('drawer-verdict')).toHaveAttribute('data-trust', 'demo');
    // with every check settled, still nothing in the drawer is drawn as verified (rows, compare table, headlines)
    await votes.locator(':scope > summary').click();
    await expect(votes.locator('table.compare')).toBeVisible();
    await expect(drawer.locator('.glyph-verified')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('recount of recorded mainnet votes reproduces the tally and voteSetHash', async ({ page }) => {
    const errors = await watchPage(page);
    await gotoFixtures(page, '/p/dash-growth-q4-2026');
    await expect(page.getByRole('heading', { level: 1, name: 'Dash growth q4 2026' })).toBeVisible();
    await expect(page.getByTestId('p-chain-name')).toHaveText('dash-growth-q4-2026');
    // Evonodes weigh 4: 298 yes masternodes are 673 weighted votes.
    await expect(page.getByTestId('p-votes')).toContainText('673 yes');
    await expect(page.getByTestId('p-votes')).toContainText('475 no');
    await expect(page.getByTestId('p-voters')).toHaveAttribute('title', /^298 yes, 160 no, 2 abstain; counted at block /);
    const drawer = await openDrawer(page);
    await expect(drawer.getByTestId('collateral-check').locator('[data-verdict]')).toHaveAttribute('data-verdict', 'demo');

    const votes = drawer.getByTestId('votes-check');
    await expect(votes.locator('[data-votes]')).toHaveAttribute('data-votes', 'keys-reported', { timeout: 30_000 });
    // 460 real signed votes by real masternodes: every signature recovers to the masternode's voting key.
    await expect(votes).toContainText('Recount matches the Platform tally: 460 of 460 votes counted');
    await expect(votes).toContainText('recorded mainnet votes and masternodes');
    await expect(votes).toContainText('(as of block 2,560,441)');
    // Field by field, including the voteSetHash (34a829f3... in the bridge fixture), nothing differs.
    const table = votes.locator('table.compare');
    await expect(table.locator('tr', { hasText: 'Yes (weighted)' })).toContainText('673');
    await expect(table.locator('tr', { hasText: 'Yes (MNs)' })).toContainText('298');
    await expect(table.locator('tr', { hasText: 'voteSetHash' })).toContainText('34a829');
    await expect(table.locator('td.bad')).toHaveCount(0);
    await expect(table.locator('tr', { hasText: 'voteSetHash' }).locator('.visually-hidden').last()).toHaveText('matches');
    // A bridge match on bridge-supplied keys is not "verified".
    await expect(drawer.locator('[data-check="votes"]')).toHaveAttribute('data-state', 'reported');
    await expect(drawer.locator('[data-check="votes"]')).toContainText("the voters' keys are as the governance data service lists them");
    expect(errors).toEqual([]);
  });

  test('the badge opens "How do we know?"; Escape closes it and focus returns to the badge', async ({ page }) => {
    await gotoFixtures(page, '/p/OrchardPay');
    const badge = page.getByTestId('trust-badge');
    await expect(badge).toHaveAttribute('data-trust', 'demo');
    await expect(badge).toHaveAccessibleName(/^Verification details: Demo data — \S/);
    await expect(page.getByText('Chain verified')).toHaveCount(0);
    const drawer = await openDrawer(page);
    await expect(drawer.getByRole('heading', { name: 'How do we know?' })).toBeVisible();
    await expect(drawer.getByTestId('checks').locator('[data-check]')).toHaveCount(5);
    await expect(drawer).toContainText("so votes it didn't serve can't be detected");
    await drawer.getByText('Proposal data and hashes').click();
    await expect(drawer.getByTestId('raw-data')).toContainText('"name": "OrchardPay"');
    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(badge).toBeFocused();
  });

  test('offline signing is there without a keyring; the drawer can rank every active proposal on request', async ({ page }) => {
    await gotoFixtures(page, '/p/OrchardPay');
    const vote = page.getByTestId('mn-vote-panel');
    await expect(vote.getByRole('heading', { name: 'Vote on this proposal' })).toBeVisible();
    await expect(vote.getByRole('button', { name: 'Sign offline' })).toHaveAttribute('aria-pressed', 'true');
    const drawer = await openDrawer(page);
    // fixture data: the votes are not proven, so the funding order did not run on its own
    await drawer.locator('[data-check="funding"] .check-more > summary').click();
    await expect(drawer.getByTestId('rank-now')).toBeVisible();
  });

  test('About verification explains every state', async ({ page }) => {
    await gotoFixtures(page, '/about/verification');
    await expect(page.getByRole('heading', { level: 1, name: 'How Governance checks what it shows' })).toBeVisible();
    for (const s of ['Verified', 'Checking…', 'Partly verified', "Couldn't verify", 'Failed verification', 'Demo data']) await expect(page.locator('.about-states')).toContainText(s);
  });

  test('duplicate names get a chooser; /p/h/<hash> is canonical', async ({ page }) => {
    await gotoFixtures(page, '/p/Dash-Mass-Organic-Content-Attraction');
    await expect(page.getByRole('heading', { name: '2 proposals are named Dash-Mass-Organic-Content-Attraction' })).toBeVisible();
    const links = page.locator('.chooser a');
    await expect(links).toHaveCount(2);
    await links.first().click();
    await expect(page).toHaveURL(url => /^\/p\/h\/[0-9a-f]{64}$/.test(url.pathname) && url.searchParams.get('fixtures') === '1');
    await expect(page.getByRole('heading', { level: 1, name: 'Dash Mass Organic Content Attraction' })).toBeVisible();
    const drawer = await openDrawer(page);
    await expect(drawer.getByTestId('collateral-check').locator('[data-verdict]')).toHaveAttribute('data-verdict', 'demo');
  });

  test('cards of duplicate names link to the hash route', async ({ page }) => {
    await gotoFixtures(page);
    await page.locator('.sentinel').scrollIntoViewIfNeeded();
    // one of the two is a lame duck (its October payment was the only one it can get): it is in the collapsed section
    const dupLinks = page.locator('article.prow', { has: page.getByTestId('card-slug').filter({ hasText: /^Dash-Mass-Organic-Content-Attraction( ·|$)/ }) }).locator('.prow-title a');
    await expect(dupLinks).toHaveCount(1);
    await page.getByTestId('toggle-lameduck').click();
    await expect(dupLinks).toHaveCount(2);
    for (const href of await dupLinks.evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).href))) {
      const url = new URL(href);
      expect(url.pathname).toMatch(/^\/p\/h\/[0-9a-f]{64}$/);
      expect(url.searchParams.get('fixtures')).toBe('1');
    }
  });

  test('a lame duck proposal page shows its outcome instead of passing, budget and deadline', async ({ page }) => {
    await gotoFixtures(page, '/p/pshenmic-dev-dash-desktop-november-2026');
    await expect(page.getByRole('heading', { level: 1, name: 'Pshenmic dev dash desktop november 2026' })).toBeVisible();
    const status = page.getByTestId('lameduck-status');
    await expect(status).toContainText('No more payments are possible');
    await expect(status).toContainText('it leaves the network on');
    await expect(page.locator('.p-standing')).not.toContainText(/Passing|next budget|Voting closes|Voting for this payout/);
    await expect(page.getByTestId('jump-vote')).toHaveCount(0);
    await expect(page.getByTestId('p-votes')).toContainText('These votes no longer affect payment.');
  });

  test('past proposals: empty state at the snapshot time, and no ledger without a chain', async ({ page }) => {
    await gotoFixtures(page, '/past');
    await expect(page.getByRole('heading', { name: 'Past proposals' })).toBeVisible();
    await expect(page.getByTestId('view-proposals')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByText('No past proposals published yet.')).toBeVisible();
    await page.getByTestId('view-payments').click();
    await expect(page.getByText('The demo snapshot has no chain to read superblocks from')).toBeVisible();
  });

  test('unknown proposal hash shows not found', async ({ page }) => {
    await gotoFixtures(page, `/p/h/${'ab'.repeat(32)}`);
    await expect(page.getByTestId('not-found-plain')).toContainText('There’s no proposal with this hash here.');
  });
});

test.describe('settings', () => {
  test('export, import, validation, reset', async ({ page }) => {
    await gotoFixtures(page, '/settings');
    await openGroup(page, 'Export, import and share');
    await page.getByRole('button', { name: 'Show JSON' }).click();
    const ta = page.getByLabel('Settings JSON (paste and import, or copy)');
    const json = JSON.parse(await ta.inputValue());
    expect(json.coreNetwork).toBe('mainnet');
    expect(json.platformNetwork).toBe('mainnet');

    json.bridges = [{ name: 'test bridge', httpBase: 'https://bridge.example.org', govContractId: json.govContractId, bridgeIdentityId: '', enabled: true }];
    await ta.fill(JSON.stringify(json));
    await page.getByRole('button', { name: 'Import this JSON' }).click();
    await expect(page.getByText('Imported and saved.')).toBeVisible();
    await expect(page.getByLabel('URL', { exact: true })).toHaveValue('https://bridge.example.org');

    // Persisted across reloads.
    await page.reload();
    await expect(page.getByLabel('URL', { exact: true })).toHaveValue('https://bridge.example.org');

    // Insecure bridge URL is refused.
    await page.getByLabel('URL', { exact: true }).fill('http://bridge.example.org');
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect(page.getByRole('alert')).toContainText('must be an https URL');

    await page.getByRole('button', { name: 'Reset to defaults' }).click();
    await expect(page.getByLabel('URL', { exact: true })).toHaveValue('https://gov-bridge-mainnet.dashhq.org');
  });

  test('?config= share link asks before applying', async ({ page }) => {
    await gotoFixtures(page, '/settings');
    const cfg = { version: 1, coreNetwork: 'mainnet', platformNetwork: 'testnet', dapi: { source: 'manual', quorumUrl: 'https://quorums.mainnet.networks.dash.org/masternodes', nodes: ['1.2.3.4:443'] }, platform: { trusted: true, addresses: [] }, govContractId: '3ueAfbVe8LvCxYWk7bKvXxc5uHe7E1TDJHzN3k3ZDehZ', bridges: [], relays: [], priceFeed: null };
    const b64 = Buffer.from(JSON.stringify(cfg)).toString('base64url');
    await page.goto(`/settings?config=${b64}`);
    const offer = page.getByRole('alertdialog');
    await expect(offer).toContainText('1.2.3.4:443');
    await expect(offer).toContainText('3ueAfbVe8LvCxYWk7bKvXxc5uHe7E1TDJHzN3k3ZDehZ');
    await offer.getByRole('button', { name: 'Use these settings' }).click();
    await expect(offer).toHaveCount(0);
    await expect(page).toHaveURL(url => url.searchParams.get('network') === 'testnet' && url.searchParams.get('profile') === 'dev' && !url.searchParams.has('config'));
    await expect(page.locator('dashhq-bar')).toHaveAttribute('network', 'testnet');
    await expect(page.getByLabel('Nodes (host:port, one per line)')).toHaveValue('1.2.3.4:443');
    await expect(page).not.toHaveURL(/config=/);
  });

  test("the shell's Theme menu sets data-theme and it persists", async ({ page }) => {
    await gotoFixtures(page);
    const bar = page.locator('dashhq-bar');
    const button = bar.getByRole('button', { name: 'Theme', exact: true });
    await button.click();
    const menu = bar.getByRole('menu', { name: 'Theme' });
    await menu.getByRole('menuitemradio', { name: 'Dark' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme-pref', 'dark');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await bar.getByRole('button', { name: 'Theme', exact: true }).click();
    await expect(bar.getByRole('menu', { name: 'Theme' }).getByRole('menuitemradio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');
    await bar.getByRole('menu', { name: 'Theme' }).getByRole('menuitemradio', { name: 'Light' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  });

  test("the shell's own links (the product name, Network settings) stay in the page: a sign-in is kept", async ({ page }) => {
    // a demo sign-in lives in this page's memory only, so any page load would sign it out
    await gotoFixtures(page, '/polls');
    await page.getByTestId('session-button').click();
    await page.getByRole('button', { name: /^Alice$/ }).click();
    await expect(page.getByTestId('session-name')).toBeVisible();
    await page.evaluate(() => ((window as unknown as { samePage: boolean }).samePage = true));
    const samePage = () => page.evaluate(() => (window as unknown as { samePage?: boolean }).samePage === true);
    const bar = page.locator('dashhq-bar');

    await bar.locator('a.product').click();
    await expect(page).toHaveURL((u) => u.pathname === '/');
    expect(await samePage()).toBe(true);
    await expect(page.getByTestId('session-name')).toBeVisible();

    await bar.getByRole('button', { name: /^Network:/ }).click();
    await bar.getByRole('link', { name: 'Network settings' }).click();
    await expect(page).toHaveURL((u) => u.pathname === '/settings' && u.hash === '#network');
    expect(await samePage()).toBe(true);
    await expect(page.getByTestId('session-name')).toBeVisible();
    await expect(bar.locator('#dh-net')).toBeHidden(); // the menu closed

    // chosen again from further down /settings: back at the section
    await page.mouse.wheel(0, 3000);
    await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(500);
    await bar.getByRole('button', { name: /^Network:/ }).click();
    await bar.getByRole('link', { name: 'Network settings' }).click();
    await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('network')!.getBoundingClientRect().top))).toBeLessThan(200);

    // the router's own links in the bar stay the router's: the current tab again adds no history entry
    await bar.getByRole('link', { name: 'Polls' }).click();
    await expect(page).toHaveURL((u) => u.pathname === '/polls');
    const entries = await page.evaluate(() => history.length);
    await bar.getByRole('link', { name: 'Polls' }).click();
    expect(await page.evaluate(() => history.length)).toBe(entries);
    expect(await samePage()).toBe(true);
  });
});

test('built page ships the strict CSP', async ({ page }) => {
  await page.goto('/?fixtures=1');
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(csp).toContain("connect-src 'self' https:");
  expect(csp).not.toContain('unsafe-inline');
});
