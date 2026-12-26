import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// A network error from requestSimple (undefined) loses that track only, not every track and the
// page's state.
const requestSimple = vi.fn();
vi.mock('../../chrome/player/utils/RequestUtils.mjs', () => ({RequestUtils: {requestSimple}}));
vi.mock('../../chrome/player/utils/SubtitleUtils.mjs', () => ({
  SubtitleUtils: {decodeSubtitleBytes: (bytes) => `text of ${bytes}`},
}));
const {bySubtitleOrder, loadSubtitles, readFromPage} = await import('../../chrome/player/utils/SubtitleFetch.mjs');

const answer = (status, body) => ({status, response: body, getResponseHeader: () => 'text/vtt'});

describe('bySubtitleOrder', () => {
  const order = (subs) => subs.toSorted(bySubtitleOrder).map((sub) => sub.label);

  it('puts the one the page shows first, then the user\'s language, else keeps the page\'s order', () => {
    expect(order([
      {label: 'Suomi', score: 0},
      {label: 'English 1', score: 98},
      {label: 'English 2, 30 lines', score: 100},
      {label: 'English and Deutsch', score: 60},
      {label: 'Deutsch', score: 0, chosen: true},
    ])).toEqual(['Deutsch', 'English 1', 'English 2, 30 lines', 'English and Deutsch', 'Suomi']);
  });
});

describe('readFromPage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('gets the text from the page\'s frame, or says why not', async () => {
    const answers = [{data: 'WEBVTT', status: 200}, {data: null, status: 403}, null];
    const sendMessage = vi.fn(async () => answers.shift());
    vi.stubGlobal('chrome', {runtime: {sendMessage}});
    const sub = {source: 'https://api.example/7', frameId: 3, label: 'Suomi', unread: true};
    expect(await readFromPage(sub)).toBe('WEBVTT');
    expect(sendMessage.mock.calls).toEqual([[{type: 'READ_SUBTITLE', url: sub.source, tabId: undefined, frameId: 3}]]);
    await expect(readFromPage(sub)).rejects.toThrow('Bad status code: 403');
    await expect(readFromPage(sub)).rejects.toThrow(Error);
  });
});

describe('loadSubtitles', () => {
  beforeEach(() => {
    vi.stubGlobal('chrome', {runtime: {sendMessage: vi.fn(async () => {})}});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    requestSimple.mockReset();
  });

  it('keeps the tracks that load when another one cannot be fetched', async () => {
    requestSimple.mockImplementation(async ({url}) => url.includes('dead') ? undefined : answer(200, url));
    const subs = await loadSubtitles([
      {source: 'https://cdn.example/en.vtt', label: 'English'},
      {source: 'https://dead.example/de.vtt', label: 'Deutsch'},
      {source: 'https://cdn.example/fr.vtt', label: 'Français'},
    ]);
    expect(subs.map((sub) => sub.label)).toEqual(['English', 'Français']);
    expect(subs[0].data).toBe('text of https://cdn.example/en.vtt');
  });

  it('leaves out a track whose headers request fails, or that answers 404', async () => {
    chrome.runtime.sendMessage = vi.fn(async (message) => {
      if (message.url.includes('blocked')) throw new Error('Receiving end does not exist');
    });
    requestSimple.mockImplementation(async ({url}) => answer(url.includes('missing') ? 404 : 200, url));
    const subs = await loadSubtitles([
      {source: 'https://cdn.example/blocked.vtt', label: 'a'},
      {source: 'https://cdn.example/missing.vtt', label: 'b'},
      {source: 'https://cdn.example/ok.vtt', label: 'c', headers: [{name: 'Referer', value: 'https://site.example/'}, {value: 'no name'}]},
    ]);
    expect(subs.map((sub) => sub.label)).toEqual(['c']);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      url: 'https://cdn.example/ok.vtt',
      commands: [{operation: 'set', header: 'referer', value: 'https://site.example/'}],
    }));
  });

  it('cancels a pending URL request when its generation is cleared', async () => {
    const generation = new AbortController();
    let started;
    const fetching = new Promise((resolve) => {
      started = resolve;
    });
    requestSimple.mockImplementation(({signal}) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(answer(0, null)), {once: true});
      started();
    }));

    const result = loadSubtitles([
      {source: 'https://cdn.example/wait.vtt', label: 'Pending'},
      {data: 'WEBVTT', label: 'Inline'},
    ], generation.signal);
    await fetching;
    generation.abort();
    expect(await result).toEqual([{data: 'WEBVTT', label: 'Inline'}]);
  });

  it('keeps a track that came with its text, without fetching it', async () => {
    const subs = await loadSubtitles([{data: 'WEBVTT', label: 'inline'}]);
    expect(subs).toEqual([{data: 'WEBVTT', label: 'inline'}]);
    expect(requestSimple).not.toHaveBeenCalled();
  });
});
