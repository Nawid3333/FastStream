// @ts-check
import {VideoSource} from '../VideoSource.mjs';
import {PlayerModes} from '../enums/PlayerModes.mjs';
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {Localize} from '../modules/Localize.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {InterfaceUtils} from '../utils/InterfaceUtils.mjs';
import {URLUtils} from '../utils/URLUtils.mjs';
import {WebUtils} from '../utils/WebUtils.mjs';
import {DOMElements} from './DOMElements.mjs';
import {createDropdown} from './components/Dropdown.mjs';

/**
 * A source's row in the list (setupSourceListing).
 * @typedef {{container: HTMLElement, url: HTMLInputElement, mode: HTMLElement,
 *     headersBtn: HTMLElement, setBtn: HTMLElement, deleteBtn: HTMLElement}} SourceListing
 */

/**
 * A source in the list, with its row (setupSourceListing).
 * @typedef {VideoSource & {sourceBrowserElements: SourceListing, loading?: boolean}} ListedSource
 *   loading: its Play was clicked and the player is still being set up with it.
 */

export class SourcesBrowser {
  /** @param {import('../FastStreamClient.mjs').FastStreamClient} client */
  constructor(client) {
    this.client = client;

    /** @type {Array<ListedSource>} */
    this.sources = [];
    this.setupUI();
    this.addSource(new VideoSource('', null, PlayerModes.AUTO), true);
  }

  /**
   * Lists a source, unless the same one is listed already.
   * @param {VideoSource} source
   * @param {boolean} [force=false] - Lists it even so.
   * @return {VideoSource} The one listed: the same source listed before, or this one.
   */
  addSource(source, force = false) {
    const existing = this.sources.find((s) => s.equals(source));
    if (existing && !force) {
      return existing;
    }

    // Its row is made next, before anything reads the list (setupSourceListing).
    this.sources.push(/** @type {ListedSource} */ (source));

    this.setupSourceListing(/** @type {ListedSource} */ (source));
    this.updateSources();

    return source;
  }

