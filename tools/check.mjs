// @ts-check
// CI's quick checks here, side by side, before a push: about a minute.
//   node tools/check.mjs [--e2e]     (pnpm run check)
//     --e2e  then the browser spec files this branch changed; those that open mpv, or whose suite has a run of its own, are named
// Exit 0: all that can run here passed; the last line names the others.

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
 * @property {string} [command] - In place of a script.
 * @property {boolean} [reads] - Reads what the build made: not run when that failed.
 * @property {boolean} [workflows] - CI's "Lint workflows" job, on Linux or in WSL.
 */

/**
 * The build runs alone, first: it writes files the others read (chrome/manifest.json, the libraries' copies).
 * @type {Check[]}
 */
export const CHECKS = [
  {name: 'Build', script: 'build:keep'},
  {name: 'Install scripts', command: 'pnpm permissions check'},
  {name: 'ESLint', script: 'lint'},
  {name: 'Types', script: 'typecheck'},
  {name: 'Unit tests', script: 'test'},
  {name: 'addons-linter, GitHub build', script: 'lint:github', reads: true},
  {name: 'addons-linter, AMO build', script: 'lint:amo', reads: true},
  {name: 'WebVTT library', script: 'verify:vtt'},
  {name: 'fsaunpack', script: 'verify:fsaunpack'},
  {name: 'Workflows', workflows: true},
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
 * @return {{runs: Array<{config: string, specs: string[]}>, left: string[]}} `left`: they start the mpv of this PC, or
 *   their suite has a run of its own (an account, live sites).
 */
export function specsFor(changed) {
  const specs = changed.filter((file) => /^tests\/e2e\/.+\.e2e\.mjs$/.test(file));
  const runs = Object.entries(E2E_CONFIGS).map(([folder, config]) => ({
    config: `tests/e2e/${config}`,
    specs: specs.filter((file) => file.startsWith(`tests/e2e/${folder}/`) && !/mpv/i.test(file)),
  })).filter(({specs}) => specs.length > 0);
  return {runs, left: specs.filter((file) => !runs.some((run) => run.specs.includes(file)))};
}

/**
 * @param {...string} args
 * @return {string}
 */
function git(...args) {
  const {status, stdout, stderr} = spawnSync('git', args, {cwd: root, encoding: 'utf8'});
  if (status !== 0) throw new Error(`git ${args[0]}: ${stderr.trim()}`);
  return stdout;
}

/** @return {string[]} The files that differ from where the branch left origin/main, committed or not. */
function changedFiles() {
  const base = git('merge-base', 'origin/main', 'HEAD').trim();
  // -z: a name that is not ASCII comes in quotes otherwise.
  return [git('diff', '-z', '--name-only', base), git('ls-files', '-z', '--others', '--exclude-standard')]
      .flatMap((names) => names.split('\0').filter(Boolean));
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
export function run(command, args, limit = LimitMinutes) {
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
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      stopTree(child);
      // What the command started may hold them open when the command itself has ended.
      for (const stream of [child.stdout, child.stderr]) stream.destroy();
    }, limit * 60 * 1000);
    child.on('error', (error) => output += error.message);
    child.on('close', (code) => {
      clearTimeout(timer);
      live.delete(child);
      if (late) output += `\nStopped: not done after ${limit} minutes.\n`;
      resolve({ok: code === 0 && !late, output});
    });
  });
}

/** @return {{command: string, args?: string[]}|{missing: string}} What runs CI's workflow checks here. */
function workflowChecks() {
  // Without shellcheck, actionlint leaves the run: scripts unchecked and says nothing.
  if (process.platform !== 'win32') {
    const absent = ['actionlint', 'shellcheck', 'zizmor'].filter((tool) => spawnSync(tool, ['--version']).error);
    return absent.length ? {missing: `needs ${absent.join(' and ')}, which tools/linux/setup.sh installs`} :
      {command: 'actionlint && zizmor --offline --format plain .github/ && bash tests/workflows/run.sh'};
  }
  const once = 'needs `pnpm run verify:linux workflows` once, which sets WSL up';
  const distro = wslDistros().filter((name) => /^Ubuntu-\d/.test(name)).sort().at(-1);
  if (!distro) return {missing: once};
  /** @param {...string} args */
  const wsl = (...args) => spawnSync('wsl.exe', ['-d', distro, '-u', 'faststream', '-e', ...args], {encoding: 'utf8'});
  if (wsl('which', 'actionlint', 'shellcheck', 'zizmor').status !== 0) return {missing: once};
  const there = wsl('wslpath', '-a', root).stdout.trim();
  if (!there.startsWith('/')) return {missing: `WSL gives no path for ${root}`};
  return {command: 'wsl.exe', args: ['-d', distro, '-u', 'faststream', '-e', 'bash', `${there}/tools/linux/verify.sh`, there, 'workflows']};
}

/**
 * @param {string[]} args
 * @param {Check[]} [checks]
 * @return {Promise<number>} The exit code.
 */
export async function main(args, checks = CHECKS) {
  if (args.some((arg) => arg !== '--e2e')) {
    console.error('usage: node tools/check.mjs [--e2e]');
    return 2;
  }
  // First, so that an error here (no origin/main) does not come after a minute of checks.
  const changedSpecs = args.includes('--e2e') ?
    specsFor(changedFiles().filter((file) => fs.existsSync(path.join(root, file)))) : {runs: [], left: []};
  /** @type {Array<{name: string, output: string}>} */
  const failed = [];
  /** @type {string[]} */
  const notRun = [];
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

  /**
   * @param {string} name
   * @param {string} why
   */
  const leaveOut = (name, why) => {
    console.log(`--             ${name}: ${why}`);
    notRun.push(name);
  };

  /**
   * @param {Check} check
   * @return {Promise<boolean>|undefined}
   */
  const start = (check) => {
    if (!check.workflows) return report(check.name, () => run(check.command ?? scripts[/** @type {string} */ (check.script)]));
    const how = workflowChecks();
    if ('command' in how) return report(check.name, () => run(how.command, how.args));
    leaveOut(check.name, how.missing);
    return undefined;
  };
  const [build, ...others] = checks;
  const built = await start(build);
  await Promise.all(others.map((check) => {
    if (built || !check.reads) return start(check);
    leaveOut(check.name, 'the build failed');
    return undefined;
  }));

  const quickFailed = failed.length > 0;
  // One after another: they listen on the same ports.
  for (const {config, specs} of changedSpecs.runs) {
    const name = specs.map((file) => path.posix.basename(file)).join(', ');
    const wdio = ['node_modules/@wdio/cli/bin/wdio.js', 'run', config, ...specs.flatMap((file) => ['--spec', file])];
    if (quickFailed) leaveOut(name, 'a quick check failed');
    else await report(name, () => run('node', wdio, E2eLimitMinutes));
  }
  for (const file of changedSpecs.left) leaveOut(path.posix.basename(file), 'it opens mpv, or its suite has a run of its own');

  for (const {name, output} of failed) {
    // What failed comes last in each one's output.
    console.log(`\n=== ${name}\n${output.trim().split('\n').slice(-80).join('\n')}`);
  }
  console.log(failed.length ? `\nFailed: ${failed.map(({name}) => name).join('; ')}` : '\nAll passed.');
  if (notRun.length) console.log(`Not run here: ${notRun.join('; ')}`);
  return failed.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  stopWithThis();
  process.exitCode = await main(process.argv.slice(2));
}
