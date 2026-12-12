import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

const script = path.resolve(import.meta.dirname, '../../tools/bench-ab.mjs');
let dir;

afterEach(() => {
  if (dir) fs.rmSync(dir, {recursive: true, force: true});
  dir = undefined;
});

const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

function fixture() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-cache-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  fs.mkdirSync(path.join(repo, 'tools'));
  fs.copyFileSync(script, path.join(repo, 'tools/bench-ab.mjs'));
  fs.writeFileSync(path.join(repo, 'pnpm-lock.yaml'), 'fixture\n');
  for (const file of ['tools/sync-vendor.mjs', 'localescript.mjs']) {
    fs.writeFileSync(path.join(repo, file), '');
  }
  fs.writeFileSync(path.join(repo, 'build.mjs'), `
    import fs from 'node:fs';
    fs.mkdirSync('built/web/player', {recursive: true});
    fs.writeFileSync('built/web/player/index.html', '<title>Fixture</title>');
  `);
  git(repo, 'add', '.');
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
  const wdio = path.join(repo, 'node_modules/@wdio/cli/bin');
  fs.mkdirSync(wdio, {recursive: true});
  fs.writeFileSync(path.join(wdio, 'wdio.js'), '');
  return {
    sha: git(repo, 'rev-parse', 'HEAD'),
    cache: path.join(repo, '.git', 'faststream-bench'),
    run: (...args) => spawnSync(process.execPath, ['tools/bench-ab.mjs', ...args], {cwd: repo, encoding: 'utf8'}),
  };
}

describe('benchmark checkout cache', {timeout: 30000}, () => {
  it('builds a new worktree, reuses the stamped build, then cleans it', () => {
    const {cache, sha, run} = fixture();
    const first = run('--a', 'HEAD', '--b', 'HEAD');
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain('building in');
    expect(first.stdout).toContain('using its build from before');
    if (process.geteuid) expect(fs.statSync(cache).mode & 0o777).toBe(0o700);

    fs.unlinkSync(path.join(cache, sha, '.bench-built'));
    const retry = run('--a', 'HEAD', '--b', 'HEAD');
    expect(retry.status).toBe(1);
    expect(retry.stderr).toContain('Invalid or incomplete benchmark build');
    expect(retry.stdout).not.toContain('building in');

    const clean = run('--clean');
    expect(clean.status, clean.stderr).toBe(0);
    expect(fs.existsSync(cache)).toBe(false);
    expect(run('--a', 'HEAD', '--b', 'HEAD').status).toBe(0);
  });

  it.skipIf(process.platform === 'win32')('rejects cache and worktree symlinks', () => {
    const {cache, sha, run} = fixture();
    const other = path.join(dir, 'other');
    fs.mkdirSync(other, {mode: 0o700});
    fs.symlinkSync(other, cache);
    expect(run('--a', 'HEAD').stderr).toContain('Unsafe benchmark cache');
    fs.unlinkSync(cache);
    fs.mkdirSync(cache, {mode: 0o700});
    fs.symlinkSync(other, path.join(cache, sha));
    expect(run('--a', 'HEAD').stderr).toContain('Invalid or incomplete benchmark build');
    expect(run('--clean').stderr).toContain('Unexpected benchmark cache entry');
    expect(fs.existsSync(other)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('rejects a public cache or a replaceable parent', () => {
    const {run} = fixture();
    const parent = path.join(dir, 'shared');
    const cache = path.join(parent, 'bench');
    fs.mkdirSync(parent);
    fs.mkdirSync(cache);
    fs.chmodSync(cache, 0o755);
    expect(run('--a', 'HEAD', '--trees', cache).stderr).toContain('Unsafe benchmark cache:');
    fs.chmodSync(cache, 0o700);
    fs.chmodSync(parent, 0o777);
    expect(run('--a', 'HEAD', '--trees', cache).stderr).toContain('Unsafe benchmark cache parent:');
  });
});
