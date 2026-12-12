import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, it} from 'vitest';

let root;
let cache;
const git = (...args) => execFileSync('git', args, {cwd: root, encoding: 'utf8'}).trim();
const bench = (...args) => execFileSync(process.execPath, [
  path.join(root, 'tools', 'bench-ab.mjs'),
  '--trees',
  cache,
  ...args,
], {encoding: 'utf8', stdio: 'pipe'});
const link = (target, name) => fs.symlinkSync(target, name, process.platform === 'win32' ? 'junction' : 'dir');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bench-cache-test-'));
  git('init', '--quiet');
  cache = path.join(root, '.git', 'cache');
  fs.mkdirSync(path.join(root, 'tools'));
  fs.copyFileSync(path.join(import.meta.dirname, '../../tools/bench-ab.mjs'), path.join(root, 'tools/bench-ab.mjs'));
  fs.writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'fixture\n');
  fs.writeFileSync(path.join(root, 'tools/sync-vendor.mjs'), '');
  fs.writeFileSync(path.join(root, 'localescript.mjs'), '');
  fs.writeFileSync(path.join(root, 'build.mjs'), `
    import fs from 'node:fs';
    fs.mkdirSync('built/web/player', {recursive: true});
    fs.writeFileSync('built/web/player/index.html', '');
  `);
  const wdio = path.join(root, 'node_modules/@wdio/cli/bin');
  fs.mkdirSync(wdio, {recursive: true});
  fs.writeFileSync(path.join(wdio, 'wdio.js'), '');
  git('add', 'tools', 'pnpm-lock.yaml', 'localescript.mjs', 'build.mjs');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'Fixture');
});

afterEach(() => {
  if (root) fs.rmSync(root, {recursive: true, force: true});
});

it('reuses and cleans the worktree it created while preserving other entries', () => {
  const sha = git('rev-parse', 'HEAD');
  expect(bench('--a', 'HEAD', '--b-dir', root)).toContain('building in');
  expect(bench('--a', 'HEAD', '--b-dir', root)).toContain('using its build from before');
  const unrelated = path.join(cache, 'a'.repeat(40));
  git('worktree', 'add', '--detach', unrelated, 'HEAD');
  const otherEntry = path.join(cache, 'b'.repeat(40));
  link(path.join(root, 'tools'), otherEntry);

  expect(bench('--clean')).toContain('removed');
  expect(fs.existsSync(path.join(cache, sha))).toBe(false);
  expect(fs.existsSync(path.join(unrelated, 'pnpm-lock.yaml'))).toBe(true);
  expect(fs.lstatSync(otherEntry).isSymbolicLink()).toBe(true);
  expect(fs.existsSync(path.join(root, 'node_modules/@wdio/cli/bin/wdio.js'))).toBe(true);
});

it('refuses a linked cache directory', () => {
  link(path.join(root, 'tools'), cache);
  expect(() => bench('--clean')).toThrow('Benchmark cache must be a private directory');
});

it.skipIf(process.getuid === undefined)('refuses a cache writable by other users', () => {
  fs.mkdirSync(cache);
  fs.chmodSync(cache, 0o777);
  expect(() => bench('--clean')).toThrow('Benchmark cache must be a private directory');
});
