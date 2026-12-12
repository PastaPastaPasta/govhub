// DashPay profile picture utilities:
// - Perceptual / semantic hash (dHash, DIP-15 `avatarFingerprint`, 8 bytes) & SHA-256 (`avatarHash`, 32 bytes).
// - Client-side image import from external https:// URLs (stored directly on DashPay up to 2,048 chars)
//   or dropped/chosen files (auto-encoded to a crisp inline `data:` image within 2,048 chars).
// - Semantic-hash verification with in-memory caching for rendering DashPay avatars across the app.
import { sha256 } from '@noble/hashes/sha2.js';
import { DASHPAY_AVATAR_URL_MAX } from '@govhub/forum';

export const AVATAR_MAX_CHARS = DASHPAY_AVATAR_URL_MAX; // 2048 on DashPay profile contract
/** Maximum Hamming distance (out of 64 bits) for a dHash perceptual match (DashPay / DET standard: 10-15). */
export const DHASH_MAX_DISTANCE = 12;
const MAX_IMPORT_BYTES = 5 * 1024 * 1024; // 5 MB safety cap (matches Dash Evo Tool)

export const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+=*)$/;

/** Structurally valid inline raster `data:` image within `maxChars`. Rejects truncated base64 payloads. */
export function isAvatarDataUri(url: string | undefined, maxChars = AVATAR_MAX_CHARS): url is string {
  if (!url || url.length > maxChars) return false;
  const m = DATA_IMAGE.exec(url);
  if (!m) return false;
  const payload = m[2]!;
  if (payload.length < 4 || payload.length % 4 !== 0) return false;
  const pad = payload.indexOf('=');
  if (pad !== -1 && (pad < payload.length - 2 || !/^=+$/.test(payload.slice(pad)))) return false;
  return true;
}

/** Valid external avatar URL (`https://`, or `http://localhost` / `127.0.0.1` for local dev/tests) within 2,048 chars. */
export function isExternalAvatarUrl(url: string | undefined): url is string {
  if (!url || url.length > AVATAR_MAX_CHARS) return false;
  try {
    const u = new URL(url);
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    return u.protocol === 'https:' || (u.protocol === 'http:' && local);
  } catch {
    return false;
  }
}

const DRIVE_FILE_ID = /^[A-Za-z0-9_-]{10,128}$/;

/**
 * Rewrites Google Drive file URLs (used by DashPay mobile for profile pictures) to Google's CORS-enabled
 * image CDN (`https://lh3.googleusercontent.com/d/<id>`). Direct Drive endpoints (`drive.usercontent.google.com/download`,
 * `drive.google.com/uc`) reject cross-site browser requests with missing CORS headers and `Cross-Origin-Resource-Policy:
 * same-site` (`ERR_BLOCKED_BY_ORB`). The fetched image is still verified against `avatarHash` / `avatarFingerprint`.
 */
export function resolveAvatarFetchUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return raw;
    let fileId: string | null = null;
    if (u.hostname === 'drive.usercontent.google.com') {
      fileId = u.searchParams.get('id');
    } else if (u.hostname === 'drive.google.com') {
      const m = /^\/file\/d\/([^/]+)/.exec(u.pathname);
      fileId = m ? m[1]! : u.searchParams.get('id');
    }
    if (fileId && DRIVE_FILE_ID.test(fileId)) {
      return `https://lh3.googleusercontent.com/d/${fileId}`;
    }
  } catch {
    // leave invalid URLs untouched for downstream validation
  }
  return raw;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Computes an 8-byte horizontal difference hash (dHash) from RGBA pixels.
 * - `'cocoa'` (DashPay iOS & Android `CocoaImageDHash`): 9×9 image, alpha-premultiplied `(r + g + b) / 3`, rows 0..7.
 * - `'det'` (Dash Evo Tool): 9×8 image, Rec.601 luma `0.299r + 0.587g + 0.114b`, rows 0..7.
 * Both share the exact same byte/bit layout: `out[y]` bit `x` (`1 << x`) is 1 iff `grey(x, y) > grey(x + 1, y)`.
 */
