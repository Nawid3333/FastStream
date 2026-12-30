import {spawn} from 'node:child_process';
import {describe, expect, it} from 'vitest';
import {
  CommandLineEnv,
  ReusedWindowWaitSeconds,
  focusApiLines,
  focusOutcome,
  focusPidLines,
  runPowerShell,
  showWindowLines,
  wmiLaunchLines,
  wmiLaunchResult,
} from '../../native-host/faststream-mpv-host.mjs';

// What the WMI launch script reports about the mpv it started, and what the host makes
// of it.
//
// A process that was seen and went before it had a window says "FOCUS=quit", a failure like "gone",
// not a launch that worked.

const QuitError = 'mpv quit right after it started: check the mpv path, and mpv.conf for an option mpv refuses';

describe('wmiLaunchResult', () => {
  it('reports an mpv that quit before it had a window, seen or not, as not started', () => {
    expect(wmiLaunchResult('RC=0 PID=42\r\nFOCUS=quit')).toEqual({ok: false, error: QuitError});
    expect(wmiLaunchResult('RC=0 PID=42\r\nFOCUS=gone')).toEqual({ok: false, error: QuitError});
  });

  it('reports one that is still starting, or was raised, as started, with how raising it went', () => {
    expect(wmiLaunchResult('RC=0 PID=42\r\nFOCUS=nowindow')).toStrictEqual(
        {ok: true, pid: 42, focus: 'nowindow', tries: undefined});
    expect(wmiLaunchResult('RC=0 PID=42\r\nFOCUS=True FGOK=False TRIES=3')).toStrictEqual(
        {ok: true, pid: 42, focus: 'True', foreground: 'False', tries: 3});
  });

  it('passes WMI\'s own failures on', () => {
    expect(wmiLaunchResult('RC=9 PID=0')).toEqual(
        {ok: false, error: 'Windows could not start mpv (WMI code 9: mpv was not found at its path)'});
    expect(wmiLaunchResult('RC=2 PID=0')).toEqual({ok: false, error: 'Windows could not start mpv (WMI code 2: access denied)'});
    expect(wmiLaunchResult('RC=17 PID=0')).toEqual({ok: false, error: 'Windows could not start mpv (WMI code 17)'});
    expect(wmiLaunchResult('')).toEqual({ok: false, error: 'unexpected WMI output: '});
  });

  // PowerShell's reason, when it failed (runPowerShell's ERROR= line): the launch said
  // "unexpected WMI output: " with nothing after it.
  it('passes PowerShell\'s reason on', () => {
    expect(wmiLaunchResult('ERROR=Invoke-CimMethod : Access denied')).toEqual(
        {ok: false, error: 'PowerShell could not start mpv: Invoke-CimMethod : Access denied'});
  });

  it.runIf(process.platform === 'win32')('gets PowerShell\'s reason from a script that fails', async () => {
    const out = await runPowerShell(['throw "no WMI here"'], 60000);
    expect(out).toMatch(/^ERROR=.*no WMI here/m);
  }, 60000);
});

describe('focusOutcome', () => {
  it('reads the FOCUS= and FGOK= values a focus script printed', () => {
    expect(focusOutcome('FOCUS=True FGOK=True')).toStrictEqual({focus: 'True', foreground: 'True'});
    expect(focusOutcome('FOCUS=nowindow')).toStrictEqual({focus: 'nowindow'});
    expect(focusOutcome('')).toStrictEqual({});
  });
});

