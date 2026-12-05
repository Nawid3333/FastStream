import {beforeEach, describe, expect, it, vi} from 'vitest';

// The settings, sources and subtitle search windows come last in the player, after every control: a keyboard user
// who opened one had to Tab through the whole bar to reach it, and closing it left the focus nowhere.

class FakeElement {
  constructor(name, children = []) {
    this.name = name;
    this.children = children;
    this.style = {display: 'none'};
    this.isConnected = true;
  }

  focus() {
    globalThis.document.activeElement = this;
  }

  contains(other) {
    return other === this || this.children.some((child) => child.contains(other));
  }

  querySelector(selector) {
    return selector === '.close_button' ? this.children.find((child) => child.name === 'close') ?? null : null;
  }
}

vi.stubGlobal('HTMLElement', FakeElement);
vi.stubGlobal('document', {body: new FakeElement('body'), activeElement: null});
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));

const {InterfaceUtils} = await import('../../chrome/player/utils/InterfaceUtils.mjs');

let button;
let close;
let field;
let box;

beforeEach(() => {
  button = new FakeElement('settings button');
  close = new FakeElement('close');
  field = new FakeElement('field');
  box = new FakeElement('window', [close, field]);
  document.activeElement = document.body;
});

describe('a player window', () => {
  it('takes the focus to its close button when it opens, and gives it back when it closes', () => {
    button.focus();
    InterfaceUtils.showWindow(box);
    expect(box.style.display).toBe('');
    expect(document.activeElement).toBe(close);

    InterfaceUtils.hideWindow(box);
    expect(box.style.display).toBe('none');
    expect(document.activeElement).toBe(button);
  });

  it('focuses the control it is given instead', () => {
    InterfaceUtils.showWindow(box, field);
    expect(document.activeElement).toBe(field);
  });

  it('leaves the focus alone when it closes while the focus is elsewhere', () => {
    button.focus();
    InterfaceUtils.showWindow(box);
    const other = new FakeElement('progress bar');
    other.focus();
    InterfaceUtils.hideWindow(box);
    expect(document.activeElement).toBe(other);
  });

  it('gives the focus to nothing that has left the page', () => {
    button.focus();
    InterfaceUtils.showWindow(box);
    button.isConnected = false;
    InterfaceUtils.hideWindow(box);
    expect(document.activeElement).toBe(close);
  });
});
