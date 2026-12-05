// Keeps earlier builds' assets in the Pages deploy for a while: a tab opened before a deploy still loads its code chunks (their
// names are content hashes, so nothing old is ever served for a new name). The store is a directory the workflow carries from run
// to run (actions/cache); its manifest records when each file was last part of a build, and files gone longer than `days` are dropped.
// Usage: node keep-old-assets.mjs <store dir> <dist/assets dir> [days]
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [store, assets, daysArg = '7'] = process.argv.slice(2);
if (!store || !assets) throw new Error('usage: keep-old-assets.mjs <store> <assets> [days]');
const keepMs = Number(daysArg) * 86_400_000;
const now = Date.now();
const MANIFEST = join(store, 'manifest.json');
mkdirSync(store, { recursive: true });
let manifest = {};
try {
  manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
} catch {
  /* first run, or a damaged manifest: start over */
}
const isFile = (p) => existsSync(p) && statSync(p).isFile();
const current = new Set(readdirSync(assets).filter((f) => isFile(join(assets, f))));
for (const f of current) {
  if (!existsSync(join(store, f))) copyFileSync(join(assets, f), join(store, f));
  manifest[f] = now;
}
let kept = 0;
let dropped = 0;
for (const [f, lastLive] of Object.entries(manifest)) {
  if (current.has(f)) continue;
  if (now - Number(lastLive) > keepMs || !isFile(join(store, f))) {
    rmSync(join(store, f), { force: true });
    delete manifest[f];
    dropped++;
    continue;
  }
  copyFileSync(join(store, f), join(assets, f));
  kept++;
}
writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + '\n');
console.log(`assets: ${current.size} in this build, ${kept} kept from earlier builds, ${dropped} dropped (older than ${daysArg} days)`);
