// A tab opened before a deploy asks for code chunks the new deploy no longer has. Signed out, it reloads by itself, once; when the
// chunk is still missing after that, it says so with a Reload button. Signed in, it never reloads unasked (that would sign out).
import { expect, test, type Page } from '@playwright/test';
import { gotoFixtures } from './helpers.ts';

const CHUNK = /\/assets\/NewProposalPage-[^/]+\.js$/;

async function goCreateInApp(page: Page) {
  // client-side navigation: the page's chunk is fetched now, by the already running (old) app
  await page.getByTestId('nav-create').click();
}

test.describe('stale code chunks after a deploy', () => {
  test('signed out: one automatic reload, then a plain Reload; the page works once the chunk is there', async ({ page }) => {
    await gotoFixtures(page, '/');
    let blocked = true;
    await page.route(CHUNK, (r) => (blocked ? r.fulfill({ status: 404, body: 'gone' }) : r.continue()));
    let loads = 0;
    page.on('load', () => loads++);
    await goCreateInApp(page);
    // reloaded once by itself (still /create, still missing), then the plain message instead of a loop
    await expect(page.getByTestId('page-error')).toContainText('This page is out of date: Governance was updated while it was open.');
    await expect.poll(() => loads).toBe(1);
    await page.waitForTimeout(1500);
    expect(loads).toBe(1);
    await expect(page.getByTestId('stale-banner')).toBeVisible();
    await expect(page.getByTestId('stale-banner')).not.toContainText('sign in again');
    blocked = false;
    await page.getByTestId('stale-reload').click();
    await expect(page.getByTestId('p-signed-out')).toBeVisible();
  });

  test('signed in: no automatic reload; the banner says progress is saved and a sign-in is needed', async ({ page }) => {
    await gotoFixtures(page, '/');
    await page.getByTestId('session-button').click();
    await page.getByRole('button', { name: /^Alice$/ }).click();
    await expect(page.getByTestId('session-button')).not.toHaveText('Sign in');
    await page.route(CHUNK, (r) => r.fulfill({ status: 404, body: 'gone' }));
    let loads = 0;
    page.on('load', () => loads++);
    await goCreateInApp(page);
    await expect(page.getByTestId('stale-banner')).toContainText('Governance was updated.');
    await expect(page.getByTestId('stale-banner')).toContainText('you may need to sign in again');
    await expect(page.getByTestId('page-error')).toContainText('Reload the page to continue');
    await page.waitForTimeout(1500);
    expect(loads).toBe(0);
    await expect(page.getByTestId('session-button')).not.toHaveText('Sign in');
  });

  test('a network blip is not an update: no reload, no banner, and trying again works', async ({ page }) => {
    await gotoFixtures(page, '/');
    let down = true;
    await page.route(CHUNK, (r) => (down ? r.abort('internetdisconnected') : r.continue()));
    let loads = 0;
    page.on('load', () => loads++);
    await goCreateInApp(page);
    await expect(page.getByTestId('page-error')).toBeVisible();
    await page.waitForTimeout(1500);
    expect(loads).toBe(0);
    await expect(page.getByTestId('stale-banner')).toHaveCount(0);
    down = false;
    await page.getByTestId('page-error').getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('p-signed-out')).toBeVisible();
  });

  test('signed out with the sign-in sheet open: a URL-less (Safari) stale error in the same tick does not reload', async ({ page }) => {
    await gotoFixtures(page, '/');
    let loads = 0;
    page.on('load', () => loads++);
    // open the sheet and report the stale chunk in the same task, before React has rendered the open sheet
    await page.evaluate(() => {
      (document.querySelector('[data-testid=session-button]') as HTMLElement).click();
      const e = new Event('vite:preloadError', { cancelable: true }) as Event & { payload?: unknown };
      e.payload = new TypeError('Importing a module script failed.');
      window.dispatchEvent(e);
    });
    await expect(page.getByTestId('stale-banner')).toHaveCount(1);
    await page.waitForTimeout(1500);
    expect(loads).toBe(0);
  });
});

