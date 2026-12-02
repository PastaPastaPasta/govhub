// Edit Profile modal and avatar UX (drag-select safety, drag-and-drop & URL import with automatic 512-char encoding,
// live topbar + comment updates, and zero CSP violations). Runs offline in fixture mode.
import zlib from 'node:zlib';
import { expect, test, type Page } from '@playwright/test';
import { cspViolations, gotoFixtures, watchPage } from './helpers.ts';

const ORCHARD = '8410614191c3f2df69a224a1c34ebc745288700515fdece6ad3764bfc1c987fe';

/** Builds a valid RGB PNG of arbitrary size (deterministic colorful icon) for testing file drop & URL import. */
function makeSamplePng(width: number, height: number, compressLevel = 0): Buffer {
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
  const cx = width / 2;
  const cy = height / 2;
  const r = Math.min(width, height) * 0.35;
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const inCircle = dx * dx + dy * dy <= r * r;
      const p = row + 1 + x * 3;
      raw[p] = inCircle ? 255 : 0;
      raw[p + 1] = inCircle ? 255 : 141;
      raw[p + 2] = inCircle ? 255 : 228;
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

test.describe('Edit profile & avatar UX', () => {
  test('dragging to select text past the dialog edge never closes Edit Profile; a genuine backdrop click does', async ({ page }) => {
    const errors = await watchPage(page);
    await signInAsAliceOnProposal(page);
    const dialog = await openEditProfile(page);

    const urlInput = dialog.getByTestId('avatar-url-input');
    await urlInput.fill('https://example.org/very-long-avatar-path-for-drag-selection-test.png');

    const inputBox = (await urlInput.boundingBox())!;
    const dialogBox = (await dialog.boundingBox())!;

    // Drag left past the dialog's left edge onto the backdrop and release
    await page.mouse.move(inputBox.x + inputBox.width - 12, inputBox.y + inputBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(Math.max(4, dialogBox.x - 40), inputBox.y + inputBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(dialog).toBeVisible();

    // Drag right past the dialog's right edge onto the backdrop and release
    await page.mouse.move(inputBox.x + 12, inputBox.y + inputBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(dialogBox.x + dialogBox.width + 40, inputBox.y + inputBox.height / 2, { steps: 8 });
    await page.mouse.up();
    await expect(dialog).toBeVisible();

    // A genuine click that starts and ends on the backdrop closes the dialog
    await page.mouse.click(Math.max(4, dialogBox.x - 40), dialogBox.y + 40);
    await expect(dialog).toBeHidden();

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('dropping/choosing a 2 KB+ image encodes under 512 chars, previews live, updates topbar and open comments immediately, and can be removed', async ({ page }) => {
    const errors = await watchPage(page);
    await signInAsAliceOnProposal(page);
    const dialog = await openEditProfile(page);

    const png2k = makeSamplePng(32, 32, 0);
    expect(png2k.length).toBeGreaterThan(2000);

    // Choose the 2KB+ image via the file input inside the dropzone
    await dialog.getByTestId('avatar-file-input').setInputFiles({
      name: 'avatar.png',
      mimeType: 'image/png',
      buffer: png2k,
    });

    await expect(dialog.getByTestId('avatar-status')).toContainText(/Custom picture ready \(\d+ \/ 512 chars\)/);
    const previewImg = dialog.getByTestId('avatar-preview').locator('img.avatar');
    await expect(previewImg).toBeVisible();
    const previewInfo = await previewImg.evaluate((el: HTMLImageElement) => ({
      src: el.src,
      len: el.src.length,
      w: el.naturalWidth,
      h: el.naturalHeight,
    }));
    expect(previewInfo.len).toBeLessThanOrEqual(512);
    expect(previewInfo.w).toBeGreaterThan(0);
    expect(previewInfo.h).toBeGreaterThan(0);

    // Save profile and verify live update in topbar + already-open comment without reloading
    await dialog.getByRole('button', { name: /Save profile|Create profile/ }).click();
    await expect(dialog.getByText('Profile saved on Platform.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    const topImg = page.locator('#session-button img.avatar');
    await expect(topImg).toBeVisible();
    expect(await topImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);

    const aliceCommentImg = page.locator('.comment > article > .comment-head').filter({ hasText: 'alice.dash' }).first().locator('img.avatar');
    await expect(aliceCommentImg).toBeVisible();
    expect(await aliceCommentImg.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0);

    // Remove the picture and save: restores the identity pattern everywhere
    await openEditProfile(page);
    await dialog.getByTestId('avatar-remove').click();
    await expect(dialog.getByTestId('avatar-status')).toContainText('Using your identity pattern.');
    await dialog.getByRole('button', { name: /Save profile|Create profile/ }).click();
    await expect(dialog.getByText('Profile saved on Platform.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).click();

    await expect(page.locator('#session-button svg.avatar')).toBeVisible();
    await expect(page.locator('.comment > article > .comment-head').filter({ hasText: 'alice.dash' }).first().locator('svg.avatar')).toBeVisible();

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });

  test('URL import works for https:// images, oversized data: URIs, and SVGs, and reports CORS errors clearly', async ({ page }) => {
    const errors = await watchPage(page);
    const png2k = makeSamplePng(32, 32, 0);

    await page.route('https://avatars.example.test/ok.png', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'image/png',
        headers: { 'access-control-allow-origin': '*' },
        body: png2k,
      }),
    );
    await page.route('https://avatars.example.test/blocked.png', (route) => route.abort('failed'));

    await signInAsAliceOnProposal(page);
    const dialog = await openEditProfile(page);

    // 1. Load a 2KB+ https:// image URL -> fetched, encoded to <= 512 chars, previewed cleanly
    await dialog.getByTestId('avatar-url-input').fill('https://avatars.example.test/ok.png');
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-status')).toContainText(/Custom picture ready \(\d+ \/ 512 chars\)/);
    await expect(dialog.getByTestId('avatar-preview').locator('img.avatar')).toBeVisible();

    // 2. Host that blocks CORS -> actionable error message, existing preview preserved
    await dialog.getByTestId('avatar-url-input').fill('https://avatars.example.test/blocked.png');
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-error')).toContainText(/drop it here instead/i);

    // 3. Oversized 2KB+ data: URI -> auto-resized instead of silently truncated
    const hugeDataUri = `data:image/png;base64,${png2k.toString('base64')}`;
    expect(hugeDataUri.length).toBeGreaterThan(2500);
    await dialog.getByTestId('avatar-url-input').fill(hugeDataUri);
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-error')).toBeHidden();
    const len1 = await dialog.getByTestId('avatar-preview').locator('img.avatar').evaluate((el: HTMLImageElement) => el.src.length);
    expect(len1).toBeLessThanOrEqual(512);

    // 4. SVG data: URI -> rasterized to a supported <= 512-char data: image
    const svgUri = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" fill="#008de4"/><circle cx="32" cy="32" r="20" fill="#fff"/></svg>').toString('base64')}`;
    await dialog.getByTestId('avatar-url-input').fill(svgUri);
    await dialog.getByTestId('avatar-url-load').click();
    await expect(dialog.getByTestId('avatar-error')).toBeHidden();
    const svgConverted = await dialog.getByTestId('avatar-preview').locator('img.avatar').evaluate((el: HTMLImageElement) => ({
      src: el.src,
      w: el.naturalWidth,
    }));
    expect(svgConverted.src.length).toBeLessThanOrEqual(512);
    expect(svgConverted.src).toMatch(/^data:image\/(webp|png);base64,/);
    expect(svgConverted.w).toBeGreaterThan(0);

    expect(errors).toEqual([]);
    expect(await cspViolations(page)).toEqual([]);
  });
});
