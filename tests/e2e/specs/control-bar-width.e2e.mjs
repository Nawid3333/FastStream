// The control bar at the size of the player: its buttons follow it, never below 32 px, and with every button a page can
// bring at its default place none covers another or the time of a film of over an hour. What has no room is in the "more" menu.
import {browser, expect} from '@wdio/globals';

// [width, height, what a click on a button hits]: 16:9 ones and two phones held upright, then a flat and a very wide one.
const PLAYERS = [
  [320, 180, 32],
  [360, 640, 32],
  [412, 915, 32],
  [480, 270, 32.6],
  [541, 304, 33.3],
  [588, 331, 33.8],
  [640, 360, 34.4],
  [700, 394, 35.1],
  [701, 394, 35.1],
  [765, 430, 35.8],
  [800, 450, 36.2],
  [960, 540, 38],
  [1280, 720, 41.6],
  [1920, 1080, 48.8],
  [2560, 1440, 56],
  [3840, 2160, 70.4],
  [1280, 200, 32],
  [3440, 1440, 56],
];

describe('the control bar at the size of the player', () => {
  /**
   * @param {number} width - Of the page.
   * @param {number} height
   * @return {Promise<void>}
   */
  async function pageSize(width, height) {
    await browser.setViewport({width, height, devicePixelRatio: 1});
    await browser.waitUntil(async () => browser.execute((width, height) => window.innerWidth === width && window.innerHeight === height, width, height),
        {timeout: 5000, timeoutMsg: `the page did not get ${width} x ${height} px`});
  }

  /** @return {Promise<object>} The bar as it stands, with every button a page can bring. */
  const measure = () => browser.execute(() => {
    const manager = window.fastStream.interfaceController.toolManager;
    for (const tool of document.querySelectorAll('[data-tool]')) tool.classList.remove('hidden');
    document.querySelector('.fluid_control_duration').textContent = '1:10:10 / 2:02:00';
    manager.fitBar();
    const shown = [...document.querySelectorAll('.tools_container_left > *, .fluid_controls_right > *')]
        .map((tool) => ({tool: tool.dataset.tool, box: tool.getBoundingClientRect()})).filter(({box}) => box.width > 0);
    const covered = [];
    shown.forEach(({tool, box}, i) => shown.slice(i + 1).forEach((other) => {
      if (other.box.left < box.right - 0.5 && other.box.right > box.left + 0.5) covered.push(`${tool} ${other.tool}`);
    }));
    const time = document.querySelector('.fluid_control_duration');
    return {
      width: window.innerWidth,
      button: Math.round(document.querySelector('.fluid_control_fullscreen').getBoundingClientRect().width * 10) / 10,
      covered,
      outside: shown.filter(({box}) => box.left < 0 || box.right > window.innerWidth).map(({tool}) => tool),
      timeCut: time.scrollWidth > time.clientWidth,
      bar: shown.map(({tool}) => tool),
      away: [...manager.gaveWay],
      inMore: [...document.querySelectorAll('.fluid_controls_extra_tools > *')].map((tool) => tool.dataset.tool),
    };
  });

  it('gives the buttons their size, and what has no room for it to the "more" menu', async () => {
    await browser.url(`/player/index.html?t=${Date.now()}`);
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream?.optionsApplied),
        {timeout: 30000, timeoutMsg: 'the player options never loaded'});
    const measured = [];
    try {
      for (const [width, height, button] of PLAYERS) {
        await pageSize(width, height);
        measured.push({...await measure(), height, expected: button});
      }
      // Full screen: 4 px more.
      await browser.execute(() => document.querySelector('.fluid_control_fullscreen').classList.add('out'));
      for (const [width, height, button] of [[1280, 720, 46.4], [2560, 1440, 60.8]]) {
        await pageSize(width, height);
        measured.push({...await measure(), height, expected: button});
      }
    } finally {
      await browser.browsingContextSetViewport({context: await browser.getWindowHandle(), viewport: null, devicePixelRatio: null});
    }
    console.log(measured.map((m) => `${m.width} x ${m.height}: ${m.button} px, ${m.bar.length} in the bar, away: ${m.away.join(' ') || '-'}`).join('\n'));
    for (const m of measured) {
      const where = `${m.width} x ${m.height}`;
      expect({where, covered: m.covered, outside: m.outside, timeCut: m.timeCut}).toEqual({where, covered: [], outside: [], timeCut: false});
      expect(Math.abs(m.button - m.expected)).toBeLessThan(0.3);
      expect(m.bar).toEqual(expect.arrayContaining(['playpause', 'volume', 'duration', 'subtitles', 'more', 'fullscreen']));
      expect(m.away.every((tool) => m.inMore.includes(tool))).toBe(true);
    }
    // From here on all of them have room, a message's start with them.
    expect(measured.filter((m) => m.width >= 960 && m.away.length)).toEqual([]);
  });

  it('leaves every row of a long menu in reach in a low player', async () => {
    await browser.url(`/player/index.html?t=${Date.now()}`);
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream?.optionsApplied),
        {timeout: 30000, timeoutMsg: 'the player options never loaded'});
    const measured = [];
    try {
      for (const [width, height] of [[480, 270], [640, 360], [1280, 720]]) {
        await pageSize(width, height);
        measured.push(...await browser.execute(() => {
          const rows = [];
          for (const button of document.querySelectorAll('.fluid_button:has(>.menu_container)')) {
            const menu = button.querySelector('.menu_container');
            const list = menu.querySelector('.subtitles_list') ?? menu;
            const added = Array.from({length: 40}, (_, i) => {
              const row = document.createElement('div');
              row.className = 'fluid_video_source_list_item';
              row.textContent = `Row ${i}`;
              return row;
            });
            list.prepend(...added);
            button.classList.remove('hidden');
            menu.style.display = 'block';
            menu.scrollTop = 0;
            const box = menu.getBoundingClientRect();
            const first = added[0].getBoundingClientRect();
            menu.scrollTop = menu.scrollHeight;
            const last = menu.lastElementChild.getBoundingClientRect();
            rows.push({
              menu: menu.className,
              at: `${window.innerWidth} x ${window.innerHeight}`,
              top: Math.round(box.top),
              firstIn: first.top >= box.top - 1 && first.top >= 0,
              lastIn: last.bottom <= box.bottom + 1,
              overBar: box.bottom <= document.querySelector('.fluid_controls_bottom_container').getBoundingClientRect().top + 1,
            });
            menu.style.display = 'none';
            added.forEach((row) => row.remove());
          }
          return rows;
        }));
      }
    } finally {
      await browser.browsingContextSetViewport({context: await browser.getWindowHandle(), viewport: null, devicePixelRatio: null});
    }
    console.log(measured.map((m) => JSON.stringify(m)).join('\n'));
    expect(measured.length).toBeGreaterThanOrEqual(12);
    expect(measured.filter((m) => m.top < 0 || !m.firstIn || !m.lastIn || !m.overBar)).toEqual([]);
  });
});
