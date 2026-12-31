import {describe, expect, it} from 'vitest';
import {ageCheck, lowered, pinned, problems, refresh, unpinned, updateArgs} from '../../tools/refresh-indirect.mjs';
import {patchedNames} from '../../tools/security-overrides.mjs';

/**
 * @param {string[]} packages - name@version. The first of a name is what the package "1st" gets, and so on.
 * @param {{vite?: string, users?: Object<string, string>}} [more] - The direct dependency's version, as the lockfile gives
 *   it, and the version a user is at when it is not 1.0.0.
 * @return {string} A lockfile.
 */
const lock = (packages, {vite = '8.4.6(tsx@4.23.15)', users = {}} = {}) => {
  /** @type {Object<string, string[]>} */
  const needs = {};
  for (const [i, id] of packages.entries()) {
    const name = id.slice(0, id.lastIndexOf('@'));
    const nth = packages.slice(0, i).filter((other) => other.startsWith(`${name}@`)).length;
    const user = `user-${nth + 1}`;
    (needs[`${user}@${users[user] ?? '1.0.0'}`] ??= []).push(`${name}: ${id.slice(name.length + 1)}`);
  }
  const every = [...new Set(packages), ...Object.keys(needs)];
  return [
    'lockfileVersion: \'9.0\'',
    'importers:',
    '  .:',
    '    devDependencies:',
    '      vite:',
    '        specifier: ^8.4.6',
    `        version: ${vite}`,
    'packages:',
    ...every.map((id) => `  ${id}:\n    resolution: {integrity: sha512-A}`),
    'snapshots:',
    ...every.map((id) => (needs[id] ? `  ${id}:\n    dependencies:\n${needs[id].map((need) => `      ${need}`).join('\n')}` : `  ${id}: {}`)),
    '',
  ].join('\n');
};

