import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {VpnWayCheck, WayCheckUrls} from '../../chrome/background/VpnWay.mjs';

// The page's frame is asked to load an address that exists nowhere; the background sees which way the request goes.

const ports = [];
const connectTab = vi.fn((tabId, info) => {
  const listen = () => {
    const heard = [];
    return {heard, addListener: (listener) => heard.push(listener)};
  };
  const port = {tabId, info, onMessage: listen(), onDisconnect: listen(), postMessage: vi.fn(), disconnect: vi.fn()};
  ports.push(port);
  return port;
});

beforeEach(() => {
  vi.useFakeTimers();
  ports.length = 0;
  connectTab.mockClear();
  globalThis.chrome = {runtime: {lastError: undefined}};
});

afterEach(() => {
  vi.useRealTimers();
  delete globalThis.chrome;
});

describe('VpnWayCheck', () => {
  it('asks the frame for an address the background listens for, and answers once its request is seen', async () => {
    const check = new VpnWayCheck({connectTab});
    const asked = check.ask(3, 7);
    expect(ports[0]).toMatchObject({tabId: 3, info: {frameId: 7, name: 'faststream-page-fetch'}});
    const [{way}] = ports[0].postMessage.mock.calls[0];
    expect(way.startsWith(WayCheckUrls[0].replace('*', ''))).toBe(true);
    check.seen({tabId: 3, frameId: 0});
    check.seen({tabId: 3, frameId: 7});
    expect(await asked).toBe(true);
    expect(ports[0].disconnect).toHaveBeenCalled();
    // Asked anew the next time.
    check.ask(3, 7);
    expect(ports).toHaveLength(2);
  });

  it('asks a frame once for all who wait for it', async () => {
    const check = new VpnWayCheck({connectTab});
    const asked = Promise.all([check.ask(3, 0), check.ask(3, 0)]);
    expect(ports).toHaveLength(1);
    check.seen({tabId: 3, frameId: 0});
    expect(await asked).toEqual([true, true]);
  });

  it('gives up on a frame that is gone, whose request never came, or that cannot be asked', async () => {
    const check = new VpnWayCheck({connectTab});
    const gone = check.ask(3, 0);
    ports[0].onDisconnect.heard[0]();
    expect(await gone).toBe(false);
    const refused = check.ask(3, 0);
    ports[1].onMessage.heard[0]({way: 'x'});
    expect(await refused).toBe(false);
    const impossible = new VpnWayCheck({connectTab: () => {
      throw new Error('no such tab');
    }});
    expect(await impossible.ask(3, 0)).toBe(false);
  });

  it('waits a few seconds at most: Firefox holds a page\'s requests while its VPN starts', async () => {
    const check = new VpnWayCheck({connectTab});
    const asked = check.ask(3, 0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await asked).toBe(false);
    // Seen too late: nobody waits any more.
    check.seen({tabId: 3, frameId: 0});
  });
});
