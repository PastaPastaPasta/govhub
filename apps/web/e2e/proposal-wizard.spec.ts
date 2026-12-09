// The proposal-creation wizard end to end in fixture mode: a simulated payment and a simulated relay, everything else real (Core's
// rules on the exact bytes, the schedule, the backup file, the collateral transaction built and checked in the browser).
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, gotoFixtures, watchPage } from './helpers.ts';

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

/** Details, payments and review of a custom-URL proposal, up to the lock (step 4). */
async function toPayStep(page: Page, name: string) {
  await page.getByTestId('p-new').click();
  await fillDetails(page, name);
  await page.getByTestId('p-url-custom').check();
  await page.getByTestId('p-url').fill(`https://forum.example.org/t/${name}`);
  await page.getByTestId('p-next').click();
  await page.getByTestId('p-amount').fill('1');
  const first = page.getByTestId('p-first');
  const v = await first.locator('option:not([disabled])').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean)[0]);
  await first.selectOption(v!);
  await page.getByTestId('p-next').click();
  await page.getByTestId('p-lock').click();
  await expect(page.getByTestId('p-pay')).toBeVisible();
}

async function fillDetails(page: Page, name: string) {
  await page.getByTestId('p-name').fill(name);
  await page.getByTestId('p-address').fill('XdWkmFKNosQvS1iPdof7SVme5Gd2GDsa62');
}

