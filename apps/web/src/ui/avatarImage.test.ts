import { afterEach, describe, expect, it, vi } from 'vitest';
import { AVATAR_MAX_CHARS, importAvatarUrl, isAvatarDataUri, stripPngMetadata, stripWebpMetadata } from './avatarImage.ts';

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
  // 4-byte CRC left as zeros (stripPngMetadata preserves chunk bytes verbatim)
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('isAvatarDataUri', () => {
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

  it('accepts valid raster data: image URIs within 512 chars', () => {
    expect(isAvatarDataUri(tinyPng)).toBe(true);
    expect(isAvatarDataUri(`data:image/webp;base64,${'A'.repeat(488)}`)).toBe(true);
    expect(isAvatarDataUri(`data:image/jpeg;base64,${'A'.repeat(486)}==`)).toBe(true);
    expect(isAvatarDataUri(`data:image/gif;base64,${'A'.repeat(487)}=`)).toBe(true);
  });

  it('rejects strings over 512 chars and truncated base64 payloads', () => {
    // 512-char truncation of a larger PNG leaves 490 base64 chars (490 % 4 === 2)
    expect(isAvatarDataUri(`data:image/png;base64,${'A'.repeat(AVATAR_MAX_CHARS - 'data:image/png;base64,'.length)}`)).toBe(false);
    // 512-char truncation of a larger WebP leaves 489 base64 chars (489 % 4 === 1)
    expect(isAvatarDataUri(`data:image/webp;base64,${'A'.repeat(AVATAR_MAX_CHARS - 'data:image/webp;base64,'.length)}`)).toBe(false);
    // Over 512 chars even with valid mod-4 base64
    expect(isAvatarDataUri(`data:image/png;base64,${'A'.repeat(492)}`)).toBe(false);
    // Misplaced padding
    expect(isAvatarDataUri('data:image/png;base64,AA=A')).toBe(false);
    expect(isAvatarDataUri('data:image/png;base64,A===')).toBe(false);
  });

  it('rejects SVGs, external URLs, and non-image data URIs', () => {
    expect(isAvatarDataUri('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=')).toBe(false);
    expect(isAvatarDataUri('https://avatars.example.org/bob.png')).toBe(false);
    expect(isAvatarDataUri('data:text/plain;base64,SGVsbG8=')).toBe(false);
    expect(isAvatarDataUri('')).toBe(false);
    expect(isAvatarDataUri(undefined)).toBe(false);
  });
});

describe('stripWebpMetadata', () => {
  it('strips VP8X and ICCP from opaque WebP to emit minimal RIFF/WEBP + VP8', () => {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x20; // ICCP flag
    const iccp = new Uint8Array(456).fill(0x42);
    const vp8 = new Uint8Array(120).fill(0x11);
    const raw = makeWebp([chunk4('VP8X', vp8x), chunk4('ICCP', iccp), chunk4('VP8 ', vp8)]);
    const stripped = stripWebpMetadata(raw);

    expect(stripped.length).toBe(12 + 8 + 120);
    expect(String.fromCharCode(...stripped.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...stripped.slice(8, 12))).toBe('WEBP');
    expect(String.fromCharCode(...stripped.slice(12, 16))).toBe('VP8 ');
    expect(new DataView(stripped.buffer).getUint32(4, true)).toBe(4 + 8 + 120);
  });

  it('keeps VP8X (with metadata flags cleared) and ALPH when alpha is present', () => {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x20 | 0x10 | 0x08 | 0x04; // ICCP + ALPH + EXIF + XMP
    const iccp = new Uint8Array(300).fill(1);
    const alph = new Uint8Array(40).fill(2);
    const vp8 = new Uint8Array(90).fill(3);
    const raw = makeWebp([chunk4('VP8X', vp8x), chunk4('ICCP', iccp), chunk4('ALPH', alph), chunk4('VP8 ', vp8)]);
    const stripped = stripWebpMetadata(raw);

    expect(String.fromCharCode(...stripped.slice(12, 16))).toBe('VP8X');
    // Only the ALPH flag (0x10) remains
    expect(stripped[20]).toBe(0x10);
    expect(stripped.length).toBe(12 + 18 + (8 + 40) + (8 + 90));
  });
});

describe('stripPngMetadata', () => {
  it('keeps critical PNG chunks and drops ancillary metadata chunks', () => {
    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = makePngChunk('IHDR', new Uint8Array(13));
    const iccp = makePngChunk('iCCP', new Uint8Array(200));
    const text = makePngChunk('tEXt', new Uint8Array(40));
    const idat = makePngChunk('IDAT', new Uint8Array(30));
    const iend = makePngChunk('IEND', new Uint8Array(0));
    const full = new Uint8Array(sig.length + ihdr.length + iccp.length + text.length + idat.length + iend.length);
    let off = 0;
    for (const part of [sig, ihdr, iccp, text, idat, iend]) {
      full.set(part, off);
      off += part.length;
    }
    const stripped = stripPngMetadata(full);
    expect(stripped.length).toBe(sig.length + ihdr.length + idat.length + iend.length);
  });
});

describe('importAvatarUrl validation and fetch errors', () => {
  it('rejects empty, malformed, non-https, and non-image data URIs', async () => {
    await expect(importAvatarUrl('   ')).rejects.toThrow(/Paste an image URL/);
    await expect(importAvatarUrl('not a url')).rejects.toThrow(/valid https:\/\//);
    await expect(importAvatarUrl('http://example.com/a.png')).rejects.toThrow(/Only https:\/\//);
    await expect(importAvatarUrl('javascript:alert(1)')).rejects.toThrow(/Only https:\/\//);
    await expect(importAvatarUrl('data:text/html,<b>hi</b>')).rejects.toThrow(/not an image/);
  });

  it('gives an actionable fallback message when a host blocks CORS or returns non-image content', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(importAvatarUrl('https://example.com/pic.png')).rejects.toThrow(/drop it here instead/i);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not found', { status: 404 })));
    await expect(importAvatarUrl('https://example.com/pic.png')).rejects.toThrow(/HTTP 404/);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } })));
    await expect(importAvatarUrl('https://example.com/pic.png')).rejects.toThrow(/did not return an image/);
  });
});
