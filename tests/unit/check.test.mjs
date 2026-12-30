import fs from 'node:fs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {CHECKS, main, specsFor} from '../../tools/check.mjs';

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

  it('runs the workflow checks of CI as well', () => {
    expect(CHECKS.filter(({workflows}) => workflows)).toHaveLength(1);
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

describe('its exit code and last lines', () => {
  const ends = (code, says = '') => `node -e "console.log('${says}'); process.exit(${code})"`;
  const quick = async (checks, args = []) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(args, checks);
    return {code, said: log.mock.calls.flat().join('\n')};
  };
  afterEach(() => vi.restoreAllMocks());

  it('0 when all passed', async () => {
    const {code, said} = await quick([{name: 'build', command: ends(0)}, {name: 'one', command: ends(0)}]);
    expect(code).toBe(0);
    expect(said).toMatch(/^ok .* build\nok .* one\n\nAll passed\.$/);
  });

  it('1 when one failed, with what it said, and the others still run', async () => {
    const {code, said} = await quick([{name: 'build', command: ends(0)}, {name: 'one', command: ends(3, 'the reason')}, {name: 'two', command: ends(0)}]);
    expect(code).toBe(1);
    expect(said).toMatch(/ok .* two/);
    expect(said).toContain('=== one\nthe reason');
    expect(said).toMatch(/Failed: one$/);
  });

  it('names what did not run after a failed build', async () => {
    const {code, said} = await quick([{name: 'build', command: ends(1)}, {name: 'reads it', command: ends(0), reads: true}, {name: 'one', command: ends(0)}]);
    expect(code).toBe(1);
    expect(said).toMatch(/ok .* one/);
    expect(said).toMatch(/Failed: build\nNot run here: reads it$/);
  });

  it('2 for an option it does not know', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await quick([], ['--al'])).code).toBe(2);
  });
});
