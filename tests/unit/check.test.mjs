import fs from 'node:fs';
import {describe, expect, it} from 'vitest';
import {CHECKS, specsFor} from '../../tools/check.mjs';

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

/** What a job of ci.yml runs: `pnpm test` is the script test. */
function steps(job) {
  const text = read('.github/workflows/ci.yml').replaceAll('\r\n', '\n');
  const block = text.split(new RegExp(`^  ${job}:\n`, 'm'))[1].split(/^ {2}[a-z][\w-]*:\n/m)[0];
  return [...block.matchAll(/^ +(?:- )?run: (.+)$/gm)].map((step) => step[1].replace(/^pnpm (?:run )?/, ''));
}

describe('pnpm run check', () => {
  it('runs what CI\'s "Lint, test and build" job runs', () => {
    const verify = steps('verify');
    expect(verify).toContain('test');
    // The install is done here already.
    const ours = CHECKS.flatMap(({script, command}) => script ?? command?.replace(/^pnpm /, '') ?? []);
    expect(verify.filter((step) => step !== 'install --frozen-lockfile').sort()).toEqual(ours.sort());
  });

  it('names scripts package.json has, the build first: it writes files the others read', () => {
    const {scripts} = JSON.parse(read('package.json'));
    for (const {script} of CHECKS) if (script) expect(scripts).toHaveProperty([script]);
    expect(CHECKS[0].script).toBe('build:keep');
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
