import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {VpnWayCheck} from '../../chrome/background/VpnWay.mjs';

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

/** VpnProxyMirror's part: the player's page is frame 7 of tab 3. */
const mirror = {
  noteWay: vi.fn(),
  notePlayer: vi.fn(() => ({home: 3, frameId: 7})),
  mayMatter: vi.fn(() => true),
  status: vi.fn(() => ({proxied: true})),
  hasMoved: vi.fn(() => true),
  followPages: vi.fn(() => 'asked'),
};
const ready = vi.fn(async () => {});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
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
    const check = new VpnWayCheck({mirror, ready, connectTab});
    const asked = check.ask(3, 7);
    expect(ports[0]).toMatchObject({tabId: 3, info: {frameId: 7, name: 'faststream-page-fetch'}});
    expect(ports[0].postMessage).toHaveBeenCalledExactlyOnceWith({way: true});
    check.seen({tabId: 3, frameId: 0});
    check.seen({tabId: 3, frameId: 7});
    expect(await asked).toBe(true);
    expect(ports[0].disconnect).toHaveBeenCalled();
    // Asked anew the next time.
    check.ask(3, 7);
    expect(ports).toHaveLength(2);
  });

  it('asks a frame once for all who wait for it', async () => {
    const check = new VpnWayCheck({mirror, ready, connectTab});
    const asked = Promise.all([check.ask(3, 0), check.ask(3, 0)]);
    expect(ports).toHaveLength(1);
    check.seen({tabId: 3, frameId: 0});
    expect(await asked).toEqual([true, true]);
  });

  it('gives up on a frame that is gone, whose request never came, or that cannot be asked', async () => {
    const check = new VpnWayCheck({mirror, ready, connectTab});
    const gone = check.ask(3, 0);
    ports[0].onDisconnect.heard[0]();
    expect(await gone).toBe(false);
    const refused = check.ask(3, 0);
    ports[1].onMessage.heard[0]({way: true});
    expect(await refused).toBe(false);
    const impossible = new VpnWayCheck({mirror, ready, connectTab: () => {
      throw new Error('no such tab');
    }});
    expect(await impossible.ask(3, 0)).toBe(false);
  });

  it('waits a few seconds at most: Firefox holds a page\'s requests while its VPN starts', async () => {
    const check = new VpnWayCheck({mirror, ready, connectTab});
    const asked = check.ask(3, 0);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await asked).toBe(false);
    // Seen too late: nobody waits any more.
    check.seen({tabId: 3, frameId: 0});
  });

  it('cancels the page\'s request, and takes its way even when nobody waits any more', () => {
    const details = {tabId: 3, frameId: 7, proxyInfo: null};
    expect(new VpnWayCheck({mirror, ready, connectTab}).seen(details)).toEqual({cancel: true});
    expect(mirror.noteWay).toHaveBeenCalledExactlyOnceWith(details);
  });

  it('answers a player once the page said its way, and at once where the VPN cannot matter', async () => {
    const check = new VpnWayCheck({mirror, ready, connectTab});
    const asked = check.status('https://cdn.example/v.m3u8', {id: 3, incognito: false}, 7);
    await vi.advanceTimersByTimeAsync(0);
    expect(mirror.notePlayer).toHaveBeenCalledWith('https://cdn.example/v.m3u8', 3, 7);
    expect(mirror.status).not.toHaveBeenCalled();
    check.seen({tabId: 3, frameId: 7});
    expect(await asked).toEqual({proxied: true, moved: true, sure: true});

    mirror.mayMatter.mockReturnValueOnce(false);
    expect(await check.status('https://cdn.example/v.m3u8', {id: 3}, 7)).toEqual({proxied: true, moved: true, sure: false});
    mirror.notePlayer.mockReturnValueOnce(null);
    expect(await check.status('https://cdn.example/v.m3u8', undefined)).toEqual({proxied: true, moved: false, sure: false});
    expect(ports).toHaveLength(1);
  });

  it('asks every frame whose page may be asked for a new link for its way first', async () => {
    const check = new VpnWayCheck({mirror, ready, connectTab});
    const pages = [{url: 'https://site.example/', frameId: 7}, {url: 'https://embed.example/', frameId: 9}];
    const answer = check.followPages(pages, 'https://cdn.example/v.m3u8', {id: 3}, 7);
    await vi.advanceTimersByTimeAsync(0);
    check.seen({tabId: 3, frameId: 7});
    await vi.advanceTimersByTimeAsync(0);
    expect(ports.map((port) => port.info.frameId)).toEqual([7, 9]);
    expect(mirror.followPages).not.toHaveBeenCalled();
    check.seen({tabId: 3, frameId: 9});
    expect(await answer).toBe('asked');
    expect(mirror.followPages).toHaveBeenCalledWith(pages, 'https://cdn.example/v.m3u8', 3, 7);

    mirror.mayMatter.mockReturnValue(false);
    expect(await check.followPages(pages, 'https://cdn.example/v.m3u8', {id: 3}, 7)).toBe('asked');
    expect(ports).toHaveLength(2);
  });
});
