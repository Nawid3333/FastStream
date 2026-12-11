import {beforeEach, describe, expect, it, vi} from 'vitest';

// A notice with a click of its own ("click here to open it in mpv", the audio output, a retry) was a plain div:
// the keyboard could not reach it, and a screen reader heard no notice at all. New notices are written into one
// role="status" region; a clickable one is a button that Enter and Space press.

const {elements, announce} = vi.hoisted(() => ({
  elements: [0, 1, 2].map(() => ({
    style: {},
    textContent: '',
    className: '',
    onclick: null,
    onkeydown: null,
    role: null,
    tabIndex: -1,
    scrollWidth: 0,
    clientWidth: 0,
    focusVisible: true,
    matches(selector) {
      return selector === ':focus-visible' && this.focusVisible;
    },
    removeAttribute(name) {
      if (name === 'tabindex') this.tabIndex = -1;
    },
  })),
  announce: {textContent: ''},
}));
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {statusMessages: elements, statusAnnounce: announce}}));

const {StatusManager, StatusTypes} = await import('../../chrome/player/ui/StatusManager.mjs');

/**
 * @param {string} key
 * @param {Object} [init]
 * @return {{key: string, defaultPrevented: boolean, stopped: boolean, preventDefault: Function, stopPropagation: Function}}
 */
function keydown(key, init = {}) {
  const event = {
    key,
    repeat: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    shiftKey: false,
    ...init,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
  };
  return event;
}

let manager;

beforeEach(() => {
  announce.textContent = '';
  manager = new StatusManager();
});

describe('a notice with a click of its own', () => {
  it('is a button the keyboard reaches, and Enter or Space presses it', () => {
    const onClick = vi.fn();
    manager.setStatusMessage(StatusTypes.MPV, 'Click here to open it in mpv', 'info', 0, onClick);
    const element = elements[1];
    expect(element.role).toBe('button');
    expect(element.tabIndex).toBe(0);

    const enter = keydown('Enter');
    element.onkeydown(enter);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(enter.defaultPrevented && enter.stopped).toBe(true);
    element.onkeydown(keydown(' '));
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it('leaves Space to the player after a click on it, which focuses it too', () => {
    const onClick = vi.fn();
    manager.setStatusMessage(StatusTypes.MPV, 'Click here to open it in mpv', 'info', 0, onClick);
    const element = elements[1];
    element.focusVisible = false;
    const space = keydown(' ');
    element.onkeydown(space);
    expect(space.stopped).toBe(false);
    element.onkeydown(keydown('Enter'));
    expect(onClick).toHaveBeenCalledTimes(1);
    element.focusVisible = true;
  });

  it('leaves other keys, held keys and modified presses to the player', () => {
    const onClick = vi.fn();
    manager.setStatusMessage(StatusTypes.MPV, 'Click here to open it in mpv', 'info', 0, onClick);
    const element = elements[1];
    for (const event of [keydown('k'), keydown('Enter', {repeat: true}), keydown(' ', {shiftKey: true})]) {
      element.onkeydown(event);
      expect(event.stopped).toBe(false);
    }
    expect(onClick).not.toHaveBeenCalled();
  });

  it('is a plain notice again once a notice without a click takes its place', () => {
    manager.setStatusMessage(StatusTypes.MPV, 'Click here to open it in mpv', 'info', 0, () => {});
    manager.setStatusMessage(StatusTypes.MPV, 'Opened in mpv', 'info');
    const element = elements[1];
    expect(element.role).toBe(null);
    expect(element.tabIndex).toBe(-1);
    expect(element.onkeydown).toBe(null);
  });
});

describe('the screen reader region', () => {
  it('gets a new notice, an error too', () => {
    manager.setStatusMessage(StatusTypes.SAVE_VIDEO, 'Failed to save video!', 'error', 3000);
    expect(announce.textContent).toBe('Failed to save video!');
  });

  it('does not get the download line, nor the same notice again as its numbers change', () => {
    manager.setStatusMessage(StatusTypes.DOWNLOAD, '12 MB/s, 40%', 'info');
    expect(announce.textContent).toBe('');
    manager.setStatusMessage(StatusTypes.SAVE_VIDEO, 'Saving 10%', 'info');
    expect(announce.textContent).toBe('Saving 10%');
    announce.textContent = '';
    manager.setStatusMessage(StatusTypes.SAVE_VIDEO, 'Saving 20%', 'info');
    expect(announce.textContent).toBe('');
  });
});
