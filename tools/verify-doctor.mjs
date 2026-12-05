// @ts-check
// Is this checkout worth driving (.claude/skills/verify-faststream)? Read only: changes nothing.
//   - built/ holds one firefox-amo zip, of chrome/manifest.json's version, newer than every file under chrome/.
//   - The e2e fixtures the verify specs serve are there.
//   - The ports the extension suite and the verify specs listen on are free: none taken means no other e2e run.
// Usage: node tools/verify-doctor.mjs   (exit 0: all ok; 1: a line says FAIL and why)

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
// wdio.extension.conf.mjs's opener page, and the verify specs' own servers.
const PORTS = [41991, 41950];
let failed = false;

/**
 * @param {boolean} ok
 * @param {string} what
 */
function report(ok, what) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failed = true;
}

/**
 * @param {string} dir
 * @return {number} The newest mtime of a file under dir, in ms.
 */
function newestUnder(dir) {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true, recursive: true})) {
    if (entry.isFile()) newest = Math.max(newest, fs.statSync(path.join(entry.parentPath, entry.name)).mtimeMs);
  }
  return newest;
}

/**
 * @param {number} port
 * @return {Promise<boolean>} Whether nothing listens on it.
 */
function portFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

const version = JSON.parse(fs.readFileSync(path.join(root, 'chrome/manifest.json'), 'utf8')).version;
const builtDir = path.join(root, 'built');
const zips = fs.existsSync(builtDir) ? fs.readdirSync(builtDir).filter((f) => /^firefox-amo-.*\.zip$/.test(f)) : [];
if (zips.length !== 1) {
  report(false, `built/ holds ${zips.length} firefox-amo zips, not 1: run pnpm run build:keep`);
} else {
  const zip = path.join(builtDir, zips[0]);
  report(zips[0].includes(`-${version}.zip`), `built/${zips[0]} is version ${version}`);
  const stale = newestUnder(path.join(root, 'chrome')) > fs.statSync(zip).mtimeMs;
  report(!stale, stale ? 'chrome/ changed after the build: run pnpm run build:keep' : 'the build is newer than chrome/');
}
const fixture = path.join(root, 'tests/e2e/fixtures/hls-ts/index.m3u8');
report(fs.existsSync(fixture), 'tests/e2e/fixtures/hls-ts is there (an e2e run builds the fixtures)');
for (const port of PORTS) {
  report(await portFree(port), `port ${port} is free (taken: another e2e run, or a leftover of one)`);
}
process.exit(failed ? 1 : 0);
