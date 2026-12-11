import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {RuleManager} from '../../chrome/background/NetRequestRuleManager.mjs';

// The header rule's urlFilter is the request URL minus its scheme, as is.
// declarativeNetRequest's urlFilter has no escape character, so "escaping" a
// `*` as `\*` made the rule require a backslash that no URL contains, and
// streams whose URL has a `*` (Akamai `acl=/*` tokens) lost their
// Referer/Origin. tests/e2e/ext-specs/header-rules.e2e.mjs proves the same on
// Firefox's real rule engine.
describe('RuleManager.addHeaderRule', () => {
  let added;

  beforeEach(() => {
    vi.useFakeTimers();
    added = [];
    globalThis.chrome = {
      runtime: {
        getURL: (path) => 'moz-extension://0f3e2c1a-uuid-of-the-extension' + path,
      },
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async (update) => {
          added.push(...(update.addRules || []));
        },
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.chrome;
  });

  it.each([
    ['https://cdn.test/hls/master.m3u8', 'cdn.test/hls/master.m3u8'],
    ['http://cdn.test/v.mp4?acl=/*~hmac=1f', 'cdn.test/v.mp4?acl=/*~hmac=1f'],
    ['https://cdn.test/s/v.mpd?a=b^1|c', 'cdn.test/s/v.mpd?a=b^1|c'],
    // a `|` at the very end anchors the end before it: a `*` keeps it a character
    ['https://cdn.test/live.ts?t=a|', 'cdn.test/live.ts?t=a|*'],
    ['http://cdn.test/r?u=https://x.test/v.mp4', 'cdn.test/r?u=https://x.test/v.mp4'],
    // As the browser requests it: an accent or a space goes out percent-encoded, and
    // Firefox refuses a urlFilter that is not ASCII. (A `^` in the path too, but Node
    // encodes that only from some version on: the e2e spec checks it on Firefox.)
    ['https://cdn.test/vidéo 1.mp4?q=é x', 'cdn.test/vid%C3%A9o%201.mp4?q=%C3%A9%20x'],
  ])('matches %s by the URL itself, with nothing escaped', async (url, rest) => {
    const manager = new RuleManager();
    const commands = [{operation: 'set', header: 'referer', value: 'https://site.test/'}];
    await manager.addHeaderRule(url, 7, commands);

    expect(added).toHaveLength(1);
    expect(added[0].condition).toEqual({
      urlFilter: '||' + rest,
      tabIds: [7],
      initiatorDomains: ['0f3e2c1a-uuid-of-the-extension'],
    });
    expect(added[0].condition.urlFilter.includes(String.fromCharCode(92))).toBe(false);
    expect(added[0].action.requestHeaders).toEqual(commands);
  });

  it.each(['CoOkIe', 'AUTHORIZATION', 'Proxy-Authorization'])('binds %s to the literal request URL', async (header) => {
    const manager = new RuleManager();
    const commands = [{operation: 'set', header, value: 'synthetic'}];
    await manager.addHeaderRule('https://cdn.test:8443/vidéo(1)?acl=/*&sig=a^b|c', 7, commands);

    const {condition, action} = added[0];
    expect(condition).toMatchObject({
      isUrlFilterCaseSensitive: true,
      requestDomains: ['cdn.test'],
      tabIds: [7],
      initiatorDomains: ['0f3e2c1a-uuid-of-the-extension'],
    });
    expect(condition).not.toHaveProperty('urlFilter');
    const pattern = new RegExp(condition.regexFilter);
    expect(pattern.test('https://cdn.test:8443/vid%C3%A9o(1)?acl=/*&sig=a^b|c')).toBe(true);
    for (const url of [
      'http://cdn.test:8443/vid%C3%A9o(1)?acl=/*&sig=a^b|c',
      'https://cdn.test/vid%C3%A9o(1)?acl=/*&sig=a^b|c',
      'https://sub.cdn.test:8443/vid%C3%A9o(1)?acl=/*&sig=a^b|c',
      'https://cdn.test:8443/vid%C3%A9o(1)?acl=/other&sig=a^b|c',
      'https://cdn.test:8443/vid%C3%A9o(1)?acl=/*&sig=a^b|cd',
    ]) expect(pattern.test(url)).toBe(false);
    expect(action.requestHeaders).toEqual(commands);
  });

  it('binds a credential to a CDN host with an underscore, and to an IPv6 host without requestDomains', async () => {
    const manager = new RuleManager();
    const commands = [{operation: 'set', header: 'Cookie', value: 'synthetic=1'}];
    await manager.addHeaderRule('https://edge_7.cdn.test/seg.ts', 7, commands);
    await manager.addHeaderRule('http://[::1]:8080/seg.ts', 7, commands);
    expect(added[0].condition.requestDomains).toEqual(['edge_7.cdn.test']);
    expect(new RegExp(added[0].condition.regexFilter).test('https://edge_7.cdn.test/seg.ts')).toBe(true);
    expect(added[1].condition).not.toHaveProperty('requestDomains');
    expect(new RegExp(added[1].condition.regexFilter).test('http://[::1]:8080/seg.ts')).toBe(true);
  });

  it.each(['https://*.cdn.test/key', 'not a URL', 'data:text/plain,key'])('refuses a credential rule for %s', async (url) => {
    const manager = new RuleManager();
    await expect(manager.addHeaderRule(url, 7, [{operation: 'set', header: 'cookie', value: 'synthetic=1'}])).rejects.toThrow();
    expect(added).toHaveLength(0);
    expect(manager.rules).toHaveLength(0);
  });

  // The rule is for one tab, and a player's tab is the page's tab: without the initiator
  // condition, the page's own requests to that URL got the player's headers for 5 s. A
  // page that framed the player could then send its requests to another site with a
  // made-up Origin (past Origin-based CSRF checks) or Cookie.
  it('applies only to the extension\'s own requests, not the page\'s in the same tab', async () => {
    const manager = new RuleManager();
    await manager.addHeaderRule('https://bank.test/transfer', 7, [{operation: 'set', header: 'origin', value: 'https://bank.test'}]);
    expect(added[0].condition.initiatorDomains).toEqual(['0f3e2c1a-uuid-of-the-extension']);
  });
});

// getInsertionIndex() is a hand-rolled binary search over this.rules (sorted
// by id) - classic off-by-one territory, and RuleManager's real constructor
// calls chrome.declarativeNetRequest (unavailable outside the extension),
// so it's exercised directly off the prototype against a plain fake `this`
// instead of a real instance.
const insertionIndex = (ids, id) =>
  RuleManager.prototype.getInsertionIndex.call({rules: ids.map((i) => ({id: i}))}, id);

describe('RuleManager.getInsertionIndex', () => {
  it('returns 0 for an empty rule list', () => {
    expect(insertionIndex([], 5)).toBe(0);
  });

  it('inserts before the first element when smaller than everything', () => {
    expect(insertionIndex([10, 20, 30], 5)).toBe(0);
  });

  it('inserts after the last element when larger than everything', () => {
    expect(insertionIndex([10, 20, 30], 35)).toBe(3);
  });

  it('inserts between two adjacent elements', () => {
    expect(insertionIndex([10, 20, 30], 15)).toBe(1);
    expect(insertionIndex([10, 20, 30], 25)).toBe(2);
  });

  it('returns -1 when the id already exists (caller treats this as a conflict)', () => {
    expect(insertionIndex([10, 20, 30], 20)).toBe(-1);
    expect(insertionIndex([10, 20, 30], 10)).toBe(-1);
    expect(insertionIndex([10, 20, 30], 30)).toBe(-1);
  });

  it('finds the correct slot in a larger sorted list, exercising real binary search steps', () => {
    const ids = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
    expect(insertionIndex(ids, 0)).toBe(0);
    expect(insertionIndex(ids, 4)).toBe(2);
    expect(insertionIndex(ids, 8)).toBe(4);
    expect(insertionIndex(ids, 12)).toBe(6);
    expect(insertionIndex(ids, 20)).toBe(10);
    // Every existing id in a larger list should still report a conflict.
    ids.forEach((id) => expect(insertionIndex(ids, id)).toBe(-1));
  });

  it('handles a single-element list on both sides', () => {
    expect(insertionIndex([10], 5)).toBe(0);
    expect(insertionIndex([10], 15)).toBe(1);
    expect(insertionIndex([10], 10)).toBe(-1);
  });
});

// Both of RuleManager's background promises went unhandled: the clearing of old rules at
// start, and the removal of expired ones each second. A refused removal also took the rule
// out of the list, so its id went to the next rule while the browser still held the old
// one, and that rule was refused as a duplicate.
describe('RuleManager when the browser refuses', () => {
  let warn;
  let refuseRemovals;
  let removed;
  // The ids the browser holds: a duplicate is refused, as Firefox does, and removing an id
  // it does not hold changes nothing.
  let held;

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    refuseRemovals = 0;
    removed = [];
    held = new Set();
    globalThis.chrome = {
      runtime: {getURL: (path) => 'moz-extension://test-uuid' + path},
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async (update) => {
          const ids = update.removeRuleIds || [];
          const adds = update.addRules || [];
          if (ids.length > 0 && adds.length === 0 && refuseRemovals > 0) {
            refuseRemovals--;
            throw new Error('refused');
          }
          for (const id of ids) {
            if (held.delete(id)) removed.push(id);
          }
          for (const rule of adds) {
            if (held.has(rule.id)) throw new Error(`Duplicate rule id ${rule.id}`);
            held.add(rule.id);
          }
        },
      },
    };
  });

  afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
    delete globalThis.chrome;
  });

  it('says so when the rules left from before cannot be cleared', async () => {
    globalThis.chrome.declarativeNetRequest.getSessionRules = async () => {
      throw new Error('not now');
    };
    new RuleManager();
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledWith('Could not clear the header rules left from before', expect.any(Error));
  });

  it('keeps an expired rule it could not remove, and removes it on the next round', async () => {
    const manager = new RuleManager();
    const rule = await manager.addHeaderRule('https://cdn.test/a.m3u8', 7, [{operation: 'set', header: 'referer', value: 'https://site.test/'}]);
    refuseRemovals = 1;
    // It expires after 5 s; the round after that is refused.
    await vi.advanceTimersByTimeAsync(6000);
    expect(removed).toEqual([]);
    expect(warn).toHaveBeenCalledWith('Could not remove expired header rules', expect.any(Error));
    expect(manager.getNextID()).not.toBe(rule.id);

    await vi.advanceTimersByTimeAsync(1000);
    expect(removed).toEqual([rule.id]);
    expect(manager.rules).toEqual([]);
  });

  it('gives a rule up after three refused removals', async () => {
    const manager = new RuleManager();
    const rule = await manager.addHeaderRule('https://cdn.test/a.m3u8', 7, [{operation: 'set', header: 'referer', value: 'https://site.test/'}]);
    refuseRemovals = 100;
    await vi.advanceTimersByTimeAsync(20000);
    expect(manager.rules).toEqual([]);
    expect(manager.isLoopRunning).toBe(false);
    expect(manager.getNextID()).toBe(rule.id);
    // The browser may still hold it: the next rule, given its id, replaces it. Refused as a
    // duplicate, it and every rule after it failed.
    expect(held.has(rule.id)).toBe(true);
    const next = await manager.addHeaderRule('https://cdn.test/b.m3u8', 7, [{operation: 'set', header: 'referer', value: 'https://site.test/'}]);
    expect(next.id).toBe(rule.id);
  });
});

