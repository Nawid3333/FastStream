// @ts-check
import {SubtitleTrack} from '../../SubtitleTrack.mjs';
import {Localize} from '../../modules/Localize.mjs';
import {EventEmitter} from '../../modules/eventemitter.mjs';
import {AlertPolyfill} from '../../utils/AlertPolyfill.mjs';
import {EnvUtils} from '../../utils/EnvUtils.mjs';
import {InterfaceUtils} from '../../utils/InterfaceUtils.mjs';
import {RequestUtils} from '../../utils/RequestUtils.mjs';
import {SubtitleUtils} from '../../utils/SubtitleUtils.mjs';
import {WebUtils} from '../../utils/WebUtils.mjs';
import {DOMElements} from '../DOMElements.mjs';
import {createPagesBar} from '../components/PagesBar.mjs';
import {chooseTitles, describeSubtitle, titleQuery, titlesFromFeatures, titlesFromSubtitles} from './SubtitleSearchTitles.mjs';
import {WebStorage} from '../../utils/WebStorage.mjs';
import {OPENSUBTITLES_API_KEY, OPENSUBTITLES_HOST, apiBase, forgetExpired, readAccount} from '../../utils/OpenSubtitlesAccount.mjs';

/** @typedef {import('./SubtitleSearchTitles.mjs').TitleCandidate} TitleCandidate */

/**
 * The search window's elements (setupUI).
 * @typedef {Object} SearchUI
 * @property {HTMLDivElement} searchContainer - The fields and the search button.
 * @property {HTMLInputElement} search
 * @property {HTMLInputElement} seasonInput
 * @property {HTMLInputElement} episodeInput
 * @property {HTMLInputElement} languageInput
 * @property {HTMLInputElement} yearInput
 * @property {HTMLDivElement} title - The title the results are for, and the other titles found.
 * @property {HTMLDivElement} results
 * @property {HTMLDivElement} pages - The bar of the title's pages.
 */

/**
 * A subtitle's attributes in the API's answer, those this file reads (describeSubtitle
 * reads more).
 * @typedef {Object} SubtitleAttributes
 * @property {Array<{file_id: number}>} files
 * @property {string} language
 * @property {string} url - Its page on the OpenSubtitles site.
 * @property {?{name: string}} [uploader]
 * @property {{movie_name?: string}} [feature_details]
 */

/**
 * A subtitle in the API's answer (GET /subtitles), with what a click keeps on it.
 * @typedef {Object} SubtitleItem
 * @property {SubtitleAttributes} attributes
 * @property {boolean} [downloading] - Its download is running (download()).
 * @property {?string} [cached_download_link] - The link POST /download gave for it.
 */

/**
 * The API's answer to GET /subtitles: one page of subtitles.
 * @typedef {Object} SubtitlesAnswer
 * @property {Array<SubtitleItem>} data
 * @property {number} page
 * @property {number} total_pages
 */

const API_KEY = OPENSUBTITLES_API_KEY;
const API = apiBase(OPENSUBTITLES_HOST);

export const OpenSubtitlesSearchEvents = {
  TRACK_DOWNLOADED: 'trackDownloaded',
};

/** What the API answered instead of results: its message, or none. */
class SearchError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.fromApi = true;
  }
}

/**
 * A title as shown: the API's title search writes them in lower case ("the bear").
 * @param {{title: string, year: ?number}} title
 * @return {string}
 */
