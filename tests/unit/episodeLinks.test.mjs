import vm from 'node:vm';
import {describe, expect, it} from 'vitest';
import * as fc from 'fast-check';
// The script's text, as contentDom.mjs takes content.js's (?raw: CodeQL js/code-injection).
import episodeLinksSource from '../../chrome/episode-links.js?raw';

// chrome/episode-links.js, a classic content script before content.js: which link is the next (or
// previous) episode.
const context = vm.createContext({URL});
vm.runInContext(episodeLinksSource, context, {filename: 'chrome/episode-links.js'});
const EpisodeLinks = vm.runInContext('EpisodeLinks', context);

describe('EpisodeLinks.pageOfEpisode', () => {
  const S = 'https://a.test/series/show';
  it.each([
    [`${S}/staffel-1/episode-5`, `${S}/staffel-1/episode-5`, 'same'],
    [`${S}/staffel-1/episode-5`, `${S}/staffel-1/episode-05`, 'same'],
    [`${S}/staffel-1/episode-5`, `${S}/staffel-1/episode-5/?t=30#player`, 'same'],
    [`${S}/staffel-1/episode-5`, `${S}/staffel-1/episode-5/hoster-2`, 'same'],
    [`${S}/S01E05`, `${S}/s1e5`, 'same'],
    [`${S}/1x05`, `${S}/1x5`, 'same'],
    ['https://a.test/one-piece-episode-1000', 'https://a.test/one-piece-episode-1000?lang=de', 'same'],
    [`${S}/staffel-1/episode-5`, `${S}/staffel-1/episode-6`, 'other'],
    [`${S}/staffel-1/episode-5`, `${S}/staffel-2/episode-5`, 'other'],
    [`${S}/S01E05`, `${S}/S02E05`, 'other'],
    [`${S}/1x05`, `${S}/1x06`, 'other'],
    ['https://a.test/one-piece-episode-1000', 'https://a.test/one-piece-episode-1001', 'other'],
    [`${S}/staffel-1/episode-5`, `${S}/staffel-1`, 'other'],
    [`${S}/staffel-1/episode-5`, `${S}/`, 'other'],
    [`${S}/staffel-1/episode-5`, 'https://a.test/series/other/staffel-1/episode-5', 'other'],
    [`${S}/staffel-1/episode-5`, 'https://a.test/', 'other'],
    ['https://a.test/watch/48213', 'https://a.test/watch/48214', 'unknown'],
    ['https://a.test/watch/48213', `${S}/staffel-1/episode-5`, 'unknown'],
  ])('%s on %s: %s', (from, here, expected) => {
    expect(EpisodeLinks.pageOfEpisode(from, here)).toBe(expected);
  });
});

describe('EpisodeLinks.phraseScore', () => {
  it.each([
    ['Next episode', true],
    ['Next Episode 13', true],
    ['Nächste Folge »', true],
    ['nächste   episode', true],
    ['Épisode suivant', true],
    ['Siguiente episodio', true],
    ['Prossimo episodio', true],
    ['Volgende aflevering', true],
    ['Następny odcinek', true],
    ['Следующая серия', true],
    ['Sonraki bölüm', true],
    ['次のエピソード', true],
    ['下一集', true],
    ['다음 화', true],
    ['Episode berikutnya', true],
    ['Nächste Folge: Der Anfang', true],
    ['Previous episode', false],
    ['‹ Vorherige Folge', false],
    ['Épisode précédent', false],
    ['上一集', false],
    ['이전 화', false],
    ['Предыдущая серия', false],
    // Upper case with a Turkish İ: lower case gave "i̇", a dot added.
    ['SONRAKİ BÖLÜM', true],
    ['ÖNCEKİ BÖLÜM', false],
    ['NEXT EPISODE', true],
  ])('takes "%s" for an episode (next: %s)', (text, isNext) => {
    expect(EpisodeLinks.phraseScore(text, isNext)).toBe(2);
  });

  it('takes upper-case words in a Turkish Firefox too, whose lower case of I is a dotless ı', () => {
    // The locale's lower case made "NEXT EPISODE" "next epısode", which no phrase matched.
    // The rows above take it only on a runner in Turkish: the
    // script's own String lower-cases as Firefox in Turkish does here.
    const proto = vm.runInContext('String.prototype', context);
    const original = proto.toLocaleLowerCase;
    proto.toLocaleLowerCase = function() {
      return String(this).replace(/I/g, 'ı').replace(/İ/g, 'i').toLowerCase();
    };
    try {
      expect(EpisodeLinks.phraseScore('NEXT EPISODE', true)).toBe(2);
      expect(EpisodeLinks.phraseScore('PREVIOUS EPISODE', false)).toBe(2);
    } finally {
      proto.toLocaleLowerCase = original;
    }
  });

  it.each([['Next', true], ['weiter', true], ['Suivant', true], ['次へ', true], ['Prev', false], ['Zurück', false]])(
      'takes the bare word "%s" for a weaker hint', (text, isNext) => {
        expect(EpisodeLinks.phraseScore(text, isNext)).toBe(1);
      });

  it.each([
    // A page of a list, not an episode.
    ['Next page', true],
    ['Nächste Seite', true],
    ['Page suivante', true],
    ['下一页', true],
    ['次のページ', true],
    // The other direction, other words, a word that only starts like one.
    ['Previous episode', true],
    ['Next episode', false],
    ['Nextflix', true],
    ['Next episodes list', true],
    ['', true],
    [null, true],
  ])('does not take "%s" (next: %s)', (text, isNext) => {
    expect(EpisodeLinks.phraseScore(text, isNext)).toBe(0);
  });
});

