// @ts-check
// CI's quick checks here, side by side, before a push: about a minute.
//   node tools/check.mjs [--all] [--e2e]     (pnpm run check)
//     --all  also the checks of files this branch did not change
//     --e2e  then the browser spec files this branch changed; those that open mpv or need more than a build are named
// Exit 0: all passed. A check that cannot run here is named, not counted.

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {wslDistros} from './verify-linux.mjs';
import pkg from '../package.json' with {type: 'json'};

const root = path.resolve(import.meta.dirname, '..');
const scripts = /** @type {Record<string, string>} */ (pkg.scripts);
const LimitMinutes = 5;
const E2eLimitMinutes = 30;

/**
 * @typedef {object} Check
 * @property {string} name
 * @property {string} [script] - Of package.json; its commands joined by && run in turn.
 * @property {boolean} [reads] - Reads what the build made: not run when that failed.
 * @property {RegExp} [files] - Runs only when this branch changed one of these.
 * @property {boolean} [workflows] - CI's "Lint workflows" job, on Linux or in WSL.
 */

/**
 * The build runs alone, first: it writes files the others read (chrome/manifest.json, the libraries' copies).
 * @type {Check[]}
 */
export const CHECKS = [
  {name: 'Build', script: 'build:keep'},
  {name: 'ESLint', script: 'lint'},
  {name: 'Types', script: 'typecheck'},
  {name: 'Unit tests', script: 'test'},
  {name: 'addons-linter, GitHub build', script: 'lint:github', reads: true},
  {name: 'addons-linter, AMO build', script: 'lint:amo', reads: true},
  {name: 'WebVTT library', script: 'verify:vtt', files: /^(chrome\/player\/modules\/vtt|tools\/verify-vtt)/},
  {name: 'fsaunpack', script: 'verify:fsaunpack', files: /^(fsaunpack\/|tools\/verify-fsaunpack)/},
  {name: 'Workflows', workflows: true, files: /^(\.github\/|tests\/workflows\/|tools\/(linux\/|[^/]+\.(sh|mjs)$))/},
];

/** The configuration that runs a folder's browser specs. */
const E2E_CONFIGS = {
  'specs': 'wdio.conf.mjs',
  'ext-specs': 'wdio.extension.conf.mjs',
  'classic-specs': 'wdio.classic.conf.mjs',
  'pbm-specs': 'wdio.pbm.conf.mjs',
};

/**
 * @param {string[]} changed
 * @param {boolean} all
 * @return {Check[]}
 */
export function checksFor(changed, all) {
  return CHECKS.filter(({files}) => all || !files || changed.some((file) => files.test(file)));
}

/**
 * @param {string[]} changed
 * @return {{runs: Array<{config: string, specs: string[]}>, left: string[]}} `left`: they start the mpv of this PC, or
 *   their suite has a run of its own (an account, live sites).
 */
export function specsFor(changed) {
  const specs = changed.filter((file) => /^tests\/e2e\/.+\.e2e\.mjs$/.test(file));
  const runs = Object.entries(E2E_CONFIGS).map(([folder, config]) => ({
    config: `tests/e2e/${config}`,
    specs: specs.filter((file) => file.startsWith(`tests/e2e/${folder}/`) && !/mpv/i.test(path.posix.basename(file))),
  })).filter(({specs}) => specs.length > 0);
  return {runs, left: specs.filter((file) => !runs.some((run) => run.specs.includes(file)))};
}

/**
 * @param {...string} args
 * @return {string[]} git's lines.
 */
function git(...args) {
  const {status, stdout, stderr} = spawnSync('git', args, {cwd: root, encoding: 'utf8'});
  if (status !== 0) throw new Error(`git ${args[0]}: ${stderr.trim()}`);
  return stdout.split('\n').filter(Boolean);
}

/** @return {string[]} The files that differ from where the branch left origin/main, committed or not. */
function changedFiles() {
  const [base] = git('merge-base', 'origin/main', 'HEAD');
  // A renamed file counts under both names.
  return [...git('diff', '--name-only', '--no-renames', base), ...git('ls-files', '--others', '--exclude-standard')];
}

/** @type {Set<import('node:child_process').ChildProcess>} */
const live = new Set();

/** @param {import('node:child_process').ChildProcess} child */
function stopTree(child) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {stdio: 'ignore'});
    return;
  }
  try {
    process.kill(-Number(child.pid), 'SIGKILL');
  } catch (e) {
    // It ended by itself meanwhile.
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ESRCH') throw e;
  }
}