function titleLabel(title) {
  const text = String(title.title ?? '');
  // Small words stay small, but at the start ("Masha and the Bear", "The Bear").
  const small = new Set(['a', 'an', 'and', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from', 'or',
    'der', 'die', 'das', 'und']);
  const name = text !== text.toLowerCase() ? text : text.replace(/(^|[\s:(-])(\p{L}+)/gu, (match, before, word, offset) =>
    before + (offset > 0 && before !== ':' && small.has(word) ? word : word[0].toUpperCase() + word.slice(1)));
  return title.year ? `${name} (${title.year})` : name;
}

/**
 * Asks for a subtitle's download link (POST /download), on the account's quota when signed in.
 * @param {SubtitleItem} item
 * @param {?import('../../utils/OpenSubtitlesAccount.mjs').OpenSubtitlesAccount} account
 * @param {string} version - The extension's, for the User-Agent.
 * @return {Promise<import('../../utils/RequestUtils.mjs').RequestResult>}
 */
function requestDownloadLink(item, account, version) {
  /** @type {Object<string, string>} */
  const headers = {'Api-Key': API_KEY, 'Content-Type': 'application/json'};
  if (account) headers['Authorization'] = 'Bearer ' + account.token;
  return RequestUtils.request({
    type: 'POST',
    url: account ? apiBase(account.host) + 'download' : API + 'download',
    responseType: 'json',
    headers,
    header_commands: [{operation: 'set', header: 'User-Agent', value: 'FastStream V' + version}],
    data: JSON.stringify({file_id: item.attributes.files[0].file_id, sub_format: 'webvtt'}),
  });
}

/**
 * Searches OpenSubtitles for the video's subtitles and loads the one picked. A search finds the
 * title first, then lists that title's subtitles, the most downloaded first (SubtitleSearchTitles).
 */
export class OpenSubtitlesSearch extends EventEmitter {
  /**
   * @param {string} version - The extension's, for the User-Agent the API asks for.
   */
  constructor(version) {
    super();
    // Filled in by setupUI(), below.
    this.subui = /** @type {SearchUI} */ ({});
    this.version = version;
    this.searchCount = 0;
    // Bumped when the player's subtitles are cleared (a new video): a download started
    // before that belongs to the video before.
    this.downloadGeneration = 0;
    this.setupUI();
  }

  /** Drops the downloads still running: their subtitles were for the video before. */
  dropPendingDownloads() {
    this.downloadGeneration++;
  }

  openUI() {
    InterfaceUtils.closeWindows();
    DOMElements.subuiContainer.style.display = '';
    this.subui.search.focus();
  }

  closeUI() {
    DOMElements.subuiContainer.style.display = 'none';
  }

  isOpen() {
    return DOMElements.subuiContainer.style.display !== 'none';
  }

  toggleUI() {
    if (!this.isOpen()) {
      this.openUI();
    } else {
      this.closeUI();
    }
  }

  /**
   * A text field of the search.
   * @param {string} className
   * @param {string} placeholderKey
   * @return {HTMLInputElement}
   */
  createInput(className, placeholderKey) {
    const input = /** @type {HTMLInputElement} */ (WebUtils.create('input', /** @type {any} */ (null), 'text_input'));
    input.placeholder = Localize.getMessage(placeholderKey);
    input.classList.add(className);
    input.ariaLabel = input.placeholder;
    input.addEventListener('keydown', (e) => {
      // Escape goes on to the player, which closes the search (escapeAll): kept here, the
      // search could not be closed from its own fields.
      if (e.key !== 'Escape') e.stopPropagation();
      if (e.key === 'Enter') {
        this.subui.search.blur();
        this.startSearch();
      }
    });
    this.subui.searchContainer.appendChild(input);
    return input;
  }

  setupUI() {
    DOMElements.subuiContainer.addEventListener('click', (e) => {
      e.stopPropagation();
    });
    DOMElements.subuiContainer.addEventListener('dblclick', (e) => {
      e.stopPropagation();
    });

    DOMElements.subuiContainer.addEventListener('keyup', (e) => {
      e.stopPropagation();
    });

    const closeBtn = /** @type {HTMLElement} */ (DOMElements.subuiContainer.getElementsByClassName('close_button')[0]);
    closeBtn.addEventListener('click', (e) => {
      this.closeUI();
    });

    WebUtils.setupTabIndex(closeBtn);
    const contentContainer = DOMElements.subuiContainer.getElementsByClassName('content_container')[0];

    this.subui.searchContainer = document.createElement('div');
    this.subui.searchContainer.classList.add('subtitle-search-container');
    contentContainer.appendChild(this.subui.searchContainer);

    this.subui.search = this.createInput('subtitle-search-input', 'player_opensubtitles_search_placeholder');

    const searchBtn = WebUtils.create('div', /** @type {any} */ (null), 'textbutton subtitle-search-btn');
    searchBtn.textContent = Localize.getMessage('player_opensubtitles_searchbtn');
    WebUtils.setupTabIndex(searchBtn);
    searchBtn.addEventListener('click', () => this.startSearch());
    this.subui.searchContainer.appendChild(searchBtn);

    // Filled in, a season or an episode makes it an episode's search.
    this.subui.seasonInput = this.createInput('subtitle-season-input', 'player_opensubtitles_seasonnum');
    this.subui.episodeInput = this.createInput('subtitle-episode-input', 'player_opensubtitles_episodenum');
    this.subui.languageInput = this.createInput('subtitle-language-input', 'player_opensubtitles_language');
    this.subui.yearInput = this.createInput('subtitle-year-input', 'player_opensubtitles_year');

    // The title the results are for, and the other titles found.
    this.subui.title = document.createElement('div');
    this.subui.title.classList.add('subtitle-search-title');
    contentContainer.appendChild(this.subui.title);

    this.subui.results = document.createElement('div');
    this.subui.results.classList.add('subtitle-results');
    contentContainer.appendChild(this.subui.results);

    this.subui.pages = document.createElement('div');
    this.subui.pages.classList.add('subtitle-pages');
    contentContainer.appendChild(this.subui.pages);

    this.loadFromSession();
  }

  /**
   * The search's fields.
   * @return {{query: string, language: string, year: ?number, season: ?number, episode: ?number}}
   */
  readInputs() {
    // The first number in the field: "S2" or "Season 2" was no number, and the search went
    // on as one for a movie.
    const number = /** @param {HTMLInputElement} input */ (input) => {
      // With its sign: "-1" is no number to search for, and not 1.
      const value = parseInt(/** @type {string} */ (/-?\d+/.exec(input.value)?.[0]), 10);
      return Number.isFinite(value) && value >= 0 ? value : null;
    };
    return {
      query: this.subui.search.value.trim(),
      language: this.subui.languageInput.value.trim(),
      year: number(this.subui.yearInput),
      season: number(this.subui.seasonInput),
      episode: number(this.subui.episodeInput),
    };
  }

  /** Searches with what the fields hold, and keeps them for the tab's next player. */
  startSearch() {
    this.saveToSession();
    this.search(this.readInputs());
  }

  loadFromSession() {
    let inputData;
    try {
      inputData = JSON.parse(WebStorage.get('session', 'subtitleSearch') || 'null');
    } catch (e) {
      return;
    }
    if (!inputData) {
      return;
    }

    this.subui.search.value = inputData.query || '';
    this.subui.languageInput.value = inputData.language || '';
    this.subui.yearInput.value = inputData.year || '';
    this.subui.seasonInput.value = inputData.season || '';
    this.subui.episodeInput.value = inputData.episode || '';
  }

  saveToSession() {
    const inputData = {
      query: this.subui.search.value,
      language: this.subui.languageInput.value,
      year: this.subui.yearInput.value,
      season: this.subui.seasonInput.value,
      episode: this.subui.episodeInput.value,
    };

    WebStorage.set('session', 'subtitleSearch', JSON.stringify(inputData));
  }

  /**
   * Asks the OpenSubtitles API for subtitles.
   * @overload
   * @param {'subtitles'} path
   * @param {Object<string, string|number|undefined>} query
   * @return {Promise<SubtitlesAnswer>}
   */
  /**
   * Asks the OpenSubtitles API for titles (titlesFromFeatures reads them).
   * @overload
   * @param {'features'} path
   * @param {Object<string, string|number|undefined>} query
   * @return {Promise<{data: Array<import('./SubtitleSearchTitles.mjs').FeatureItem>}>}
   */
  /**
   * Asks the OpenSubtitles API.
   * @param {'subtitles'|'features'} path
   * @param {Object<string, string|number|undefined>} query - An empty or undefined value is
   *     left out.
   * @return {Promise<SubtitlesAnswer|{data: Array<import('./SubtitleSearchTitles.mjs').FeatureItem>}>} Its answer,
   *     with results (data).
   */
  async request(path, query) {
    // In alphabetical order, as the API asks (it redirects other orders).
    /** @type {Object<string, string>} */
    const sorted = {};
    Object.keys(query).sort().forEach((key) => {
      if (query[key] !== '' && query[key] !== undefined && query[key] !== null) sorted[key] = String(query[key]);
    });
    const response = (await RequestUtils.request({
      usePlusForSpaces: true,
      responseType: 'json',
      url: API + path,
      query: sorted,
      headers: {
        'Api-Key': API_KEY,
      },
      header_commands: [
        {
          operation: 'set',
          header: 'User-Agent',
          value: 'FastStream V' + this.version,
        },
      ],
    })).response;
    // An empty list is no error.
    const errors = /** @type {Array<string>} */ ([]).concat(response?.errors ?? []).filter(Boolean);
    if (errors.length) {
      throw new SearchError(errors.join(', '));
    }
    // A throttled or refused search answers with a message and no results ("Throttle limit
    // reached", a bad key).
    if (!Array.isArray(response?.data)) {
      throw new SearchError(typeof response?.message === 'string' ? response.message : '');
    }
    return response;
  }

  /**
   * Shows one line in place of results.
   * @param {string} text
   */
  showMessage(text) {
    const message = document.createElement('div');
    message.classList.add('subtitle-search-message');
    message.textContent = text;
    this.subui.results.replaceChildren(message);
  }

  /**
   * Shows why a search failed.
   * @param {*} e
   */
  showFailure(e) {
    console.log(e);
    this.subui.pages.replaceChildren();
    if (e?.fromApi) {
      this.showMessage(e.message ? Localize.getMessage('player_opensubtitles_error', [e.message]) :
        Localize.getMessage('player_opensubtitles_error_down'));
    } else if (!EnvUtils.isExtension()) {
      // EnvUtils, since `chrome` is not declared at all in the web build.
      this.showMessage(Localize.getMessage('player_opensubtitles_disabled'));
    } else {
      this.showMessage(Localize.getMessage('player_opensubtitles_error_down'));
    }
  }

  /**
   * Finds the title the search means, then shows its subtitles. A text search for subtitles and
   * a title search run side by side: either alone missed titles the other found
   * (SubtitleSearchTitles).
   * @param {{query: string, language: string, year: ?number, season: ?number, episode: ?number}} input
   */
  async search(input) {
    // A search started while this one waits is the one to show.
    const searchNumber = ++this.searchCount;
    this.subui.title.replaceChildren();
    this.subui.pages.replaceChildren();
    if (!input.query) {
      // No search ran: "No results found" said otherwise.
      this.showMessage(Localize.getMessage('player_opensubtitles_enter_title'));
      return;
    }
    this.showMessage(Localize.getMessage('player_opensubtitles_searching'));

    const episode = input.season !== null || input.episode !== null;
    /** @type {{query: string, languages: string, type?: string, season_number?: number|'', episode_number?: number|'', year?: string}} */
    const textSearch = {query: input.query, languages: input.language};
    /** @type {{query: string, type?: string, year?: string}} */
    const titleSearch = {query: input.query};
    if (episode) {
      Object.assign(textSearch, {type: 'episode', season_number: input.season ?? '', episode_number: input.episode ?? ''});
      titleSearch.type = 'tvshow';
    } else if (input.year) {
      textSearch.year = String(input.year);
      titleSearch.year = String(input.year);
    }
    const [subtitles, features] = await Promise.allSettled([
      this.request('subtitles', textSearch),
      this.request('features', titleSearch),
    ]);
    if (searchNumber !== this.searchCount) {
      return;
    }
    if (subtitles.status === 'rejected' && features.status === 'rejected') {
      this.showFailure(subtitles.reason);
      return;
    }

    // The other titles offered match the name at least 40 of 100: "The Bear Family and Me" for
    // "The Bear" is, "Masha and the Bear" is not.
    const chosen = chooseTitles(
        titlesFromSubtitles(subtitles.status === 'fulfilled' ? subtitles.value.data : []),
        titlesFromFeatures(features.status === 'fulfilled' ? features.value.data : [], input.language),
        {name: input.query, year: input.year, season: input.season, episode: input.episode},
    );
    if (!chosen) {
      // Nothing found because a request was refused (a throttle): say why.
      const refused = subtitles.status === 'rejected' ? subtitles : features.status === 'rejected' ? features : null;
      if (refused) {
        this.showFailure(refused.reason);
      } else {
        this.showMessage(Localize.getMessage('player_opensubtitles_noresults'));
      }
      return;
    }
    this.showTitle(chosen.best, chosen.others, input, input.language, 1).catch((e) => this.showFailure(e));
  }

  /**
   * Shows one title's subtitles, the most downloaded first, and the other titles to switch to.
   * None in the language asked for: those in every language, saying so.
   * @param {TitleCandidate} title
   * @param {Array<TitleCandidate>} others - The other titles found.
   * @param {{language: string, season: ?number, episode: ?number}} input
   * @param {string} language - The language to ask for ('' for all).
   * @param {number} page
   * @param {number} [pages] - How many pages the title has, when a page of it was clicked.
   */
  async showTitle(title, others, input, language, page, pages = 0) {
    const searchNumber = ++this.searchCount;
    this.showTitleHeader(title, others, input);
    // The bar stays while a page loads, at the page clicked: another page can be clicked
    // meanwhile, and is the one loaded.
    this.showPagesBar(title, others, input, language, page, pages);
    this.showMessage(Localize.getMessage('player_opensubtitles_searching'));

    let response;
    let everyLanguage = false;
    try {
      response = await this.request('subtitles', titleQuery(title, {language, season: input.season, episode: input.episode, page}));
      if (!response.data.length && language && page === 1) {
        response = await this.request('subtitles', titleQuery(title, {season: input.season, episode: input.episode}));
        everyLanguage = true;
      }
    } catch (e) {
      if (searchNumber === this.searchCount) {
        this.showFailure(e);
      }
      return;
    }
    if (searchNumber !== this.searchCount) {
      return;
    }

    this.subui.results.replaceChildren();
    if (!response.data.length) {
      this.showMessage(Localize.getMessage('player_opensubtitles_noresults'));
      return;
    }
    if (everyLanguage) {
      const notice = document.createElement('div');
      notice.classList.add('subtitle-search-message');
      notice.textContent = Localize.getMessage('player_opensubtitles_other_languages', [language]);
      this.subui.results.appendChild(notice);
      language = '';
    }
    response.data.forEach((item) => this.addResult(item));

    this.showPagesBar(title, others, input, language, response.page || page, response.total_pages);
  }

  /**
   * The bar of a title's pages of subtitles, none for one page.
   * @param {TitleCandidate} title
   * @param {Array<TitleCandidate>} others
   * @param {{language: string, season: ?number, episode: ?number}} input
   * @param {string} language
   * @param {number} page - The page shown.
   * @param {number} pages
   */
  showPagesBar(title, others, input, language, page, pages) {
    this.subui.pages.replaceChildren();
    if (pages > 1) {
      this.subui.pages.appendChild(createPagesBar(page, pages, (next) => {
        this.showTitle(title, others, input, language, next, pages).catch((e) => this.showFailure(e));
      }));
    }
  }

  /**
   * The title the results are for, and the other titles found, one click away.
   * @param {TitleCandidate} title
   * @param {Array<TitleCandidate>} others
   * @param {{language: string, season: ?number, episode: ?number}} input
   */
  showTitleHeader(title, others, input) {
    const header = this.subui.title;
    header.replaceChildren();
    const name = document.createElement('div');
    name.classList.add('subtitle-search-title-name');
    const episode = title.kind === 'show' && (input.season !== null || input.episode !== null) ?
      ' - ' + (input.season !== null ? 'S' + String(input.season).padStart(2, '0') : '') +
      (input.episode !== null ? 'E' + String(input.episode).padStart(2, '0') : '') : '';
    name.textContent = titleLabel(title) + episode;
    header.appendChild(name);
    if (!others.length) {
      return;
    }
    const list = document.createElement('div');
    list.classList.add('subtitle-other-titles');
    const label = document.createElement('span');
    label.textContent = Localize.getMessage('player_opensubtitles_other_titles');
    list.appendChild(label);
    others.forEach((other) => {
      const button = WebUtils.create('div', /** @type {any} */ (null), 'textbutton subtitle-other-title');
      button.textContent = titleLabel(other);
      WebUtils.setupTabIndex(button);
      button.addEventListener('click', () => {
        this.showTitle(other, [title, ...others.filter((candidate) => candidate !== other)], input, input.language, 1)
            .catch((e) => this.showFailure(e));
      });
      list.appendChild(button);
    });
    header.appendChild(list);
  }

  /**
   * How often a subtitle was downloaded, as its result says it: "1 downloads" for one.
   * @param {number} count
   * @return {string}
   */
  static downloadsText(count) {
    return count === 1 ? Localize.getMessage('player_opensubtitles_downloads_one') :
      Localize.getMessage('player_opensubtitles_downloads', [count.toLocaleString()]);
  }

  /**
   * After a failed download or at the quota, offers to open the result's page on
   * OpenSubtitles. Its address is the API's answer, which the download treats as hostile:
   * it went to tabs.create unchecked, which opens any site, and one of the extension's own
   * pages for a relative address. Only an https page on OpenSubtitles' own hosts is offered
   * (the download link's check); for any other, nothing is asked.
   * @param {SubtitleItem} item - A subtitle from the API.
   */
  static async offerResultPage(item) {
    const url = item.attributes.url;
    if (!SubtitleUtils.isOpenSubtitlesDownloadLink(url)) return;
    if (await AlertPolyfill.confirm(Localize.getMessage('player_opensubtitles_askopen'), 'question')) {
      EnvUtils.openExternalURL(url);
    }
  }

  /**
   * One subtitle of the results: its release name (which version of the video it was made
   * for), how often it was downloaded, and what kind it is. A click loads it.
   * @param {SubtitleItem} item - A subtitle from the API.
   */
  addResult(item) {
    // One result without a file to download ended the list there.
    if (!item?.attributes?.files?.length) {
      return;
    }
    const shown = describeSubtitle(item.attributes);

    const container = document.createElement('div');
    container.classList.add('subtitle-result-container');
    this.subui.results.appendChild(container);

    const lang = document.createElement('div');
    lang.classList.add('subtitle-result-lang');
    lang.textContent = shown.language;
    container.appendChild(lang);

    const text = document.createElement('div');
    text.classList.add('subtitle-result-text');
    container.appendChild(text);

    const release = document.createElement('div');
    release.classList.add('subtitle-result-title');
    release.textContent = shown.release;
    release.title = shown.release;
    text.appendChild(release);

    const meta = document.createElement('div');
    meta.classList.add('subtitle-result-meta');
    const parts = [OpenSubtitlesSearch.downloadsText(shown.downloads)];
    if (shown.fps) parts.push(`${shown.fps} fps`);
    if (shown.uploader) parts.push(shown.uploader);
    meta.textContent = parts.join(' · ');
    const badge = /** @param {string} key - Its locale message. @param {string} short */ (key, short) => {
      const element = document.createElement('span');
      element.classList.add('subtitle-result-badge');
      element.textContent = short;
      WebUtils.setLabels(element, Localize.getMessage(key));
      meta.appendChild(element);
    };
    if (shown.hearingImpaired) badge('player_opensubtitles_hearing_impaired', 'HI');
    if (shown.machine) badge('player_opensubtitles_machine_translated', 'MT');
    if (shown.trusted) badge('player_opensubtitles_trusted', '✓');
    text.appendChild(meta);

    WebUtils.setupTabIndex(container);
    container.addEventListener('click', () => this.download(item));
  }

  /**
   * Downloads a subtitle and adds it to the video.
   * @param {SubtitleItem} item - A subtitle from the API.
   */
  async download(item) {
    const details = item.attributes.feature_details || {};
    let body;
    if (item.downloading) {
      return;
    }

    item.downloading = true;
    const generation = this.downloadGeneration;

    AlertPolyfill.toast('info', Localize.getMessage('player_subtitles_addtrack_downloading'));

    try {
      let link = item.cached_download_link;
      if (!link) {
        let account = await readAccount();
        let answer = await requestDownloadLink(item, account, this.version);
        if (answer.status === 401 && account) {
          // The sign-in expired: forgotten, and this subtitle downloaded without it.
          await forgetExpired(account.token);
          account = null;
          AlertPolyfill.toast('info', Localize.getMessage('player_opensubtitles_expired'));
          answer = await requestDownloadLink(item, null, this.version);
        }
        /** @type {{link?: string, remaining?: number|null, reset_time?: string}} */
        const data = answer.response ?? {};

        if (!data.link && data.remaining !== undefined && data.remaining !== null && Number(data.remaining) <= 0) {
          item.downloading = false;
          const quota = Localize.getMessage('player_opensubtitles_quota', [data.reset_time]);
          await AlertPolyfill.alert(account ? quota : quota + ' ' + Localize.getMessage('player_opensubtitles_quota_signin'), 'warning');
          await OpenSubtitlesSearch.offerResultPage(item);
          return;
        }

        if (!data.link) {
          throw new Error('No link');
        }

        // Fetched below with the extension's host permissions: any scheme and host the
        // answer named was.
        if (!SubtitleUtils.isOpenSubtitlesDownloadLink(data.link)) {
          throw new Error('Not an OpenSubtitles download link');
        }

        item.cached_download_link = data.link;
        link = data.link;
      }

      body = (await RequestUtils.request({
        url: link,
        responseType: 'arraybuffer',

        header_commands: [
          {
            operation: 'set',
            header: 'User-Agent',
            value: 'FastStream V' + this.version,
          },
        ],
      }));

      if (body.status < 200 || body.status >= 300) {
        // OpenSubtitles' download links expire: a dead one was kept and tried again on every
        // click. The next click asks for a new one.
        item.cached_download_link = null;
        throw new Error('Bad status code');
      }

      body = SubtitleUtils.decodeSubtitleBytes(body.response, body.getResponseHeader('Content-Type'));

      if (!body) {
        throw new Error('No body');
      }
    } catch (e) {
      console.log(e);
      // Before the check below: with the search closed during the download, the result
      // stayed "downloading" and ignored every click after.
      item.downloading = false;
      if (DOMElements.subuiContainer.style.display === 'none') return;
      await AlertPolyfill.alert(Localize.getMessage('player_opensubtitles_down_alert'), 'error');
      await OpenSubtitlesSearch.offerResultPage(item);
      return;
    }

    item.downloading = false;
    // The subtitles were cleared for another video meanwhile: these were for the one
    // before, and were added to the new one, and turned on.
    if (generation !== this.downloadGeneration) {
      return;
    }
    try {
      const name = [item.attributes.uploader?.name, details.movie_name].filter(Boolean).join(' - ') || 'OpenSubtitles';
      const track = new SubtitleTrack(name, item.attributes.language);
      track.loadText(body);
      track.checkHasCues();
      this.emit(OpenSubtitlesSearchEvents.TRACK_DOWNLOADED, track);
      AlertPolyfill.toast('success', Localize.getMessage('player_subtitles_addtrack_success'));
    } catch (e) {
      AlertPolyfill.toast('error', Localize.getMessage('player_subtitles_addtrack_error'), /** @type {Error|undefined} */ (e)?.message);
    }
  }

  /**
   * Fills the search in from what the tab's title tells (MediaTitle.guessMediaInfo).
   * @param {{name?: string, year?: ?number, season?: ?number, episode?: ?number}|null|undefined} info - None
   *   leaves the search as it is.
   */
  setMediaInfo(info) {
    if (!info) {
      return;
    }

    if (info.name) {
      this.subui.search.value = info.name;
    }
    // A number is written as its digits: the field's value takes it as a string.
    this.subui.yearInput.value = /** @type {string} */ (info.year ?? '');
    this.subui.seasonInput.value = /** @type {string} */ (info.season ?? '');
    this.subui.episodeInput.value = /** @type {string} */ (info.episode ?? '');
  }

  /**
   * @param {string} value - A language code.
   */
  setLanguageInputValue(value) {
    this.subui.languageInput.value = value;
  }
}
