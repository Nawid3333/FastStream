// Runs the A/B benchmark of the player (tests/e2e/wdio.bench.conf.mjs) on two versions.
//   node tools/bench-ab.mjs --a main                 main against this checkout as it is
//   node tools/bench-ab.mjs --a <ref> --b <ref>      two commits
//   node tools/bench-ab.mjs --a-dir <web build> --b-dir <web build>   two builds made before
//   --rounds N          runs a build per scenario, besides the warm-up (default 5)
//   --scenarios a,b     mp4, hls, dash, idle (default all four); tabs (several players in
//                       several tabs; with --rate, as it measures who gets a slow line)
//   --rate M --ttfb T   media over one shared M Mbit/s line, T ms to each answer's first byte
//   --jitter P [--jitter-factor F]  the line falls to F (0.25) of its rate every other P ms
//   --conn C            each answer at most C Mbit/s, as servers that throttle a connection
//   --drop D            D percent of answers cut part-way (the same ones for both builds; a
//                       retry gets through)
//   --hang H            H percent of answers go silent part-way and keep their connection open,
//                       as a dead one does (other answers than --drop's; a retry gets through)
//   --http2             the servers speak HTTP/2 over TLS (a certificate made for the run, in
//                       memory), as most video hosts do; the line options apply the same way
//   --stall-ms S        how long the stall-* scenarios play before their seeks (60000)
//   --where             also lists which places in the player's code woke it up
//   --label-a/--label-b names for the report (default: the ref and its commit)
//   --clean             removes recorded benchmark worktrees and their builds, and stops
//   --trees <dir>       private cache with an existing parent (the Git common directory on Windows)
//   --render <report>   prints the report of an earlier run again from its .json in logs/bench
//                       (its name; the verdicts as they are now)
// A git ref is built once per commit in a private cache (under the temp folder on Unix,
// the Git common directory on Windows, or --trees),
// this checkout's node_modules linked in: both need the same pnpm-lock.yaml. Without --b, B is this checkout.
// The numbers go to logs/bench/ab-<time>.md and .json (method: docs/notes/player.md).
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';

const root = path.resolve(import.meta.dirname, '..');
const {values: args} = parseArgs({options: {
  'a': {type: 'string'},
  'b': {type: 'string'},
  'a-dir': {type: 'string'},
  'b-dir': {type: 'string'},
  'rounds': {type: 'string', default: '5'},
  'scenarios': {type: 'string', default: 'mp4,hls,dash,idle'},
  'rate': {type: 'string', default: '0'},
  'ttfb': {type: 'string', default: '0'},
  'jitter': {type: 'string', default: '0'},
  'jitter-factor': {type: 'string', default: '0.25'},
  'conn': {type: 'string', default: '0'},
  'drop': {type: 'string', default: '0'},
  'hang': {type: 'string', default: '0'},
  'http2': {type: 'boolean', default: false},
  'stall-ms': {type: 'string', default: '60000'},
  'trees': {type: 'string'},
  'clean': {type: 'boolean', default: false},
  'where': {type: 'boolean', default: false},
  'label-a': {type: 'string'},
  'label-b': {type: 'string'},
  'render': {type: 'string'},
}});

if (args.render) {
  // Only a report's name counts: the file is the one of that name in logs/bench.
  const file = path.join(root, 'logs', 'bench', path.basename(args.render));
  const {renderReport} = await import('../tests/e2e/bench/report.mjs');
  const run = JSON.parse(fs.readFileSync(file, 'utf8'));
  console.log(renderReport({at: path.basename(file, '.json').replace(/^ab-/, ''), ...run}));
  process.exit(0);
}

/**
 * @param {string[]} gitArgs
 * @param {string} [cwd]
 * @return {string}
 */
function git(gitArgs, cwd = root) {
  return execFileSync('git', gitArgs, {cwd, encoding: 'utf8'}).trim();
}

const uid = process.getuid?.();
const worktreeName = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function commonGitDir() {
  return fs.realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
}

