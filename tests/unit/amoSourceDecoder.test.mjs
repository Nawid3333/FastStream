import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';

// docs/amo-source-submission.md gives a reviewer the SHA-256 of the prebuilt decoder's two files. It names no
// package version: an update that leaves the files as they are leaves the note true, and one that changes a
// file fails here until the note's "Prebuilt binaries" section is checked again.

const root = path.resolve(import.meta.dirname, '../..');
const note = fs.readFileSync(path.join(root, 'docs/amo-source-submission.md'), 'utf8');

/**
 * @param {string} shipped - A shipped file, as the note's table names it.
 * @return {string|undefined} The SHA-256 its row gives.
 */
function notedHash(shipped) {
  const row = note.split('\n').find((line) => line.startsWith(`| \`${shipped}\``));
  return /`([0-9a-f]{64})`/.exec(row || '')?.[1];
}

describe('the prebuilt decoder in the AMO source note', () => {
  it.each([
    ['player/modules/remux/mediabunny-ac3.worker.js', 'dist/bundles/mediabunny-ac3.worker.js'],
    ['player/modules/remux/mediabunny-ac3.mjs', 'dist/bundles/mediabunny-ac3.mjs'],
  ])('%s has the SHA-256 the note gives', (shipped, inPackage) => {
    const file = fs.readFileSync(path.join(root, 'node_modules/@mediabunny/ac3', inPackage));
    expect(notedHash(shipped)).toBe(crypto.createHash('sha256').update(file).digest('hex'));
  });

  it('names no version and no integrity of its own: the lockfile holds them', () => {
    const start = note.indexOf('## Prebuilt binaries');
    const end = note.indexOf('\n## ', start + 1);
    const section = note.slice(start, end < 0 ? undefined : end);
    expect(start).toBeGreaterThan(-1);
    expect(section).not.toMatch(/@mediabunny\/ac3@\d/);
    expect(section).not.toMatch(/sha512-/);
  });
});
