import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {beforeAll, describe, expect, it} from 'vitest';
import {isPinnedUrl, newestNode as newestNodeOf, newestPackage as newestPackageOf, newestWsl as newestWslOf} from '../../tools/newest-release.mjs';

// tools/update-local.ps1 brings this PC to the newest releases (tools/newest-release.mjs).
// MIN_AGE_DAYS is 0, but the tests still ask for WAIT days.
const WAIT = 3;
const newestNode = (index, major, now, minAge = WAIT) => newestNodeOf(index, major, now, minAge);
const newestPackage = (doc, now, minAge = WAIT) => newestPackageOf(doc, now, minAge);
const newestWsl = (release, now, minAge = WAIT) => newestWslOf(release, now, minAge);
const now = Date.parse('2026-10-01T12:00:00Z');
const daysAgo = (n) => new Date(now - n * 24 * 60 * 60 * 1000).toISOString();

describe('newestNode', () => {
  // nodejs.org/dist/index.json: newest first, the date without a time.
  const index = [
    {version: 'v27.0.0', date: daysAgo(10).slice(0, 10)},
    {version: 'v26.10.0', date: daysAgo(2).slice(0, 10)},
    {version: 'v26.9.0', date: daysAgo(9).slice(0, 10)},
    {version: 'v24.21.0', date: daysAgo(20).slice(0, 10)},
  ];

  it('takes the newest release of the major that is 3 days old', () => {
    expect(newestNode(index, 26, now)).toBe('26.9.0');
  });

  it('takes the newest one, however new, when asked for no minimum age, and by default', () => {
    expect(newestNode(index, 26, now, 0)).toBe('26.10.0');
    expect(newestNodeOf(index, 26, now)).toBe('26.10.0');
  });

  it('stays on the major asked for', () => {
    expect(newestNode(index, 24, now)).toBe('24.21.0');
  });

  it('gives nothing when no release of that major is old enough', () => {
    expect(newestNode([{version: 'v28.0.0', date: daysAgo(1).slice(0, 10)}], 28, now)).toBe(null);
  });

  // update-local.ps1 builds a URL and a file name from it: an index that names
  // anything else is skipped, as if that release did not exist.
  it('skips a version of any other shape', () => {
    const odd = [
      {version: 'v26.11.0&calc', date: daysAgo(9).slice(0, 10)},
      {version: 'v26.11.0/../../x', date: daysAgo(9).slice(0, 10)},
      {version: 'v26.10.1-rc.1', date: daysAgo(9).slice(0, 10)},
      ...index,
    ];
    expect(newestNode(odd, 26, now)).toBe('26.9.0');
  });
});

describe('isPinnedUrl', () => {
  // getJson's guard
  it.each([
    ['https://nodejs.org/dist/index.json', true],
    ['https://registry.npmjs.org/pnpm', true],
    ['https://registry.npmjs.org/%40types%2Fnode', true],
    ['https://evil.example/', false],
    ['https://evil.example/https://registry.npmjs.org/', false],
    ['https://registry.npmjs.org.evil.example/pnpm', false],
    ['http://registry.npmjs.org/pnpm', false],
    ['https://nodejs.org/dist/index.json.evil', false],
    ['https://nodejs.org/dist/v26.10.0/', false],
    ['https://api.github.com/repos/microsoft/WSL/releases/latest', true],
    ['https://api.github.com/repos/microsoft/WSL/releases', false],
    ['https://api.github.com/repos/evil/WSL/releases/latest', false],
    ['https://api.github.com/repos/microsoft/WSL/releases/latest?per_page=1', false],
  ])('%s -> %s', (url, allowed) => {
    expect(isPinnedUrl(new URL(url))).toBe(allowed);
  });
});