describe('refresh-indirect', () => {
  it('leaves the given packages alone, and waits three days for the others but not for those held', () => {
    const args = updateArgs(['vite', '@s/x'], ['minimatch@11.0.31']);
    expect(args).toEqual(expect.arrayContaining([
      '--lockfile-only',
      '--ignore-scripts',
      '--no-save',
      '!vite',
      '!@s/x',
      '--config.minimumReleaseAge=4320',
      '--config.minimumReleaseAgeStrict=false',
      '--config.minimumReleaseAgeExclude=minimatch@11.0.31',
    ]));
  });

  it('asks for exactly the versions package.json gets, and puts its ranges back afterwards', () => {
    const entry = (/** @type {string} */ name, /** @type {string} */ range, /** @type {string} */ version) =>
      `      ${name}:\n        specifier: ${range}\n        version: ${version}\n`;
    const importers = (/** @type {string[]} */ ...entries) => `importers:\n  .:\n    devDependencies:\n${entries.join('')}packages:\n  js-yaml@4.3.2:\n`;
    const before = importers(
        entry('Coloris', 'github:a/Coloris#v1.0.0', 'https://codeload.example/1'),
        entry('js-yaml', '^5.6.1', '5.6.1'),
        entry('\'@wdio/cli\'', '^10.2.0', '10.2.0(tsx@4.23.16)'));
    const own = {
      name: 'x',
      dependencies: {'@wdio/cli': '^10.2.0'},
      devDependencies: {'Coloris': 'github:a/Coloris#v1.0.0', 'js-yaml': '^5.6.1', 'new': '^1.0.0'},
    };
    const {text, rest} = pinned(JSON.stringify(own), before);
    expect(JSON.parse(text)).toEqual({
      name: 'x',
      dependencies: {'@wdio/cli': '10.2.0'},
      devDependencies: {'Coloris': 'github:a/Coloris#v1.0.0', 'js-yaml': '5.6.1', 'new': '^1.0.0'},
    });
    expect(rest).toEqual(['Coloris', 'new']);
    const after = (/** @type {string} */ cli, /** @type {string} */ yaml) => importers(
        entry('Coloris', 'github:a/Coloris#v1.0.0', 'https://codeload.example/1'),
        entry('js-yaml', yaml, '5.6.1'),
        entry('\'@wdio/cli\'', cli, '10.2.0(tsx@4.23.18)'));
    expect(unpinned(after('10.2.0', '5.6.1'), before)).toBe(after('^10.2.0', '^5.6.1'));
  });

  it('knows a release that went back from one that went on', () => {
    expect(lowered(lock(['minimatch@3.1.5', 'minimatch@11.0.31']), lock(['minimatch@3.1.5', 'minimatch@11.0.28']))).toEqual(['minimatch@11.0.31']);
    expect(lowered(lock(['a@1.9.0']), lock(['a@1.10.0']))).toEqual([]);
    // Its older copy is another package's; this one went on to a new major.
    expect(lowered(lock(['sax@1.2.1', 'sax@1.6.1']), lock(['sax@1.2.1', 'sax@2.0.1']))).toEqual([]);
    expect(lowered(lock(['a@1.0.0', 'a@1.0.2']), lock(['a@1.0.0', 'a@1.0.0']))).toEqual(['a@1.0.2']);
    expect(lowered(lock(['a@1.0.0']), lock(['a@1.0.0-rc.1']))).toEqual(['a@1.0.0']);
    expect(lowered(lock(['a@1.0.0', 'gone@1.0.0']), lock(['a@1.0.0']))).toEqual([]);
    // Nothing asks for the 11.x any more; the 3.x is another package's.
    expect(lowered(lock(['minimatch@3.1.5', 'minimatch@11.0.31']), lock(['minimatch@3.1.5']))).toEqual([]);
  });

  it('looks at what each package gets, not at which releases there are', () => {
    // The second goes on to the third's; 1.0.2 is gone and 1.0.0 is still there.
    expect(lowered(lock(['a@1.0.0', 'a@1.0.2', 'a@1.0.3']), lock(['a@1.0.0', 'a@1.0.3', 'a@1.0.3']))).toEqual([]);
    // The first goes back while the second goes on.
    expect(lowered(lock(['a@1.0.2', 'a@1.0.3']), lock(['a@1.0.1', 'a@1.0.4']))).toEqual(['a@1.0.2']);
    expect(lowered(lock(['a@1.0.2', 'a@1.0.3']), lock(['a@1.0.1', 'a@2.0.0']))).toEqual(['a@1.0.2']);
    // A range without an upper end lets an older major in as well.
    expect(lowered(lock(['sax@2.0.1']), lock(['sax@1.6.1']))).toEqual(['sax@2.0.1']);
  });

  it('lets a package that went on ask for an older release, once the wait is not what gave it', () => {
    const before = lock(['a@1.0.5']);
    const after = lock(['a@1.0.4'], {users: {'user-1': '1.1.0'}});
    expect(lowered(before, after)).toEqual([]);
    expect(lowered(before, after, true)).toEqual(['a@1.0.5']);
    let rounds = 0;
    expect(refresh(before, [], (args) => {
      expect(args.includes('--config.minimumReleaseAgeExclude=a@1.0.5')).toBe(rounds++ === 1);
      return after;
    })).toBe(after);
    expect(rounds).toBe(2);
    expect(problems(before, after)).toEqual([]);
  });

  it('runs again with what the wait put back let through, until nothing goes back', () => {
    const before = lock(['a@1.0.5', 'b@1.0.5', 'c@1.0.0']);
    /** @type {string[][]} */
    const asked = [];
    const after = refresh(before, ['vite'], (args) => {
      const held = args.flatMap((arg) => /^--config\.minimumReleaseAgeExclude=(.+)$/.exec(arg)?.[1] ?? []);
      asked.push(held);
      // b comes down only once a stays: it is found in the second round.
      return lock([held.includes('a@1.0.5') ? 'a@1.0.5' : 'a@1.0.3', held.length === 1 ? 'b@1.0.4' : 'b@1.0.5', 'c@1.0.1']);
    });
    expect(asked).toEqual([[], ['a@1.0.5'], ['a@1.0.5', 'b@1.0.5']]);
    expect(after).toBe(lock(['a@1.0.5', 'b@1.0.5', 'c@1.0.1']));
  });

  it('gives up when something new goes back every round', () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    let round = 0;
    expect(() => refresh(lock(names.map((name) => `${name}@1.0.5`)), [], () => {
      const back = names[round++];
      return lock(names.map((name) => `${name}@${name === back ? '1.0.4' : '1.0.5'}`));
    })).toThrow(/still go back after 5 rounds/);
  });

  it('holds a package with a patch, whether its key names a version or not', () => {
    const text = 'patchedDependencies:\n  a@1.0.0: patches/a.patch\n  b: patches/b.patch\n  \'@s/c\': patches/c.patch\n  \'@s/d@2.0.0\': patches/d.patch\n';
    expect([...patchedNames(text)]).toEqual(['a', 'b', '@s/c', '@s/d']);
  });

  it('writes the settings for pnpm\'s age check: 3 days, only what was there before exempt', () => {
    expect(ageCheck('packages: []\nminimumReleaseAge: 0\noverrides:\n  a: ^1.0.0\n', lock(['a@1.0.0', '\'@s/b@2.0.0\'']))).toBe([
      'packages: []',
      '',
      'overrides:',
      '  a: ^1.0.0',
      'minimumReleaseAge: 4320',
      'minimumReleaseAgeExclude:',
      '  - \'a@1.0.0\'',
      '  - \'@s/b@2.0.0\'',
      '  - \'user-1@1.0.0\'',
      '',
    ].join('\n'));
  });

  it('refuses a lockfile in which a package of package.json moved, or one went back', () => {
    const before = lock(['a@1.0.0']);
    expect(problems(before, lock(['a@1.0.1'], {vite: '8.4.6(tsx@4.23.18)'}))).toEqual([]);
    expect(problems(before, lock(['a@1.0.1'], {vite: '8.4.7(tsx@4.23.18)'}))).toEqual(['a package of package.json moved, or a setting of the lockfile']);
    expect(problems(lock(['a@1.0.2']), lock(['a@1.0.1']))).toEqual(['older than before: a@1.0.2']);
  });
});