export function dhashFromRgba(rgba: Uint8ClampedArray, width: number, height: number, mode: 'cocoa' | 'det' = 'cocoa'): Uint8Array {
  if (width < 9 || height < 8) throw new Error(`dHash needs at least 9×8 pixels, got ${width}×${height}`);
  const grey = (x: number, y: number): number => {
    const i = (y * width + x) * 4;
    const a = rgba[i + 3]! / 255;
    const r = rgba[i]! * a;
    const g = rgba[i + 1]! * a;
    const b = rgba[i + 2]! * a;
    return mode === 'det' ? 0.299 * r + 0.587 * g + 0.114 * b : (r + g + b) / 3;
  };
  const out = new Uint8Array(8);
  for (let y = 0; y < 8; y++) {
    let row = 0;
    for (let x = 0; x < 8; x++) {
      if (grey(x, y) > grey(x + 1, y)) row |= 1 << x;
    }
    out[y] = row;
  }
  return out;
}

/** Hamming distance (0..64) between two 8-byte dHash fingerprints. */
export function hammingDistance(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== 8 || b.length !== 8) return 64;
  let dist = 0;
  for (let i = 0; i < 8; i++) {
    let v = a[i]! ^ b[i]!;
    while (v) {
      dist += v & 1;
      v >>>= 1;
    }
  }
  return dist;
}

function sampleRgba(source: CanvasImageSource, sw: number, sh: number, w: number, h: number, smooth = true): Uint8ClampedArray {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available in this browser.');
  ctx.imageSmoothingEnabled = smooth;
  if (smooth) ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, sw, sh, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h).data;
}

/** Computes the DashPay `CocoaImageDHash` (9×9) fingerprint for writing a profile document. */
export function computeDHash(source: CanvasImageSource, width: number, height: number): Uint8Array {
  return dhashFromRgba(sampleRgba(source, width, height, 9, 9, true), 9, 9, 'cocoa');
}

export interface DHashSet {
  /** Smoothed 9×9 `CocoaImageDHash` (iOS CocoaImageHashing & govhub). */
  cocoa: Uint8Array;
  /** Smoothed 9×8 Rec.601 luma dHash (Dash Evo Tool). */
  det: Uint8Array;
  /** Unsmoothed 9×9 `CocoaImageDHash` (matches Android `Bitmap.createScaledBitmap(..., 9, 9, true)` unfiltered 2×2 bilerp on large downscales). */
  cocoaAndroid?: Uint8Array;
}

/** Computes DashPay iOS/govhub (`cocoa`, 9×9 smoothed), Android (`cocoaAndroid`, 9×9 unsmoothed), and Dash Evo Tool (`det`, 9×8) dHashes for cross-client verification. */
export function computeBothDHashes(source: CanvasImageSource, width: number, height: number): DHashSet {
  return {
    cocoa: dhashFromRgba(sampleRgba(source, width, height, 9, 9, true), 9, 9, 'cocoa'),
    cocoaAndroid: dhashFromRgba(sampleRgba(source, width, height, 9, 9, false), 9, 9, 'cocoa'),
    det: dhashFromRgba(sampleRgba(source, width, height, 9, 8, true), 9, 8, 'det'),
  };
}

/** Best Hamming distance against DashPay mobile (smoothed or Android unsmoothed 9×9) and Dash Evo Tool (9×8) dHash variants. */
export function dhashMatch(actual: DHashSet, expected: Uint8Array): { distance: number; actual: Uint8Array } {
  const candidates = actual.cocoaAndroid ? [actual.cocoa, actual.cocoaAndroid, actual.det] : [actual.cocoa, actual.det];
  let best = { distance: hammingDistance(candidates[0]!, expected), actual: candidates[0]! };
  for (let i = 1; i < candidates.length; i++) {
    const c = candidates[i]!;
    const d = hammingDistance(c, expected);
    if (d < best.distance) best = { distance: d, actual: c };
  }
  return best;
}

function tag4(bytes: Uint8Array, off: number): string {
  return String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!);
}