/** Ctrl+C reaches none of the checks: each has a console, or a process group, of its own. */
function stopWithThis() {
  for (const signal of /** @type {const} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
    process.once(signal, () => {
      for (const child of live) stopTree(child);
      process.exit(130);
    });
  }
}

/**
 * @param {string} command
 * @param {string[]} [args] - None: a command line for the shell, as pnpm runs a script.
 * @param {number} [limit] - In minutes.
 * @return {Promise<{ok: boolean, output: string}>}
 */
function run(command, args, limit = LimitMinutes) {
  return new Promise((resolve) => {
    const env = {...process.env};
    const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = [path.join(root, 'node_modules', '.bin'), env[key]].join(path.delimiter);
    const child = spawn(command, args ?? [], {
      cwd: root,
      env,
      shell: !args,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    live.add(child);
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => output += text);
    const timer = setTimeout(() => {
      output += `\nStopped: not done after ${limit} minutes.\n`;
      stopTree(child);
    }, limit * 60 * 1000);
    child.on('error', (error) => output += error.message);
    child.on('close', (code) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ok: code === 0, output});
    });
  });
}

/** @return {{command: string, args?: string[]}|{missing: string}} What runs CI's workflow checks here. */
function workflowChecks() {
  if (process.platform !== 'win32') {
    const absent = ['actionlint', 'zizmor'].filter((tool) => spawnSync(tool, ['--version']).status !== 0);
    return absent.length ? {missing: `needs ${absent.join(' and ')}, which tools/linux/setup.sh installs`} :
      {command: 'actionlint && zizmor --offline --format plain .github/ && bash tests/workflows/run.sh'};
  }
  const once = 'needs `pnpm run verify:linux workflows` once, which sets WSL up';
  const distro = wslDistros().filter((name) => /^Ubuntu-\d/.test(name)).sort().at(-1);
  if (!distro) return {missing: once};
  /** @param {...string} args */
  const wsl = (...args) => spawnSync('wsl.exe', ['-d', distro, '-u', 'faststream', '-e', ...args], {encoding: 'utf8'});
  if (wsl('which', 'actionlint', 'zizmor').status !== 0) return {missing: once};
  const there = wsl('wslpath', '-a', root).stdout.trim();
  return {command: 'wsl.exe', args: ['-d', distro, '-u', 'faststream', '-e', 'bash', `${there}/tools/linux/verify.sh`, there, 'workflows']};
}

/**
 * @param {string[]} args
 * @return {Promise<number>}
 */
async function main(args) {
  if (args.some((arg) => !['--all', '--e2e'].includes(arg))) {
    console.error('usage: node tools/check.mjs [--all] [--e2e]');
    return 2;
  }
  const changed = changedFiles();
  /** @type {Array<{name: string, output: string}>} */
  const failed = [];
  /**
   * @param {string} name
   * @param {() => Promise<{ok: boolean, output: string}>} work
   * @return {Promise<boolean>}
   */
  const report = async (name, work) => {
    const start = performance.now();
    const {ok, output} = await work();
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${((performance.now() - start) / 1000).toFixed(1).padStart(6)} s  ${name}`);
    if (!ok) failed.push({name, output});
    return ok;
  };

  stopWithThis();
  /**
   * @param {Check} check
   * @return {Promise<boolean>|undefined}
   */
  const start = (check) => {
    if (!check.workflows) return report(check.name, () => run(scripts[/** @type {string} */ (check.script)]));
    const how = workflowChecks();
    if ('command' in how) return report(check.name, () => run(how.command, how.args));
    console.log(`--             ${check.name}: ${how.missing}`);
    return undefined;
  };
  const [build, ...others] = checksFor(changed, args.includes('--all'));
  const built = await start(build);
  await Promise.all(others.map((check) => {
    if (built || !check.reads) return start(check);
    console.log(`--             ${check.name}: not run, the build failed`);
    return undefined;
  }));

  if (args.includes('--e2e') && failed.length === 0) {
    const {runs, left} = specsFor(changed.filter((file) => fs.existsSync(path.join(root, file))));
    // One after another: they listen on the same ports.
    for (const {config, specs} of runs) {
      const wdio = ['node_modules/@wdio/cli/bin/wdio.js', 'run', config, ...specs.flatMap((file) => ['--spec', file])];
      await report(specs.map((file) => path.posix.basename(file)).join(', '), () => run('node', wdio, E2eLimitMinutes));
    }
    for (const file of left) console.log(`--             ${path.posix.basename(file)}: not run here, it opens mpv or its suite has a run of its own`);
  }

  for (const {name, output} of failed) {
    // What failed comes last in each one's output.
    console.log(`\n=== ${name}\n${output.trim().split('\n').slice(-80).join('\n')}`);
  }
  console.log(failed.length ? `\nFailed: ${failed.map(({name}) => name).join('; ')}` : '\nAll passed.');
  return failed.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
