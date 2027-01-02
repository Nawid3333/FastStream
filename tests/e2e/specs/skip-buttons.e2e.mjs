// The four skip buttons, 10 s and 60 s each way: in the "more" menu until the user drags them into the bar, for a layout
// saved before the 60 s ones existed too.
import {browser, expect} from '@wdio/globals';
import {dragTool, expectOrderKept, openPlayer, openPlayerWithDefaultOrder, openReorderMode, shownOrder, withMove} from '../toolbarDrag.mjs';

const SKIPS = {backward60: -60, backward: -10, forward: 10, forward60: 60};

const landsOn = (target, what) => browser.waitUntil(
    async () => Math.abs((await browser.execute(() => window.fastStream.currentTime)) - target) <= 0.25,
    {timeout: 10000, timeoutMsg: `${what} never landed on ${target} s`});

describe('The skip buttons', function() {
  after(async function() {
    await browser.execute(() => localStorage.removeItem('toolSettings'));
  });

  it('are in the "more" menu, the longer skip outside the shorter one, and skip by what they say', async function() {
    await openPlayerWithDefaultOrder();
    const {left, right, extra} = await shownOrder();
    expect(extra.filter((tool) => tool in SKIPS)).toEqual(Object.keys(SKIPS));
    expect([...left, ...right].filter((tool) => tool in SKIPS)).toEqual([]);

    const error = await browser.execute((url) => new Promise((done) => {
      window.fastStream.options.autoPlay = false;
      window.fastStream.options.storeProgress = false;
      Promise.all([import('/player/VideoSource.mjs'), import('/player/utils/URLUtils.mjs')]).then(([{VideoSource}, {URLUtils}]) => {
        window.fastStream.addSource(new VideoSource(url, {}, URLUtils.getModeFromURL(url)), true);
        done(null);
      }).catch((e) => done(String(e)));
    }), `${globalThis.__E2E_FIXTURES_ORIGIN__}/fixtures/long-av.mp4`);
    expect(error).toBe(null);
    await browser.waitUntil(async () => browser.execute(() => window.fastStream.duration > 150 && window.fastStream.currentVideo?.readyState >= 2),
        {timeout: 30000, timeoutMsg: 'the video never loaded'});

    await (await browser.$('.mainplayer .fluid_control_more')).click();
    for (const [tool, seconds] of Object.entries(SKIPS)) {
      const button = await browser.$(`.mainplayer [data-tool="${tool}"]`);
      // What a reader sees and hears: an icon that is there, and its name.
      const shown = await browser.execute((button) => ({
        label: button.getAttribute('aria-label'),
        icon: button.querySelector('use').getBBox().width,
      }), button);
      expect(shown.label).toContain(`${Math.abs(seconds)}s`);
      expect(shown.label).toContain(seconds > 0 ? 'forward' : 'backward');
      expect(shown.icon).toBeGreaterThan(10);

      await browser.execute(() => {
        window.fastStream.currentTime = 80;
      });
      await landsOn(80, `the start of ${tool}`);
      await button.click();
      await landsOn(80 + seconds, tool);
    }
  });

  it('go into the bar by dragging, and stay there', async function() {
    await openPlayerWithDefaultOrder();
    const expected = withMove(await shownOrder(), 'forward60', 'settings', 'before');
    await openReorderMode('playpause');
    await dragTool('forward60', 'settings', 0.25);
    await expectOrderKept(expected);
  });

  it('are added to a layout saved before the 60 s ones, which stays as it was', async function() {
    await openPlayerWithDefaultOrder();
    const old = {left: ['playpause', 'forward', 'volume'], right: ['settings', 'more', 'fullscreen'], extra: ['loop', 'backward']};
    await browser.execute((old) => {
      const saved = Object.entries(old).flatMap(([location, tools]) => tools.map((tool, i) => [tool, {location, priority: (i + 1) * 100}]));
      localStorage.setItem('toolSettings', JSON.stringify(Object.fromEntries(saved)));
    }, old);
    await openPlayer();
    const shown = await shownOrder();
    for (const [location, tools] of Object.entries(old)) expect(shown[location].filter((tool) => tools.includes(tool))).toEqual(tools);
    expect(shown.extra).toEqual(expect.arrayContaining(['backward60', 'forward60']));
  });
});
