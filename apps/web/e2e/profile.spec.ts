// DashPay profile editing & avatar UX: drag-select dialog safety, external https:// avatar URLs with semantic hash (dHash)
// verification (including re-encoded matches & tampered mismatches), drag-and-drop inline encoding within 2,048 chars,
// live topbar + comment updates, and zero CSP violations. Runs offline in fixture mode.
import zlib from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, gotoFixtures, watchPage } from './helpers.ts';

const ORCHARD = '8410614191c3f2df69a224a1c34ebc745288700515fdece6ad3764bfc1c987fe';

/** Builds a valid RGB PNG with distinct visual patterns ('circle' vs 'bars') so dHash differentiates them cleanly. */
function makePatternPng(width: number, height: number, pattern: 'circle' | 'bars', compressLevel = 0): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 3;
      if (pattern === 'circle') {
        // Left-to-right bright-to-dark diagonal gradient + centered white disk
        const grad = Math.round(230 * (1 - x / width));
        const dx = x - width * 0.35;
        const dy = y - height * 0.4;
        const hit = dx * dx + dy * dy <= (width * 0.28) ** 2;
        raw[p] = hit ? 255 : Math.round(grad * 0.2);
        raw[p + 1] = hit ? 255 : Math.round(grad * 0.65);
        raw[p + 2] = hit ? 255 : grad;
      } else {
        // Opposite gradient (dark-to-bright left-to-right) + high-contrast horizontal bars => ~50+ bit Hamming distance
        const grad = Math.round(240 * (x / width));
        const stripe = Math.floor((y / height) * 6) % 2 === 0;
        raw[p] = stripe ? grad : 255 - grad;
        raw[p + 1] = stripe ? 30 : 210;
        raw[p + 2] = stripe ? 20 : 40;
      }
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: compressLevel })), chunk('IEND', Buffer.alloc(0))]);
}

async function signInAsAliceOnProposal(page: Page) {
  await gotoFixtures(page, `/p/h/${ORCHARD}`);
  await expect(page.locator('.comment').first()).toBeVisible();
  await page.getByTestId('session-button').click();
  await page.getByRole('button', { name: 'Alice', exact: true }).click();
  await expect(page.getByTestId('session-name')).toBeVisible();
}

async function openEditProfile(page: Page) {
  await page.getByTestId('session-button').click();
  await page.getByRole('button', { name: 'Edit profile' }).click();
  const dialog = page.locator('dialog.dialog');
  await expect(dialog).toBeVisible();
  return dialog;
}