/** Check the cache before using it for either a build or cleanup. */
function cacheDir(create) {
  const common = commonGitDir();
  const requested = path.resolve(args.trees ?? (uid === undefined ?
    path.join(common, 'faststream-bench') : path.join(os.tmpdir(), `faststream-bench-${uid}`)));
  let parent;
  try {
    parent = fs.realpathSync(path.dirname(requested));
  } catch (err) {
    if (!create && err.code === 'ENOENT') return;
    throw err;
  }
  const cache = path.join(parent, path.basename(requested));
  if (uid === undefined) {
    // Windows access is controlled by ACLs, so use the same trust boundary as Git metadata.
    if (parent !== common) throw new Error('--trees must be a direct child of the Git common directory on Windows');
  } else {
    for (let dir = parent; ; dir = path.dirname(dir)) {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || (st.uid !== uid && st.uid !== 0) ||
          ((st.mode & 0o022) && !(st.mode & 0o1000))) {
        throw new Error(`Unsafe benchmark cache parent: ${dir}`);
      }
      if (dir === path.dirname(dir)) break;
    }
  }
  if (create) {
    try {
      fs.mkdirSync(cache, {mode: 0o700});
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  const st = fs.lstatSync(cache, {throwIfNoEntry: false});
  if (!st) return;
  if (!st.isDirectory() || fs.realpathSync(cache) !== cache ||
      (uid !== undefined && (st.uid !== uid || (st.mode & 0o077)))) {
    throw new Error(`Benchmark cache must be a private directory: ${cache}`);
  }
  return cache;
}

/** A record lives in Git's per-worktree metadata and disappears when Git removes the worktree. */
function worktreeRecord(tree) {
  if (!fs.lstatSync(tree, {throwIfNoEntry: false})?.isDirectory() ||
      fs.realpathSync(tree) !== tree) return;
  const entries = git(['worktree', 'list', '--porcelain', '-z']).split('\0');
  if (!entries.some((entry, i) => (i === 0 || entries[i - 1] === '') &&
      entry.startsWith('worktree ') && path.normalize(entry.slice(9)) === tree)) return;
  const admin = fs.realpathSync(git(['rev-parse', '--absolute-git-dir'], tree));
  if (path.dirname(admin) === path.join(commonGitDir(), 'worktrees')) {
    return path.join(admin, 'faststream-bench');
  }
}

function isBenchmarkWorktree(tree) {
  const record = worktreeRecord(tree);
  return record && fs.lstatSync(record, {throwIfNoEntry: false})?.isFile() &&
    fs.readFileSync(record, 'utf8') === tree;
}

/**
 * The build:keep steps run with node: pnpm in a worktree whose node_modules is a link would install into it.
 * @param {string} dir
 */
function build(dir) {
  for (const step of [['tools/sync-vendor.mjs'], ['localescript.mjs'], ['build.mjs', '--keep']]) {
    const done = spawnSync(process.execPath, step, {cwd: dir, stdio: 'inherit'});
    if (done.status !== 0) throw new Error(`${step.join(' ')} failed in ${dir}`);
  }
}

/**
 * @param {string} ref
 * @return {{dir: string, label: string}} Its web build.
 */
function buildRef(ref) {
  const sha = git(['rev-parse', '--verify', `${ref}^{commit}`]);
  const label = `${ref} (${sha.slice(0, 8)})`;
  const lockHere = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  const lockThere = git(['show', `${sha}:pnpm-lock.yaml`]);
  if (lockHere.replace(/\r\n/g, '\n').trim() !== lockThere.replace(/\r\n/g, '\n').trim()) {
    throw new Error(`${label} has another pnpm-lock.yaml than this checkout: build it in a checkout of its own and pass --a-dir/--b-dir`);
  }
  const tree = path.join(cacheDir(true), sha);
  if (!fs.lstatSync(tree, {throwIfNoEntry: false})) {
    git(['worktree', 'add', '--detach', '--', tree, sha]);
    const record = worktreeRecord(tree);
    if (!record) throw new Error(`Could not identify the new benchmark worktree: ${tree}`);
    fs.writeFileSync(record, tree, {flag: 'wx'});
  } else if (!isBenchmarkWorktree(tree)) {
    throw new Error(`Not a recorded benchmark worktree: ${tree}. Choose a fresh --trees directory.`);
  }
  const web = path.join(tree, 'built', 'web');
  const stamp = path.join(tree, '.bench-built');
  // The stamp names the commit its build was made from.
  let stamped = '';
  try {
    stamped = fs.readFileSync(stamp, 'utf8').trim();
  } catch {
    // never built here
  }
  if (stamped === sha && fs.existsSync(path.join(web, 'player', 'index.html'))) {
    console.log(`${label}: using its build from before (${web})`);
    return {dir: web, label};
  }
  const modules = path.join(tree, 'node_modules');
  if (!fs.existsSync(modules)) {
    fs.symlinkSync(path.join(root, 'node_modules'), modules, process.platform === 'win32' ? 'junction' : 'dir');
  }
  console.log(`${label}: building in ${tree}`);
  build(tree);
  fs.writeFileSync(stamp, sha + '\n');
  return {dir: web, label};
}

/**
 * @param {'a'|'b'} side
 * @return {{dir: string, label: string}}
 */
function side(side) {
  const dir = args[`${side}-dir`];
  if (dir) return {dir: path.resolve(dir), label: path.resolve(dir)};
  const ref = args[side];
  if (ref) return buildRef(ref);
  if (side === 'a') throw new Error('name A: --a <git ref> or --a-dir <web build>');
  const head = git(['rev-parse', '--short=8', 'HEAD']);
  const dirty = git(['status', '--porcelain', '--untracked-files=no']) ? ', with changes' : '';
  console.log('B: building this checkout');
  build(root);
  return {dir: path.join(root, 'built', 'web'), label: `this checkout (${head}${dirty})`};
}

/** The node_modules link goes first, so removing the tree cannot reach this checkout's node_modules. */
function clean() {
  const cache = cacheDir(false);
  if (!cache) return;
  for (const name of fs.readdirSync(cache)) {
    const tree = path.join(cache, name);
    if (!worktreeName.test(name) || !isBenchmarkWorktree(tree)) continue;
    const modules = path.join(tree, 'node_modules');
    if (fs.lstatSync(modules, {throwIfNoEntry: false})?.isSymbolicLink()) fs.unlinkSync(modules);
    git(['worktree', 'remove', '--force', '--', tree]);
    console.log(`removed ${tree}`);
  }
}

if (args.clean) {
  clean();
  process.exit(0);
}
const a = side('a');
const b = side('b');
console.log(`A = ${a.label}\nB = ${b.label}`);
const wdio = path.join(root, 'node_modules', '@wdio', 'cli', 'bin', 'wdio.js');
const run = spawnSync(process.execPath, [wdio, 'run', path.join(root, 'tests', 'e2e', 'wdio.bench.conf.mjs')], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    BENCH_A_DIR: a.dir,
    BENCH_B_DIR: b.dir,
    BENCH_A_LABEL: args['label-a'] || a.label,
    BENCH_B_LABEL: args['label-b'] || b.label,
    BENCH_WHERE: args.where ? '1' : '0',
    BENCH_ROUNDS: args.rounds,
    BENCH_SCENARIOS: args.scenarios,
    BENCH_RATE_MBIT: args.rate,
    BENCH_TTFB_MS: args.ttfb,
    BENCH_JITTER_MS: args.jitter,
    BENCH_JITTER_FACTOR: args['jitter-factor'],
    BENCH_CONN_MBIT: args.conn,
    BENCH_DROP_PCT: args.drop,
    BENCH_STALL_MS: args['stall-ms'],
    BENCH_HANG_PCT: args.hang,
    BENCH_HTTP2: args.http2 ? '1' : '0',
  },
});
process.exit(run.status ?? 1);