test.describe('create a proposal (fixtures)', () => {
  test('details → payments → review → backup → pay in the browser → relay submits → live; resume from the backup', async ({ page }, info) => {
    const errors = await watchPage(page);
    await gotoFixtures(page, '/create');
    // proposals in progress are private to a sign-in: signed out, there is nothing to start or continue
    await expect(page.getByTestId('p-signed-out')).toBeVisible();
    await expect(page.getByTestId('p-cost')).toContainText('Cost: 1 DASH');
    await expect(page.getByTestId('p-new')).toHaveCount(0);
    await page.getByTestId('p-signin').click();
    await page.getByRole('button', { name: /^Alice$/ }).click();
    await expect(page.getByTestId('p-start')).toBeVisible();
    await page.getByTestId('p-new').click();

    // Details: Core's name rule and the address check, live
    await page.getByTestId('p-name').fill('bad name!');
    await page.getByTestId('p-name').blur();
    await expect(page.getByTestId('p-name-error')).toContainText('invalid characters');
    await fillDetails(page, 'govhub-wizard-demo');
    await expect(page.getByTestId('p-name-error')).toHaveCount(0);
    await expect(page.getByTestId('p-url-preview')).toContainText('https://gov.dashhq.org/p/');
    await expect(page.getByTestId('p-url-preview')).toContainText('/govhub-wizard-demo');
    await page.getByTestId('p-next').click();

    // Payments: superblock-aligned schedule, total, budget check
    await page.getByTestId('p-amount').fill('12.5');
    const first = page.getByTestId('p-first');
    const options = await first.locator('option:not([disabled])').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
    expect(options.length).toBeGreaterThan(3);
    await first.selectOption(options[1]!);
    await page.getByTestId('p-count').fill('3');
    await expect(page.getByTestId('p-total')).toHaveText('12.5 DASH × 3 = 37.5 DASH');
    await expect(page.getByTestId('p-summary').locator('.pw-dates li')).toHaveCount(3);
    await expect(page.getByTestId('p-deadline')).toContainText('Masternodes must vote yes before block');
    // more than a superblock can ever pay is refused
    await page.getByTestId('p-amount').fill('100000');
    await expect(page.getByTestId('p-amount-error')).toContainText('could never be paid');
    await page.getByTestId('p-amount').fill('12.5');
    await page.getByTestId('p-next').click();

    // Review: Core's checks on the exact bytes, the JSON, then lock
    await expect(page.getByTestId('p-core-ok')).toContainText("Passes Dash Core's proposal checks");
    // the data box says what it is and that nothing needs copying, before it is opened
    const data = page.getByTestId('p-data-details');
    await expect(data.locator('.pw-ref-l')).toHaveText('Show the proposal data Dash Core checks');
    await expect(data.locator('.pw-ref-sub')).toHaveText('Advanced · for reference only, nothing to fill in');
    await data.locator('summary').click();
    await expect(data.locator('summary')).toContainText('Hide the proposal data');
    await expect(data).toContainText("You don't need to copy or keep it.");
    await expect(data).toContainText('the backup file you save in the next step contains it');
    await expect(data.getByRole('button', { name: 'Copy the proposal data' })).toBeVisible();
    const json = await page.getByTestId('p-json').textContent();
    expect(JSON.parse(json!)).toMatchObject({ name: 'govhub-wizard-demo', payment_address: 'XdWkmFKNosQvS1iPdof7SVme5Gd2GDsa62', payment_amount: 12.5, type: 1 });
    expect(Object.keys(JSON.parse(json!))).toEqual(['end_epoch', 'name', 'payment_address', 'payment_amount', 'start_epoch', 'type', 'url']);
    // plain wording: confirming is the next step, not a problem to fix
    await expect(page.getByTestId('p-lock')).toHaveText('Confirm details and continue to payment');
    await expect(page.getByText('Next, these details are locked in for payment')).toBeVisible();
    await page.getByTestId('p-lock').click();

    // Pay: nothing before the backup
    await expect(page.getByTestId('p-pay')).toBeVisible();
    await expect(page.locator('#pw-pay-title')).toHaveText('Pay the fee');
    await expect(page.getByTestId('p-fee-recommended')).toHaveText('1.00001 DASH');
    await expect(page.getByTestId('p-fee-explain')).toHaveText('Total 1.00001 DASH: 1 DASH is burned, plus a tiny network fee.');
    await expect(page.getByTestId('p-pay-browser')).toHaveCount(0);
    const dl = page.waitForEvent('download');
    await page.getByTestId('p-backup-download').click();
    const backupPath = info.outputPath('backup-before-payment.json');
    await (await dl).saveAs(backupPath);
    const backup = JSON.parse(readFileSync(backupPath, 'utf8'));
    expect(backup.format).toBe('govhub-proposal-backup');
    expect(backup.commands.prepare).toMatch(/^gobject prepare 0 1 \d+ [0-9a-f]+$/);
    expect(backup.collateralTxid).toBeNull();
    expect(JSON.stringify(backup)).not.toMatch(/privateKey|phrase"/);
    const govHash: string = backup.govHash;

    await page.getByTestId('p-pay-browser').click();
    await expect(page.getByTestId('p-refund')).not.toHaveValue('');
    await page.getByTestId('p-pay-start').click();
    await expect(page.getByTestId('p-deposit-address')).toBeVisible();
    await expect(page.getByTestId('p-deposit-amount')).toHaveText('1.00001 DASH');
    // what to send, then where (QR and the pay-to address together), the change address last and never beside the pay-to one
    await expect(page.getByTestId('p-deposit-lead')).toHaveText('Send 1.00001 DASH to this one-time address');
    const order = await page.getByTestId('p-deposit-pay').evaluate((el) => [...el.querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid')));
    expect(order.indexOf('p-deposit-lead')).toBeLessThan(order.indexOf('p-deposit-address'));
    expect(order.indexOf('p-deposit-address')).toBeLessThan(order.indexOf('p-change-note'));
    expect(order.at(-1)).toBe('p-change-note');
    const payTo = (await page.getByTestId('p-deposit-address').textContent())!.trim();
    await expect(page.getByTestId('p-change-note')).toContainText('Any extra comes back to:');
    await expect(page.getByTestId('p-change-note')).not.toContainText(payTo);
    await expect(page.getByTestId('p-deposit-lead')).not.toContainText('comes back');
    await expect(page.locator('a[href^="dash:"]')).toHaveAttribute('href', /\?amount=1\.00001$/);
    await page.getByTestId('p-demo-pay').click();

    // Submit: confirmations, the relay holds it and sends it once the fee is ChainLocked, live at 6, seen by the network, on govhub → celebration
    await expect(page.getByTestId('p-submit')).toBeVisible();
    await expect(page.getByTestId('p-submit-cmd')).toHaveText(new RegExp(`^gobject submit 0 1 \\d+ [0-9a-f]+ [0-9a-f]{64}$`));
    await expect(page.getByTestId('p-stage-submitted')).toContainText(/holds it and sends it to the network once the fee is final|sent it to the network once the fee was final|Submitted by/);
    // the default path reads as handled; submitting with Dash Core is a fallback inside "If something goes wrong"
    await expect(page.getByTestId('p-next-note')).toHaveAttribute('data-tone', 'ok');
    await expect(page.getByTestId('p-next-note')).toContainText('You can close this page');
    await expect(page.getByTestId('p-core-submit')).toHaveCount(0);
    await expect(page.getByTestId('p-help').getByTestId('p-core-fallback')).toHaveCount(1);
    await expect(page.getByTestId('p-stage-confs')).toHaveAttribute('data-status', 'done', { timeout: 20_000 });
    await expect(page.getByTestId('p-live')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('p-stage-published')).toHaveAttribute('data-status', 'done');
    await expect(page.getByTestId('p-govhash')).toHaveText(govHash);
    await expect(page.getByTestId('p-view')).toHaveAttribute('href', new RegExp(`/p/h/${govHash}(\\?|$)`));
    // the owner's next step: the description editor, not the comments
    await expect(page.getByTestId('p-claim')).toHaveText('Write the description');
    await expect(page.getByTestId('p-claim')).toHaveAttribute('href', new RegExp(`/p/h/${govHash}(\\?[^#]*)?#describe$`));
    await expect(page.getByTestId('p-claim')).toHaveClass(/btn-primary/);
    await expect(page.getByTestId('p-view')).not.toHaveClass(/btn-primary/);

    // the updated backup carries the collateral; restoring it in a fresh browser resumes the same proposal
    await page.getByTestId('p-submit-details').locator('summary').click();
    const dl2 = page.waitForEvent('download');
    await page.getByTestId('p-backup-download').click();
    const paidPath = info.outputPath('backup-paid.json');
    await (await dl2).saveAs(paidPath);
    const paid = JSON.parse(readFileSync(paidPath, 'utf8'));
    expect(paid.collateralTxid).toMatch(/^[0-9a-f]{64}$/);
    expect(paid.commands.submit).toContain(paid.collateralTxid);

    await page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith('govhub.proposalDraft.')) localStorage.removeItem(k);
    });
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await expect(page.getByTestId('p-drafts')).toHaveCount(0);
    await page.getByTestId('p-restore-file').setInputFiles(paidPath);
    await expect(page.getByTestId('p-wizard')).toHaveAttribute('data-stage', /submit|done/);
    await expect(page.getByTestId('p-govhash')).toHaveText(govHash);

    // an altered backup is refused
    const tampered = info.outputPath('tampered.json');
    const t = JSON.parse(readFileSync(backupPath, 'utf8'));
    t.draft.lock.time += 1;
    writeFileSync(tampered, JSON.stringify(t));
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await page.getByTestId('p-restore-file').setInputFiles(tampered);
    await expect(page.getByTestId('p-restore-error')).toContainText('altered');

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('pay with Dash Core: the exact prepare command, and a txid that does not pay this proposal is refused', async ({ page }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await page.getByTestId('p-new').click();
    await fillDetails(page, 'core-path-demo');
    await page.getByTestId('p-url-custom').check();
    await page.getByTestId('p-url').fill('https://forum.example.org/t/core-path-demo');
    await page.getByTestId('p-next').click();
    await page.getByTestId('p-amount').fill('1');
    const first = page.getByTestId('p-first');
    const v = await first.locator('option:not([disabled])').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean)[0]);
    await first.selectOption(v!);
    await page.getByTestId('p-next').click();
    await page.getByTestId('p-lock').click();
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-core').click();
    await expect(page.getByTestId('p-prepare')).toHaveText(/^gobject prepare 0 1 \d+ [0-9a-f]+$/);
    await page.getByTestId('p-txid').fill('ab'.repeat(32));
    await page.getByTestId('p-txid-check').click();
    await expect(page.getByText('No DAPI node knows this transaction yet')).toBeVisible();
    await expect(page.getByTestId('p-wizard')).toHaveAttribute('data-stage', 'pay');
  });

  test('mobile width: the steps and fields fit', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 800 });
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await page.getByTestId('p-new').click();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await expect(page.getByTestId('p-name')).toBeVisible();
  });

  test('after sign-out nothing in progress shows or can be changed; another sign-in never sees it', async ({ page }) => {
    const errors = await watchPage(page);
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await page.getByTestId('p-new').click();
    await fillDetails(page, 'alice-private-draft');
    const url = page.url();
    expect(url).toMatch(/[?&]d=/);

    await signOut(page);
    await expect(page.getByTestId('p-signed-out')).toBeVisible();
    await expect(page.getByTestId('p-wizard')).toHaveCount(0);
    await expect(page.getByTestId('p-name')).toHaveCount(0);
    await expect(page.getByText('alice-private-draft')).toHaveCount(0);
    // the list and a direct link stay closed too, also after a reload
    await page.goto(url);
    await expect(page.getByTestId('p-signed-out')).toBeVisible();
    await expect(page.getByText('alice-private-draft')).toHaveCount(0);
    await gotoFixtures(page, '/create');
    await expect(page.getByTestId('p-drafts')).toHaveCount(0);
    await expect(page.getByText('alice-private-draft')).toHaveCount(0);

    // another identity in the same browser sees neither the list entry nor the draft behind the link
    await signInAs(page, /Moderator/);
    await expect(page.getByTestId('p-start')).toBeVisible();
    await expect(page.getByText('alice-private-draft')).toHaveCount(0);
    await page.goto(url);
    await signInAs(page, /Moderator/);
    await expect(page.getByTestId('p-not-yours')).toBeVisible();
    await expect(page.getByTestId('p-name')).toHaveCount(0);
    await expect(page.getByText('alice-private-draft')).toHaveCount(0);

    // its owner gets it back
    await signOut(page);
    await signInAs(page, /^Alice$/);
    await expect(page.getByTestId('p-name')).toHaveValue('alice-private-draft');
    expect(errors).toEqual([]);
  });

  test('Pay the fee: Back to Review until the fee transaction exists, with a warning first once a way to pay started', async ({ page }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'back-to-review');
    await expect(page.getByTestId('p-pay-final')).toHaveText("After you pay, the proposal can't be edited. To change anything, go back to Review now.");

    // nothing started: straight back, with what was typed kept
    await page.getByTestId('p-pay-back').click();
    await expect(page.getByTestId('p-wizard')).toHaveAttribute('data-stage', 'edit');
    await expect(page.getByTestId('p-review')).toContainText('back-to-review');
    await page.getByTestId('p-lock').click();
    await expect(page.getByTestId('p-pay')).toBeVisible();
    // the old backup held the old lock: a new one is asked for
    await expect(page.locator('#pw-backup-title')).toHaveText('First, save a backup');

    // a deposit address was shown: asks first, then goes back
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-browser').click();
    await page.getByTestId('p-pay-start').click();
    await expect(page.getByTestId('p-deposit-address')).toBeVisible();
    await page.getByTestId('p-pay-back').click();
    await expect(page.getByTestId('p-pay-back-confirm')).toContainText('Only go back if you have not sent anything to');
    await page.getByRole('button', { name: 'Stay here' }).click();
    await expect(page.getByTestId('p-deposit-address')).toBeVisible();
    await page.getByTestId('p-pay-back').click();
    await page.getByTestId('p-pay-back-confirm-yes').click();
    await expect(page.getByTestId('p-review')).toBeVisible();
    await page.getByTestId('p-lock').click();

    // once paid, there is no way back
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-browser').click();
    await page.getByTestId('p-pay-start').click();
    await page.getByTestId('p-demo-pay').click();
    await expect(page.getByTestId('p-submit')).toBeVisible();
    await expect(page.getByTestId('p-pay-back')).toHaveCount(0);
    await expect(page.getByTestId('p-review')).toHaveCount(0);
  });

  test('two tabs: a stale tab never revives an old lock, and a deposit address another tab showed stays reserved', async ({ page, context }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'two-tabs');
    const url = page.url();
    const other = await context.newPage();
    await gotoFixtures(other, `/create?${url.split('?')[1]!.replace(/&?fixtures=1/, '')}`);
    await signInAs(other, /^Alice$/);
    await expect(other.getByTestId('p-pay')).toBeVisible();

    // tab 1 shows a deposit address; tab 2 (stale: no payment yet) goes back to Review
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-browser').click();
    await page.getByTestId('p-pay-start').click();
    const shown = (await page.getByTestId('p-deposit-address').textContent())!.trim();
    await other.getByTestId('p-pay-back').click();
    await expect(other.getByTestId('p-review')).toBeVisible();
    const stored = await other.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('govhub.proposalDraft.')).map((k) => JSON.parse(localStorage.getItem(k)!)));
    expect(stored).toHaveLength(1);
    expect(stored[0].lock).toBeUndefined();
    expect(stored[0].retiredDeposits).toEqual([shown]);

    // tab 1 still holds the old lock: its next save is refused instead of bringing it back
    await page.getByTestId('p-backup-download').click();
    await expect(page.getByRole('alert').filter({ hasText: 'changed in another tab or window' })).toBeVisible();
    const after = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('govhub.proposalDraft.')).map((k) => JSON.parse(localStorage.getItem(k)!)));
    expect(after[0].lock).toBeUndefined();
  });

  test('a save that would drop a deposit recorded elsewhere is refused, and Back stays blocked', async ({ page }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'stale-deposit');
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-browser').click();
    await page.getByTestId('p-pay-start').click();
    await expect(page.getByTestId('p-deposit-address')).toBeVisible();
    // another tab recorded a payment to the deposit address
    await page.evaluate(() => {
      const k = Object.keys(localStorage).find((x) => x.startsWith('govhub.proposalDraft.'))!;
      const d = JSON.parse(localStorage.getItem(k)!);
      d.payment.funding.deposits = [{ txid: 'cd'.repeat(32), vout: 0, value: '50000000', confirmed: false }];
      localStorage.setItem(k, JSON.stringify(d));
    });
    await page.getByTestId('p-pay-back').click();
    await page.getByTestId('p-pay-back-confirm-yes').click();
    await expect(page.getByRole('alert').filter({ hasText: 'arrived in another tab or window' })).toBeVisible();
    const stored = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find((x) => x.startsWith('govhub.proposalDraft.'))!)!));
    expect(stored.lock).toBeDefined();
    expect(stored.payment.funding.deposits).toHaveLength(1);
  });

  test('discard a proposal in progress: confirm first, keyboard only, only your own, never once paid', async ({ page }) => {
    const errors = await watchPage(page);
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    // three drafts: two being written, one paid
    for (const name of ['discard-me', 'keep-me']) {
      await page.getByTestId('p-new').click();
      await fillDetails(page, name);
      await page.getByRole('link', { name: '← All proposals in progress' }).click();
    }
    await toPayStep(page, 'paid-one');
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-browser').click();
    await page.getByTestId('p-pay-start').click();
    await page.getByTestId('p-demo-pay').click();
    await expect(page.getByTestId('p-submit')).toBeVisible();
    await page.getByRole('link', { name: '← All proposals in progress' }).click();

    const item = (name: string) => page.getByTestId('p-draft').filter({ hasText: name });
    await expect(page.getByTestId('p-draft')).toHaveCount(3);
    // once the fee is paid there is nothing to discard: this record finishes the proposal
    await expect(item('paid-one').getByTestId('p-discard')).toHaveCount(0);

    // keyboard: the button is named after the proposal; Escape and "Keep it" cancel and return focus
    const discard = page.getByRole('button', { name: 'Discard discard-me' });
    await discard.focus();
    await page.keyboard.press('Enter');
    const confirm = page.getByTestId('p-discard-confirm');
    await expect(confirm).toHaveAccessibleName(/Discard “discard-me”\? It is deleted from this browser/);
    await expect(page.getByTestId('p-discard-no')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(discard).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(discard).toBeFocused();
    await expect(page.getByTestId('p-draft')).toHaveCount(3);

    // confirm: only that draft goes, the status says so, focus lands on the list
    await page.keyboard.press('Enter');
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('p-discard-yes')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('p-draft')).toHaveCount(2);
    await expect(item('discard-me')).toHaveCount(0);
    await expect(item('keep-me')).toHaveCount(1);
    await expect(page.getByTestId('p-discarded')).toHaveText('Discarded “discard-me”.');
    await expect(page.getByRole('heading', { name: 'Continue' })).toBeFocused();
    await page.reload();
    await signInAs(page, /^Alice$/);
    await expect(item('discard-me')).toHaveCount(0);
    await expect(item('keep-me')).toHaveCount(1);

    // another identity sees no discard buttons for Alice's drafts (it sees none of them)
    await page.getByTestId('session-button').click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByTestId('p-discard')).toHaveCount(0);
    await signInAs(page, /Moderator/);
    await expect(page.getByTestId('p-draft')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('a discard refused because money arrived meanwhile says why and keeps keyboard focus', async ({ page }) => {
    await gotoFixtures(page, '/create');
    await signInAs(page, /^Alice$/);
    await toPayStep(page, 'money-arrives');
    await page.getByTestId('p-backup-download').click();
    await page.getByTestId('p-pay-browser').click();
    await page.getByTestId('p-pay-start').click();
    await expect(page.getByTestId('p-deposit-address')).toBeVisible();
    await page.getByRole('link', { name: '← All proposals in progress' }).click();
    await page.getByRole('button', { name: 'Discard money-arrives' }).click();
    await expect(page.getByTestId('p-discard-confirm')).toContainText('If you sent money to its payment address, keep it instead');
    // another tab recorded a payment before the confirm
    await page.evaluate(() => {
      const k = Object.keys(localStorage).find((x) => x.startsWith('govhub.proposalDraft.'))!;
      const d = JSON.parse(localStorage.getItem(k)!);
      d.payment.funding.deposits = [{ txid: 'cd'.repeat(32), vout: 0, value: '150000000', confirmed: true }];
      localStorage.setItem(k, JSON.stringify(d));
    });
    await page.getByTestId('p-discard-yes').focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('p-discard-error')).toHaveText("It can't be discarded: money for it is on its way, so it is kept.");
    await expect(page.getByTestId('p-discard-yes')).toHaveCount(0);
    await expect(page.getByTestId('p-discard-no')).toHaveText('OK');
    await expect(page.getByTestId('p-discard-no')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('p-discard-confirm')).toHaveCount(0);
    await expect(page.getByTestId('p-draft').filter({ hasText: 'money-arrives' }).locator('button.choice')).toBeFocused();
    await expect(page.getByTestId('p-discard')).toHaveCount(0);
  });
});