test.describe('DashPay profile & semantic-hash avatar UX', () => {
  test('dragging to select text past the dialog edge never closes Edit Profile; a genuine backdrop click does', async ({ page }) => {
    const errors = await watchPage(page);
    await signInAsAliceOnProposal(page);
    const dialog = await openEditProfile(page);

    const urlInput = dialog.getByTestId('avatar-url-input');
    await urlInput.fill('https://example.org/very-long-avatar-path-for-drag-selection-test.png');

    const inputBox = (await urlInput.boundingBox())!;
    const dialogBox = (await dialog.boundingBox())!;

    await page.mouse.move(inputBox.x + inputBox.width - 12, inputBox.y + inputBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(Math.max(4, dialogBox.x - 40), inputBox.y + inputBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(dialog).toBeVisible();

    await page.mouse.move(inputBox.x + 12, inputBox.y + inputBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(dialogBox.x + dialogBox.width + 40, inputBox.y + inputBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(dialog).toBeVisible();

    await page.mouse.click(Math.max(4, dialogBox.x - 40), dialogBox.y + 40);
    await expect(dialog).toBeHidden();

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('external https:// DashPay avatar is semantic-hash (dHash) verified, survives re-encoding, and blocks swapped images', async ({ page }) => {
    const errors = await watchPage(page);
    const circleHi = makePatternPng(64, 64, 'circle', 0);
    const circleResized = makePatternPng(32, 32, 'circle', 9); // different bytes/SHA-256, same image!
    const swapped = makePatternPng(64, 64, 'bars', 0); // completely different visual image!

    let serveBody = circleHi;
    await page.route('https://avatars.example.test/alice.png*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'image/png',
        headers: { 'access-control-allow-origin': '*' },
        body: serveBody,
      }),
    );
    await page.route('https://avatars.example.test/blocked.png', (route) => route.abort('failed'));

    await signInAsAliceOnProposal(page);
    const dialog = await openEditProfile(page);

    // 1. Load external https:// URL -> computes dHash & saves external URL to DashPay profile
    await dialog.getByTestId('avatar-url-input').fill('https://avatars.example.test/alice.png');
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-url-input')).toHaveValue('');
    await expect(dialog.getByTestId('avatar-status')).toContainText('External picture from avatars.example.test');
    await expect(dialog.getByTestId('avatar-dhash')).toContainText(/Semantic hash \(dHash\) [0-9a-f]{16}/);

    await dialog.getByRole('button', { name: /Save profile|Create profile/ }).click();
    await expect(dialog.getByText('DashPay profile saved on Platform.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    // Topbar + open comment both show the verified external image immediately
    const topWrap = page.locator('#session-button .avatar-wrap');
    await expect(topWrap).toHaveAttribute('data-avatar-verify', 'verified');
    await expect(topWrap.locator('img.avatar')).toBeVisible();

    const aliceCommentWrap = page.locator('.comment > article > .comment-head').filter({ hasText: 'alice.dash' }).first().locator('.avatar-wrap');
    await expect(aliceCommentWrap).toHaveAttribute('data-avatar-verify', 'verified');
    await expect(aliceCommentWrap.locator('img.avatar')).toBeVisible();

    // 2. Host re-encodes/resizes the same image (different SHA-256, same dHash): still verifies and displays!
    serveBody = circleHi;
    await openEditProfile(page);
    await dialog.getByTestId('avatar-url-input').fill('https://avatars.example.test/alice.png?v=resized');
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-url-input')).toHaveValue('');
    await expect(dialog.getByTestId('avatar-dhash')).toContainText(/Semantic hash \(dHash\) [0-9a-f]{16}/);
    // Swap server to re-encoded/resized copy before saving so verification sees different SHA-256 bytes, same image
    serveBody = circleResized;
    await dialog.getByRole('button', { name: /Save profile|Create profile/ }).click();
    await expect(dialog.getByText('DashPay profile saved on Platform.')).toBeVisible();
    await expect(dialog.getByTestId('avatar-dhash')).toContainText(/Semantic hash verified/);
    await expect(dialog.getByTestId('avatar-preview').locator('.avatar-wrap')).toHaveAttribute('data-avatar-verify', 'verified');
    await expect(dialog.getByTestId('avatar-preview').locator('img.avatar')).toBeVisible();

    // 3. Host blocks CORS -> clear fallback message
    await dialog.getByTestId('avatar-url-input').fill('https://avatars.example.test/blocked.png');
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-error')).toContainText(/drop the image file here instead/i);
    await dialog.getByRole('button', { name: 'Close' }).click();

    // 4. Simulate external host swapping the image after saving (different URL cache key via fresh load of mismatch):
    // Load 'alice.png?v=swap' when server serves circleHi, save it, then swap server to 'bars' and verify mismatch!
    serveBody = circleHi;
    await openEditProfile(page);
    await dialog.getByTestId('avatar-url-input').fill('https://avatars.example.test/alice.png?v=swap');
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-url-input')).toHaveValue('');
    await expect(dialog.getByTestId('avatar-status')).toContainText('External picture from avatars.example.test');
    // Before saving, swap the server to return a totally different image when Avatar verifies it!
    serveBody = swapped;
    await dialog.getByRole('button', { name: /Save profile|Create profile/ }).click();
    await expect(dialog.getByText('DashPay profile saved on Platform.')).toBeVisible();
    await expect(dialog.getByTestId('avatar-status')).toContainText(/no longer matches its DashPay semantic hash/i);
    await expect(dialog.getByTestId('avatar-dhash')).toContainText(/dHash mismatch/i);
    await dialog.getByRole('button', { name: 'Close' }).click();

    // Topbar & comment refuse to display the swapped image and fall back to Identicon with mismatch marker
    await expect(page.locator('#session-button .avatar-wrap')).toHaveAttribute('data-avatar-verify', 'mismatch');
    await expect(page.locator('#session-button img.avatar')).toHaveCount(0);
    await expect(page.locator('#session-button svg.avatar')).toBeVisible();

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('dropping/choosing a file encodes inline within 2,048 chars with dHash, updates topbar and comments live, and can be removed', async ({ page }) => {
    const errors = await watchPage(page);
    await signInAsAliceOnProposal(page);
    const dialog = await openEditProfile(page);

    const png = makePatternPng(64, 64, 'circle', 0);
    expect(png.length).toBeGreaterThan(2000);

    await dialog.getByTestId('avatar-file-input').setInputFiles({
      name: 'avatar.png',
      mimeType: 'image/png',
      buffer: png,
    });

    await expect(dialog.getByTestId('avatar-status')).toContainText(/Inline picture ready \(\d+ \/ 2048 chars\)/);
    await expect(dialog.getByTestId('avatar-dhash')).toContainText(/Semantic hash \(dHash\) [0-9a-f]{16}/);
    const previewImg = dialog.getByTestId('avatar-preview').locator('img.avatar');
    await expect(previewImg).toBeVisible();
    const info = await previewImg.evaluate((el: HTMLImageElement) => ({ len: el.src.length, w: el.naturalWidth, h: el.naturalHeight }));
    expect(info.len).toBeLessThanOrEqual(2048);
    expect(info.w).toBeGreaterThan(0);

    await dialog.getByRole('button', { name: /Save profile|Create profile/ }).click();
    await expect(dialog.getByText('DashPay profile saved on Platform.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    await expect(page.locator('#session-button .avatar-wrap')).toHaveAttribute('data-avatar-verify', 'verified');
    await expect(page.locator('#session-button img.avatar')).toBeVisible();
    const commentWrap = page.locator('.comment > article > .comment-head').filter({ hasText: 'alice.dash' }).first().locator('.avatar-wrap');
    await expect(commentWrap).toHaveAttribute('data-avatar-verify', 'verified');
    await expect(commentWrap.locator('img.avatar')).toBeVisible();

    // Remove picture -> restores identity pattern everywhere
    await openEditProfile(page);
    await dialog.getByTestId('avatar-remove').click();
    await expect(dialog.getByTestId('avatar-status')).toContainText('Using your identity pattern.');
    await dialog.getByRole('button', { name: /Save profile|Create profile/ }).click();
    await expect(dialog.getByText('DashPay profile saved on Platform.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    await expect(page.locator('#session-button svg.avatar')).toBeVisible();
    await expect(page.locator('.comment > article > .comment-head').filter({ hasText: 'alice.dash' }).first().locator('svg.avatar')).toBeVisible();

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });
});