describe('EpisodeLinks.neighbourEpisodeUrls', () => {
  it.each([
    ['https://series-site.example/serie/example-series/staffel-1/episode-3', 'https://series-site.example/serie/example-series/staffel-1/episode-4'],
    ['https://a.test/watch/one-piece-ep-09.html', 'https://a.test/watch/one-piece-ep-10.html'],
    ['https://a.test/anime/folge12', 'https://a.test/anime/folge13'],
    ['https://a.test/show/S02E05', 'https://a.test/show/S02E06'],
    ['https://a.test/show/2x05/', 'https://a.test/show/2x06/'],
    ['https://a.test/v?id=3&ep=12', 'https://a.test/v?id=3&ep=13'],
    ['https://a.test/watch/12', 'https://a.test/watch/13'],
    ['https://a.test/watch/007#t=10', 'https://a.test/watch/008'],
  ])('goes from %s to %s first', (from, to) => {
    expect(EpisodeLinks.neighbourEpisodeUrls(from, true)[0]).toBe(to);
  });

  it('goes back one for the previous episode, the series part unchanged', () => {
    expect(EpisodeLinks.neighbourEpisodeUrls('https://series-site.example/serie/x-2/staffel-2/episode-10', false)[0])
        .toBe('https://series-site.example/serie/x-2/staffel-2/episode-9');
  });

  it('goes back from 10 to 9 and to 09, as a site that pads writes it', () => {
    expect(EpisodeLinks.neighbourEpisodeUrls('https://a.test/show/ep-10', false))
        .toEqual(['https://a.test/show/ep-9', 'https://a.test/show/ep-09']);
  });

  it('changes the episode, not the season, where a page names both', () => {
    const next = EpisodeLinks.neighbourEpisodeUrls('https://series-site.example/serie/x/staffel-1/episode-9', true);
    expect(next).toEqual(['https://series-site.example/serie/x/staffel-1/episode-10']);
  });

  it('has nothing for a page without a number, or no address', () => {
    expect(EpisodeLinks.neighbourEpisodeUrls('https://a.test/watch/movie', true)).toEqual([]);
    expect(EpisodeLinks.neighbourEpisodeUrls('not a url', true)).toEqual([]);
  });
});

