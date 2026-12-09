// "Write the description" (the "proposal is live" card) lands on the description editor, open and focused, when the owner is signed
// in; anyone else gets the one step before it (sign in, or claim), next to where the description goes, never the comment box.
import { expect, test, type Page } from '@playwright/test';
import { gotoFixtures, watchPage } from './helpers.ts';

async function signInAs(page: Page, who: RegExp) {
  await page.getByTestId('session-button').click();
  await page.getByRole('button', { name: who }).click();
  await expect(page.getByTestId('session-button')).not.toHaveText('Sign in');
}

// the development profile (Mainnet proposals, Testnet Platform) is where the fixtures name this proposal's owner; the redesign takes
// the profile from the URL, as links keep it
const DEV = 'network=testnet&profile=dev';

test.describe('write the description', () => {
  test('the owner lands in the editor, open and focused; signed out, the sign-in comes first', async ({ page }) => {
    const errors = await watchPage(page);
    await page.goto(`/p/dash-growth-q4-2026?${DEV}&fixtures=1#describe`);
    await expect(page.getByText('Demo data.', { exact: true })).toBeVisible();
    const guide = page.getByTestId('describe-guide');
    await expect(guide).toHaveAttribute('data-step', 'signin');
    await expect(guide).toBeFocused();
    await expect(guide).toContainText("To write the description, sign in as the proposal's owner, dashgrowth.dash");
    // signed out, the sign-in is the one next step: no claim form is forced open below it
    await expect(page.getByRole('region', { name: 'About this proposal' }).getByTestId('claim-panel')).toHaveCount(0);
    await page.getByTestId('describe-signin').click();
    await page.getByRole('button', { name: /Dash Growth team/ }).click();
    const editor = page.getByTestId('post-editor');
    await expect(editor).toBeVisible();
    await expect(page.getByTestId('post-title')).toBeFocused();
    await expect(page.getByTestId('describe-guide')).toHaveCount(0);
    // the intent is used once: a reload does not open the editor again
    expect(new URL(page.url()).hash).toBe('');
    // clearing the intent keeps the page's network and profile
    expect(new URL(page.url()).searchParams.get('profile')).toBe('dev');
    expect(errors).toEqual([]);
  });

  test('another identity is told who the owner is; on an unclaimed proposal the claim opens right there', async ({ page }) => {
    await gotoFixtures(page, `/p/dash-growth-q4-2026?${DEV}`);
    await signInAs(page, /^Alice$/);
    await page.evaluate(() => (location.hash = '#describe'));
    const guide = page.getByTestId('describe-guide');
    await expect(guide).toHaveAttribute('data-step', 'other');
    await expect(guide).toContainText("Only the proposal's owner can write its description");
    await expect(page.getByTestId('post-editor')).toHaveCount(0);

    // arriving with the intent while signed in (an in-app navigation, so the page loads ownership afresh): the claim step, focused
    await gotoFixtures(page, `/p/dash-growth-q4-2026?${DEV}`);
    await signInAs(page, /^Alice$/);
    await page.evaluate((q) => {
      history.pushState({}, '', `/p/OrchardPay?${q}&fixtures=1#describe`);
      dispatchEvent(new PopStateEvent('popstate'));
    }, DEV);
    const guide2 = page.getByTestId('describe-guide');
    await expect(guide2).toHaveAttribute('data-step', 'claim');
    await expect(guide2).toBeFocused();
    const panel = page.getByRole('region', { name: 'About this proposal' }).getByTestId('claim-panel');
    await expect(panel).toHaveAttribute('open', '');
    await expect(page.getByRole('complementary', { name: 'Summary' })).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Summary' }).getByTestId('claim-panel')).toHaveCount(0);
  });

  test('the in-page button opens the editor focused as well', async ({ page }) => {
    await gotoFixtures(page, `/p/dash-growth-q4-2026?${DEV}`);
    await signInAs(page, /Dash Growth team/);
    await page.getByTestId('owner-post').getByRole('button', { name: 'Edit the description' }).click();
    await expect(page.getByTestId('post-title')).toBeFocused();
  });
});