// The real script, run by the real PowerShell, with Invoke-CimMethod and Get-Process
// stubbed (a function wins over the cmdlet): nothing is started, and no window is looked
// for on a real process. The stubbed process never has a window, so no window is raised.
describe.runIf(process.platform === 'win32')('the WMI launch script, about an mpv that quits at once', () => {
  const created = 'function Invoke-CimMethod { param($ClassName, $MethodName, $Arguments) ' +
    '[pscustomobject]@{ReturnValue = 0; ProcessId = 424242} }';

  /**
   * Runs the launch script with the stubs and reads its output as the host does.
   * @param {Array<string>} getProcess - A Get-Process stand-in.
   * @return {Promise<{out: string, result: Object}>}
   */
  const launch = async (getProcess) => {
    const out = await runPowerShell([created, ...getProcess, ...wmiLaunchLines()], 60000, {[CommandLineEnv]: '"x"'});
    return {out, result: wmiLaunchResult(out)};
  };

  it('says "quit" for an mpv seen once and then gone, and the host reports it not started', async () => {
    const {out, result} = await launch([
      '$global:looks = 0',
      'function Get-Process { param($Id, $ErrorAction) $global:looks++; ' +
        'if ($global:looks -le 1) { [pscustomobject]@{MainWindowHandle = [IntPtr]::Zero} } else { $null } }',
    ]);
    expect(out).toContain('FOCUS=quit');
    expect(result).toEqual({ok: false, error: QuitError});
  }, 60000);

  it('says "gone" for one never seen at all', async () => {
    const {out, result} = await launch(['function Get-Process { param($Id, $ErrorAction) $null }']);
    expect(out).toContain('FOCUS=gone');
    expect(result).toEqual({ok: false, error: QuitError});
  }, 60000);

  // A window that waits (play's paused): started, its window waited for, and left where mpv put it.
  it('leaves a waiting window where it is, and still reports one that quit', async () => {
    const script = wmiLaunchLines(false).join('\n');
    expect(script).not.toMatch(/\[FSFg\]::((Allow)?SetForegroundWindow|ShowWindowAsync|BringWindowToTop)/);
    expect(wmiLaunchLines(true).join('\n')).toMatch(/\[FSFg\]::SetForegroundWindow/);
    const withWindow = 'function Get-Process { param($Id, $ErrorAction) [pscustomobject]@{MainWindowHandle = [IntPtr]42} }';
    const out = await runPowerShell([created, withWindow, ...wmiLaunchLines(false)], 60000, {[CommandLineEnv]: '"x"'});
    expect(out).toContain('FOCUS=kept');
    expect(wmiLaunchResult(out)).toMatchObject({ok: true, pid: 424242, focus: 'kept'});
    const gone = await runPowerShell([
      created,
      'function Get-Process { param($Id, $ErrorAction) $null }',
      ...wmiLaunchLines(false),
    ], 60000, {
      [CommandLineEnv]: '"x"',
    });
    expect(wmiLaunchResult(gone)).toEqual({ok: false, error: QuitError});
    const quit = await runPowerShell([
      created,
      '$global:looks = 0',
      'function Get-Process { param($Id, $ErrorAction) $global:looks++; ' +
        'if ($global:looks -le 1) { [pscustomobject]@{MainWindowHandle = [IntPtr]::Zero} } else { $null } }',
      ...wmiLaunchLines(false),
    ], 60000, {
      [CommandLineEnv]: '"x"',
    });
    expect(quit).toContain('FOCUS=quit');
    expect(wmiLaunchResult(quit)).toEqual({ok: false, error: QuitError});
  }, 60000);
});

// The window of an mpv already open, which a stream sent to it raises: its pipe answered,
// so its window came long ago, and one not there is not coming. It was given the 30 s a
// cold start gets, and the host's answer waited that long: the page played on beside mpv
// until it came, and the same stream sent again meanwhile went nowhere.
describe('the focus script for an mpv already open', () => {
  it('waits seconds for its window, a start the full WindowWaitSeconds', () => {
    expect(ReusedWindowWaitSeconds).toBeLessThanOrEqual(5);
    expect(focusPidLines(42)).toContain('$target = 42');
    expect(focusPidLines(42).join('\n')).toContain(`.AddSeconds(${ReusedWindowWaitSeconds})`);
    expect(wmiLaunchLines().join('\n')).toContain('.AddSeconds(30)');
  });

  it.runIf(process.platform === 'win32')('answers "nowindow" within seconds when the window is not there', async () => {
    const started = Date.now();
    const out = await runPowerShell([
      'function Get-Process { param($Id, $ErrorAction) [pscustomobject]@{MainWindowHandle = [IntPtr]::Zero} }',
      ...focusPidLines(424242),
    ], 60000);
    expect(out).toContain('FOCUS=nowindow');
    // On top of the wait, PowerShell's start and the Add-Type compile, as much as the host
    // allows them (focusPid's timeout): still short of the 30 s it waited before
    // eslint-disable-next-line no-restricted-syntax -- another process's wait: only the clock has it
    expect(Date.now() - started).toBeLessThan((ReusedWindowWaitSeconds + 15) * 1000);
  }, 60000);
});

