// Avatar validation and client-side image import for profiles (forum.json `avatarUrl`: max 512 chars).
// Readers never load external avatar URLs (privacy and the strict `img-src 'self' data:` CSP), so Edit Profile
// turns any dropped file, chosen image, or pasted URL into a compact square `data:` image that fits in 512 chars.
// Uses FileReader `data:` URLs (never `blob:`) so the strict CSP stays untouched.

export const AVATAR_MAX_CHARS = 512;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // 10 MB safety cap before decoding

export const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+=*)$/;

/**
 * Checks whether `url` is a structurally valid inline raster `data:` image within Platform's 512-char schema limit.
 * Rejects truncated base64 payloads (e.g. non-multiple-of-4 length or malformed `=` padding) as well as unsupported formats.
 */
export function isAvatarDataUri(url: string | undefined): url is string {
  if (!url || url.length > AVATAR_MAX_CHARS) return false;
  const m = DATA_IMAGE.exec(url);
  if (!m) return false;
  const payload = m[2]!;
  if (payload.length < 4 || payload.length % 4 !== 0) return false;
  const pad = payload.indexOf('=');
  if (pad !== -1 && (pad < payload.length - 2 || !/^=+$/.test(payload.slice(pad)))) return false;
  return true;
}

function tag4(bytes: Uint8Array, off: number): string {
  return String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!);
}

/**
 * Strips metadata chunks (`ICCP`, `EXIF`, `XMP `) from a RIFF WebP container.
 * Chromium's `canvas.toDataURL('image/webp')` embeds a ~456-byte sRGB `ICCP` chunk; stripping it lets a crisp
 * 32-48px WebP avatar fit comfortably inside 512 base64 data-URI characters.
 */
export function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 12 || tag4(bytes, 0) !== 'RIFF' || tag4(bytes, 8) !== 'WEBP') return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 12;
  let vp8x: Uint8Array | null = null;
  let alph: Uint8Array | null = null;
  let image: Uint8Array | null = null;
  let hasAnim = false;
  while (off + 8 <= bytes.length) {
    const fourcc = tag4(bytes, off);
    const sz = view.getUint32(off + 4, true);
    const end = off + 8 + sz + (sz & 1);
    if (end > bytes.length) return bytes;
    if (fourcc === 'VP8X') vp8x = bytes.slice(off, end);
    else if (fourcc === 'ALPH') alph = bytes.slice(off, end);
    else if (fourcc === 'VP8 ' || fourcc === 'VP8L') image = bytes.slice(off, end);
    else if (fourcc === 'ANIM' || fourcc === 'ANMF') hasAnim = true;
    off = end;
  }
  if (!image || hasAnim) return bytes;

  // Without an ALPH chunk, a plain RIFF/WEBP + VP8/VP8L container needs no VP8X header at all.
  const chunks: Uint8Array[] = [];
  if (alph && vp8x && vp8x.length >= 18) {
    const cleanVp8x = new Uint8Array(vp8x);
    // Clear ICCP (0x20), EXIF (0x08), XMP (0x04) feature flags while keeping alpha (0x10).
    cleanVp8x[8] = cleanVp8x[8]! & ~0x2c;
    chunks.push(cleanVp8x, alph, image);
  } else if (!alph) {
    chunks.push(image);
  } else {
    return bytes;
  }

  const bodyLen = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(12 + bodyLen);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  new DataView(out.buffer).setUint32(4, 4 + bodyLen, true);
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  let pos = 12;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND']);

/** Strips ancillary chunks (`iCCP`, `sRGB`, `gAMA`, `pHYs`, `tEXt`, ...) from a PNG byte array. */
export function stripPngMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 8 || PNG_SIG.some((b, i) => bytes[i] !== b)) return bytes;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Uint8Array[] = [bytes.slice(0, 8)];
  let off = 8;
  while (off + 12 <= bytes.length) {
    const sz = view.getUint32(off, false);
    const type = tag4(bytes, off + 4);
    const end = off + 12 + sz;
    if (end > bytes.length) return bytes;
    if (PNG_KEEP.has(type)) chunks.push(bytes.slice(off, end));
    off = end;
    if (type === 'IEND') break;
  }
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s);
}