  /** @param {ListedSource} source - Given its row here: nothing reads it before. */
  setupSourceListing(source) {
    /** @type {HTMLTextAreaElement} */
    // eslint-disable-next-line prefer-const
    let headersInput;
    const sourceContainer = WebUtils.create('div', /** @type {any} */ (null), 'linkui-source');
    /** @type {{sourcesList: HTMLElement}} */ (this.linkui).sourcesList.insertBefore(sourceContainer, /** @type {{sourcesList: HTMLElement}} */ (this.linkui).sourcesList.firstChild);

    const sourceURL = /** @type {HTMLInputElement} */ (WebUtils.create('input', /** @type {any} */ (null), 'text_input linkui-source-url'));
    sourceURL.value = source.url;
    sourceURL.placeholder = Localize.getMessage('player_source_url_placeholder');
    sourceURL.ariaLabel = sourceURL.placeholder;
    sourceURL.addEventListener('input', (e) => {
      source.url = sourceURL.value;
      source.identifier = URLUtils.mediaIdentifier(source.url);
      this.updateSources();
    });
    sourceContainer.appendChild(sourceURL);

    /** @type {Object<string, string>} Each mode's name by its PlayerModes value. */
    const modes = {};

    if (source.mode === PlayerModes.AUTO) {
      modes[PlayerModes.AUTO] = Localize.getMessage('player_source_autodetect');
    }

    modes[PlayerModes.DIRECT] = Localize.getMessage('player_source_direct');
    modes[PlayerModes.ACCELERATED_MP4] = Localize.getMessage('player_source_accelmp4');
    modes[PlayerModes.ACCELERATED_HLS] = Localize.getMessage('player_source_accelhls');
    modes[PlayerModes.ACCELERATED_DASH] = Localize.getMessage('player_source_acceldash');
    if (EnvUtils.isExtension()) {
      modes[PlayerModes.ACCELERATED_VM] = Localize.getMessage('player_source_accelvm');
    }

    const sourceMode = createDropdown(source.mode, Localize.getMessage('player_source_mode'), modes, (val) => {
      source.mode = val;
      this.updateSources();
    });

    sourceMode.classList.add('linkui-source-mode');
    sourceContainer.appendChild(sourceMode);

    // Auto takes the mode from the address: when the field is left, or at Play with the field still being typed in
    // (a tap on Play need not leave it).
    const pickMode = () => {
      if (source.mode !== PlayerModes.AUTO) return;
      source.mode = URLUtils.getModeFromURL(source.url);
      const options = /** @type {HTMLElement[]} */ (Array.from(sourceMode.children[1].children));
      options.find((el) => el.dataset.val === source.mode)?.click();
      options.find((el) => el.dataset.val === PlayerModes.AUTO)?.remove();
    };

    // The address as typed or pasted: its mode, and a copied link's headers and mode (VideoSource.toCopyURL), read
    // when the field is left and again at Play. Twice is harmless: the second finds nothing left to read.
    const applyAddress = () => {
      pickMode();
      source.parseHeadersParam();
      sourceHeadersBtn.textContent = Localize.getMessage('player_source_headerbtn', [Object.keys(source.headers).length]);
      headersInput.value = URLUtils.objToHeadersString(source.headers);
      /** @type {HTMLElement[]} */ (Array.from(sourceMode.children[1].children)).find((el) => el.dataset.val === source.mode)?.click();
      sourceURL.value = source.url;
    };

    sourceURL.addEventListener('change', applyAddress);

    sourceURL.addEventListener('keydown', (e) => {
      // Escape goes on to the player, which closes this window (escapeAll).
      if (e.key !== 'Escape') e.stopPropagation();
    });

    const sourceHeadersBtn = WebUtils.create('div', /** @type {any} */ (null), 'linkui-source-headers-button');
    sourceHeadersBtn.textContent = Localize.getMessage('player_source_headerbtn', [Object.keys(source.headers).length]);
    sourceHeadersBtn.title = Localize.getMessage('player_source_headerbtn_label');

    if (EnvUtils.isExtension()) {
      sourceHeadersBtn.addEventListener('click', (e) => {
        if (headersInput.style.display === 'none') {
          headersInput.style.display = '';
          sourceHeadersBtn.classList.add('active');
        } else {
          headersInput.style.display = 'none';
          sourceHeadersBtn.classList.remove('active');
        }
      });
    } else {
      sourceHeadersBtn.textContent = Localize.getMessage('player_source_headerbtn_disabled');
    }

    WebUtils.setupTabIndex(sourceHeadersBtn);
    sourceContainer.appendChild(sourceHeadersBtn);

    const sourceCopyBtn = WebUtils.create('div', /** @type {any} */ (null), 'linkui-source-copy-button');
    sourceCopyBtn.textContent = Localize.getMessage('player_source_copybtn');
    sourceCopyBtn.title = Localize.getMessage('player_source_copybtn_label');
    sourceCopyBtn.addEventListener('click', async (e) => {
      let copyURL = '';
      try {
        // With its headers, but not its login ones (VideoSource.toCopyURL).
        copyURL = source.toCopyURL().toString();
      } catch (e) {
      }
      // Nothing to copy: the clipboard was emptied, and the button said "Copied".
      if (!copyURL) return;

      await WebUtils.copyText(copyURL, DOMElements.playerContainer);

      sourceCopyBtn.textContent = Localize.getMessage('player_source_copybtn_copied');
      setTimeout(() => {
        sourceCopyBtn.textContent = Localize.getMessage('player_source_copybtn');
      }, 1000);
    });
    WebUtils.setupTabIndex(sourceCopyBtn);
    sourceContainer.appendChild(sourceCopyBtn);


    const sourceSetBtn = WebUtils.create('div', /** @type {any} */ (null), 'linkui-source-set-button');
    sourceSetBtn.textContent = Localize.getMessage('player_source_playbtn');
    sourceSetBtn.addEventListener('click', async (e) => {
      // Check if source url is empty
      if (!source.url) {
        return;
      }

      applyAddress();

      // On the source, not the button: the list drawn again meanwhile (a character typed in
      // another row) took the button's mark away, and a second click set the source up twice.
      if (source.loading) return;
      source.loading = true;
      sourceSetBtn.classList.add('loading');
      sourceSetBtn.textContent = Localize.getMessage('player_source_playbtn_loading');
      try {
        await this.client.setSource(source);
      } catch (e) {
        // The list is drawn again either way, or the button stays on "Loading...".
        console.warn('Could not play the source', e);
        source.loading = false;
        this.updateSources();
        return;
      }
      source.loading = false;
      this.updateSources();
      this.client.play().catch((e) => console.warn('Could not play', e));
    });
    WebUtils.setupTabIndex(sourceSetBtn);
    sourceContainer.appendChild(sourceSetBtn);

    const sourceDeleteBtn = WebUtils.create('div', /** @type {any} */ (null), 'linkui-source-delete-button');
    sourceDeleteBtn.textContent = Localize.getMessage('player_source_deletebtn');
    sourceDeleteBtn.addEventListener('click', (e) => {
      sourceContainer.remove();
      const ind = this.sources.indexOf(source);
      if (ind === -1) return;
      this.sources.splice(ind, 1);
      this.updateSources();
    });
    WebUtils.setupTabIndex(sourceDeleteBtn);
    sourceContainer.appendChild(sourceDeleteBtn);

    headersInput = /** @type {HTMLTextAreaElement} */ (WebUtils.create('textarea', /** @type {any} */ (null), 'text_input linkui-source-headers'));
    headersInput.setAttribute('autocapitalize', 'off');
    headersInput.setAttribute('autocomplete', 'off');
    headersInput.setAttribute('autocorrect', 'off');
    headersInput.setAttribute('spellcheck', 'false');
    headersInput.name = Localize.getMessage('player_source_headers_label');
    headersInput.placeholder = Localize.getMessage('player_source_headers_placeholder');
    headersInput.ariaLabel = headersInput.placeholder;
    headersInput.value = URLUtils.objToHeadersString(source.headers);
    headersInput.addEventListener('input', (e) => {
      if (URLUtils.validateHeadersString(headersInput.value)) {
        headersInput.classList.remove('invalid');
      } else {
        headersInput.classList.add('invalid');
      }

      source.headers = URLUtils.headersStringToObj(headersInput.value);
      sourceHeadersBtn.textContent = Localize.getMessage('player_source_headerbtn', [Object.keys(source.headers).length]);
      this.updateSources();
    });

    headersInput.addEventListener('change', (e) => {
      if (URLUtils.validateHeadersString(headersInput.value)) {
        source.headers = URLUtils.headersStringToObj(headersInput.value);
        headersInput.value = URLUtils.objToHeadersString(source.headers);
      }
    });

    headersInput.addEventListener('keydown', (e) => {
      // Escape goes on to the player, which closes this window (escapeAll).
      if (e.key !== 'Escape') e.stopPropagation();
    });

    headersInput.style.display = 'none';
    sourceContainer.appendChild(headersInput);

    source.sourceBrowserElements = {
      container: sourceContainer,
      url: sourceURL,
      mode: sourceMode,
      headersBtn: sourceHeadersBtn,
      setBtn: sourceSetBtn,
      deleteBtn: sourceDeleteBtn,
    };
  }

