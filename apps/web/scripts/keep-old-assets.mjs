// Keeps earlier builds' assets in the Pages deploy for a while after they stop being live: a tab opened before a deploy still loads
// its code chunks (their names are content hashes, so nothing old is ever served for a new name).
//  - The store is a directory the workflow carries from run to run (actions/cache). Its manifest records, per file, when it was
//    last live; a file is kept for `days` after the deploy that replaced it.
//  - With --live <url>, the site being replaced is crawled first (its index.html, then every hashed asset its JS and CSS name), so
//    the build open tabs are running is kept even when the cache was evicted.
// Usage: node keep-old-assets.mjs <store dir> <dist/assets dir> [days] [--live https://host/base/]
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const liveAt = args.indexOf('--live');
const live = liveAt >= 0 ? args.splice(liveAt, 2)[1] : null;
const [store, assets, daysArg = '7'] = args;
if (!store || !assets) throw new Error('usage: keep-old-assets.mjs <store> <assets> [days] [--live <url>]');
const keepMs = Number(daysArg) * 86_400_000;
const now = Date.now();
const MANIFEST = join(store, 'manifest.json');
/** Vite's hashed asset names: `<name>-<8 base64url chars>.<ext>`. */
const HASHED = /[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|mjs|css|wasm|woff2?|svg|png|webp|json)\b/g;
const MAX_CRAWL = 500;

mkdirSync(store, { recursive: true });
const isFile = (p) => existsSync(p) && statSync(p).isFile();
let manifest = { files: {}, live: [] };
try {
  const m = JSON.parse(readFileSync(MANIFEST, 'utf8'));
  if (m && typeof m === 'object') manifest = m.files ? { files: { ...m.files }, live: Array.isArray(m.live) ? m.live : [] } : { files: { ...m }, live: [] };
} catch {
  /* first run, or a damaged manifest: what is in the store is kept for another period below */
}
const files = manifest.files;

// what was live until this deploy: last live now
for (const f of manifest.live) if (typeof f === 'string') files[f] = now;
if (live) {
  const base = live.endsWith('/') ? live : `${live}/`;
  let crawled = 0;
  try {
    const index = await (await fetch(base, { cache: 'no-store' })).text();
    const queue = [...new Set(index.match(HASHED) ?? [])];
    const seen = new Set(queue);
    while (queue.length && crawled < MAX_CRAWL) {
      const f = queue.shift();
      const r = await fetch(`${base}assets/${f}`, { cache: 'no-store' }).catch(() => null);
      if (!r || !r.ok || (r.headers.get('content-type') ?? '').includes('text/html')) continue;
      const body = Buffer.from(await r.arrayBuffer());
      if (!existsSync(join(store, f))) writeFileSync(join(store, f), body);
      files[f] = now;
      crawled++;
      if (/\.(?:m?js|css)$/.test(f)) {
        for (const g of body.toString('utf8').match(HASHED) ?? []) {
          if (!seen.has(g)) {
            seen.add(g);
            queue.push(g);
          }
        }
      }
    }
    console.log(`live site ${base}: ${crawled} assets kept from the build being replaced`);
  } catch (e) {
    console.log(`live site ${base} could not be read (${e.message}); keeping what the store has`);
  }
}
// a file in the store the manifest lost track of gets another period
for (const f of readdirSync(store)) if (f !== 'manifest.json' && !(f in files)) files[f] = now;

const current = readdirSync(assets).filter((f) => isFile(join(assets, f)));
const currentSet = new Set(current);
for (const f of current) {
  if (!existsSync(join(store, f))) copyFileSync(join(assets, f), join(store, f));
  files[f] = now;
}
let kept = 0;
let dropped = 0;
for (const [f, lastLive] of Object.entries(files)) {
  if (currentSet.has(f)) continue;
  if (now - Number(lastLive) > keepMs || !isFile(join(store, f))) {
    rmSync(join(store, f), { force: true });
    delete files[f];
    dropped++;
    continue;
  }
  copyFileSync(join(store, f), join(assets, f));
  kept++;
}
writeFileSync(MANIFEST, JSON.stringify({ files, live: current }, null, 1) + '\n');
console.log(`assets: ${current.length} in this build, ${kept} kept from earlier builds, ${dropped} dropped (gone more than ${daysArg} days)`);
