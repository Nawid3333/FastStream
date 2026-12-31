// @ts-check

// Moves the packages pnpm-lock.yaml holds only because another package asks for them to their newest releases within
// the ranges asked for. Those of package.json are Dependabot's: they stay, but not another release of one that some
// package brings (js-yaml 4 beside our 5). One with a pnpm patch stays, its patch being for one version. For
// indirect-updates.yml.
//   node tools/refresh-indirect.mjs
//     in a clean checkout: writes pnpm-lock.yaml and moved.json, [{name, from, to}], into result/.

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {cmpVersions, lockDependencies, lockVersions, otherMoves, packageKeyToNameVersion, patchedNames} from './security-overrides.mjs';

// As long as Dependabot waits: nobody reads a hundred releases, and most bad ones are found within days.
const MIN_AGE_DAYS = 3;
const MAX_ROUNDS = 5;
// A package of package.json in the lockfile: its name, the range, the version without its peers.
const DIRECT_RE = /^ {6}'?([^':\n]+)'?:\n {8}specifier: (.*)\n {8}version: ([^(\n]*)/gm;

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
 * @param {string} packageText - package.json.
 * @param {string} lockText
 * @return {{text: string, rest: string[]}} package.json asking for exactly the versions the lockfile has, so that pnpm
 *   leaves these and moves other releases of the same packages; and the packages this cannot be said of.
 */
export function pinned(packageText, lockText) {
  const versions = new Map([...lockText.matchAll(DIRECT_RE)].map(([, name, , version]) => [name, version]));
  const own = JSON.parse(packageText);
  /** @type {string[]} */
  const rest = [];
  /** @param {Object<string, string>} [group] */
  const exact = (group) => group && Object.fromEntries(Object.entries(group).map(([name, range]) => {
    const version = versions.get(name) ?? '';
    if (/^\d+\.\d+\.\d+/.test(version)) return [name, version];
    rest.push(name);
    return [name, range];
  }));
  const json = {...own, dependencies: exact(own.dependencies), devDependencies: exact(own.devDependencies)};
  return {text: `${JSON.stringify(json, null, 2)}\n`, rest};
}

/**
 * @param {string} lockText - Written with the package.json of pinned().
 * @param {string} before - The lockfile before.
 * @return {string} The lockfile with the ranges it had before.
 */
export function unpinned(lockText, before) {
  const ranges = new Map([...before.matchAll(DIRECT_RE)].map(([, name, range]) => [name, range]));
  return lockText.replace(DIRECT_RE, (entry, name) => entry.replace(/specifier: .*/, () => `specifier: ${ranges.get(name)}`));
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
  const own = fs.readFileSync('package.json', 'utf8');
  const {text, rest} = pinned(own, before);
  const stay = [...new Set([...rest, ...patchedNames(workspace)])];
  let after = before;
  try {
    fs.writeFileSync('package.json', text);
    const fresh = refresh(before, stay, (args) => {
      fs.writeFileSync('pnpm-lock.yaml', before);
      pnpm(args);
      return unpinned(fs.readFileSync('pnpm-lock.yaml', 'utf8'), before);
    });
    const wrong = problems(before, fresh);
    if (wrong.length) throw new Error(wrong.join('; '));
    fs.writeFileSync('package.json', own);
    fs.writeFileSync('pnpm-lock.yaml', fresh);
    // Without the strict wait, pnpm takes a younger release where no older one fits.
    fs.writeFileSync('pnpm-workspace.yaml', ageCheck(workspace, before));
    pnpm(['install', '--frozen-lockfile', '--lockfile-only', '--ignore-scripts']);
    after = fresh;
  } finally {
    fs.writeFileSync('package.json', own);
    fs.writeFileSync('pnpm-lock.yaml', after);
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
