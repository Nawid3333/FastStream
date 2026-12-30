// @ts-check

// Moves the packages pnpm-lock.yaml holds only because another package asks for them to their newest releases within
// the ranges asked for. Those of package.json are Dependabot's; one with a pnpm patch stays, its patch being for one
// version. For indirect-updates.yml.
//   node tools/refresh-indirect.mjs
//     in a clean checkout: writes pnpm-lock.yaml and moved.json, [{name, from, to}], into result/.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {cmpVersions, lockDependencies, lockVersions, otherMoves, packageKeyToNameVersion, patchedNames} from './security-overrides.mjs';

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

/**
 * @param {string} lockText
 * @return {Map<string, Map<string, Map<string, Set<string>>>>} Package, its version, what it depends on: the versions it gets.
 */
function resolved(lockText) {
  const all = new Map();
  for (const [id, needs] of lockDependencies(lockText)) {
    const {name, version} = /** @type {{name: string, version: string}} */ (packageKeyToNameVersion(id));
    const versions = all.get(name) ?? all.set(name, new Map()).get(name);
    const own = versions.get(version) ?? versions.set(version, new Map()).get(version);
    for (const need of needs) {
      const got = /** @type {{name: string, version: string}} */ (packageKeyToNameVersion(need));
      own.set(got.name, (own.get(got.name) ?? new Set()).add(got.version));
    }
  }
  return all;
}

/**
 * @param {string} before
 * @param {string} after
 * @param {boolean} [moved] - Also in packages that went to a newer release themselves, which may ask for the older one.
 * @return {string[]} name@version of the releases that a package had, and has only older ones for now.
 */
export function lowered(before, after, moved = false) {
  const was = resolved(before);
  /** @type {Set<string>} */
  const back = new Set();
  for (const [name, versions] of resolved(after)) {
    const old = was.get(name);
    for (const [version, needs] of versions) {
      const earlier = old?.get(version) ??
        (moved && old?.get([...old.keys()].filter((v) => cmpVersions(v, version) < 0).sort(cmpVersions).at(-1) ?? ''));
      if (!earlier) continue;
      for (const [need, got] of needs) {
        for (const had of earlier.get(need) ?? []) {
          if ([...got].every((v) => cmpVersions(v, had) < 0)) back.add(`${need}@${had}`);
        }
      }
    }
  }
  return [...back].sort();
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
    const back = lowered(before, after, true).filter((id) => !held.includes(id));
    if (!back.length) return after;
    held.push(...back);
  }
  throw new Error(`packages still go back after ${MAX_ROUNDS} rounds: ${held.join(', ')}`);
}

/**
 * @param {string} workspaceText
 * @param {string} before - The lockfile.
 * @return {string} pnpm-workspace.yaml with which pnpm refuses a lockfile that holds a release younger than the wait,
 *   unless it was there before.
 */
export function ageCheck(workspaceText, before) {
  const known = [...lockVersions(before)].flatMap(([name, versions]) => [...versions].map((version) => `${name}@${version}`));
  return `${workspaceText.trimEnd().replace(/^minimumReleaseAge:.*$/m, '')}
minimumReleaseAge: ${MIN_AGE_DAYS * 24 * 60}
minimumReleaseAgeExclude:
${known.map((id) => `  - '${id}'`).join('\n')}
`;
}

/** @param {string[]} args */
function pnpm(args) {
  const {status, error} = spawnSync('pnpm', args, {stdio: 'inherit', shell: process.platform === 'win32'});
  if (status !== 0) throw error ?? new Error(`pnpm ${args[0]} failed (exit ${status})`);
}

function main() {
  const before = fs.readFileSync('pnpm-lock.yaml', 'utf8');
  const workspace = fs.readFileSync('pnpm-workspace.yaml', 'utf8');
  const {dependencies = {}, devDependencies = {}} = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const patched = patchedNames(workspace);
  const stay = [...new Set([...Object.keys(dependencies), ...Object.keys(devDependencies), ...patched])];
  const after = refresh(before, stay, (args) => {
    fs.writeFileSync('pnpm-lock.yaml', before);
    pnpm(args);
    return fs.readFileSync('pnpm-lock.yaml', 'utf8');
  });
  const wrong = problems(before, after);
  if (wrong.length) throw new Error(wrong.join('; '));
  // Without the strict wait, pnpm takes a younger release where no older one fits.
  fs.writeFileSync('pnpm-workspace.yaml', ageCheck(workspace, before));
  try {
    pnpm(['install', '--frozen-lockfile', '--lockfile-only', '--ignore-scripts']);
  } finally {
    fs.writeFileSync('pnpm-workspace.yaml', workspace);
  }
  const moved = otherMoves(before, after, []).stray;
  fs.mkdirSync('result', {recursive: true});
  fs.writeFileSync('result/pnpm-lock.yaml', after);
  fs.writeFileSync('result/moved.json', `${JSON.stringify(moved, null, 2)}\n`);
  console.log(`${moved.length} indirect package(s) moved`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