/**
 * Strips metadata chunks (`ICCP`, `EXIF`, `XMP `) from a RIFF WebP container.
 * Chromium's `canvas.toDataURL('image/webp')` embeds a ~456-byte sRGB `ICCP` chunk; stripping it lets crisp
 * retina WebP avatars fit comfortably inside DashPay's 2,048-char `avatarUrl` limit.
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

  const chunks: Uint8Array[] = [];
  if (alph && vp8x && vp8x.length >= 18) {
    const cleanVp8x = new Uint8Array(vp8x);
    cleanVp8x[8] = cleanVp8x[8]! & ~0x2c; // clear ICCP, EXIF, XMP; keep ALPH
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

export function dataUrlToBytes(uri: string): Uint8Array {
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

// Quality ladder sized for DashPay's 2,048-char avatarUrl (~1,518 bytes -> crisp 64-96px retina WebP).
const WEBP_STEPS: ReadonlyArray<readonly [number, number]> = [
  [96, 0.85],
  [96, 0.72],
  [80, 0.82],
  [80, 0.68],
  [64, 0.8],
  [64, 0.62],
  [64, 0.45],
  [56, 0.72],
  [56, 0.52],
  [48, 0.72],
  [48, 0.5],
  [40, 0.65],
  [36, 0.55],
  [32, 0.5],
  [28, 0.4],
  [24, 0.3],
  [16, 0.2],
];

const PNG_SIZES = [48, 40, 32, 28, 24, 20, 16, 12] as const;

function tryWebp(canvas: HTMLCanvasElement, quality: number, maxChars: number): { uri: string; bytes: Uint8Array } | null {
  const raw = canvas.toDataURL('image/webp', quality);
  if (!raw.startsWith('data:image/webp;base64,')) return null;
  const stripped = stripWebpMetadata(dataUrlToBytes(raw));
  const uri = `data:image/webp;base64,${bytesToBase64(stripped)}`;
  return uri.length <= maxChars ? { uri, bytes: stripped } : null;
}

function tryPng(canvas: HTMLCanvasElement, maxChars: number): { uri: string; bytes: Uint8Array } | null {
  const raw = canvas.toDataURL('image/png');
  if (!raw.startsWith('data:image/png;base64,')) return null;
  const stripped = stripPngMetadata(dataUrlToBytes(raw));
  const uri = `data:image/png;base64,${bytesToBase64(stripped)}`;
  return uri.length <= maxChars ? { uri, bytes: stripped } : null;
}

export interface ImportedAvatar {
  avatarUrl: string;
  avatarHash: Uint8Array;
  avatarFingerprint: Uint8Array;
  /** Data URL for immediate preview in Edit Profile (never requires a second fetch). */
  previewSrc: string;
  kind: 'external' | 'inline';
}

/**
 * Center-crops and encodes a decoded image into a crisp inline `data:` image within `maxChars` (2,048 on DashPay),
 * returning its URI along with `avatarHash` (SHA-256) and `avatarFingerprint` (dHash).
 */
export async function encodeAvatarImage(source: CanvasImageSource, width: number, height: number, maxChars = AVATAR_MAX_CHARS): Promise<ImportedAvatar> {
  const transparent = hasTransparency(source, width, height);

  const finish = async (res: { uri: string; bytes: Uint8Array }): Promise<ImportedAvatar> => {
    const decoded = await loadImage(res.uri);
    return {
      avatarUrl: res.uri,
      avatarHash: sha256(res.bytes),
      avatarFingerprint: computeDHash(decoded.img, decoded.width, decoded.height),
      previewSrc: res.uri,
      kind: 'inline',
    };
  };

  if (transparent) {
    const cache = new Map<number, HTMLCanvasElement>();
    for (const [size, q] of WEBP_STEPS) {
      if (size < 32) break;
      let c = cache.get(size);
      if (!c) {
        c = drawSquare(source, width, height, size, null);
        cache.set(size, c);
      }
      const hit = tryWebp(c, q, maxChars);
      if (hit && isAvatarDataUri(hit.uri, maxChars)) return finish(hit);
    }
  }

  const opaqueCache = new Map<number, HTMLCanvasElement>();
  const bg = transparent ? '#f5f7f9' : '#000000';
  for (const [size, q] of WEBP_STEPS) {
    let c = opaqueCache.get(size);
    if (!c) {
      c = drawSquare(source, width, height, size, bg);
      opaqueCache.set(size, c);
    }
    const hit = tryWebp(c, q, maxChars);
    if (hit && isAvatarDataUri(hit.uri, maxChars)) return finish(hit);
  }

  for (const size of PNG_SIZES) {
    const c = drawSquare(source, width, height, size, transparent ? null : bg);
    const hit = tryPng(c, maxChars);
    if (hit && isAvatarDataUri(hit.uri, maxChars)) return finish(hit);
  }

  throw new Error('Could not fit that image into the DashPay profile limit. Try a simpler image or host it at an https:// URL.');
}