describe('newestPackage', () => {
  const doc = {
    'dist-tags': {latest: '12.0.0'},
    'versions': {'11.9.0': {}, '11.9.1': {deprecated: 'broken'}, '11.10.0-beta.1': {}, '12.0.0': {}},
    'time': {'11.9.0': daysAgo(30), '11.9.1': daysAgo(20), '11.10.0-beta.1': daysAgo(10), '12.0.0': daysAgo(1)},
  };

  it('falls back to the major before while the latest has nothing 3 days old', () => {
    expect(newestPackage(doc, now)).toBe('11.9.0');
  });

  it('scans the published versions once across missing majors and respects the latest major', () => {
    let scans = 0;
    const versions = new Proxy({...doc.versions, '15.0.0': {}, '17.0.0': {}}, {
      ownKeys(target) {
        scans++;
        return Reflect.ownKeys(target);
      },
    });
    const sparse = {
      'dist-tags': {latest: '16.0.0'},
      versions,
      'time': {...doc.time, '15.0.0': daysAgo(1), '17.0.0': daysAgo(10)},
    };
    expect(newestPackage(sparse, now)).toBe('11.9.0');
    expect(scans).toBe(1);
  });

  it('takes the latest major once its release is 3 days old', () => {
    expect(newestPackage(doc, now + 2 * 24 * 60 * 60 * 1000)).toBe('12.0.0');
    expect(newestPackage(doc, now + 47 * 60 * 60 * 1000)).toBe('11.9.0');
  });

  it('takes the latest at once when asked for no minimum age, and by default', () => {
    expect(newestPackage(doc, now, 0)).toBe('12.0.0');
    expect(newestPackageOf(doc, now)).toBe('12.0.0');
  });
});

// update-local.ps1 compares the PC's WSL with the latest release itself (nothing on GitHub can
// update it).
describe('newestWsl', () => {
  const release = (tag, days, more = {}) => ({tag_name: tag, published_at: daysAgo(days), ...more});

  it('is the latest release once it is 3 days old', () => {
    expect(newestWsl(release('2.6.1', 9), now)).toBe('2.6.1');
    expect(newestWsl(release('2.6.1.0', 3), now)).toBe('2.6.1.0');
  });

  it('is nothing while the latest release is younger', () => {
    expect(newestWsl(release('2.6.2', 2.9), now)).toBe(null);
    expect(newestWsl(release('2.6.2', 0), now, 0)).toBe('2.6.2');
    expect(newestWslOf(release('2.6.2', 0), now)).toBe('2.6.2');
  });

  it('is nothing for a pre-release, a draft or a release without a date', () => {
    expect(newestWsl(release('2.7.0', 9, {prerelease: true}), now)).toBe(null);
    expect(newestWsl(release('2.7.0', 9, {draft: true}), now)).toBe(null);
    expect(newestWsl({tag_name: '2.7.0'}, now)).toBe(null);
  });

  // update-local.ps1 compares it and prints it: another project's text goes no further.
  it.each(['v2.6.1', '2.6.1-rc1', '2', '2.6.1 && calc', '', undefined])('refuses the tag %s', (tag) => {
    expect(() => newestWsl({tag_name: tag, published_at: daysAgo(9)}, now)).toThrow(/not a version number/);
  });

  it('refuses an answer that is no release', () => {
    expect(() => newestWsl(null, now)).toThrow(/not a version number/);
    expect(() => newestWsl({message: 'API rate limit exceeded'}, now)).toThrow(/not a version number/);
  });
});

