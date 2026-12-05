// @ts-check
import Fuse from '../modules/fuse.mjs';
import {Localize} from '../modules/Localize.mjs';

class Search {
  /** @type {Search|null} */
  static SearchInstance = null;
  constructor() {
    /** @type {Fuse<string>} */
    this.Fuse = new Fuse(/** @type {string[]} */ ([]), {
      useExtendedSearch: true,
      threshold: 0.4,
    });
    this.baseSearchEls = /** @type {HTMLElement[]} */ (Array.from(document.querySelectorAll('.search-target-remove')));
    this.baseSearchStyles = this.baseSearchEls.map((el) => el.style.display);
    this.keybindSearchEls = /** @type {HTMLElement[]} */ (Array.from(document.querySelectorAll('.search-target-remove-keybind')));
    this.keybindSearchStyles = this.keybindSearchEls.map((el) => el.style.display || 'grid');
    this.baseSearchText = Array.from(document.querySelectorAll('.search-target-text'), (el) => el.textContent);
    this.keybindSearchText = Array.from(document.querySelectorAll('.search-target-keybind'), (el) => el.textContent);
    this.sections = this.buildSections();
    this.Fuse.setCollection([...this.baseSearchText, ...this.keybindSearchText]);
  }
  /** @return {Search} */
  static get_search_instance() {
    if (this.SearchInstance === null) {
      this.SearchInstance = new Search();
    }
    return /** @type {Search} */ (this.SearchInstance);
  }
  buildSections() {
    return Array.from(document.querySelectorAll('[data-search-section]'), (section) => {
      const items = /** @type {HTMLElement[]} */ (Array.from(section.querySelectorAll('.search-target-remove, .search-target-remove-keybind')));
      return {
        element: section,
        countEl: section.querySelector('.section-count'),
        items,
        total: items.filter((item) => isElementVisible(item)).length,
      };
    });
  }
}

export function initsearch() {
  // The new instance takes each row's current display as its own: unhide rows first.
  if (Search.SearchInstance) {
    resetSearch();
  }
  Search.SearchInstance = new Search();
  resetSearch();
}

export function resetSearch() {
  const instance = Search.get_search_instance();
  const removalEls = [...instance.baseSearchEls, ...instance.keybindSearchEls];
  removalEls.forEach((el) => {
    el.style.display = 'none';
  });

  const baseSearchLength = instance.baseSearchEls.length;
  const keybindSearchLength = instance.keybindSearchEls.length;
  for (let i = 0; i < baseSearchLength; ++i) {
    instance.baseSearchEls[i].style.display = instance.baseSearchStyles[i];
  }
  for (let i1 = 0; i1 < keybindSearchLength; ++i1) {
    instance.keybindSearchEls[i1].style.display = instance.keybindSearchStyles[i1];
  }

  renderSectionCounts(instance, '');
}

/** @param {string} query */
export function searchWithQuery(query) {
  resetSearch();
  if (query === '') {
    return new Set();
  }
  const instance = Search.get_search_instance();
  const rez = new Set(Array.from(instance.Fuse.search(query), (value) => value.refIndex));
  let i = 0;
  instance.baseSearchEls.forEach((el) => {
    if (!rez.has(i)) {
      el.style.display = 'none';
    }
    ++i;
  });
  // Each keybind row has two search texts.
  const offset = instance.baseSearchEls.length;
  const keyElsLength = instance.keybindSearchEls.length;
  for (let i1 = 0; i1 < keyElsLength; ++i1) {
    if (!rez.has((i1 * 2) + offset) && !rez.has((i1 * 2) + 1 + offset)) {
      instance.keybindSearchEls[i1].style.display = 'none';
    }
  }
  renderSectionCounts(instance, query);
  return rez;
}

/**
 * @param {Search} instance
 * @param {string} query
 */
function renderSectionCounts(instance, query) {
  const filtering = query !== '';
  document.body.classList.toggle('search-active', filtering);

  let matches = 0;
  instance.sections.forEach((section) => {
    const visibleItems = section.items.filter((item) => isElementVisible(item)).length;
    const hasSearchableItems = section.total > 0;
    if (filtering && hasSearchableItems) matches += visibleItems;
    if (section.countEl) {
      if (filtering && hasSearchableItems) {
        section.countEl.textContent = Localize.getMessage('options_search_matched', [visibleItems, section.total]);
        section.countEl.removeAttribute('hidden');
      } else {
        section.countEl.textContent = '';
        section.countEl.setAttribute('hidden', 'hidden');
      }
    }

    if (filtering && (!hasSearchableItems || visibleItems === 0)) {
      section.element.classList.add('section-hidden-by-search');
    } else {
      section.element.classList.remove('section-hidden-by-search');
    }
  });

  const status = document.getElementById('searchstatus');
  if (status) {
    status.classList.toggle('no-match', filtering && matches === 0);
    status.textContent = !filtering ? '' : matches ?
      Localize.getMessage('options_search_count', [matches]) : Localize.getMessage('options_search_none', [query]);
  }
}

/** @param {HTMLElement} el */
function isElementVisible(el) {
  return el.getClientRects().length > 0 || el.offsetParent !== null;
}
