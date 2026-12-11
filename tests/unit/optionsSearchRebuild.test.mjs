import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// A search rebuilt while a query hid rows does not take that hiding as the rows' own
// (options-mpv.e2e.mjs: "reuse" after "fullscreen").

// Fuse is copied in by the build (tools/sync-vendor.mjs), and CI runs these tests before
// it: a stand-in that matches by substring, which is all these cases need.
vi.mock('../../chrome/player/modules/fuse.mjs', () => ({
  default: class {
    setCollection(texts) {
      this.texts = texts;
    }
    search(query) {
      return this.texts.flatMap((text, refIndex) => text.toLowerCase().includes(query.toLowerCase()) ? [{refIndex}] : []);
    }
  },
}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({Localize: {getMessage: (key, args) => args ? `${key}:${args.join()}` : key}}));

/** A row: a .search-target-remove holding its .search-target-text. */
function row(text) {
  const label = {textContent: text};
  const el = {
    style: {display: ''},
    label,
    getClientRects: () => (el.style.display === 'none' ? [] : [{}]),
    get offsetParent() {
      return el.style.display === 'none' ? null : {};
    },
  };
  return el;
}

let rows;

beforeEach(() => {
  rows = [row('Open videos in fullscreen'), row('Pause the page while mpv plays'), row('Reuse one mpv window')];
  vi.stubGlobal('document', {
    body: {classList: {toggle: () => {}}},
    getElementById: () => null,
    querySelectorAll: (selector) => ({
      '.search-target-remove': rows,
      '.search-target-text': rows.map((r) => r.label),
    })[selector] || [],
  });
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the options search, rebuilt while a query hides rows', () => {
  it('still shows a row the earlier query hid, when a later query matches it', async () => {
    const {initsearch, searchWithQuery} = await import('../../chrome/player/utils/SearchUtils.mjs');
    initsearch();
    searchWithQuery('fullscreen');
    expect(rows.map((r) => r.style.display)).toEqual(['', 'none', 'none']);

    // The page reloads its options in the middle of the search.
    initsearch();
    searchWithQuery('reuse');
    expect(rows.map((r) => r.style.display)).toEqual(['none', 'none', '']);
  });

  it('shows every row again once the box is emptied', async () => {
    const {initsearch, resetSearch, searchWithQuery} = await import('../../chrome/player/utils/SearchUtils.mjs');
    initsearch();
    searchWithQuery('pause');
    initsearch();
    resetSearch();
    expect(rows.map((r) => r.style.display)).toEqual(['', '', '']);
  });

  it('keeps a row the page hides on its own hidden', async () => {
    rows[1].style.display = 'none';
    const {initsearch, searchWithQuery} = await import('../../chrome/player/utils/SearchUtils.mjs');
    initsearch();
    searchWithQuery('mpv');
    initsearch();
    expect(rows.map((r) => r.style.display)).toEqual(['', 'none', '']);
  });
});

// Each section's count was a live region of its own: up to 11 counts read out per key typed, and nothing at all
// when no setting matched and the page went blank. One status line says how many match, or that none does.
describe('the options search status line', () => {
  it('counts the matches, says when none does, and empties with the box', async () => {
    const status = {textContent: '', classes: new Set()};
    status.classList = {toggle: (name, on) => on ? status.classes.add(name) : status.classes.delete(name)};
    const section = {
      classList: {add() {}, remove() {}},
      querySelectorAll: () => rows,
      querySelector: () => null,
    };
    const stub = globalThis.document;
    vi.stubGlobal('document', {
      ...stub,
      getElementById: (id) => id === 'searchstatus' ? status : null,
      querySelectorAll: (selector) => selector === '[data-search-section]' ? [section] : stub.querySelectorAll(selector),
    });
    const {initsearch, resetSearch, searchWithQuery} = await import('../../chrome/player/utils/SearchUtils.mjs');
    initsearch();

    searchWithQuery('mpv');
    expect(status.textContent).toBe('options_search_count:2');
    expect(status.classes.has('no-match')).toBe(false);

    searchWithQuery('subtitles');
    expect(status.textContent).toBe('options_search_none:subtitles');
    expect(status.classes.has('no-match')).toBe(true);

    resetSearch();
    expect(status.textContent).toBe('');
    expect(status.classes.has('no-match')).toBe(false);
  });
});
