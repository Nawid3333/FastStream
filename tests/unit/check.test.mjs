import fs from 'node:fs';
import {describe, expect, it} from 'vitest';
import {CHECKS, checksFor, specsFor} from '../../tools/check.mjs';

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

/** What a job of ci.yml runs with pnpm: `pnpm test` is the script test. */
function pnpmSteps(job) {
  const text = read('.github/workflows/ci.yml').replaceAll('\r\n', '\n');
  const block = text.split(new RegExp(`^  ${job}:\n`, 'm'))[1].split(/^ {2}[a-z][\w-]*:\n/m)[0];
  return [...block.matchAll(/^ +run: pnpm (?:run )?(.+)$/gm)].map((step) => step[1]);
}

describe('pnpm run check', () => {
  it('runs what CI\'s "Lint, test and build" job runs', () => {
    const steps = pnpmSteps('verify');
    expect(steps).toContain('test');
    // The install itself, which this PC has done.
    const install = ['install --frozen-lockfile', 'permissions check'];
    expect(steps.filter((step) => !install.includes(step)).sort()).toEqual(CHECKS.flatMap(({script}) => script ?? []).sort());
  });

  it('names scripts package.json has, the build first: it writes files the others read', () => {
    const {scripts} = JSON.parse(read('package.json'));
    for (const {script} of CHECKS) if (script) expect(scripts).toHaveProperty([script]);
    expect(checksFor([], false)[0].script).toBe('build:keep');
  });

  it('leaves out only what the change cannot break', () => {
    const names = (changed, all = false) => checksFor(changed, all).map(({name}) => name);
    const always = ['Build', 'ESLint', 'Types', 'Unit tests', 'addons-linter, GitHub build', 'addons-linter, AMO build'];
    expect(names(['chrome/player/main.mjs'])).toEqual(always);
    expect(names(['.github/workflows/ci.yml'])).toEqual([...always, 'Workflows']);
    expect(names(['tools/rolling-pr.sh'])).toEqual([...always, 'Workflows']);
    expect(names(['fsaunpack/package.json'])).toEqual([...always, 'fsaunpack']);
    expect(names([], true)).toEqual(CHECKS.map(({name}) => name));
  });

  it('runs a changed browser spec with its folder\'s configuration, and names those left out', () => {
    expect(specsFor([
      'tests/e2e/specs/vtt.e2e.mjs',
      'tests/e2e/ext-specs/a.e2e.mjs',
      'tests/e2e/ext-specs/b.e2e.mjs',
      'tests/e2e/ext-specs/options-mpv.e2e.mjs',
      'tests/e2e/pbm-specs/private-browsing.e2e.mjs',
      'tests/e2e/vpn-specs/c.e2e.mjs',
      'tests/e2e/shardSpecs.mjs',
    ])).toEqual({
      runs: [
        {config: 'tests/e2e/wdio.conf.mjs', specs: ['tests/e2e/specs/vtt.e2e.mjs']},
        {config: 'tests/e2e/wdio.extension.conf.mjs', specs: ['tests/e2e/ext-specs/a.e2e.mjs', 'tests/e2e/ext-specs/b.e2e.mjs']},
        {config: 'tests/e2e/wdio.pbm.conf.mjs', specs: ['tests/e2e/pbm-specs/private-browsing.e2e.mjs']},
      ],
      left: ['tests/e2e/ext-specs/options-mpv.e2e.mjs', 'tests/e2e/vpn-specs/c.e2e.mjs'],
    });
  });
});
