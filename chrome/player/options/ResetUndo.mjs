// @ts-check
import {Localize} from '../modules/Localize.mjs';

/**
 * The options page's resets act at once, over every setting of a section or every shortcut: one undo for the last
 * of them, a button beside the reset button, until the next change.
 */
export class ResetUndo {
  constructor() {
    /** @type {?{button: HTMLButtonElement, back: HTMLElement, restore: () => void}} */
    this.pending = null;
  }

  /**
   * Offers to undo a reset, and moves the focus to the offer: the reset button hides once nothing is left to reset.
   * @param {HTMLElement} resetButton - The button that reset; the undo goes beside it, and the focus back to it.
   * @param {() => void} restore - Puts back what the reset changed.
   */
  offer(resetButton, restore) {
    this.drop();
    let button = /** @type {?HTMLButtonElement} */ (resetButton.nextElementSibling);
    if (!button?.classList.contains('reset-undo')) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'reset-undo';
      button.textContent = Localize.getMessage('options_reset_undo');
      button.addEventListener('click', () => this.undo());
      /** @type {Node} */ (resetButton.parentNode).insertBefore(button, resetButton.nextElementSibling);
    }
    button.hidden = false;
    this.pending = {button, back: resetButton, restore};
    button.focus();
  }

  undo() {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    pending.button.hidden = true;
    pending.restore();
    if (!pending.back.hidden) pending.back.focus();
  }

  /** Withdraws the offer: something else changed since the reset. */
  drop() {
    if (!this.pending) return;
    this.pending.button.hidden = true;
    this.pending = null;
  }
}
