// Someone who starts a proposal must be able to pay and submit it without being locked out by a sign-in switch: a Dash wallet sign-in
// stays signed in, pays with Dash Core, or by QR code from a recovery phrase made for that payment (saved first, never in the backup).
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

/** Saves the payment's recovery phrase: reads the 12 words and types back the two the page asks for. Returns the words. */
async function savePhrase(page: Page): Promise<string[]> {
  await expect(page.getByTestId('p-phrase')).toBeVisible();
  const words = (await page.getByTestId('p-phrase-words').locator('li').allTextContents()).map((w) => w.trim());
  expect(words).toHaveLength(12);
  // the words are hidden while two of them are asked for
  await page.getByTestId('p-phrase-next').click();
  await expect(page.getByTestId('p-phrase-words')).toHaveCount(0);
  const n = async (id: string) => Number((await page.getByTestId(id).locator('xpath=..').textContent())!.match(/Word (\d+)/)![1]) - 1;
  const a = await n('p-phrase-a');
  const b = await n('p-phrase-b');
  await expect(page.getByTestId('p-phrase-saved')).toBeDisabled();
  await page.getByTestId('p-phrase-a').fill(words[a]!);
  await page.getByTestId('p-phrase-b').fill('wrong');
  await expect(page.getByTestId('p-phrase-saved')).toBeDisabled();
  await page.getByTestId('p-phrase-b').fill(words[b]!);
  await page.getByTestId('p-phrase-saved').click();
  return words;
}

test.describe('paying without being locked out by a sign-in switch', () => {
  test('reproduces the report: another sign-in cannot open it, and the page says how to continue', async ({ page }) => {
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

  test('a Dash wallet sign-in stays signed in: it saves a recovery phrase for the payment, pays by QR code and submits', async ({ page }) => {
    const errors = await watchPage(page);
    await gotoFixtures(page, '/create?walletsim=1');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'wallet-pays-qr');
    // both ways are offered to every sign-in; nothing asks to sign out
    await expect(page.getByTestId('p-pay-core')).toBeVisible();
    await page.getByTestId('p-pay-browser').click();
    // no deposit address before the phrase is saved
    await expect(page.getByTestId('p-deposit-address')).toHaveCount(0);
    const download = page.waitForEvent('download');
    await page.getByTestId('p-phrase-download').click();
    const words = await savePhrase(page);
    const file = await (await download).path();
    expect((await import('node:fs')).readFileSync(file, 'utf8')).toContain(words.join(' '));
    // the change goes back to the address that pays unless the user enters one
    await expect(page.getByTestId('p-refund')).toHaveValue('');
    await expect(page.getByTestId('p-refund-payer')).toContainText('goes back to the address you pay from');
    await page.getByTestId('p-pay-start').click();
    await expect(page.getByTestId('p-deposit-address')).toBeVisible();
    // until the fee is paid, the words can be shown again
    await page.getByTestId('p-phrase-show-again').locator('summary').click();
    await expect(page.getByTestId('p-phrase-again-words').locator('li')).toHaveText(words);
    // the proposal backup never holds the phrase
    const backup = page.waitForEvent('download');
    await page.getByTestId('p-backup-download').click();
    const backupText = (await import('node:fs')).readFileSync((await (await backup).path())!, 'utf8');
    expect(backupText).not.toContain(words.slice(0, 3).join(' '));
    expect(backupText).not.toContain('"entropy"');
    expect(backupText).toContain('That phrase is not in this file');
    await page.getByTestId('p-demo-pay').click();
    await expect(page.getByTestId('p-submit')).toBeVisible();
    // the demo payment has no ordinary payer, so its change went to the phrase's own address: Submit says so and keeps the words
    await expect(page.getByTestId('p-phrase-leftover')).toContainText('Recover funds with the recovery phrase you saved');
    // still the same sign-in, and still its proposal
    await expect(page.getByTestId('session-button')).toContainText(/alice/i);
    expect(errors).toEqual([]);
  });

  test('a payment made with a saved phrase continues in a browser without it once those words are entered', async ({ page }) => {
    await gotoFixtures(page, '/create?walletsim=1');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'wallet-phrase-elsewhere');
    await page.getByTestId('p-pay-browser').click();
    const words = await savePhrase(page);
    await page.getByTestId('p-pay-start').click();
    const address = (await page.getByTestId('p-deposit-address').textContent())!.trim();
    // as if the backup was restored in another browser: the proposal is there, its phrase is not
    const id = new URL(page.url()).searchParams.get('d')!;
    await page.evaluate((k) => {
      const key = `govhub.proposalDraft.${k}`;
      const d = JSON.parse(localStorage.getItem(key)!);
      delete d.paymentPhrase;
      localStorage.setItem(key, JSON.stringify(d));
    }, id);
    await page.reload();
    await signInAs(page, /^Alice$/);
    await expect(page.getByTestId('p-phrase-enter')).toBeVisible();
    await page.getByTestId('p-phrase-input').fill('legal winner thank year wave sausage worth useful legal winner thank yellow');
    await page.getByTestId('p-phrase-continue').click();
    await expect(page.getByTestId('p-phrase-enter')).toContainText('not the recovery phrase this payment was made with');
    await page.getByTestId('p-phrase-input').fill(words.join(' '));
    await page.getByTestId('p-phrase-continue').click();
    await expect(page.getByTestId('p-deposit-address')).toHaveText(address);
  });

  test('a Dash wallet sign-in can pay with Dash Core, and leaving Dash Core asks first', async ({ page }) => {
    await gotoFixtures(page, '/create?walletsim=1');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'wallet-core');
    await page.getByTestId('p-pay-core').click();
    await expect(page.getByTestId('p-prepare')).toHaveText(/^gobject prepare 0 1 \d+ [0-9a-f]+$/);
    await page.getByTestId('p-pay-change').click();
    await expect(page.getByTestId('p-pay-change-confirm')).toContainText('Only choose another way if you have not run the gobject prepare command');
    await page.getByTestId('p-pay-change-confirm-yes').click();
    await expect(page.getByTestId('p-pay-browser')).toBeVisible();
  });

  test('a sign-in with its own recovery phrase pays from it as before: no extra phrase', async ({ page }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'own-phrase');
    await page.getByTestId('p-pay-browser').click();
    await expect(page.getByTestId('p-phrase')).toHaveCount(0);
    await expect(page.getByTestId('p-refund')).not.toHaveValue('');
    await page.getByTestId('p-pay-start').click();
    await expect(page.getByTestId('p-deposit-address')).toBeVisible();
  });
});
