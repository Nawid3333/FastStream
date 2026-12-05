// @ts-check
import {DOMElements} from '../ui/DOMElements.mjs';

/** @type {WeakMap<HTMLElement, HTMLElement>} What had the focus when a window opened. */
const openers = new WeakMap();

export class InterfaceUtils {
  /**
   * Shows a window and moves the focus into it: the windows come last in the player, after every control.
   * @param {HTMLElement} box - The window (.popwindow).
   * @param {HTMLElement} [first] - What gets the focus; else the window's close button.
   */
  static showWindow(box, first) {
    const opener = document.activeElement;
    if (opener instanceof HTMLElement && opener !== document.body && !box.contains(opener)) openers.set(box, opener);
    box.style.display = '';
    (first || /** @type {HTMLElement|null} */ (box.querySelector('.close_button')))?.focus();
  }

  /**
   * Hides a window. If the focus was in it, it goes back to what had it when the window opened.
   * @param {HTMLElement} box
   */
  static hideWindow(box) {
    const opener = openers.get(box);
    openers.delete(box);
    const focusInside = box.style.display !== 'none' && box.contains(document.activeElement);
    box.style.display = 'none';
    if (focusInside && opener?.isConnected) opener.focus();
  }

  /**
   * @return {boolean} Whether any window was open.
   */
  static closeWindows() {
    const windows = /** @type {HTMLElement[]} */ ([
      DOMElements.optionsContainer,
      DOMElements.subuiContainer,
      DOMElements.linkuiContainer,
    ]);

    let wasOpen = false;
    for (const box of windows) {
      if (box.style.display !== 'none') {
        wasOpen = true;
      }
      /** @type {HTMLElement} */ (box.getElementsByClassName('close_button')[0]).click();
    }

    return wasOpen;
  }

  /**
   * @return {boolean}
   */
  static isAnyWindowOpen() {
    const windows = /** @type {HTMLElement[]} */ ([
      DOMElements.optionsContainer,
      DOMElements.subuiContainer,
      DOMElements.linkuiContainer,
    ]);

    return windows.some((box) => box.style.display !== 'none');
  }
}
