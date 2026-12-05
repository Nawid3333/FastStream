// @ts-check
import {isTextEntryTarget} from '../../options/KeybindUtils.mjs';
import {WebUtils} from '../../utils/WebUtils.mjs';

/**
 * @param {string} defaultChoice - The key of the item chosen at first.
 * @param {string} title - What the dropdown sets, shown before the choice.
 * @param {Object<string, string>} items - Each item's name by its key.
 * @param {(value: string, previous: string) => void} call - Called with the key chosen and
 *     the one before.
 * @param {((choice: string, text: string) => void) | null} editableCallback - Called with the dropdown's value and the edited text.
 */
export function createDropdown(defaultChoice, title, items, call, editableCallback = null) {
/** @type {(tag: string, style?: string | null, className?: string) => HTMLElement} */
  const create = WebUtils.create;
  const container = create('div', null, 'dropdown');

  const text = create('div');
  text.appendChild(document.createTextNode(`${title}: `));
  const span = create('span', null, 'dropdown_text');
  span.contentEditable = /** @type {any} */ (editableCallback != null);
  span.textContent = items[defaultChoice];
  text.appendChild(span);
  text.appendChild(document.createTextNode(' ˅'));

  container.dataset.val = defaultChoice;
  container.tabIndex = 0;
  container.role = 'listbox';
  container.ariaLabel = title + ': ' + items[defaultChoice];
  container.appendChild(text);
  const itemListElement = create('div', `position: absolute; top: 100%; left: 0px; right: 0px;`, 'items');
  for (const name in items) {
    if (Object.hasOwn(items, name)) {
      const div = create('div');
      div.dataset.val = name;
      div.textContent = items[name];
      div.role = 'option';
      itemListElement.appendChild(div);
    }
  }
  markChosen(itemListElement, defaultChoice);
  container.appendChild(itemListElement);
  setupDropdown(itemListElement, text, container, call, title);

  if (editableCallback) {
    span.style.cursor = 'text';
    span.addEventListener('input', (e) => {
      const value = span.textContent;
      // Nothing rebuilds the dropdown after an edit, so its list and label follow it here.
      renameDropdownChoice(container, value);
      editableCallback(/** @type {string} */ (container.dataset.val), value);
      e.stopPropagation();
    });

    span.addEventListener('keydown', (e)=>{
      // Escape goes on to the player, which closes the menu the field is in (escapeAll), as
      // from the player's other fields; every other key typed here stays the field's.
      if (e.key === 'Tab' || e.key === 'Escape') {
        return;
      } else if (e.key === 'Enter') {
        span.blur();
      }
      e.stopPropagation();
    });

    span.addEventListener('click', (e) => {
      e.stopPropagation();
    });
  }
  return container;
}

/**
 * Marks the chosen item, for the eye and for a screen reader.
 * @param {HTMLElement} itemListElement - The list of items, each a div with its key as data-val.
 * @param {string|undefined} value - The chosen item's key.
 */
function markChosen(itemListElement, value) {
  for (const item of /** @type {HTMLCollectionOf<HTMLElement>} */ (itemListElement.children)) {
    const chosen = item.dataset.val === value;
    item.style.backgroundColor = chosen ? 'var(--popwindow-dropdown-item-selected-background-color)' : '';
    item.ariaSelected = String(chosen);
  }
}

/**
 * Shows a new name for the chosen item of a dropdown, in its field, its list and its label,
 * without rebuilding it: a rebuild under the pointer loses the click that is on its way.
 * @param {HTMLElement} container - The dropdown, from createDropdown.
 * @param {string} value - The name.
 */
export function renameDropdownChoice(container, value) {
  const text = container.children[0];
  const span = /** @type {HTMLElement} */ (text.querySelector('.dropdown_text'));
  // Set only when it differs, or the caret of an edit in progress would jump.
  if (span.textContent !== value) span.textContent = value;
  const item = Array.from(/** @type {HTMLElement} */ (container.querySelector('.items')).children).find((el) => /** @type {HTMLElement} */ (el).dataset.val === container.dataset.val);
  if (item) item.textContent = value;
  // The label is the title's text node ("Profile: ") and the name.
  container.ariaLabel = /** @type {Text} */ (text.firstChild).textContent + value;
}


/**
 * @param {HTMLElement} itemListElement - The list of items, each a div with its key as data-val.
 * @param {HTMLElement} text - The label, the choice's name in its first child.
 * @param {HTMLElement} container - The dropdown, its key as data-val.
 * @param {(value: string, previous: string) => void} call - createDropdown's.
 * @param {string} title
 */
function setupDropdown(itemListElement, text, container, call, title) {
  container.addEventListener('mouseleave', (e) => {
    container.blur();
  });

  container.addEventListener('mouseenter', (e) => {
    // Not from a field being typed in (the sources browser's address beside it): the pointer
    // passing over ended the typing, and the next letters went to the player's shortcuts.
    if (!isTextEntryTarget(document.activeElement)) container.focus();
  });


  const main = text.children[0];

  // The items createDropdown made, and the dropdown, each have their key as data-val.
  /** @param {number} indexAmount - How many items on: 1 the next, -1 the one before. */
  function shiftSelection(indexAmount) {
    for (let j = 0; j < itemListElement.children.length; j++) {
      const element = /** @type {HTMLElement} */ (itemListElement.children[j]);
      if (element.dataset.val === container.dataset.val) {
        const newIndex = (j + indexAmount + itemListElement.children.length) % itemListElement.children.length;
        const nextElement = /** @type {HTMLElement} */ (itemListElement.children[newIndex]);
        main.textContent = nextElement.textContent;
        container.dataset.val = nextElement.dataset.val;
        markChosen(itemListElement, container.dataset.val);
        // As a click on an item does, or a screen reader keeps the old value.
        container.ariaLabel = title + ': ' + nextElement.textContent;
        if (call) call(/** @type {string} */ (container.dataset.val), /** @type {string} */ (element.dataset.val));
        break;
      }
    }
  }

  container.addEventListener('click', (e) => {
    shiftSelection(1);
    e.stopPropagation();
  });

  container.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' ) {
      shiftSelection(1);
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === 'ArrowUp') {
      shiftSelection(-1);
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === 'Enter') {
      shiftSelection(1);
      e.preventDefault();
      e.stopPropagation();
    }
  });

  for (let i = 0; i < itemListElement.children.length; i++) {
    ((i) => {
      const el = /** @type {HTMLElement} */ (itemListElement.children[i]);

      el.addEventListener('click', (e) => {
        main.textContent = el.textContent;
        const prevValue = container.dataset.val;
        container.dataset.val = el.dataset.val;
        markChosen(itemListElement, container.dataset.val);
        e.stopPropagation();
        container.ariaLabel = title + ': ' + el.textContent;
        if (call) call(/** @type {string} */ (container.dataset.val), /** @type {string} */ (prevValue));
      });
    })(i);
  }
}