describe('RuleManager, a rule added while the last event page\'s are cleared', () => {
  afterEach(() => {
    delete globalThis.chrome;
  });

  it('is added after the clearing, which cannot take it away then', async () => {
    // The clearing listed the old rules, then removed them: a new rule added between the two,
    // given the id of one of them, went with them.
    const calls = [];
    let listed;
    globalThis.chrome = {
      runtime: {getURL: (path) => 'moz-extension://0f3e2c1a-uuid-of-the-extension' + path},
      declarativeNetRequest: {
        getSessionRules: () => new Promise((resolve) => {
          listed = () => resolve([{id: 4242}]);
        }),
        updateSessionRules: async (update) => {
          calls.push(update.addRules?.length ? 'add' : 'clear');
        },
      },
    };
    const manager = new RuleManager();
    const adding = manager.addHeaderRule('https://cdn.test/a.m3u8', 7, [{operation: 'set', header: 'referer', value: 'https://site.test/'}]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    listed();
    await adding;
    // (its own expiry may remove it later: the order of the first two is what counts)
    expect(calls.slice(0, 2)).toEqual(['clear', 'add']);
  });
});

// Firefox's own player (DirectVideoPlayer) asks for ranges whenever it needs them, long after
// it set its rule: a request's 5 s were over by then, and a seek went out without the page's
// Referer. It asks for a longer rule and renews it; a rule's lifetime stays capped.
describe('RuleManager, a rule\'s lifetime', () => {
  let held;

  beforeEach(() => {
    vi.useFakeTimers();
    held = new Set();
    globalThis.chrome = {
      runtime: {getURL: (path) => 'moz-extension://test-uuid' + path},
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async (update) => {
          for (const id of update.removeRuleIds || []) held.delete(id);
          for (const rule of update.addRules || []) held.add(rule.id);
        },
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.chrome;
  });

  const referer = [{operation: 'set', header: 'referer', value: 'https://site.test/'}];

  it('is 5 s for a request\'s rule', async () => {
    const manager = new RuleManager();
    const rule = await manager.addHeaderRule('https://cdn.test/a.mp4', 7, referer);
    await vi.advanceTimersByTimeAsync(4000);
    expect(held.has(rule.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(held.has(rule.id)).toBe(false);
  });

  it('is as long as asked for, up to 60 s', async () => {
    const manager = new RuleManager();
    const element = await manager.addHeaderRule('https://cdn.test/a.mkv', 7, referer, 30000);
    const greedy = await manager.addHeaderRule('https://cdn.test/b.mkv', 7, referer, 3600000);
    await vi.advanceTimersByTimeAsync(29000);
    expect(held.has(element.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(held.has(element.id)).toBe(false);
    expect(held.has(greedy.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(30000);
    expect(held.has(greedy.id)).toBe(false);
  });

  it('is never shorter than a request\'s, nor made of something that is no number', async () => {
    const manager = new RuleManager();
    const short = await manager.addHeaderRule('https://cdn.test/a.mp4', 7, referer, 10);
    const odd = await manager.addHeaderRule('https://cdn.test/b.mp4', 7, referer, /** @type {any} */ ('forever'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(held.has(short.id)).toBe(true);
    expect(held.has(odd.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(held.size).toBe(0);
  });
});

// Each rule added was a call to the browser, which compiles the session rules anew: an MP4's
// every range, a direct video's every renewal asked for the same rule again. And the round
// that removes expired rules called the browser each second with nothing to remove.
describe('RuleManager, the same rule asked for again', () => {
  let calls;
  let held;
  /** @type {?() => void} */
  let releaseAdd;

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    held = new Set();
    releaseAdd = null;
    globalThis.chrome = {
      runtime: {getURL: (path) => 'moz-extension://test-uuid' + path},
      declarativeNetRequest: {
        getSessionRules: async () => [],
        updateSessionRules: async (update) => {
          calls.push(update);
          if (releaseAdd === undefined && update.addRules?.length) {
            // Held until the test lets it go: the browser still taking the rule.
            await new Promise((resolve) => {
              releaseAdd = resolve;
            });
          }
          for (const id of update.removeRuleIds || []) held.delete(id);
          for (const rule of update.addRules || []) held.add(rule.id);
        },
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete globalThis.chrome;
  });

  const referer = [{operation: 'set', header: 'referer', value: 'https://site.test/'}];
  const adds = () => calls.filter((update) => update.addRules?.length).length;

  it('keeps the rule it holds longer instead of adding it again', async () => {
    const manager = new RuleManager();
    const first = await manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer);
    await vi.advanceTimersByTimeAsync(4000);
    const again = await manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer);
    expect(again).toBe(first);
    expect(adds()).toBe(1);
    // 5 s from the second request, not from the first.
    await vi.advanceTimersByTimeAsync(4000);
    expect(held.has(first.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(2500);
    expect(held.has(first.id)).toBe(false);
  });

  it('never shortens a longer rule it reuses', async () => {
    const manager = new RuleManager();
    const element = await manager.addHeaderRule('https://cdn.test/v.mkv', 7, referer, 60000);
    await manager.addHeaderRule('https://cdn.test/v.mkv', 7, referer);
    await vi.advanceTimersByTimeAsync(30000);
    expect(held.has(element.id)).toBe(true);
  });

  it('adds a rule of its own for another URL, tab or header', async () => {
    const manager = new RuleManager();
    await manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer);
    await manager.addHeaderRule('https://cdn.test/w.mp4', 7, referer);
    await manager.addHeaderRule('https://cdn.test/v.mp4', 8, referer);
    await manager.addHeaderRule('https://cdn.test/v.mp4', 7, [{operation: 'set', header: 'origin', value: 'https://site.test'}]);
    expect(adds()).toBe(4);
  });

  it('answers a request for the same rule only once the browser has taken it', async () => {
    const manager = new RuleManager();
    releaseAdd = undefined;
    const first = manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer);
    await vi.advanceTimersByTimeAsync(0);
    let answered = false;
    const again = manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer).then((rule) => {
      answered = true;
      return rule;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(answered).toBe(false);
    /** @type {() => void} */ (releaseAdd)();
    expect(await again).toBe(await first);
    expect(adds()).toBe(1);
  });

  it('adds its own when the browser refused the one it would reuse', async () => {
    const manager = new RuleManager();
    const take = globalThis.chrome.declarativeNetRequest.updateSessionRules;
    let refusals = 1;
    globalThis.chrome.declarativeNetRequest.updateSessionRules = async (update) => {
      if (update.addRules?.length && refusals-- > 0) throw new Error('refused');
      return take(update);
    };
    const first = manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer);
    const again = manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer);
    await expect(first).rejects.toThrow('refused');
    const rule = await again;
    expect(held.has(rule.id)).toBe(true);
  });

  it('calls the browser to remove rules only when one ran out', async () => {
    const manager = new RuleManager();
    const rule = await manager.addHeaderRule('https://cdn.test/v.mp4', 7, referer);
    // After the clearing of a last event page's rules, which the manager does once.
    const since = calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(calls.slice(since)).toEqual([]);
    await vi.advanceTimersByTimeAsync(2500);
    expect(calls.slice(since)).toEqual([{removeRuleIds: [rule.id]}]);
  });
});
