import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

const script = path.resolve(import.meta.dirname, '../../tools/bench-ab.mjs');
/** @type {string} */
let dir;
/** @type {string} */
let repo;

const git = (...args) => execFileSync('git', args, {cwd: repo, encoding: 'utf8'}).trim();
const bench = (...args) => spawnSync(process.execPath, ['tools/bench-ab.mjs', ...args], {cwd: repo, encoding: 'utf8'});

// A repository whose build writes one page and whose wdio does nothing.
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-cache-')));
  repo = path.join(dir, 'repo');
  const files = {
    'tools/bench-ab.mjs': fs.readFileSync(script),
    'pnpm-lock.yaml': 'fixture\n',
    '.gitignore': 'node_modules\nbuilt\n',
    'tools/sync-vendor.mjs': '',
    'localescript.mjs': '',
    'build.mjs': `import fs from 'node:fs';
      fs.mkdirSync('built/web/player', {recursive: true});
      fs.writeFileSync('built/web/player/index.html', '');`,
    'node_modules/@wdio/cli/bin/wdio.js': '',
  };
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, name)), {recursive: true});
    fs.writeFileSync(path.join(repo, name), content);
  }
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
});

afterEach(() => {
  fs.rmSync(dir, {recursive: true, force: true});
});

describe('bench-ab\'s worktrees', {timeout: 60000}, () => {
  it('builds a commit once inside the repository\'s .git folder, and --clean removes it', () => {
    const tree = path.join(repo, '.git', 'faststream-bench', git('rev-parse', 'HEAD'));
    const run = bench('--a', 'HEAD', '--b', 'HEAD');
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain(`building in ${tree}`);
    expect(run.stdout).toContain('using its build from before');
    expect(fs.existsSync(path.join(tree, 'built', 'web', 'player', 'index.html'))).toBe(true);

    const clean = bench('--clean');
    expect(clean.status, clean.stderr).toBe(0);
    expect(fs.existsSync(path.dirname(tree))).toBe(false);
    expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
    expect(fs.existsSync(path.join(repo, 'node_modules/@wdio/cli/bin/wdio.js'))).toBe(true);
  });

  it('--clean leaves a worktree alone that a link in its folder leads to', () => {
    const other = path.join(dir, 'other');
    const trees = path.join(dir, 'trees');
    git('worktree', 'add', '-q', '--detach', other, 'HEAD');
    fs.symlinkSync(path.join(repo, 'node_modules'), path.join(other, 'node_modules'), 'junction');
    fs.mkdirSync(trees);
    fs.symlinkSync(other, path.join(trees, git('rev-parse', 'HEAD')), 'junction');

    const clean = bench('--clean', '--trees', trees);
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain('left alone');
    expect(fs.existsSync(path.join(other, 'build.mjs'))).toBe(true);
    expect(fs.existsSync(path.join(other, 'node_modules'))).toBe(true);
  });
});