/** Imports a dropped or selected image file into a crisp inline DashPay avatar (`<= 2,048` chars) with hash & dHash. */
export async function importAvatarFile(file: Blob): Promise<ImportedAvatar> {
  if (file.type && !file.type.startsWith('image/')) throw new Error('That file is not an image. Choose a PNG, JPEG, WebP, GIF, or SVG file.');
  if (file.size > MAX_IMPORT_BYTES) throw new Error('That image is larger than 5 MB.');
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
  if (raw.length > AVATAR_MAX_CHARS) {
    throw new Error(`Image URL must be at most ${AVATAR_MAX_CHARS} characters.`);
  }
  return u;
}

/**
 * Imports an avatar from a pasted `https://` URL (kept as an external URL on DashPay with computed SHA-256 + dHash)
 * or a `data:image/...` URI (kept if already `<= 2,048` chars, else auto-resized).
 */
export async function importAvatarUrl(raw: string, signal?: AbortSignal): Promise<ImportedAvatar> {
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
    if (isAvatarDataUri(trimmed, AVATAR_MAX_CHARS)) {
      const bytes = dataUrlToBytes(trimmed);
      return {
        avatarUrl: trimmed,
        avatarHash: sha256(bytes),
        avatarFingerprint: computeDHash(loaded.img, loaded.width, loaded.height),
        previewSrc: trimmed,
        kind: 'inline',
      };
    }
    return encodeAvatarImage(loaded.img, loaded.width, loaded.height);
  }

  const url = parseImportUrl(trimmed);
  const fetchUrl = resolveAvatarFetchUrl(url.toString());
  let res: Response;
  try {
    res = await fetch(fetchUrl, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error('Could not read that URL to compute its semantic hash (the host may block cross-site access). Use a CORS-enabled image host or drop the image file here instead.');
  }
  if (!res.ok) throw new Error(`Image host returned HTTP ${res.status}. Check the URL or drop the image file here instead.`);
  const ct = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream') {
    throw new Error('That URL did not return an image.');
  }
  const lenHeader = Number(res.headers.get('content-length'));
  if (Number.isFinite(lenHeader) && lenHeader > MAX_IMPORT_BYTES) throw new Error('That image is larger than 5 MB.');
  const blob = await res.blob();
  if (blob.size > MAX_IMPORT_BYTES) throw new Error('That image is larger than 5 MB.');
  if (blob.size === 0) throw new Error('That URL returned an empty file.');

  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  const mime = blob.type.startsWith('image/') ? blob.type : ct.startsWith('image/') ? ct : 'image/png';
  const typed = new Blob([rawBytes], { type: mime });
  const previewSrc = await blobToDataUrl(typed);
  const { img, width, height } = await loadImage(previewSrc);
  return {
    avatarUrl: fetchUrl !== url.toString() ? fetchUrl : trimmed,
    avatarHash: sha256(rawBytes),
    avatarFingerprint: computeDHash(img, width, height),
    previewSrc,
    kind: 'external',
  };
}

// ---- semantic hash verification for rendering DashPay profile avatars ------------------------------------------------------

export type AvatarVerifyResult =
  | { status: 'none' }
  | { status: 'verified'; src: string; distance: number; actualHex: string; expectedHex: string; via: 'sha256' | 'dhash' }
  | { status: 'mismatch'; distance: number; actualHex: string; expectedHex: string }
  | { status: 'unverified-cors'; src: string; expectedHex?: string }
  | { status: 'inline'; src: string }
  | { status: 'error'; reason: string };

const verifyCache = new Map<string, Promise<AvatarVerifyResult>>();
const MAX_VERIFY_CACHE = 200;

export function clearAvatarVerifyCache(): void {
  verifyCache.clear();
}

/**
 * Fetches/decodes a profile's `avatarUrl` and verifies it against its DashPay hashes:
 * - Exact SHA-256 (`avatarHash`, 32 bytes) is checked first; an exact byte match always verifies.
 * - Otherwise, semantic hash (dHash, `avatarFingerprint`, 8 bytes) is checked against smoothed iOS/govhub (9×9),
 *   unsmoothed Android (9×9), and DET (9×8) variants; Hamming distance <= 12 verifies, else blocked as `mismatch`.
 * - External hosts that block CORS fall back to direct `<img>` display marked `unverified-cors` (never shown on proven mismatch).
 * - Inline `data:` URIs with neither hash render as `inline`.
 */