describe('EpisodeLinks with an episode word that is not ASCII (épisode, bölüm)', () => {
  // An address gives them percent-encoded: /%C3%A9pisode-3.
  const PAGE = 'https://a.test/serie/x/saison-2/%C3%A9pisode-3';

  it('tells the series and the season\'s episode', () => {
    expect(EpisodeLinks.seriesOf('https://a.test/serie/x/%C3%A9pisode-3')).toBe('https://a.test/serie/x/');
    expect(EpisodeLinks.seriesOf('https://a.test/dizi/b%C3%B6l%C3%BCm-7')).toBe('https://a.test/dizi/');
    expect(EpisodeLinks.seasonEpisode(PAGE)).toMatchObject({season: 2, episode: 3});
  });

  it('keeps another series out, and gives the next season\'s first episode as a link would', () => {
    const series = EpisodeLinks.seriesOf('https://a.test/serie/x/%C3%A9pisode-3');
    expect(EpisodeLinks.inSeries(series, 'https://a.test/serie/x/%C3%A9pisode-4')).toBe(true);
    expect(EpisodeLinks.inSeries(series, 'https://a.test/serie/y/%C3%A9pisode-4')).toBe(false);
    expect(EpisodeLinks.nextSeason(PAGE)).toEqual({
      season: 'https://a.test/serie/x/saison-3',
      first: 'https://a.test/serie/x/saison-3/%C3%A9pisode-1',
    });
    expect(EpisodeLinks.neighbourEpisodeUrls(PAGE, true)[0]).toBe('https://a.test/serie/x/saison-2/%C3%A9pisode-4');
  });

  it('keeps the page\'s own encoding, so the addresses still equal its links', () => {
    expect(EpisodeLinks.neighbourEpisodeUrls('https://a.test/serie/x/%c3%a9pisode-3', true))
        .toEqual(['https://a.test/serie/x/%c3%a9pisode-4']);
    expect(EpisodeLinks.neighbourEpisodeUrls('https://a.test/show/don%27t-stop/episode-3', true))
        .toEqual(['https://a.test/show/don%27t-stop/episode-4']);
    expect(EpisodeLinks.neighbourEpisodeUrls('https://a.test/100%25-pure/episode-3', true))
        .toEqual(['https://a.test/100%25-pure/episode-4']);
    expect(EpisodeLinks.nextSeason('https://a.test/serie/x/saison-2/%c3%a9pisode-3')).toEqual({
      season: 'https://a.test/serie/x/saison-3',
      first: 'https://a.test/serie/x/saison-3/%c3%a9pisode-1',
    });
    expect(EpisodeLinks.nextSeason('https://a.test/d%27x/staffel-2/episode-9')?.first)
        .toBe('https://a.test/d%27x/staffel-3/episode-1');
  });
});

// after a season's last episode autoplay does not go on to another series
describe('EpisodeLinks.seriesOf / inSeries', () => {
  const SERIES_URL = 'https://anime-site.example/anime/stream/example-series';
  it.each([
    [`${SERIES_URL}/staffel-3/episode-12`, `${SERIES_URL}/`],
    ['https://series-site.example/serie/stream/example-series/staffel-1/episode-3', 'https://series-site.example/serie/stream/example-series/'],
    ['https://a.test/show/x/season_2/ep-5/', 'https://a.test/show/x/'],
    ['https://a.test/tv/x/S02E05', 'https://a.test/tv/x/'],
    ['https://a.test/tv/x/2x05', 'https://a.test/tv/x/'],
    ['https://a.test/anime/x/folge12.html', 'https://a.test/anime/x/'],
    ['https://a.test/watch/one-piece-episode-1000', 'https://a.test/watch/one-piece-'],
    // a season and an episode in one segment
    ['https://a.test/show/x/staffel-3-episode-12', 'https://a.test/show/x/'],
    ['https://a.test/watch/my-show-season-2-episode-5', 'https://a.test/watch/my-show-'],
  ])('tells the series of %s: %s', (page, series) => {
    expect(EpisodeLinks.seriesOf(page)).toBe(series);
  });

  it('tells none where the address names no season or episode', () => {
    expect(EpisodeLinks.seriesOf('https://a.test/watch/12345')).toBe(null);
    expect(EpisodeLinks.seriesOf('https://a.test/anime/stream/example-series')).toBe(null);
    expect(EpisodeLinks.seriesOf('not a url')).toBe(null);
  });

  it('keeps a link of the series, its other seasons too, and not another series', () => {
    const series = EpisodeLinks.seriesOf(`${SERIES_URL}/staffel-3/episode-12`);
    expect(EpisodeLinks.inSeries(series, `${SERIES_URL}/staffel-4/episode-1`)).toBe(true);
    expect(EpisodeLinks.inSeries(series, `${SERIES_URL}/staffel-3`)).toBe(true);
    expect(EpisodeLinks.inSeries(series, 'https://anime-site.example/anime/stream/another-series')).toBe(false);
    expect(EpisodeLinks.inSeries(series, 'https://anime-site.example/anime/stream/example-series-2/staffel-1/episode-1'))
        .toBe(false);
    const onePiece = EpisodeLinks.seriesOf('https://a.test/watch/one-piece-episode-1000');
    expect(EpisodeLinks.inSeries(onePiece, 'https://a.test/watch/one-piece-episode-1001')).toBe(true);
    expect(EpisodeLinks.inSeries(onePiece, 'https://a.test/watch/naruto-episode-1')).toBe(false);
    // a sequel that only starts the same
    expect(EpisodeLinks.inSeries(onePiece, 'https://a.test/watch/one-piece-2/staffel-1/episode-1')).toBe(false);
    expect(EpisodeLinks.inSeries(onePiece, 'https://a.test/watch/one-piece-2-episode-1')).toBe(false);
    // A series that is a folder has its other parts in it; a sequel's folder not.
    expect(EpisodeLinks.inSeries(series, `${SERIES_URL}/ova/staffel-1/episode-1`)).toBe(true);
    expect(EpisodeLinks.inSeries(series, `${SERIES_URL}-2/staffel-1/episode-1`)).toBe(false);
    // No series told: any link may be the next.
    expect(EpisodeLinks.inSeries(null, 'https://a.test/anything')).toBe(true);
  });
});