  updateSources() {
    let sourceLen = 0;
    this.sources.forEach((source) => {
      if (source.url) {
        sourceLen++;
      }
    });

    if (sourceLen === 0) {
      /** @type {{sourcesFound: HTMLElement}} */ (this.linkui).sourcesFound.textContent = Localize.getMessage('player_source_nonelisted');
    } else if (sourceLen === 1) {
      /** @type {{sourcesFound: HTMLElement}} */ (this.linkui).sourcesFound.textContent = Localize.getMessage('player_source_onelisted');
    } else {
      /** @type {{sourcesFound: HTMLElement}} */ (this.linkui).sourcesFound.textContent = Localize.getMessage('player_source_multilisted', [sourceLen]);
    }
    this.sources.forEach((source) => {
      // Still being set up: it keeps its "Loading...".
      if (source.loading) return;
      source.sourceBrowserElements.setBtn.classList.remove('loading');
      if (this.client.source && this.client.source.equals(source)) {
        source.sourceBrowserElements.container.classList.add('active');
        source.sourceBrowserElements.setBtn.textContent = Localize.getMessage('player_source_playbtn_playing');
      } else {
        source.sourceBrowserElements.container.classList.remove('active');
        source.sourceBrowserElements.setBtn.textContent = Localize.getMessage('player_source_playbtn');
      }
    });
  }