function dataUrlToBytes(uri: string): Uint8Array {
  const comma = uri.indexOf(',');
  const bin = atob(uri.slice(comma + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function loadImage(src: string): Promise<{ img: HTMLImageElement; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const isSvg = src.startsWith('data:image/svg+xml');
      const width = img.naturalWidth || (isSvg ? 128 : 0);
      const height = img.naturalHeight || (isSvg ? 128 : 0);
      if (width > 0 && height > 0) resolve({ img, width, height });
      else reject(new Error('The image could not be decoded.'));
    };
    img.onerror = () => reject(new Error('The image could not be decoded.'));
    img.src = src;
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => (typeof r.result === 'string' ? resolve(r.result) : reject(new Error('Could not read the image file.')));
    r.onerror = () => reject(new Error('Could not read the image file.'));
    r.readAsDataURL(blob);
  });
}

function drawSquare(source: CanvasImageSource, sw: number, sh: number, size: number, opaqueBg: string | null): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d', { alpha: opaqueBg === null });
  if (!ctx) throw new Error('Canvas is not available in this browser.');
  if (opaqueBg !== null) {
    ctx.fillStyle = opaqueBg;
    ctx.fillRect(0, 0, size, size);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const side = Math.min(sw, sh);
  const sx = (sw - side) / 2;
  const sy = (sh - side) / 2;
  ctx.drawImage(source, sx, sy, side, side, 0, 0, size, size);
  return c;
}

function hasTransparency(source: CanvasImageSource, sw: number, sh: number): boolean {
  const probe = drawSquare(source, sw, sh, 24, null);
  const ctx = probe.getContext('2d');
  if (!ctx) return false;
  const data = ctx.getImageData(0, 0, 24, 24).data;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i]! < 250) return true;
  }
  return false;
}

// Quality-prioritized ladder: balances sharpness and compression artifacts for 22-48px avatars.
const WEBP_STEPS: ReadonlyArray<readonly [number, number]> = [
  [48, 0.78],
  [48, 0.6],
  [40, 0.72],
  [40, 0.52],
  [36, 0.68],
  [36, 0.48],
  [32, 0.62],
  [32, 0.42],
  [28, 0.55],
  [28, 0.35],
  [28, 0.2],
  [24, 0.45],
  [24, 0.25],
  [24, 0.12],
  [20, 0.3],
  [20, 0.12],
  [16, 0.25],
  [16, 0.08],
  [12, 0.2],
  [12, 0.05],
];

const PNG_SIZES = [32, 28, 24, 20, 16, 12, 8] as const;

function tryWebp(canvas: HTMLCanvasElement, quality: number): string | null {
  const raw = canvas.toDataURL('image/webp', quality);
  if (!raw.startsWith('data:image/webp;base64,')) return null;
  const stripped = stripWebpMetadata(dataUrlToBytes(raw));
  const uri = `data:image/webp;base64,${bytesToBase64(stripped)}`;
  return uri.length <= AVATAR_MAX_CHARS ? uri : null;
}

function tryPng(canvas: HTMLCanvasElement): string | null {
  const raw = canvas.toDataURL('image/png');
  if (!raw.startsWith('data:image/png;base64,')) return null;
  const stripped = stripPngMetadata(dataUrlToBytes(raw));
  const uri = `data:image/png;base64,${bytesToBase64(stripped)}`;
  return uri.length <= AVATAR_MAX_CHARS ? uri : null;
}

/**
 * Center-crops and encodes any decoded image into a verified `data:` image that fits within `AVATAR_MAX_CHARS` (512).
 * Prefers stripped WebP (keeping transparency when it fits at >= 24px), then opaque WebP, then stripped PNG.
 */
