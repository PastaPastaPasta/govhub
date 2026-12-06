// Someone who starts a proposal must be able to pay and submit it without being locked out by a sign-in switch: a Dash wallet
// sign-in pays with Dash Core as it is, and paying by QR code moves the proposal to the recovery-phrase sign-in used next.
import { expect, test, type Page } from '@playwright/test';
import { gotoFixtures, watchPage } from './helpers.ts';

async function signInAs(page: Page, who: RegExp) {
  await page.getByTestId('session-button').click();
  await page.getByRole('button', { name: who }).click();
  await expect(page.getByTestId('session-button')).not.toHaveText('Sign in');
}
async function signOut(page: Page) {
  await page.getByTestId('session-button').click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByTestId('session-button')).toHaveText('Sign in');
}
async function toPayStep(page: Page, name: string) {
  await page.getByTestId('p-new').click();
  await page.getByTestId('p-name').fill(name);
  await page.getByTestId('p-address').fill('XdWkmFKNosQvS1iPdof7SVme5Gd2GDsa62');
  await page.getByTestId('p-url-custom').check();
  await page.getByTestId('p-url').fill(`https://forum.example.org/t/${name}`);
  await page.getByTestId('p-next').click();
  await page.getByTestId('p-amount').fill('1');
  const first = page.getByTestId('p-first');
  const v = await first.locator('option:not([disabled])').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean)[1]);
  await first.selectOption(v!);
  await page.getByTestId('p-next').click();
  await page.getByTestId('p-lock').click();
  await expect(page.getByTestId('p-pay')).toBeVisible();
  await page.getByTestId('p-backup-download').click();
}

test.describe('paying without being locked out by a sign-in switch', () => {
  test('reproduces the report: without a hand-off another sign-in cannot open it, and the page says how to continue', async ({ page }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'switch-repro');
    const url = page.url();
    await signOut(page);
    await signInAs(page, /Moderator/);
    await page.goto(url);
    await signInAs(page, /Moderator/);
    await expect(page.getByTestId('p-not-yours')).toBeVisible();
    await expect(page.getByTestId('p-not-yours-help')).toContainText('Sign in that way again and open it');
  });

  test('"Continue with a different sign-in" moves the proposal to the next sign-in, which pays and submits it', async ({ page }) => {
    const errors = await watchPage(page);
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'switch-and-pay');
    const url = page.url();
    await page.getByTestId('p-pay-handoff').click();
    // signed out, and the sign-in opens on its own
    await page.getByRole('button', { name: /Moderator/ }).click();
    await expect(page.getByTestId('session-button')).not.toHaveText('Sign in');
    await expect(page.getByTestId('p-pay')).toBeVisible();
    expect(page.url()).toBe(url);
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-browser').click();
    await page.getByTestId('p-pay-start').click();
    await page.getByTestId('p-demo-pay').click();
    await expect(page.getByTestId('p-submit')).toBeVisible();
    // it is the new sign-in's now: the one that handed it over no longer sees it
    await signOut(page);
    await signInAs(page, /^Alice$/);
    await expect(page.getByTestId('p-not-yours')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('the owner coming back closes the hand-off: the next sign-in cannot take it over', async ({ page }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'handoff-owner-returns');
    const url = page.url();
    await page.getByTestId('p-pay-handoff').click();
    // the sign-in sheet opens; the same person signs back in and opens it again, without paying yet
    await page.getByRole('button', { name: /^Alice$/ }).click();
    await expect(page.getByTestId('p-pay')).toBeVisible();
    const id = new URL(url).searchParams.get('d');
    await expect.poll(() => page.evaluate((k) => JSON.parse(localStorage.getItem(`govhub.proposalDraft.${k}`) ?? '{}').handoff ?? null, id)).toBeNull();
    await signOut(page);
    await signInAs(page, /Moderator/);
    await page.goto(url);
    await signInAs(page, /Moderator/);
    await expect(page.getByTestId('p-not-yours')).toBeVisible();
  });

  test('a Dash wallet sign-in pays with Dash Core as it is, or moves the proposal to a recovery phrase for the QR code', async ({ page }) => {
    await gotoFixtures(page, '/create?walletsim=1');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'wallet-sign-in');
    // no forced sign-out: Dash Core is right there; the QR code says why it needs a recovery phrase
    await expect(page.getByTestId('p-pay-wallet-session')).toContainText('Paying by QR code needs a sign-in with a recovery phrase or key');
    await expect(page.getByTestId('p-pay-browser')).toHaveCount(0);
    await page.getByTestId('p-pay-core').click();
    await expect(page.getByTestId('p-prepare')).toHaveText(/^gobject prepare 0 1 \d+ [0-9a-f]+$/);
    // leaving Dash Core asks first: its gobject prepare may already have paid
    await page.getByTestId('p-pay-change').click();
    await expect(page.getByTestId('p-pay-change-confirm')).toContainText('Only choose another way if you have not run the gobject prepare command');
    await page.getByTestId('p-pay-change-confirm-yes').click();
    // or continue with a recovery phrase: the proposal follows to that sign-in
    await page.getByTestId('p-pay-handoff').click();
    await page.evaluate(() => sessionStorage.setItem('govhub.walletsim', '0'));
    await page.getByRole('button', { name: /Moderator/ }).click();
    await expect(page.getByTestId('p-pay')).toBeVisible();
    await page.getByTestId('p-backup-download').click();
    await expect(page.getByTestId('p-pay-browser')).toBeVisible();
  });
});