  openUI() {
    InterfaceUtils.closeWindows();
    InterfaceUtils.showWindow(DOMElements.linkuiContainer);
    WebUtils.setLabels(DOMElements.linkButton, Localize.getMessage('player_sourcesbrowser_close_label'));
  }

  closeUI() {
    InterfaceUtils.hideWindow(DOMElements.linkuiContainer);
    WebUtils.setLabels(DOMElements.linkButton, Localize.getMessage('player_sourcesbrowser_open_label'));
  }

  isOpen() {
    return DOMElements.linkuiContainer.style.display !== 'none';
  }

  setupUI() {
    DOMElements.linkButton.addEventListener('click', (e) => {
      if (!this.isOpen()) {
        this.openUI();
      } else {
        this.closeUI();
      }
      e.stopPropagation();
    });

    WebUtils.setupTabIndex(DOMElements.linkButton);

    DOMElements.linkuiContainer.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    DOMElements.linkuiContainer.addEventListener('keyup', (e) => {
      e.stopPropagation();
    });

    const closeBtn = /** @type {HTMLElement} */ (DOMElements.linkuiContainer.getElementsByClassName('close_button')[0]);
    closeBtn.addEventListener('click', (e) => {
      this.closeUI();
    });
    WebUtils.setupTabIndex(closeBtn);

    this.linkui = /** @type {{sourcesFound: HTMLElement, addNewButton: HTMLElement, clearButton: HTMLElement, sourcesList: HTMLElement}} */ ({});

    const contentContainer = DOMElements.linkuiContainer.getElementsByClassName('content_container')[0];

    this.linkui.sourcesFound = WebUtils.create('div', /** @type {any} */ (null), 'linkui-sources-found');
    this.linkui.sourcesFound.textContent = Localize.getMessage('player_source_nonelisted');
    contentContainer.appendChild(this.linkui.sourcesFound);

    this.linkui.addNewButton = WebUtils.create('div', /** @type {any} */ (null), 'linkui-addnew-button');
    this.linkui.addNewButton.textContent = Localize.getMessage('player_source_addbtn');
    WebUtils.setupTabIndex(this.linkui.addNewButton);
    contentContainer.appendChild(this.linkui.addNewButton);


    this.linkui.addNewButton.addEventListener('click', (e) => {
      this.addSource(new VideoSource('', null, PlayerModes.AUTO), true);
    });


    this.linkui.clearButton = WebUtils.create('div', /** @type {any} */ (null), 'linkui-clear-button');
    this.linkui.clearButton.textContent = Localize.getMessage('player_source_clearbtn');
    WebUtils.setupTabIndex(this.linkui.clearButton);
    contentContainer.appendChild(this.linkui.clearButton);

    this.linkui.clearButton.addEventListener('click', (e) => {
      this.sources.length = 0;
      /** @type {HTMLElement} */ (/** @type {{sourcesList: HTMLElement}} */ (this.linkui).sourcesList).replaceChildren();
      this.updateSources();
      if (EnvUtils.isExtension()) {
        // The player's list is a mirror of the background's per-frame store;
        // without this the store re-pushes its copy on the next detected
        // request and the clear visibly undoes itself.
        chrome.runtime.sendMessage({
          type: MessageTypes.CLEAR_SOURCES,
        });
      }
    });

    this.linkui.sourcesList = WebUtils.create('div', /** @type {any} */ (null), 'linkui-sources-list');
    contentContainer.appendChild(this.linkui.sourcesList);
  }
}