describe('update-local.ps1', () => {
  const script = path.resolve(import.meta.dirname, '../../tools/update-local.ps1');
  const helper = path.resolve(import.meta.dirname, '../../tools/update-local-lib.ps1');
  const elevated = path.resolve(import.meta.dirname, '../../tools/install-node-elevated.ps1');

  it.each([script, helper, elevated])('%s is plain ASCII, as Windows PowerShell 5.1 reads a file without a BOM in the ANSI code page', (file) => {
    const text = fs.readFileSync(file, 'utf8');
    expect([...text].filter((c) => c.charCodeAt(0) > 127)).toEqual([]);
  });

  // One PowerShell for the three scripts' parse errors: each start can be slow on a CI runner.
  /** @type {Object<string, string>} */
  let parseErrors = {};
  beforeAll(() => {
    if (process.platform !== 'win32') return;
    const files = [script, helper, elevated];
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', files.map((file) =>
      `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); $e.Count`,
    ).join('; ')], {encoding: 'utf8', windowsHide: true, timeout: 120000});
    const counts = (r.stdout || '').trim().split(/\r?\n/);
    parseErrors = Object.fromEntries(files.map((file, i) => [file, counts[i]]));
  }, 150000);

  it.runIf(process.platform === 'win32').each([script, helper, elevated])('%s parses in Windows PowerShell', (file) => {
    expect(parseErrors[file]).toBe('0');
  });

  // The Node.js installer's staging folder, run for real in Windows PowerShell 5.1, the one
  // update-local.cmd starts.
  it.runIf(process.platform === 'win32')('New-PrivateDirectory admits only this user, Administrators and SYSTEM', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-private-dir-'));
    const dir = path.join(parent, 'staging');
    const r = spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference = 'Stop'; . '${helper}'; New-PrivateDirectory '${dir}'; $a = Get-Acl -LiteralPath '${dir}'; ` +
      `[pscustomobject]@{me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ` +
      `protected = $a.AreAccessRulesProtected; rules = @($a.Access | ForEach-Object { '{0} {1} {2} {3}' -f ` +
      `$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value, $_.FileSystemRights, ` +
      `$_.AccessControlType, $_.IsInherited })} | ConvertTo-Json -Compress`,
    ],
    {encoding: 'utf8', windowsHide: true});
    fs.rmSync(parent, {recursive: true, force: true});
    expect(r.stderr).toBe('');
    const acl = JSON.parse(r.stdout);
    expect(acl.protected).toBe(true);
    expect(acl.rules.sort()).toEqual([
      `${acl.me} FullControl Allow False`,
      'S-1-5-18 FullControl Allow False', // SYSTEM
      'S-1-5-32-544 FullControl Allow False', // Administrators
    ].sort());
  });

  // 5.1 started under PowerShell 7 inherits 7's module folders first: Get-Acl's module must still
  // load.
  it.runIf(process.platform === 'win32')('New-PrivateDirectory works with PowerShell 7\'s module folders first', (ctx) => {
    const pwsh = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSHOME'],
        {encoding: 'utf8', windowsHide: true});
    if (pwsh.status !== 0) {
      ctx.skip();
    }
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-private-pwsh7-'));
    const dir = path.join(parent, 'staging');
    // Every spelling of the name goes: a test worker's environment can hold it twice
    // (PSMODULEPATH and PSModulePath), and Windows then reads the one left unchanged.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PSModulePath$/i.test(name)));
    env.PSModulePath = [path.join(pwsh.stdout.trim(), 'Modules'), process.env.PSModulePath].filter(Boolean).join(';');
    const r = spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference = 'Stop'; . '${helper}'; ` +
      `try { New-PrivateDirectory '${dir}'; 'made' } catch { 'threw: ' + $_.Exception.Message }`,
    ],
    {encoding: 'utf8', windowsHide: true, env});
    fs.rmSync(parent, {recursive: true, force: true});
    expect(r.stdout.trim()).toBe('made');
  });

  // What wsl.exe --version prints, as Windows PowerShell 5.1 gets it: the label is in
  // Windows' language, and without WSL_UTF8 every character is followed by a NUL.
  it.runIf(process.platform === 'win32')('ConvertFrom-WslVersionText reads the version off the first line', () => {
    const lines = (...text) => '(' + text.map((line) => `'${line}'`).join(' + [char]13 + [char]10 + ') + ')';
    const r = spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference = 'Stop'; . '${helper}'; ` +
      `$utf16 = -join ('WSL version: 2.6.1.0'.ToCharArray() | ForEach-Object { [string]$_ + [char]0 }); ` +
      '@(' + [
        `[string](ConvertFrom-WslVersionText ${lines('WSL version: 2.6.1.0', 'Kernel version: 6.6.87.2-1')})`,
        `[string](ConvertFrom-WslVersionText ${lines('WSL-Version: 2.5.9.0', 'Kernelversion: 6.6.87.1-1')})`,
        `[string](ConvertFrom-WslVersionText ${lines('', 'WSL version: 2.4.13.0')})`,
        '[string](ConvertFrom-WslVersionText $utf16)',
        `[string](ConvertFrom-WslVersionText ${lines('Copyright (c) Microsoft Corporation.', 'Usage: wsl.exe 2.0')})`,
        `[string](ConvertFrom-WslVersionText '')`,
      ].join(', ') + ') | ConvertTo-Json -Compress',
    ],
    {encoding: 'utf8', windowsHide: true});
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual(['2.6.1.0', '2.5.9.0', '2.4.13.0', '2.6.1.0', '', '']);
  });

  it.runIf(process.platform === 'win32')('Test-OnPath finds a program in a folder of PATH, in quotes or behind one that is no path', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-on-path-it\'s-'));
    try {
      fs.writeFileSync(path.join(dir, 'there.exe'), '');
      const r = spawnSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'; . '${helper}'; $env:PATH += ';;C:\\no|path;"' + $env:FS_TEST_DIR + '"'; ` +
        `(Test-OnPath 'there.exe'), (Test-OnPath 'missing.exe') -join ' '`,
      ],
      {encoding: 'utf8', windowsHide: true, env: {...process.env, FS_TEST_DIR: dir}});
      expect(r.stderr).toBe('');
      expect(r.stdout.trim()).toBe('True False');
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  // The double-click: a check, then "Update these now?" only when the check exits with 2, and
  // -Apply only on Y. A stand-in update-local.ps1 logs each call; choice reads stdin.
  it.runIf(process.platform === 'win32').each([
    ['nothing to do', 0, 'Y', false, ['check']],
    ['a failed step', 1, 'Y', false, ['check']],
    ['something to update, N', 2, 'N', true, ['check']],
    ['something to update, Y', 2, 'Y', true, ['check', 'check -Apply']],
  ])('update-local.cmd: %s', (name, checkExit, answer, asks, calls) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-update-cmd-'));
    const log = path.join(dir, 'calls.txt');
    try {
      fs.mkdirSync(path.join(dir, 'tools'));
      fs.copyFileSync(path.resolve(import.meta.dirname, '../../update-local.cmd'), path.join(dir, 'update-local.cmd'));
      fs.writeFileSync(path.join(dir, 'tools', 'update-local.ps1'),
          `Add-Content -LiteralPath '${log}' -Value (@('check') + $args -join ' ')\r\n` +
          `if ($args -contains '-Apply') { exit 0 }\r\nexit ${checkExit}\r\n`);
      const r = spawnSync('cmd.exe', ['/d', '/c', path.join(dir, 'update-local.cmd')],
          {input: `${answer}\r\n\r\n`, encoding: 'utf8', windowsHide: true});
      expect(/\[Y,N\]/.test(r.stdout)).toBe(asks);
      expect(fs.readFileSync(log, 'utf8').trim().split(/\r?\n/)).toEqual(calls);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  // The real check in Windows PowerShell 5.1 against a fake repository with stand-ins on PATH:
  // nothing real asked or changed; its exit code is what the .cmd reads.
  describe.runIf(process.platform === 'win32')('the check\'s exit code', () => {
    const upToDate = {
      STUB_NODE: '22.23.3',
      STUB_NODE_NEWEST: '22.23.3',
      STUB_NPM: '11.9.0',
      STUB_NPM_NEWEST: '11.9.0',
      STUB_PNPM: '11.28.0',
      STUB_BEHIND: '0',
      STUB_BRANCH: 'main',
    };
    // A stand-in answering what update-local.ps1 asks, from the environment; anything else fails
    // loudly.
    const stub = (lines) => `@echo off\r\n${lines.join('\r\n')}\r\necho stand-in: unexpected %* 1>&2\r\nexit /b 9\r\n`;
    const stubs = {
      'node.cmd': stub([
        'if "%~1"=="--version" (echo v%STUB_NODE%& exit /b 0)',
        'if "%~2"=="node" (echo %STUB_NODE_NEWEST%& exit /b 0)',
        'if "%~2"=="npm" (echo %STUB_NPM_NEWEST%& exit /b 0)',
      ]),
      'npm.cmd': stub([
        'if "%~1"=="--version" (echo %STUB_NPM%& exit /b 0)',
        'if "%~1"=="install" (echo npm got %*& exit /b 0)',
      ]),
      'pnpm.cmd': stub(['if "%~1"=="--version" (echo %STUB_PNPM%& exit /b 0)']),
      'git.cmd': stub([
        'if "%~1"=="remote" (echo origin& exit /b 0)',
        'if "%~1"=="status" exit /b 0',
        'if "%~1"=="rev-parse" (echo %STUB_BRANCH%& exit /b 0)',
        'if "%~1"=="rev-list" (echo %STUB_BEHIND%& exit /b 0)',
      ]),
    };

    /**
     * Runs the updater against a fake repository.
     * @param {Object} change - The environment that differs from upToDate.
     * @param {boolean} helper - Whether an mpv helper unlike the repository's is installed.
     * @param {number} timeout - How long the run may take, in ms.
     * @param {{packageManager?: string, apply?: boolean}} [options] - package.json's pin; whether to run -Apply.
     * @return {Object} spawnSync's result.
     */
    function runCheck(change, helper, timeout, {packageManager = 'pnpm@11.28.0', apply = false} = {}) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-update-check-'));
      const bin = path.join(dir, 'bin');
      const repo = path.join(dir, 'repo');
      const temp = path.join(dir, 'temp');
      try {
        for (const folder of [bin, path.join(repo, 'node_modules'), temp]) {
          fs.mkdirSync(folder, {recursive: true});
        }
        for (const [name, text] of Object.entries(stubs)) {
          fs.writeFileSync(path.join(bin, name), text);
        }
        fs.writeFileSync(path.join(repo, '.nvmrc'), '22\n');
        fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({packageManager}));
        // Installed after the lockfile's last change: no install is due.
        const lock = path.join(repo, 'pnpm-lock.yaml');
        const marker = path.join(repo, 'node_modules', '.modules.yaml');
        fs.writeFileSync(lock, 'lockfileVersion: 9.0\n');
        fs.writeFileSync(marker, '{}\n');
        fs.utimesSync(lock, new Date('2026-10-01T10:00:00Z'), new Date('2026-10-01T10:00:00Z'));
        fs.utimesSync(marker, new Date('2026-10-02T10:00:00Z'), new Date('2026-10-02T10:00:00Z'));
        if (helper) {
          const installed = path.join(temp, 'FastStreamMpvHost');
          fs.mkdirSync(installed, {recursive: true});
          fs.mkdirSync(path.join(repo, 'native-host'), {recursive: true});
          fs.writeFileSync(path.join(installed, 'faststream-mpv-host.mjs'), '// installed\n');
          fs.writeFileSync(path.join(installed, 'config.json'), JSON.stringify({mpvPath: 'C:\\mpv\\mpv.exe'}));
          fs.writeFileSync(path.join(installed, 'com.faststream.mpv.bat'), '@"C:\\node\\node.exe" host.mjs %*\r\n');
          fs.writeFileSync(path.join(repo, 'native-host', 'faststream-mpv-host.mjs'), '// newer\n');
        }
        // The modules the script uses, alone: a fresh LOCALAPPDATA has no module analysis cache, and the first lookup
        // reads every module there is. GitHub's Windows Server has so many that it was most of this file's time.
        const powershellDir = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
        const modules = path.join(dir, 'modules');
        fs.mkdirSync(modules);
        // By cmd, which knows where Windows is: a link to a path from the environment is an alert (CodeQL js/path-injection).
        const linked = spawnSync('cmd.exe', ['/d', '/c', 'for %m in (Management Security Utility) do @mklink /J Microsoft.PowerShell.%m ' +
          '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\Modules\\Microsoft.PowerShell.%m'], {cwd: modules, windowsHide: true, encoding: 'utf8'});
        expect(fs.readdirSync(modules), `mklink /J in ${modules}: ${linked.stderr}`).toHaveLength(3);
        // on PATH too, so the command below is the literal powershell.exe (CodeQL
        // js/command-line-injection)
        const env = {
          SystemRoot: process.env.SystemRoot,
          ComSpec: process.env.ComSpec,
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          PATH: [bin, powershellDir].join(';'),
          TEMP: temp,
          TMP: temp,
          LOCALAPPDATA: temp,
          APPDATA: temp,
          USERPROFILE: dir,
          PSModulePath: modules,
          ...upToDate,
          ...change,
        };
        return spawnSync('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          '-Repo',
          repo,
          ...(apply ? ['-Apply'] : []),
        ], {
          encoding: 'utf8',
          windowsHide: true,
          env,
          timeout,
        });
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    }

    // GitHub's Windows runner's first run in a job is slow: a first run that counts for nothing
    // takes that once.
    beforeAll(() => {
      runCheck({}, false, 280000);
    }, 300000);

    it.each([
      ['nothing is due', 0, {}],
      ['a newer Node.js', 2, {STUB_NODE: '22.23.2'}],
      ['a newer npm', 2, {STUB_NPM: '11.8.0'}],
      ['pnpm older than the pin', 2, {STUB_PNPM: '11.27.0'}],
      ['main behind origin', 2, {STUB_BEHIND: '3'}],
      ['an mpv helper unlike the repository\'s', 2, {}, true],
      // Not on main, the repository's helper is not the one to install, and -Apply leaves it:
      // the check offered it anyway, and -Apply then did nothing and exited 0.
      ['an mpv helper unlike that of another branch', 0, {STUB_BRANCH: 'fix/x'}, true],
    ])('%s: exits %i', (name, code, change, helper = false) => {
      // A margin, not the expected time: the run gets 100 s and the test 120 s, and a hung
      // PowerShell is ended with the run.
      const r = runCheck(change, helper, 100000);
      expect(r.error).toBeUndefined();
      expect(r.stdout).not.toMatch(/failed|stand-in/);
      expect(r.stdout).toMatch(/WSL: not on this PC/);
      expect(r.stdout.includes('Run tools\\update-local.ps1 -Apply')).toBe(code === 2);
      expect(r.status).toBe(code);
    }, 120000);

    it.each([
      ['a version with a Corepack hash', 'pnpm@12.29.0+sha512.' + 'a'.repeat(128), 0],
      ['a package from another place', 'pnpm@https://packages.example/pnpm-12.29.0.tgz', 1],
      ['a version range', 'pnpm@12.29.x', 1],
    ])('-Apply installs only a plain version of pnpm: %s', (_name, packageManager, status) => {
      const r = runCheck({STUB_BRANCH: 'test/pnpm-pin'}, false, 100000, {packageManager, apply: true});
      expect(r.status).toBe(status);
      if (status === 0) {
        expect(r.stdout.replaceAll('"', '')).toMatch(/^npm got install --global --allow-scripts=pnpm@12\.29\.0 pnpm@12\.29\.0\r?$/m);
      } else {
        expect(r.stdout).toContain(`packageManager is not pnpm@<version>: ${packageManager}`);
        expect(r.stdout).not.toContain('npm got');
      }
    }, 120000);
  });

  // The Node.js step's download folder goes however the step ends: a declined admin
  // prompt makes Start-Process throw, like the throw here.
  it.runIf(process.platform === 'win32').each([
    ['succeeds', '', 'done'],
    ['throws', 'throw \'declined\'', 'threw: declined'],
  ])('Invoke-InPrivateDirectory removes the folder when the body %s', (name, tail, outcome) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-private-run-'));
    const dir = path.join(parent, 'staging');
    try {
      const r = spawnSync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `$ErrorActionPreference = 'Stop'; . '${helper}'; ` +
        `try { Invoke-InPrivateDirectory '${dir}' { Set-Content -LiteralPath (Join-Path '${dir}' 'node.msi') 'x'; ${tail} }; 'done' } ` +
        `catch { 'threw: ' + $_.Exception.Message }`,
      ],
      {encoding: 'utf8', windowsHide: true});
      expect(r.stdout.trim()).toBe(outcome);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      fs.rmSync(parent, {recursive: true, force: true});
    }
  });

  // Whether a lockfile changed after the last install: the check offers an install only then.
  it.runIf(process.platform === 'win32')('Test-ChangedSince: a lockfile newer than the install marker, or no marker', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-changed-since-'));
    const lock = path.join(dir, 'lock.yaml');
    const marker = path.join(dir, '.modules.yaml');
    fs.writeFileSync(lock, 'a');
    const ask = () => spawnSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference = 'Stop'; . '${helper}'; Test-ChangedSince '${lock}' '${marker}'`,
    ],
    {encoding: 'utf8', windowsHide: true}).stdout.trim();
    try {
      expect(ask()).toBe('True'); // nothing installed yet
      fs.writeFileSync(marker, 'b');
      fs.utimesSync(lock, new Date('2026-10-01T10:00:00Z'), new Date('2026-10-01T10:00:00Z'));
      fs.utimesSync(marker, new Date('2026-10-02T10:00:00Z'), new Date('2026-10-02T10:00:00Z'));
      expect(ask()).toBe('False'); // installed after the lockfile's last change
      fs.utimesSync(lock, new Date('2026-10-03T10:00:00Z'), new Date('2026-10-03T10:00:00Z'));
      expect(ask()).toBe('True'); // the lockfile changed since (a pull)
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  // The elevated installer: the UAC prompt goes to it, and msiexec runs inside it after two checks
  // on its own copy of the MSI in an Administrators-only folder.
  describe('install-node-elevated.ps1', () => {
    // Setting the owner to Administrators needs an elevated token (GitHub's runner has one):
    // skipped under a filtered shell.
    const skipUnlessElevatable = (ctx) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-elevate-probe-'));
      try {
        const probe = path.join(dir, 'p');
        const r = spawnSync('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference = 'Stop'; New-Item -ItemType Directory -Path '${probe}' | Out-Null; ` +
          `$a = Get-Acl -LiteralPath '${probe}'; ` +
          `$a.SetOwner((New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544'))); ` +
          `Set-Acl -LiteralPath '${probe}' -AclObject $a; 'yes'`,
        ],
        {encoding: 'utf8', windowsHide: true, timeout: 30000});
        if (r.stdout.trim() !== 'yes') {
          ctx.skip();
        }
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    };

    // The flow the defect is about: the prompt goes to the helper that re-checks, msiexec
    // is reached only through it, and the helper itself asks for nothing.
    it('update-local.ps1 asks for admin rights for install-node-elevated.ps1, and reaches msiexec only through it', () => {
      const text = fs.readFileSync(script, 'utf8');
      expect(text).toMatch(/install-node-elevated\.ps1/);
      for (const line of text.split(/\r?\n/).filter((line) => line.includes('-Verb RunAs'))) {
        expect(line).toContain('powershell.exe');
        expect(line).not.toContain('msiexec');
      }
      expect(fs.readFileSync(elevated, 'utf8')).not.toMatch(/-Verb RunAs/);
    });

    // A module in the user's own folder, which Windows PowerShell searches first, runs as
    // administrator once the elevated script calls a command it exports.
    it.runIf(process.platform === 'win32')('loads no module from a folder of the user', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-elevated-modules-'));
      try {
        const name = 'Microsoft.PowerShell.Security';
        const loaded = path.join(dir, 'loaded');
        fs.mkdirSync(path.join(dir, 'modules', name), {recursive: true});
        fs.writeFileSync(path.join(dir, 'modules', name, `${name}.psm1`),
            `Set-Content -LiteralPath '${loaded}' x; function Get-Acl {}; Export-ModuleMember -Function Get-Acl`);
        const entry = path.join(dir, path.basename(elevated));
        fs.copyFileSync(elevated, entry);
        // The real library calls Get-Acl only once the MSI is there, which needs admin rights.
        fs.writeFileSync(path.join(dir, path.basename(helper)), 'Get-Acl -LiteralPath $PSScriptRoot | Out-Null');
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PSModulePath$/i.test(key)));
        env.PSModulePath = [path.join(dir, 'modules'), process.env.PSModulePath].filter(Boolean).join(';');
        const r = spawnSync('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          entry,
          '-Msi',
          path.join(dir, 'missing.msi'),
          '-Sha256',
          '0'.repeat(64),
        ], {encoding: 'utf8', windowsHide: true, timeout: 30000, env});
        expect(r.stderr).toBe('');
        expect(r.status).toBe(50);
        expect(fs.existsSync(loaded)).toBe(false);
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    });

    // First a SHA-256 that cannot match (exit 51), then the matching one with a refused signature
    // (exit 52), on the copy msiexec gets.
    it.runIf(process.platform === 'win32')('refuses its copy on the SHA-256, then on the OpenJS signature', (ctx) => {
      skipUnlessElevatable(ctx);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-elevated-install-'));
      try {
        const body = 'a few bytes that are no MSI either way; the checks are what runs';
        const msi = path.join(dir, 'node-v22.23.3-x64.msi');
        fs.writeFileSync(msi, body);
        const sha = crypto.createHash('sha256').update(body).digest('hex');
        const run = (expected) => spawnSync('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          elevated,
          '-Msi',
          msi,
          '-Sha256',
          expected,
        ],
        {encoding: 'utf8', windowsHide: true, timeout: 30000});
        expect(run('0'.repeat(64)).status).toBe(51);
        expect(run(sha).status).toBe(52);
      } finally {
        fs.rmSync(dir, {recursive: true, force: true});
      }
    });

    // No entry for the user's SID, and an owner that is not the user (who could grant itself back
    // in).
    it.runIf(process.platform === 'win32')('New-AdminOnlyDirectory admits only Administrators and SYSTEM, and is owned by Administrators', (ctx) => {
      skipUnlessElevatable(ctx);
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-admin-only-'));
      try {
        const dir = path.join(parent, 'staging');
        const r = spawnSync('powershell.exe', [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$ErrorActionPreference = 'Stop'; . '${helper}'; New-AdminOnlyDirectory '${dir}'; $a = Get-Acl -LiteralPath '${dir}'; ` +
          `[pscustomobject]@{owner = $a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value; ` +
          `protected = $a.AreAccessRulesProtected; rules = @($a.Access | ForEach-Object { '{0} {1} {2} {3}' -f ` +
          `$_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value, $_.FileSystemRights, ` +
          `$_.AccessControlType, $_.IsInherited })} | ConvertTo-Json -Compress`,
        ],
        {encoding: 'utf8', windowsHide: true, timeout: 30000});
        expect(r.stderr).toBe('');
        const acl = JSON.parse(r.stdout);
        expect(acl.owner).toBe('S-1-5-32-544');
        expect(acl.protected).toBe(true);
        expect(acl.rules.sort()).toEqual([
          'S-1-5-18 FullControl Allow False', // SYSTEM
          'S-1-5-32-544 FullControl Allow False', // Administrators
        ].sort());
      } finally {
        fs.rmSync(parent, {recursive: true, force: true});
      }
    });
  });
});