export async function encodeAvatarImage(source: CanvasImageSource, width: number, height: number): Promise<string> {
  const transparent = hasTransparency(source, width, height);

  // 1. If the source has transparency, try keeping alpha at >= 24px first.
  if (transparent) {
    const cache = new Map<number, HTMLCanvasElement>();
    for (const [size, q] of WEBP_STEPS) {
      if (size < 24) break;
      let c = cache.get(size);
      if (!c) {
        c = drawSquare(source, width, height, size, null);
        cache.set(size, c);
      }
      const uri = tryWebp(c, q);
      if (uri && isAvatarDataUri(uri)) {
        await loadImage(uri);
        return uri;
      }
    }
  }

  // 2. Opaque WebP (composited onto a light neutral background when transparent).
  const opaqueCache = new Map<number, HTMLCanvasElement>();
  const bg = transparent ? '#f5f7f9' : '#000000';
  for (const [size, q] of WEBP_STEPS) {
    let c = opaqueCache.get(size);
    if (!c) {
      c = drawSquare(source, width, height, size, bg);
      opaqueCache.set(size, c);
    }
    const uri = tryWebp(c, q);
    if (uri && isAvatarDataUri(uri)) {
      await loadImage(uri);
      return uri;
    }
  }

  // 3. Fallback for browsers without WebP canvas encoding (e.g. Safari): stripped PNG.
  for (const size of PNG_SIZES) {
    const c = drawSquare(source, width, height, size, transparent ? null : bg);
    const uri = tryPng(c);
    if (uri && isAvatarDataUri(uri)) {
      await loadImage(uri);
      return uri;
    }
  }

  throw new Error('Could not fit that image into the 512-character profile limit. Try a simpler image.');
}

/** Imports a dropped or selected image file and returns a compact `<= 512`-char `data:` URI. */
export async function importAvatarFile(file: Blob): Promise<string> {
  if (file.type && !file.type.startsWith('image/')) throw new Error('That file is not an image. Choose a PNG, JPEG, WebP, GIF, or SVG file.');
  if (file.size > MAX_IMPORT_BYTES) throw new Error('That image is larger than 10 MB.');
  const raw = await blobToDataUrl(file);
  const { img, width, height } = await loadImage(raw);
  return encodeAvatarImage(img, width, height);
}

function parseImportUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('Enter a valid https:// image URL.');
  }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new Error('Only https:// image URLs are supported.');
  }
  return u;
}

/**
 * Imports an image from a pasted `https://` URL or `data:image/...` URI.
 * - Valid `<= 512`-char `data:image/(png|jpeg|gif|webp);base64,...` URIs that decode cleanly are kept verbatim.
 * - Larger `data:` URIs (including SVGs) are decoded and resized locally to fit within 512 chars.
 * - `https://` URLs are fetched once by the user's browser (`no-referrer`, `omit` credentials) and converted to an inline `data:` image.
 */
export async function importAvatarUrl(raw: string, signal?: AbortSignal): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('Paste an image URL first.');

  if (trimmed.startsWith('data:')) {
    if (!trimmed.startsWith('data:image/')) throw new Error('That data URI is not an image.');
    let loaded: { img: HTMLImageElement; width: number; height: number };
    try {
      loaded = await loadImage(trimmed);
    } catch {
      throw new Error('That image data is invalid or incomplete.');
    }
    if (isAvatarDataUri(trimmed)) return trimmed;
    return encodeAvatarImage(loaded.img, loaded.width, loaded.height);
  }

  const url = parseImportUrl(trimmed);
  let res: Response;
  try {
    res = await fetch(url.toString(), { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error('Could not fetch that URL (the host may block cross-site access). Save the image and drop it here instead.');
  }
  if (!res.ok) throw new Error(`Image host returned HTTP ${res.status}. Save the image and drop it here instead.`);
  const ct = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream') {
    throw new Error('That URL did not return an image.');
  }
  const lenHeader = Number(res.headers.get('content-length'));
  if (Number.isFinite(lenHeader) && lenHeader > MAX_IMPORT_BYTES) throw new Error('That image is larger than 10 MB.');
  const blob = await res.blob();
  if (blob.size > MAX_IMPORT_BYTES) throw new Error('That image is larger than 10 MB.');
  if (blob.size === 0) throw new Error('That URL returned an empty file.');
  const typed = blob.type ? blob : new Blob([blob], { type: ct.startsWith('image/') ? ct : 'image/png' });
  return importAvatarFile(typed);
}