export function verifyProfileAvatar(
  avatarUrl: string | undefined,
  avatarFingerprint: Uint8Array | undefined,
  avatarHash?: Uint8Array | undefined,
): Promise<AvatarVerifyResult> {
  if (!avatarUrl) return Promise.resolve({ status: 'none' });
  const fpHex = avatarFingerprint && avatarFingerprint.length === 8 ? bytesToHex(avatarFingerprint) : '';
  const hashHex = avatarHash && avatarHash.length === 32 ? bytesToHex(avatarHash) : '';
  const key = `${avatarUrl}|${fpHex}|${hashHex}`;
  const hit = verifyCache.get(key);
  if (hit) return hit;

  const checkHashes = (src: string, rawBytes: Uint8Array, img: HTMLImageElement, width: number, height: number): AvatarVerifyResult => {
    if (avatarHash && avatarHash.length === 32) {
      const actualSha = sha256(rawBytes);
      if (bytesEqual(actualSha, avatarHash)) {
        return {
          status: 'verified',
          src,
          distance: 0,
          actualHex: fpHex || hashHex,
          expectedHex: fpHex || hashHex,
          via: 'sha256',
        };
      }
    }
    if (avatarFingerprint && avatarFingerprint.length === 8) {
      const { distance, actual } = dhashMatch(computeBothDHashes(img, width, height), avatarFingerprint);
      const actualHex = bytesToHex(actual);
      return distance <= DHASH_MAX_DISTANCE
        ? { status: 'verified', src, distance, actualHex, expectedHex: fpHex, via: 'dhash' }
        : { status: 'mismatch', distance, actualHex, expectedHex: fpHex };
    }
    if (avatarHash && avatarHash.length === 32) {
      return { status: 'mismatch', distance: 64, actualHex: bytesToHex(sha256(rawBytes)).slice(0, 16), expectedHex: hashHex.slice(0, 16) };
    }
    return { status: 'unverified-cors', src };
  };

  const work = (async (): Promise<AvatarVerifyResult> => {
    if (avatarUrl.startsWith('data:')) {
      if (!isAvatarDataUri(avatarUrl, AVATAR_MAX_CHARS)) return { status: 'error', reason: 'unsupported or truncated data image' };
      if (!fpHex && !hashHex) return { status: 'inline', src: avatarUrl };
      try {
        const { img, width, height } = await loadImage(avatarUrl);
        return checkHashes(avatarUrl, dataUrlToBytes(avatarUrl), img, width, height);
      } catch {
        return { status: 'error', reason: 'image could not be decoded' };
      }
    }

    if (!isExternalAvatarUrl(avatarUrl)) return { status: 'error', reason: 'unsupported URL' };

    const fetchUrl = resolveAvatarFetchUrl(avatarUrl);
    let res: Response;
    try {
      res = await fetch(fetchUrl, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
    } catch {
      return { status: 'unverified-cors', src: fetchUrl, ...(fpHex ? { expectedHex: fpHex } : {}) };
    }
    if (!res.ok) return { status: 'error', reason: `HTTP ${res.status}` };
    const ct = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
    if (ct && !ct.startsWith('image/') && ct !== 'application/octet-stream') return { status: 'error', reason: 'URL did not return an image' };
    const lenHeader = Number(res.headers.get('content-length'));
    if (Number.isFinite(lenHeader) && lenHeader > MAX_IMPORT_BYTES) return { status: 'error', reason: 'image too large' };
    const blob = await res.blob();
    if (blob.size === 0 || blob.size > MAX_IMPORT_BYTES) return { status: 'error', reason: 'invalid image size' };

    const rawBytes = new Uint8Array(await blob.arrayBuffer());
    const mime = blob.type.startsWith('image/') ? blob.type : ct.startsWith('image/') ? ct : 'image/png';
    const typed = new Blob([rawBytes], { type: mime });
    const src = await blobToDataUrl(typed);
    try {
      const { img, width, height } = await loadImage(src);
      if (!fpHex && !hashHex) return { status: 'unverified-cors', src };
      return checkHashes(src, rawBytes, img, width, height);
    } catch {
      return { status: 'error', reason: 'image could not be decoded' };
    }
  })();

  verifyCache.set(key, work);
  if (verifyCache.size > MAX_VERIFY_CACHE) verifyCache.delete(verifyCache.keys().next().value!);
  return work;
}