describe('EpisodeLinks.nextSeason', () => {
  it('goes from a season\'s episode to the next season and its first episode', () => {
    expect(EpisodeLinks.nextSeason('https://series-site.example/serie/stream/x/staffel-3/episode-12?a=1#t')).toEqual({
      season: 'https://series-site.example/serie/stream/x/staffel-4',
      first: 'https://series-site.example/serie/stream/x/staffel-4/episode-1',
    });
    expect(EpisodeLinks.nextSeason('https://a.test/show/x/season-09/ep-012/').first).toBe('https://a.test/show/x/season-10/ep-001/');
  });

  it('goes on from an S03E12 or a 3x12 too, its episodes with two digits (deepseek\'s review)', () => {
    expect(EpisodeLinks.nextSeason('https://a.test/tv/x/S03E12')).toEqual({
      season: 'https://a.test/tv/x/S04',
      first: 'https://a.test/tv/x/S04E01',
    });
    expect(EpisodeLinks.nextSeason('https://a.test/tv/x/3x12.html').first).toBe('https://a.test/tv/x/4x01.html');
    expect(EpisodeLinks.seasonEpisode('https://a.test/tv/x/s03e14')).toMatchObject({show: 'https://a.test/tv/x/s', season: 3, episode: 14});
  });

  it('goes on where one segment names the season and the episode', () => {
    expect(EpisodeLinks.nextSeason('https://a.test/show/x/staffel-3-episode-12')).toEqual({
      season: 'https://a.test/show/x/staffel-4',
      first: 'https://a.test/show/x/staffel-4-episode-1',
    });
    expect(EpisodeLinks.nextSeason('https://a.test/watch/my-show-season-2-episode-5.html').first)
        .toBe('https://a.test/watch/my-show-season-3-episode-1.html');
  });

  it('has none for an address without a season', () => {
    expect(EpisodeLinks.nextSeason('https://a.test/watch/12')).toBe(null);
    expect(EpisodeLinks.nextSeason('https://a.test/watch/episode-12')).toBe(null);
  });
});

// normalize strips the marks at both ends by a loop: a regex anchored at the end was quadratic in a
// run's length.
describe('EpisodeLinks.normalize', () => {
  const OLD_MARKS = /^[\s«»‹›<>←→⟨⟩❮❯|·•…:\-–—]+|[\s«»‹›<>←→⟨⟩❮❯|·•…:\-–—]+$/g;
  const oldNormalize = (text) => String(text || '').replace(/\s+/g, ' ').replace(OLD_MARKS, '').trim().toLowerCase()
      .replace(/i̇/g, 'i').replace(/ı/g, 'i');
  const PIECES = [
    'a',
    'B',
    'İ',
    'ı',
    ' ',
    '\t',
    '\n',
    ' ',
    '　',
    '«',
    '»',
    '‹',
    '›',
    '<',
    '>',
    '←',
    '→',
    '⟨',
    '⟩',
    '❮',
    '❯',
    '|',
    '·',
    '•',
    '…',
    ':',
    '-',
    '–',
    '—',
    'next',
    'Folge',
    '1',
    '.',
    '_',
    '*',
  ];

  it('gives what the regex gave, for any text', async () => {
    await fc.assert(fc.property(fc.array(fc.constantFrom(...PIECES), {maxLength: 40}), (pieces) => {
      const text = pieces.join('');
      expect(EpisodeLinks.normalize(text)).toBe(oldNormalize(text));
    }), {numRuns: 3000});
    for (const text of [undefined, null, '', 0, '  » Next episode ›  ', '———', ' - - - ']) {
      expect(EpisodeLinks.normalize(text)).toBe(oldNormalize(text));
    }
  });

  it('takes a long run of marks inside a text in linear time', () => {
    const text = 'a' + '-'.repeat(200000) + 'a';
    const t0 = performance.now();
    expect(EpisodeLinks.normalize(text)).toBe(text);
    // The regex: about 11 s for this text (1 s at 60,000).
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
