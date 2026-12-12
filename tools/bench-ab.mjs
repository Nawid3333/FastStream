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
//   --clean             removes the worktrees and builds made for earlier runs, and stops
//   --render <report>   prints the report of an earlier run again from its .json in logs/bench
//                       (its name; the verdicts as they are now)
// A git ref is built once per commit in a worktree of its own (under the Git directory, or a private POSIX --trees path),
// this checkout's node_modules linked in: both need the same pnpm-lock.yaml. Without --b, B is this checkout.
// The numbers go to logs/bench/ab-<time>.md and .json (method: docs/notes/player.md).
import {execFileSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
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

/** @return {string} The canonical Git directory shared by this repository's worktrees. */
function commonDir() {
  return fs.realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
}

/**
 * @param {boolean} create
 * @return {string | undefined}
 */
function cacheDir(create) {
  const uid = process.geteuid?.();
  if (args.trees && uid === undefined) {
    throw new Error('--trees needs POSIX ownership checks; omit it to use the repository cache');
  }
  const requested = args.trees ? path.resolve(args.trees) : path.join(commonDir(), 'faststream-bench');
  const parent = fs.realpathSync(path.dirname(requested));
  const dir = path.join(parent, path.basename(requested));
  if (uid !== undefined) {
    // A private leaf is insufficient if another user can replace any of its parents.
    // Sticky directories (such as /tmp) protect entries owned by us or root.
    const parents = [];
    for (let at = parent; ; at = path.dirname(at)) {
      parents.unshift(at);
      if (at === path.dirname(at)) break;
    }
    for (const at of parents) {
      const st = fs.lstatSync(at);
      if (!st.isDirectory() || (st.uid !== uid && st.uid !== 0) ||
          ((st.mode & 0o022) && !(st.mode & 0o1000))) {
        throw new Error(`Unsafe benchmark cache parent: ${at}`);
      }
    }
  }
  if (create) {
    try {
      fs.mkdirSync(dir, {mode: 0o700});
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    }
  }
  const st = fs.lstatSync(dir, {throwIfNoEntry: false});
  if (!st && !create) return;
  if (!st?.isDirectory() || (uid !== undefined && (st.uid !== uid || (st.mode & 0o077)))) {
    throw new Error(`Unsafe benchmark cache: ${dir}; choose a new private --trees directory`);
  }
  return dir;
}

/**
 * @param {string} tree
 * @return {string | undefined} The registered HEAD of this worktree.
 */
function benchWorktreeHead(tree) {
  if (!fs.lstatSync(tree, {throwIfNoEntry: false})?.isDirectory()) return;
  for (const entry of git(['worktree', 'list', '--porcelain', '-z']).split('\0\0')) {
    const [worktree, head] = entry.split('\0');
    if (worktree.startsWith('worktree ') && path.normalize(worktree.slice(9)) === tree &&
        head?.startsWith('HEAD ')) {
      return head.slice(5);
    }
  }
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
  const sha = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  const label = `${ref} (${sha.slice(0, 8)})`;
  const lockHere = fs.readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  const lockThere = git(['show', `${sha}:pnpm-lock.yaml`]);
  if (lockHere.replace(/\r\n/g, '\n').trim() !== lockThere.replace(/\r\n/g, '\n').trim()) {
    throw new Error(`${label} has another pnpm-lock.yaml than this checkout: build it in a checkout of its own and pass --a-dir/--b-dir`);
  }
  const cache = cacheDir(true);
  if (!cache) throw new Error('Could not create benchmark cache');
  const tree = path.join(cache, sha);
  const web = path.join(tree, 'built', 'web');
  const stamp = path.join(tree, '.bench-built');
  if (fs.lstatSync(tree, {throwIfNoEntry: false})) {
    if (benchWorktreeHead(tree) !== sha ||
        !fs.lstatSync(stamp, {throwIfNoEntry: false})?.isFile() ||
        fs.readFileSync(stamp, 'utf8').trim() !== sha ||
        !fs.existsSync(path.join(web, 'player', 'index.html'))) {
      throw new Error(`Invalid or incomplete benchmark build: ${tree}; use --clean or a new cache`);
    }
    console.log(`${label}: using its build from before (${web})`);
    return {dir: web, label};
  }
  // Never run build scripts from an existing tree, even after an interrupted build.
  git(['worktree', 'add', '--detach', tree, sha]);
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(tree, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir');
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

/** Remove only benchmark worktrees in the validated cache. */
function clean() {
  const cache = cacheDir(false);
  if (!cache) return;
  for (const name of fs.readdirSync(cache)) {
    const tree = path.join(cache, name);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(name) || !benchWorktreeHead(tree)) {
      throw new Error(`Unexpected benchmark cache entry: ${tree}`);
    }
    git(['worktree', 'remove', '--force', tree]);
    console.log(`removed ${tree}`);
  }
  fs.rmdirSync(cache);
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
