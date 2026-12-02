import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AVATAR_MAX_CHARS,
  bytesToHex,
  dhashFromRgba,
  dhashMatch,
  hammingDistance,
  importAvatarUrl,
  isAvatarDataUri,
  isExternalAvatarUrl,
  stripPngMetadata,
  stripWebpMetadata,
} from './avatarImage.ts';

function chunk4(fourcc: string, data: Uint8Array): Uint8Array {
  const pad = data.length & 1;
  const out = new Uint8Array(8 + data.length + pad);
  for (let i = 0; i < 4; i++) out[i] = fourcc.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, data.length, true);
  out.set(data, 8);
  return out;
}

function makeWebp(chunks: Uint8Array[]): Uint8Array {
  const body = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(12 + body);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  new DataView(out.buffer).setUint32(4, 4 + body, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  let off = 12;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  new DataView(out.buffer).setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dHash semantic hashing and Hamming distance', () => {
  it('computes deterministic horizontal gradient bits (left > right) for both CocoaImageDHash and DET modes', () => {
    // 9x9 image where brightness strictly decreases left -> right on every row => all 64 bits = 1 (0xff * 8)
    const dec = new Uint8ClampedArray(9 * 9 * 4);
    for (let y = 0; y < 9; y++) {
      for (let x = 0; x < 9; x++) {
        const v = 250 - x * 25;
        const i = (y * 9 + x) * 4;
        dec[i] = v;
        dec[i + 1] = v;
        dec[i + 2] = v;
        dec[i + 3] = 255;
      }
    }
    const hCocoa = dhashFromRgba(dec, 9, 9, 'cocoa');
    expect(bytesToHex(hCocoa)).toBe('ffffffffffffffff');

    // Strictly increasing left -> right => all 64 bits = 0
    const inc = new Uint8ClampedArray(9 * 8 * 4);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 9; x++) {
        const v = x * 25;
        const i = (y * 9 + x) * 4;
        inc[i] = v;
        inc[i + 1] = v;
        inc[i + 2] = v;
        inc[i + 3] = 255;
      }
    }
    const hDet = dhashFromRgba(inc, 9, 8, 'det');
    expect(bytesToHex(hDet)).toBe('0000000000000000');
    expect(hammingDistance(hCocoa, hDet)).toBe(64);
    expect(hammingDistance(hCocoa, hCocoa)).toBe(0);
  });

  it('picks the closer distance between CocoaImageDHash (mobile) and DET variants', () => {
    const cocoa = new Uint8Array([0xff, 0, 0, 0, 0, 0, 0, 0]);
    const det = new Uint8Array([0xfe, 0, 0, 0, 0, 0, 0, 0]);
    const expected = new Uint8Array([0xfe, 0, 0, 0, 0, 0, 0, 0]);
    expect(dhashMatch({ cocoa, det }, expected)).toEqual({ distance: 0, actual: det });
  });
});

describe('isAvatarDataUri & isExternalAvatarUrl', () => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('accepts valid raster data: image URIs within 2,048 chars and rejects truncated base64', () => {
    expect(AVATAR_MAX_CHARS).toBe(2048);
    expect(isAvatarDataUri(tinyPng)).toBe(true);
    expect(isAvatarDataUri(`data:image/webp;base64,${'A'.repeat(1600)}`)).toBe(true);
    // Truncated at 512 chars leaves 490 base64 chars (490 % 4 === 2) -> rejected
    expect(isAvatarDataUri(`data:image/png;base64,${'A'.repeat(490)}`)).toBe(false);
    // Over 2,048 chars -> rejected
    expect(isAvatarDataUri(`data:image/png;base64,${'A'.repeat(2048)}`)).toBe(false);
    expect(isAvatarDataUri('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(false);
  });

  it('accepts https:// URLs within 2,048 chars and rejects insecure/invalid schemes', () => {
    expect(isExternalAvatarUrl('https://avatars.example.org/bob.png')).toBe(true);
    expect(isExternalAvatarUrl('http://localhost:4317/a.png')).toBe(true);
    expect(isExternalAvatarUrl('http://example.org/a.png')).toBe(false);
    expect(isExternalAvatarUrl('javascript:alert(1)')).toBe(false);
    expect(isExternalAvatarUrl(`https://example.org/${'a'.repeat(2050)}`)).toBe(false);
  });
});

describe('stripWebpMetadata & stripPngMetadata', () => {
  it('strips VP8X and ICCP from opaque WebP to emit minimal RIFF/WEBP + VP8', () => {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x20;
    const iccp = new Uint8Array(456).fill(0x42);
    const vp8 = new Uint8Array(120).fill(0x11);
    const raw = makeWebp([chunk4('VP8X', vp8x), chunk4('ICCP', iccp), chunk4('VP8 ', vp8)]);
    const stripped = stripWebpMetadata(raw);

    expect(stripped.length).toBe(12 + 8 + 120);
    expect(String.fromCharCode(...stripped.slice(12, 16))).toBe('VP8 ');
  });

  it('keeps VP8X (with metadata flags cleared) and ALPH when alpha is present', () => {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x20 | 0x10 | 0x08 | 0x04;
    const raw = makeWebp([chunk4('VP8X', vp8x), chunk4('ICCP', new Uint8Array(300)), chunk4('ALPH', new Uint8Array(40)), chunk4('VP8 ', new Uint8Array(90))]);
    const stripped = stripWebpMetadata(raw);
    expect(String.fromCharCode(...stripped.slice(12, 16))).toBe('VP8X');
    expect(stripped[20]).toBe(0x10);
  });

  it('strips ancillary PNG chunks while keeping critical chunks', () => {
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = makePngChunk('IHDR', new Uint8Array(13));
    const iccp = makePngChunk('iCCP', new Uint8Array(200));
    const idat = makePngChunk('IDAT', new Uint8Array(30));
    const iend = makePngChunk('IEND', new Uint8Array(0));
    const full = new Uint8Array(sig.length + ihdr.length + iccp.length + idat.length + iend.length);
    let off = 0;
    for (const part of [sig, ihdr, iccp, idat, iend]) {
      full.set(part, off);
      off += part.length;
    }
    expect(stripPngMetadata(full).length).toBe(sig.length + ihdr.length + idat.length + iend.length);
  });
});

describe('importAvatarUrl validation and fetch errors', () => {
  it('rejects empty, malformed, non-https, oversized URLs, and non-image data URIs', async () => {
    await expect(importAvatarUrl('   ')).rejects.toThrow(/Paste an image URL/);
    await expect(importAvatarUrl('not a url')).rejects.toThrow(/valid https:\/\//);
    await expect(importAvatarUrl('http://example.com/a.png')).rejects.toThrow(/Only https:\/\//);
    await expect(importAvatarUrl(`https://example.com/${'a'.repeat(2050)}`)).rejects.toThrow(/2048/);
    await expect(importAvatarUrl('data:text/html,<b>hi</b>')).rejects.toThrow(/not an image/);
  });

  it('gives an actionable fallback message when a host blocks CORS or returns non-image content', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(importAvatarUrl('https://example.com/pic.png')).rejects.toThrow(/drop the image file here instead/i);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not found', { status: 404 })));
    await expect(importAvatarUrl('https://example.com/pic.png')).rejects.toThrow(/HTTP 404/);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    await expect(importAvatarUrl('https://example.com/pic.png')).rejects.toThrow(/did not return an image/);
  });
});
