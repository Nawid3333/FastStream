// @ts-check

// Moves the packages pnpm-lock.yaml holds only because another package asks for them to their newest releases within
// the ranges asked for. Those of package.json are Dependabot's; one with a pnpm patch stays, its patch being for one
// version. For indirect-updates.yml.
//   node tools/refresh-indirect.mjs <out-dir>
//     in a clean checkout: writes pnpm-lock.yaml and moved.json, [{name, from, to}], into <out-dir>.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {lockVersions, otherMoves, patchedNames} from './security-overrides.mjs';

// As long as Dependabot waits: nobody reads a hundred releases, and most bad ones are found within days.
const MIN_AGE_DAYS = 3;
const MAX_ROUNDS = 5;

/**
 * @param {string[]} stay - Packages to leave alone.
 * @param {string[]} held - name@version: younger than the wait, and in the lockfile already.
 * @return {string[]} pnpm's arguments.
 */
export function updateArgs(stay, held) {
  return [
    ...['update', '--lockfile-only', '--ignore-scripts', '--no-save', '--depth', 'Infinity'],
    ...stay.map((name) => `!${name}`),
    `--config.minimumReleaseAge=${MIN_AGE_DAYS * 24 * 60}`,
    '--config.minimumReleaseAgeStrict=false',
    ...held.map((id) => `--config.minimumReleaseAgeExclude=${id}`),
  ];
}

/** @param {string} a @param {string} b @return {number} */
const compare = (a, b) => a.localeCompare(b, 'en', {numeric: true});
const majorOf = (/** @type {string} */ version) => version.split('.')[0];

/**
 * @param {string} before
 * @param {string} after
 * @return {string[]} name@version of the releases gone for an older one of their major, with no newer one new.
 */
export function lowered(before, after) {
  const now = lockVersions(after);
  return otherMoves(before, after, []).stray.flatMap(({name, from, to}) => from
      .filter((version) => [...now.get(name) ?? []].some((left) => majorOf(left) === majorOf(version) && compare(left, version) < 0) &&
        !to.some((added) => compare(added, version) > 0))
      .map((version) => `${name}@${version}`));
}

/**
 * The lockfile's part above `packages:`, without the peers behind a version: they name indirect packages.
 * @param {string} lockText
 * @return {string}
 */
const direct = (lockText) => lockText.split(/^packages:$/m)[0].replace(/^( +version: [^(\n]*)\(.*$/gm, '$1');

/**
 * @param {string} before
 * @param {string} after
 * @return {string[]} What a refresh must not do, and this one did.
 */
export function problems(before, after) {
  const back = lowered(before, after);
  return [
    ...(direct(before) === direct(after) ? [] : ['a package of package.json moved, or a setting of the lockfile']),
    ...(back.length ? [`older than before: ${back.join(', ')}`] : []),
  ];
}

/**
 * @param {string} before - The lockfile.
 * @param {string[]} stay
 * @param {(args: string[]) => string} update - Runs pnpm on that lockfile, and gives the new one.
 * @return {string}
 */
export function refresh(before, stay, update) {
  /** @type {string[]} */
  const held = [];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const after = update(updateArgs(stay, held));
    // The wait puts back a younger release the lockfile has already, such as a security fix: that one is let through.
    const back = lowered(before, after).filter((id) => !held.includes(id));
    if (!back.length) return after;
    held.push(...back);
  }
  throw new Error(`packages still go back after ${MAX_ROUNDS} rounds: ${held.join(', ')}`);
}

/** @param {string} out */
function main(out) {
  const before = fs.readFileSync('pnpm-lock.yaml', 'utf8');
  const {dependencies = {}, devDependencies = {}} = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const patched = patchedNames(fs.readFileSync('pnpm-workspace.yaml', 'utf8'));
  const stay = [...new Set([...Object.keys(dependencies), ...Object.keys(devDependencies), ...patched])];
  const after = refresh(before, stay, (args) => {
    fs.writeFileSync('pnpm-lock.yaml', before);
    const {status, error} = spawnSync('pnpm', args, {stdio: 'inherit', shell: process.platform === 'win32'});
    if (status !== 0) throw error ?? new Error(`pnpm update failed (exit ${status})`);
    return fs.readFileSync('pnpm-lock.yaml', 'utf8');
  });
  const wrong = problems(before, after);
  if (wrong.length) throw new Error(wrong.join('; '));
  const moved = otherMoves(before, after, []).stray;
  fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'pnpm-lock.yaml'), after);
  fs.writeFileSync(path.join(out, 'moved.json'), `${JSON.stringify(moved, null, 2)}\n`);
  console.log(`${moved.length} indirect package(s) moved`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) {
    console.error('usage: node tools/refresh-indirect.mjs <out-dir>');
    process.exit(2);
  }
  main(process.argv[2]);
}
