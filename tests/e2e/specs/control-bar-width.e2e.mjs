// The control bar in a narrow player: with every button a page can bring at its default place, the time keeps the
// room a film of over an hour needs. The bar's two groups do not shrink, so buttons too large for the width push the
// one over the other.
import {browser, expect} from '@wdio/globals';

// What "1:10:10 / 2:02:00" takes, on Windows: a smaller text up to 700 px wide.
const TIME_WIDTH = {small: 98, normal: 120};
const WIDTHS = [541, 560, 588, 640, 700, 701, 720, 740, 765, 800, 960, 1280, 1920];

describe('the control bar at the width of the player', () => {
  /**
   * @param {number} width - Of the page, which the window's frame is not part of.
   * @return {Promise<void>}
   */
  async function pageWidth(width) {
    await browser.setWindowSize(width, 600);
    const inner = await browser.execute(() => window.innerWidth);
    if (inner !== width) await browser.setWindowSize(2 * width - inner, 600);
    await browser.waitUntil(async () => browser.execute((width) => window.innerWidth === width, width),
        {timeout: 5000, timeoutMsg: `the page did not get ${width} px wide`});
  }

  it('leaves the time its room, however narrow, and grows the buttons where there is some', async () => {
    await browser.url(`/player/index.html?t=${Date.now()}`);
    await browser.waitUntil(async () => browser.execute(() => !!window.fastStream?.optionsApplied),
        {timeout: 30000, timeoutMsg: 'the player options never loaded'});
    const before = await browser.getWindowSize();
    const measured = [];
    try {
      for (const width of WIDTHS) {
        await pageWidth(width);
        measured.push(await browser.execute(() => {
          for (const tool of document.querySelectorAll('.tools_container_left > *, .fluid_controls_right > *')) {
            tool.classList.remove('hidden');
            if (getComputedStyle(tool).display === 'none') tool.style.display = 'inline-block';
          }
          const right = document.querySelector('.fluid_controls_right');
          const time = document.querySelector('.fluid_control_duration');
          return {
            width: window.innerWidth,
            tools: right.children.length,
            timeIsLast: time.parentElement.lastElementChild === time,
            button: parseFloat(getComputedStyle(right.querySelector('.fluid_button')).width),
            room: right.getBoundingClientRect().left - time.getBoundingClientRect().left,
          };
        }));
      }
    } finally {
      await browser.setWindowSize(before.width, before.height);
    }
    console.log(measured.map((m) => `${m.width}: ${m.button} px, ${m.room.toFixed(1)} px for the time`).join('\n'));
    expect(measured.every((m) => m.tools >= 11 && m.timeIsLast)).toBe(true);
    const tooNarrow = measured.filter((m) => m.room < (m.width <= 700 ? TIME_WIDTH.small : TIME_WIDTH.normal));
    expect(tooNarrow).toEqual([]);
    const button = Object.fromEntries(measured.map((m) => [m.width, Math.round(m.button)]));
    expect(button).toMatchObject({541: 18, 588: 21, 700: 21, 701: 24, 765: 28, 1280: 28, 1920: 40});
  });
});