// The show step, against a window of another process. runPowerShell starts PowerShell with
// windowsHide, which puts SW_HIDE in its STARTUPINFO, and Windows applies that to the first
// ShowWindow call the process makes, on any window: the focus script's ShowWindow(mpv,
// SW_SHOW) hid mpv's window, and no stream sent after that found a window until mpv quit.
// ShowWindowAsync is carried out by the window's own thread, so it shows.
describe.runIf(process.platform === 'win32')('the focus script\'s show step', () => {
  // The window's owner is a PowerShell started hidden too. Created WS_VISIBLE, the window is
  // up without a ShowWindow call of its own (the one its startup SW_HIDE would take); off
  // screen, a tool window that never activates, so the test takes no one's focus. It prints
  // its handle once visible, then pumps messages, which a ShowWindowAsync needs, until killed.
  const ownerLines = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public class FSTestWin {',
    // (int, not uint: PowerShell reads 0x80000000 as a negative Int32)
    '  [DllImport("user32.dll")] public static extern IntPtr CreateWindowEx(int ex, string cls, ' +
      'string name, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr arg);',
    '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);',
    '}',
    '"@',
    // WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE; WS_OVERLAPPEDWINDOW | WS_VISIBLE, as mpv's window
    // is (Windows applies the startup value to an overlapped window, not to a popup)
    '$h = [FSTestWin]::CreateWindowEx((0x80 -bor 0x08000000), "STATIC", "fs show test", ' +
      '(0x00CF0000 -bor 0x10000000), -32000, -32000, 1, 1, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)',
    // Should the style not have shown it: the first ShowWindow is the one replaced, the
    // second (SW_SHOWNA, 8: no activation) shows it.
    'if (-not [FSTestWin]::IsWindowVisible($h)) { $null = [FSTestWin]::ShowWindow($h, 8); $null = [FSTestWin]::ShowWindow($h, 8) }',
    'Write-Output ("HWND=" + $h)',
    '[Console]::Out.Flush()',
    '$end = [DateTime]::UtcNow.AddSeconds(30)',
    'while ([DateTime]::UtcNow -lt $end) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 20 }',
  ];

  /**
   * The window owner's handle, from its HWND= line.
   * @param {import('node:child_process').ChildProcess} owner - The window owner.
   * @return {Promise<string>} The handle, in decimal.
   */
  const hwndOf = (owner) => new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error('the window owner printed no HWND= in 30 s')), 30000);
    owner.stdout.on('data', (chunk) => {
      seen += String(chunk);
      const found = seen.match(/HWND=(\d+)/);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    });
  });

  it('leaves the window visible, though PowerShell starts hidden', async () => {
    const owner = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ownerLines.join('\n')],
        {windowsHide: true, stdio: ['ignore', 'pipe', 'inherit']});
    try {
      const hwnd = await hwndOf(owner);
      const out = await runPowerShell([
        ...focusApiLines(),
        `$h = [IntPtr]${hwnd}`,
        ...showWindowLines('$h'),
        'Start-Sleep -Milliseconds 500',
        'Write-Output ("VISIBLE=" + [FSFg]::IsWindowVisible($h))',
      ], 60000);
      expect(out).toContain('VISIBLE=True');
    } finally {
      owner.kill();
    }
  }, 60000);
});
