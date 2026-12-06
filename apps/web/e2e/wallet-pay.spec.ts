// A Dash wallet (App Connect) sign-in pays for and submits a proposal without signing out: the one-time QR address comes from the app
// key the wallet grants for govhub's pay contract, so the same wallet connecting again gets the same address back.
import { expect, test, type Page } from '@playwright/test';
import { gotoFixtures, watchPage } from './helpers.ts';

async function walletSignIn(page: Page) {
  await page.getByTestId('session-button').click();
  await page.getByTestId('wallet-signin').click();
  await page.getByRole('button', { name: 'Approve as Alice' }).click();
  await page.getByTestId('wallet-continue').click();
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

test('a Dash wallet sign-in pays by QR code and submits; reconnecting the wallet shows the same payment address', async ({ page }) => {
  const errors = await watchPage(page);
  await gotoFixtures(page, '/create?appconnect=1');
  await walletSignIn(page);
  await toPayStep(page, 'wallet-pays');
  const url = page.url();
  // both ways to pay are offered, with no sign-out
  await expect(page.getByTestId('p-pay-core')).toBeVisible();
  await page.getByTestId('p-pay-browser').click();
  await expect(page.getByTestId('p-refund')).toHaveValue(/^X/);
  await page.getByTestId('p-pay-start').click();
  const address = (await page.getByTestId('p-deposit-address').textContent())!.trim();

  // a reload signs a wallet session out; connecting the same wallet again derives the same address
  await signOut(page);
  await page.goto(url);
  await walletSignIn(page);
  await expect(page.getByTestId('p-deposit-address')).toHaveText(address);
  await page.getByTestId('p-demo-pay').click();
  await expect(page.getByTestId('p-submit')).toBeVisible();
  expect(errors).toEqual([]);
});
