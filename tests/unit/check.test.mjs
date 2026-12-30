import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {CHECKS, main, run, specsFor} from '../../tools/check.mjs';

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
      'tests/e2e/classic-specs/d.e2e.mjs',
      'tests/e2e/pbm-specs/private-browsing.e2e.mjs',
      'tests/e2e/vpn-specs/c.e2e.mjs',
      'tests/e2e/shardSpecs.mjs',
    ])).toEqual({
      runs: [
        {config: 'tests/e2e/wdio.conf.mjs', specs: ['tests/e2e/specs/vtt.e2e.mjs']},
        {config: 'tests/e2e/wdio.extension.conf.mjs', specs: ['tests/e2e/ext-specs/a.e2e.mjs', 'tests/e2e/ext-specs/b.e2e.mjs']},
        {config: 'tests/e2e/wdio.classic.conf.mjs', specs: ['tests/e2e/classic-specs/d.e2e.mjs']},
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
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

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

  it('a command over its time limit has failed', async () => {
    const {ok, output} = await run('node', ['-e', 'setTimeout(() => {}, 30000)'], 0.01);
    expect(ok).toBe(false);
    expect(output).toContain('Stopped: not done after 0.01 minutes');
  });

  it('also when it has ended well, and something it started goes on', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'check-'));
    const alone = path.join(folder, 'alone');
    // Says so once what started it is gone.
    fs.writeFileSync(path.join(folder, 'goes-on.cjs'), `setTimeout(() => process.exit(), 30000);
      const look = setInterval(() => {
        try {
          if (process.ppid === Number(process.argv[2])) return void process.kill(process.ppid, 0);
        } catch {}
        clearInterval(look);
        require('node:fs').writeFileSync(__dirname + '/alone', String(process.pid));
      }, 20);`);
    fs.writeFileSync(path.join(folder, 'starts-it.cjs'), `require('node:child_process').spawn(process.execPath,
      [__dirname + '/goes-on.cjs', process.pid], {stdio: ['ignore', 1, 2], detached: true, windowsHide: true}).unref();`);
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    const result = run('node', [path.join(folder, 'starts-it.cjs')], 5);
    await new Promise((resolve) => {
      const look = setInterval(() => {
        if (!fs.existsSync(alone) || !fs.readFileSync(alone, 'utf8')) return;
        clearInterval(look);
        resolve(undefined);
      }, 20);
    });
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect((await result).ok).toBe(false);
    // Throws when it is not there any more: then its end was waited for.
    process.kill(Number(fs.readFileSync(alone, 'utf8')));
    fs.rmSync(folder, {recursive: true});
  });

  it('2 for an option it does not know', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await quick([], ['--al'])).code).toBe(2);
  });
});
