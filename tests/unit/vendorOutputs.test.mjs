import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';

// What tools/sync-vendor.mjs writes is made from the pinned library on every build, so it
// must not also be committed: a committed copy goes stale beside the library it came from.
// The colour picker's stylesheet was upstream's re-minified copy of Coloris 0.21.x (2023)
// while the script followed the pinned 0.25.0, and nothing said which release it was.

const root = path.resolve(import.meta.dirname, '../..');
const source = fs.readFileSync(path.join(root, 'tools/sync-vendor.mjs'), 'utf8');
// Plain entries, and the mp4box chunks' template (one path per chunk, all under one folder).
const outputs = [...source.matchAll(/^\s+to: ['`]([^'`$]+)/gm)].map((match) => match[1]);

describe('sync-vendor outputs', () => {
  it('include the colour picker\'s stylesheet, from the pinned Coloris', () => {
    expect(source).toMatch(/from: 'node_modules\/Coloris\/dist\/coloris\.css',\s+to: 'chrome\/player\/assets\/coloris\/css\/coloris\.css'/);
    const html = fs.readFileSync(path.join(root, 'chrome/player/index.html'), 'utf8');
    expect(html).toContain('href="./assets/coloris/css/coloris.css"');
  });

  it('are gitignored and not committed', () => {
    expect(outputs.length).toBeGreaterThanOrEqual(12);
    const ignored = fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('\n').map((line) => line.trim());
    // A folder as `dir/`, or `dir/*` when a file in it is kept (mp4box's type declaration).
    const isIgnored = (file) => ignored.some((line) => line === file ||
      ((line.endsWith('/') || line.endsWith('/*')) && file.startsWith(line.replace(/\*$/, ''))));
    expect(outputs.filter((file) => !isIgnored(file))).toEqual([]);
    // Not the type declarations beside them (hls.d.mts, mp4box's in its folder): those are
    // written by hand, for the type checker, and committed.
    const tracked = execFileSync('git', ['ls-files', '--', ...outputs], {cwd: root, encoding: 'utf8'})
        .split('\n').filter((file) => file && !file.endsWith('.d.mts'));
    expect(tracked).toEqual([]);
  });
});

// The local check lints, tests and builds at once (tools/check.mjs): a copy written again is empty for a moment.
it('sync-vendor.mjs leaves a copy that is there already alone', () => {
  const said = execFileSync(process.execPath, ['tools/sync-vendor.mjs'], {cwd: root, encoding: 'utf8'});
  const copies = [...said.matchAll(/ -> (\S+) \((?:unchanged|updated)/g)].map(([, copy]) => copy);
  expect(copies.length).toBeGreaterThan(10);
  const written = () => copies.map((copy) => fs.statSync(path.join(root, copy)).mtimeMs);
  const before = written();
  execFileSync(process.execPath, ['tools/sync-vendor.mjs'], {cwd: root});
  expect(written()).toEqual(before);
});
