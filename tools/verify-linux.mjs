// @ts-check
// Runs CI's Linux checks here, before pushing:
//   pnpm run verify:linux [all|verify|workflows] [--distro <WSL distro>]...
// CI's Ubuntu ffmpeg has libx264, which Windows may lack: this runs CI's verify and workflows jobs in WSL,
// after tools/linux/setup.sh provisions the distro like the runner; verify.sh runs on a copy of the tree.
// On the newest Ubuntu release GitHub offers (runner-images.yml's list); a release WSL lacks is installed.
// ubuntu-latest is not repeated: CI runs it on every push. --distro names the distros. On Linux: verify.sh as is.

import {spawnSync} from 'node:child_process';
import path from 'node:path';
import * as url from 'node:url';

const root = path.resolve(url.fileURLToPath(new URL('.', import.meta.url)), '..');
const RUNNER_IMAGES = 'https://raw.githubusercontent.com/actions/runner-images/main/README.md';

// The x64 GA images' Ubuntu releases in GitHub's runner table: ubuntu-latest's and the newest.
/** @param {string} readme */
function ubuntuReleases(readme) {
  const rows = readme.split('\n').filter((row) =>/^\|.*\| x64 \|/.test(row) && !/preview|beta|deprecated/i.test(row));
  /** @param {string} row */
  const releases = (row) => [...row.matchAll(/`ubuntu-(\d{2}\.\d{2})`/g)].map((m) => m[1]);
  const latest = releases(rows.find((row) => row.includes('`ubuntu-latest`')) ?? '')[0];
  const newest = rows.flatMap(releases).sort((a, b) => a.localeCompare(b, 'en', {numeric: true})).at(-1);
  if (!latest || !newest) {
    throw new Error('no ubuntu-latest row in the runner image table; its format may have changed');
  }
  return {latest, newest};
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @return {number} Its exit code; 1 when it had none (not started, or ended by a signal).
 */
const run = (cmd, args) => spawnSync(cmd, args, {stdio: 'inherit'}).status ?? 1;

// wsl.exe writes its own messages in UTF-16.
function wslDistros() {
  const listed = spawnSync('wsl.exe', ['--list', '--quiet'], {encoding: 'utf16le'});
  return listed.status === 0 ? listed.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
}

async function main() {
  let what = 'all';
  const named = [];
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (['all', 'verify', 'workflows'].includes(args[i])) {
      what = args[i];
    } else if (args[i] === '--distro' && args[i + 1]) {
      named.push(args[++i]);
    } else {
      console.error('usage: node tools/verify-linux.mjs [all|verify|workflows] [--distro <WSL distro>]...');
      return 1;
    }
  }

  if (process.platform === 'linux') {
    return run('bash', [path.join(root, 'tools/linux/verify.sh'), root, what]);
  }

  let distros = named.map((name) => ({name, role: 'named with --distro'}));
  if (distros.length === 0) {
    let releases;
    try {
      const response = await fetch(RUNNER_IMAGES);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      releases = ubuntuReleases(await response.text());
    } catch (e) {
      console.error(`Could not read which Ubuntu releases CI runs on from ${RUNNER_IMAGES}: ${/** @type {Error} */ (e).message}`);
      console.error('Name the WSL distros instead: --distro Ubuntu-26.04');
      return 1;
    }
    distros = defaultDistros(releases);
  }

  const results = [];
  for (const {name, role} of distros) {
    console.log(`\n=== ${name}: ${role}`);
    if (!wslDistros().includes(name)) {
      console.log(`WSL has no ${name} yet; installing it`);
      if (run('wsl.exe', ['--install', '-d', name, '--no-launch']) !== 0 || !wslDistros().includes(name)) {
        results.push(`${name}: could not be installed (wsl --install -d ${name})`);
        continue;
      }
    }
    // -e, not `--`: the distro's shell strips the backslashes of a Windows path.
    const wslPath = spawnSync('wsl.exe', ['-d', name, '-e', 'wslpath', '-a', root], {encoding: 'utf8'}).stdout.trim();
    if (!wslPath.startsWith('/')) {
      results.push(`${name}: could not map ${root} into it`);
      continue;
    }
    let status = run('wsl.exe', ['-d', name, '-u', 'root', '-e', 'bash', `${wslPath}/tools/linux/setup.sh`, wslPath]);
    if (status !== 0) {
      results.push(`${name}: setup failed`);
      continue;
    }
    status = run('wsl.exe', ['-d', name, '-u', 'faststream', '-e', 'bash', `${wslPath}/tools/linux/verify.sh`, wslPath, what]);
    results.push(`${name}: ${status === 0 ? 'passed' : 'FAILED'}`);
  }
  console.log(`\n=== verify:linux ${what}\n${results.join('\n')}`);
  return results.every((r) => r.endsWith(': passed')) ? 0 : 1;
}

/**
 * The WSL distros to run on when none is named: the newest release alone.
 * @param {{latest: string, newest: string}} releases
 * @return {Array<{name: string, role: string}>}
 */
function defaultDistros({latest, newest}) {
  return [{name: `Ubuntu-${newest}`, role: latest === newest ? 'the newest image, which ubuntu-latest gives' :
    `the newest image, which ubuntu-latest moves to next (it gives ${latest} until then: CI runs that on every push; --distro Ubuntu-${latest} runs it here)`}];
}

export {defaultDistros, ubuntuReleases, wslDistros};

// Run as a command; imported (tests/unit/verifyLinux.test.mjs), it only exports the above.
if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => {
    console.error(`verify-linux: ${e.message}`);
    process.exit(1);
  });
}
