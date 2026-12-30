import {describe, expect, it} from 'vitest';
import {lowered, problems, refresh, updateArgs} from '../../tools/refresh-indirect.mjs';

/**
 * @param {string[]} packages - name@version.
 * @param {string} [vite] - The direct dependency's version, as the lockfile gives it.
 * @return {string} A lockfile.
 */
const lock = (packages, vite = '8.4.6(tsx@4.23.15)') => [
  'lockfileVersion: \'9.0\'',
  'importers:',
  '  .:',
  '    devDependencies:',
  '      vite:',
  '        specifier: ^8.4.6',
  `        version: ${vite}`,
  'packages:',
  ...packages.map((id) => `  ${id}:\n    resolution: {integrity: sha512-A}`),
  'snapshots:',
  ...packages.map((id) => `  ${id}: {}`),
  '',
].join('\n');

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
      '--config.minimumReleaseAgeExclude=minimatch@11.0.31',
    ]));
  });

  it('knows a release that went back from one that went on', () => {
    expect(lowered(lock(['minimatch@3.1.5', 'minimatch@11.0.31']), lock(['minimatch@3.1.5', 'minimatch@11.0.28']))).toEqual(['minimatch@11.0.31']);
    expect(lowered(lock(['a@1.9.0']), lock(['a@1.10.0']))).toEqual([]);
    // Its older copy is another package's; this one went on to a new major.
    expect(lowered(lock(['sax@1.2.1', 'sax@1.6.1']), lock(['sax@1.2.1', 'sax@2.0.1']))).toEqual([]);
    expect(lowered(lock(['a@1.0.0', 'a@1.0.2']), lock(['a@1.0.0']))).toEqual(['a@1.0.2']);
    expect(lowered(lock(['a@1.0.0', 'gone@1.0.0']), lock(['a@1.0.0']))).toEqual([]);
    // Nothing asks for the 11.x any more; the 3.x is another package's.
    expect(lowered(lock(['minimatch@3.1.5', 'minimatch@11.0.31']), lock(['minimatch@3.1.5']))).toEqual([]);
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

  it('refuses a lockfile in which a package of package.json moved, or one went back', () => {
    const before = lock(['a@1.0.0']);
    expect(problems(before, lock(['a@1.0.1'], '8.4.6(tsx@4.23.18)'))).toEqual([]);
    expect(problems(before, lock(['a@1.0.1'], '8.4.7(tsx@4.23.18)'))).toEqual(['a package of package.json moved, or a setting of the lockfile']);
    expect(problems(lock(['a@1.0.2']), lock(['a@1.0.1']))).toEqual(['older than before: a@1.0.2']);
  });
});
