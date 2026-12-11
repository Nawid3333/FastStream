import {afterEach, describe, expect, it, vi} from 'vitest';
import {SourcePatternRunner} from '../../chrome/background/SourcePatternRunner.mjs';

class SilentWorker {
  static instances = [];
  terminate = vi.fn();
  postMessage = vi.fn();

  constructor() {
    SilentWorker.instances.push(this);
  }
}

const patterns = [{ext: 'm3u8', regex: 'custom', flags: ''}];
const frame = {kind: 'frame', url: 'https://example.test/custom'};
const response = {kind: 'response', first: null, details: {
  url: 'https://example.test/manifest.mpd',
  requestId: '1',
  statusCode: 200,
}};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  SilentWorker.instances.length = 0;
});

describe('custom source pattern isolation', () => {
  it('terminates an unresponsive worker and lets pending and later requests use ordinary detection', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', SilentWorker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const runner = new SourcePatternRunner(patterns);
    const pendingFrame = runner.run(frame);
    const pendingResponse = runner.run(response);
    await vi.advanceTimersByTimeAsync(1000);
    expect(SilentWorker.instances[0].terminate).toHaveBeenCalledOnce();
    expect(await pendingFrame).toEqual({kind: 'ignore'});
    const ordinary = {kind: 'source', mode: 'accelerated_dash'};
    expect(await pendingResponse).toEqual(ordinary);
    expect(runner.run(response)).toEqual(ordinary);
    expect(SilentWorker.instances).toHaveLength(1);
  });

  it('bounds the worker queue and releases pending requests when patterns are replaced', async () => {
    vi.stubGlobal('Worker', SilentWorker);
    const runner = new SourcePatternRunner(patterns);
    try {
      const pending = Array.from({length: 64}, () => runner.run(frame));
      expect(runner.run(frame)).toEqual({kind: 'ignore'});
      runner.close();
      expect(await Promise.all(pending)).toEqual(Array(64).fill({kind: 'ignore'}));
    } finally {
      runner.close();
    }
  });
});
