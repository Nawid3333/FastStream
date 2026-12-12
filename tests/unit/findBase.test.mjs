import fs from 'node:fs';
import {expect, it, vi} from 'vitest';

it('cancels oversized decoded bodies and still ranks a candidate at the byte limit', async () => {
  const source = 'const label = "café";';
  const bytes = new TextEncoder().encode(source);
  const padding = new Uint8Array(8 * 1024 * 1024 - bytes.length).fill(32);
  const cancel = vi.fn();
  // Model fetch's decoded stream with headers that still describe the transfer.
  const oversized = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.enqueue(padding);
      controller.enqueue(Uint8Array.of(32));
      controller.enqueue(Uint8Array.of(32));
      controller.close();
    },
    cancel,
  }), {headers: {'content-length': '100', 'content-encoding': 'gzip'}});
  const exact = new Response(new ReadableStream({
    start(controller) {
      const split = bytes.indexOf(0xc3) + 1;
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.enqueue(padding);
      controller.close();
    },
  }));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const argv = ['node', 'find-base.mjs', 'target.mjs', 'https://example.test/large', 'https://example.test/exact'];
  const fetch = vi.fn().mockResolvedValueOnce(oversized).mockResolvedValueOnce(exact);
  vi.stubGlobal('fetch', fetch);
  const originalArgv = process.argv;
  process.argv = argv;
  const readFileSync = fs.readFileSync.bind(fs);
  vi.spyOn(fs, 'readFileSync').mockImplementation((...args) =>
    args[0] === 'target.mjs' ? source : readFileSync(...args));
  try {
    await import('../../tools/find-base.mjs');

    expect(cancel).toHaveBeenCalledOnce();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/large\s+download failed: decoded source exceeds 8 MiB/));
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/exact\s+ast.*<-- EXACT/));
  } finally {
    process.argv = originalArgv;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
