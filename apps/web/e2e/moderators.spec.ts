// Moderator elections in fixture mode: the list, an election with two teams and its vote panel, and the page of a contract nobody has
// applied for (the deep link an app shows before its first election).
import { expect, test } from '@playwright/test';
import { cspViolations, gotoFixtures, watchPage } from './helpers.ts';

const CONTESTED = 'BxLsaqdy4iUpfveRAQPt639FbRXbcxHeMgz5SyuE2fL9';
const QUIET = '96RpcGeux3mx7gFCmfRgwJ9ReHGVtQyjSrkmMWZF8f9d';

test.describe('moderator elections (fixtures)', () => {
  test('list, an election with two teams, and the vote panel', async ({ page }) => {
    const errors = await watchPage(page);
    await gotoFixtures(page, '/moderators');
    await expect(page.getByTestId('nav-moderators')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('open-elections').getByTestId('election-card')).toHaveCount(2);
    await expect(page.getByTestId('past-elections').getByTestId('election-card')).toHaveCount(1);

    await page.getByTestId('open-elections').getByRole('link').first().click();
    await expect(page).toHaveURL(new RegExp(`/moderators/${CONTESTED}`));
    await expect(page.getByTestId('election-status')).toHaveText(/^Masternodes are voting\. Voting closes /);
    await expect(page.getByTestId('team')).toHaveCount(2);
    await expect(page.getByTestId('charter').first()).toContainText('Takes 60% of the moderators’ fee');
    const panel = page.getByTestId('contest-vote-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('vote-cta')).toBeVisible();
    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('a contract nobody has applied for says when teams can apply', async ({ page }) => {
    await gotoFixtures(page, `/moderators/${QUIET}`);
    await expect(page.getByTestId('election-none')).toContainText('No team has applied for this contract’s moderator seat yet.');
    await expect(page.getByTestId('contest-vote-panel')).toHaveCount(0);
  });
});
