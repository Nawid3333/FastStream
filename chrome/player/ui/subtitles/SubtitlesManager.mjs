// @ts-check
import {EventEmitter} from '../../modules/eventemitter.mjs';
import {Localize} from '../../modules/Localize.mjs';
import {WebVTT} from '../../modules/vtt.mjs';
import {isTextEntryTarget} from '../../options/KeybindUtils.mjs';
import {SubtitleTrack} from '../../SubtitleTrack.mjs';
import {AlertPolyfill} from '../../utils/AlertPolyfill.mjs';
import {RequestUtils} from '../../utils/RequestUtils.mjs';
import {subtitleRequestOptions} from '../../utils/SubtitleFetch.mjs';
import {SubtitleSyncUtils} from '../../utils/SubtitleSyncUtils.mjs';
import {SubtitleUtils} from '../../utils/SubtitleUtils.mjs';
import {Utils} from '../../utils/Utils.mjs';
import {WebUtils} from '../../utils/WebUtils.mjs';
import {DOMElements} from '../DOMElements.mjs';
import {PressTracker} from '../PressTracker.mjs';
import {OpenSubtitlesSearch, OpenSubtitlesSearchEvents} from './OpenSubtitlesSearch.mjs';
import {nextTrack} from './SubtitleCycle.mjs';
import {SubtitlesSettingsManager, SubtitlesSettingsManagerEvents} from './SubtitlesSettingsManager.mjs';
import {SubtitleSyncer} from './SubtitleSyncer.mjs';

export class SubtitlesManager extends EventEmitter {
  /** @param {import('../../FastStreamClient.mjs').FastStreamClient} client */
  constructor(client) {
    super();
    this.client = client;
    this.subtitleDownloadController = new AbortController();

    /** @type {Array<SubtitleTrack>} */
    this.tracks = [];
    /** @type {Array<SubtitleTrack>} The tracks shown, in the order they were switched on. */
    this.activeTracks = [];
    this.isTestSubtitleActive = false;

    /** @type {Array<{trackElement: HTMLDivElement, update: () => void}>} A row by track. */
    this.subtitleTrackListElements = [];
    // Each active track's box on the video, in the tracks' order.
    // Each in a wrapper of its own; a box keeps the filler shown while no cue is (renderSubtitles).
    /** @type {Array<HTMLElement & {fillerCue?: HTMLElement}>} */
    this.subtitleTrackDisplayElements = [];

    this.settingsManager = new SubtitlesSettingsManager();
    this.settingsManager.on(SubtitlesSettingsManagerEvents.SETTINGS_CHANGED, this.onSettingsChanged.bind(this));
    this.settingsManager.loadSettings();

    this.openSubtitlesSearch = new OpenSubtitlesSearch(client.version);
    this.openSubtitlesSearch.on(OpenSubtitlesSearchEvents.TRACK_DOWNLOADED, this.onSubtitleTrackDownloaded.bind(this));

    this.subtitleSyncer = new SubtitleSyncer(client);

    this.setupUI();
  }

  /**
   * Lists a track, and shows it if it is the best one in the default language.
   * @param {SubtitleTrack} subtitleTrack
   * @param {boolean} [autoset=false] - Whether it may be shown by itself (with
   *     autoEnableBestSubtitles): it came with a source the player set itself.
   * @return {SubtitleTrack} The track listed: the same one listed before, or this one.
   */
  loadTrackAndActivateBest(subtitleTrack, autoset = false) {
    const listed = this.tracks.find((track) => track.equals(subtitleTrack));
    // Listed by its name alone before: it may be shown now that its text is there.
    const filled = !!listed?.readText && !subtitleTrack.readText;
    const returnedTrack = this.addTrack(subtitleTrack);
    if (returnedTrack !== subtitleTrack && !filled) {
      return returnedTrack;
    }
    subtitleTrack = returnedTrack;

    const defLang = this.settingsManager.getSettings().defaultLanguage;
    if (autoset && this.activeTracks.length <= 1 && this.client.options.autoEnableBestSubtitles) {
      if (Localize.getLanguageMatchLevel(subtitleTrack.language, defLang) > 0) {
        // check if active tracks exist with same language
        const existingActive = this.activeTracks.find((t) => {
          return t.language && subtitleTrack.language && t.language.substring(0, defLang.length) === defLang;
        });
        if (!existingActive) {
          this.activateTrack(subtitleTrack);
        } else {
          // Check if existing has "auto" in label, if new one doesn't, prefer new one
          if (existingActive.label && existingActive.label.toLowerCase().includes('auto') &&
              subtitleTrack.label && !subtitleTrack.label.toLowerCase().includes('auto')) {
            this.deactivateTrack(existingActive);
            this.activateTrack(subtitleTrack);
          }
        }
      }
    }

    return returnedTrack;
  }

  /**
   * @param {SubtitleTrack} track
   * @return {SubtitleTrack} The track listed: the same one listed before, or this one.
   */
  addTrack(track) {
    const existing = this.tracks.find((t) => t.equals(track));
    if (existing) {
      // Listed by its name before, and read since.
      if (existing.readText && !track.readText) {
        existing.fill(track);
        this.updateTrackList();
      }
      return existing;
    }

    this.tracks.push(track);

    this.updateTrackList();
    this.client.interfaceController.showControlBar();
    this.client.interfaceController.queueControlsHide(1000);

    return track;
  }

  /**
   * @param {SubtitleTrack} track - One of the tracks listed.
   * @return {Promise<boolean>} Whether it has its text: one of a page's long list gets it when it is first used.
   */
  async readTrack(track) {
    if (!track.readText) return true;
    try {
      await track.ready();
      this.updateTrackList();
      return true;
    } catch (e) {
      // Cleared meanwhile: nobody waits for it.
      if (this.tracks.includes(track)) {
        AlertPolyfill.toast('error', Localize.getMessage('player_subtitles_addtrack_error'), /** @type {Error|undefined} */ (e)?.message);
        this.deactivateTrack(track);
      }
      return false;
    }
  }

  /** @param {SubtitleTrack} track - One of the tracks listed. */
  activateTrack(track) {
    if (this.tracks.indexOf(track) === -1) {
      console.error('Cannot activate track that is not loaded', track);
      return;
    }

    if (this.activeTracks.indexOf(track) === -1) {
      this.activeTracks.push(track);
      this.updateTrackList();
    }
  }

  /** @param {SubtitleTrack} track */
  deactivateTrack(track) {
    const ind = this.activeTracks.indexOf(track);
    if (ind !== -1) {
      this.activeTracks.splice(ind, 1);
      this.updateTrackList();
    }
  }

  toggleSubtitles() {
    if (this.activeTracks.length === 0) {
      // Only the remembered tracks that are still loaded: a track list cleared for a new
      // video, or a track removed, left the first press after it turning on nothing.
      const remembered = (this.lastActiveTracks || []).filter((track) => this.tracks.includes(track));
      this.lastActiveTracks = null;
      if (remembered.length > 0) {
        remembered.forEach((track) => {
          this.activateTrack(track);
        });
      } else if (this.tracks.length > 0) {
        this.activateTrack(this.tracks[0]);
      }
    } else {
      this.lastActiveTracks = this.activeTracks.slice();
      this.activeTracks.length = 0;
      this.updateTrackList();
    }
  }

  cycleSubtitles() {
    const next = nextTrack(this.tracks, this.activeTracks);
    this.activeTracks.length = 0;
    if (next) {
      this.activeTracks.push(next);
    }
    this.updateTrackList();
  }

  /** @return {string} What the subtitles key shows (OnScreenDisplay): the tracks on, or off. */
  describeActive() {
    if (this.tracks.length === 0) {
      return Localize.getMessage('player_subtitles_osd_none');
    }
    if (this.activeTracks.length === 0) {
      return Localize.getMessage('player_subtitles_osd_off');
    }
    return Localize.getMessage('player_subtitles_osd_on', [this.activeTracks.map((track) => this.trackName(track)).join(', ')]);
  }

  /**
   * @param {SubtitleTrack} track - One of the tracks listed.
   * @return {string} Its language and label, as the menu lists it.
   */
  trackName(track) {
    return (track.language ? ('(' + track.language + ') ') : '') +
      (track.label || Localize.getMessage('player_subtitles_track_numbered', [String(this.tracks.indexOf(track) + 1)]));
  }

  clearTracks() {
    this.openSubtitlesSearch.dropPendingDownloads();
    this.subtitleDownloadController.abort();
    this.subtitleDownloadController = new AbortController();
    this.tracks.length = 0;
    this.activeTracks.length = 0;
    this.updateTrackList();
    this.subtitleSyncer.stop();
  }

  /** @param {SubtitleTrack} track */
  removeTrack(track) {
    let ind = this.tracks.indexOf(track);
    if (ind !== -1) this.tracks.splice(ind, 1);
    ind = this.activeTracks.indexOf(track);
    if (ind !== -1) this.activeTracks.splice(ind, 1);
    this.updateTrackList();
    this.subtitleSyncer.toggleTrack(track, true);
  }

  /** @param {import('./SubtitlesSettingsManager.mjs').SubtitlesSettings} settings */
  onSettingsChanged(settings) {
    // Only when the default language changes: any other setting (the font size) put it back
    // over a language typed into the search.
    const first = this.lastDefaultLanguage === undefined;
    if (settings.defaultLanguage !== this.lastDefaultLanguage) {
      /** @type {string|undefined} The default language last applied; none before the first settings. */
      this.lastDefaultLanguage = settings.defaultLanguage;
      // The first time (the player starting) only into an empty field: a language the last
      // search used, restored from the session, stays.
      if (!first || !this.openSubtitlesSearch.subui.languageInput.value) {
        this.openSubtitlesSearch.setLanguageInputValue(settings.defaultLanguage);
      }
    }
    this.refreshSubtitleStyles();
    this.renderSubtitles();
  }

  /** @param {SubtitleTrack} track - One OpenSubtitles gave. */
  onSubtitleTrackDownloaded(track) {
    this.activateTrack(this.addTrack(track));
  }

  /** @param {MouseEvent|KeyboardEvent} e - A click, or Enter on the button. */
  onCaptionsButtonInteract(e) {
    if (e.shiftKey) {
      this.openSubtitlesSearch.toggleUI();
      e.stopPropagation();
      return;
    }

    if (!this.isOpen()) {
      this.openUI();
    } else {
      this.closeUI();
    }
    e.stopPropagation();
  }

  closeUI() {
    if (DOMElements.subtitlesMenu.style.display === 'none') {
      return false;
    }
    DOMElements.subtitlesMenu.style.display = 'none';
    WebUtils.setExpanded(DOMElements.subtitles, false);
    // Opened again, it showed the settings it was closed on, not the list of tracks.
    this.settingsManager.closeUI();
    this.updateButton();
    return true;
  }

  openUI() {
    this.emit('open', {
      target: DOMElements.subtitles,
    });
    DOMElements.subtitlesMenu.style.display = '';
    WebUtils.setExpanded(DOMElements.subtitles, true);
    this.updateButton();
  }

  isOpen() {
    return DOMElements.subtitlesMenu.style.display !== 'none';
  }

  /** Shows how many tracks are listed on the menu's button, none as no number, and in its label. */
  updateButton() {
    const label = Localize.getMessage(this.isOpen() ? 'player_subtitlesmenu_close_label' : 'player_subtitlesmenu_open_label');
    // From one on: subtitles are off until chosen.
    WebUtils.setCount(DOMElements.subtitles, DOMElements.subtitlesBanner, label, this.tracks.length, 1);
  }

  /**
   * Downloads a subtitle file and turns it on, for this video: one that came meanwhile does
   * not get it.
   * @param {string} url
   */
  addTrackFromUrl(url) {
    const generation = this.openSubtitlesSearch.downloadGeneration;
    AlertPolyfill.toast('info', Localize.getMessage('player_subtitles_addtrack_downloading'));
    // requestSimple's callback: what failed, if anything; the answer, none when the
    // request threw; the body, an ArrayBuffer here, false on a failure.
    RequestUtils.requestSimple({url, ...subtitleRequestOptions(this.subtitleDownloadController.signal)}, (/** @type {Error|undefined} */ err, /** @type {import('../../utils/RequestUtils.mjs').RequestResult|undefined} */ req, /** @type {ArrayBuffer|false} */ body) => {
      if (generation !== this.openSubtitlesSearch.downloadGeneration) return;
      if (!err && body) {
        try {
          const track = new SubtitleTrack(Localize.getMessage('player_subtitles_url_track'), null);
          // No error: the request answered.
          track.loadText(SubtitleUtils.decodeSubtitleBytes(body, /** @type {import('../../utils/RequestUtils.mjs').RequestResult} */ (req).getResponseHeader('Content-Type')));
          // A web page (a login, an error page) added an empty track, and said "added".
          track.checkHasCues();

          this.activateTrack(this.addTrack(track));

          AlertPolyfill.toast('success', Localize.getMessage('player_subtitles_addtrack_success'));
        } catch (e) {
          AlertPolyfill.toast('error', Localize.getMessage('player_subtitles_addtrack_error'), /** @type {Error|undefined} */ (e)?.message);
        }
      } else {
        AlertPolyfill.toast('error', Localize.getMessage('player_subtitles_addtrack_error'), err?.message);
      }
    });
  }

  setupUI() {
    DOMElements.subtitles.addEventListener('click', this.onCaptionsButtonInteract.bind(this));
    DOMElements.subtitles.tabIndex = 0;

    // Enter (Shift+Enter the subtitle search, as a Shift+click) and Space, as the other
    // buttons have them: Space played or paused the video instead.
    WebUtils.setupKeyPress(DOMElements.subtitles, (e) => this.onCaptionsButtonInteract(e));

    DOMElements.subtitlesOptionsTestButton.addEventListener('click', (e) => {
      this.isTestSubtitleActive = !this.isTestSubtitleActive;
      if (this.isTestSubtitleActive) {
        DOMElements.subtitlesOptionsTestButton.textContent = Localize.getMessage('player_subtitlesmenu_testbtn_stop');
        DOMElements.playerContainer.style.backgroundImage = 'linear-gradient(to right, black, white)';
      } else {
        DOMElements.subtitlesOptionsTestButton.textContent = Localize.getMessage('player_subtitlesmenu_testbtn');
        DOMElements.playerContainer.style.backgroundImage = '';
      }

      this.renderSubtitles();
    });
    WebUtils.setupTabIndex(DOMElements.subtitlesOptionsTestButton);

    const filechooser = document.createElement('input');
    filechooser.type = 'file';
    filechooser.style.display = 'none';
    filechooser.accept = '.vtt, .srt, .ttml, .dfxp, .xml';
    filechooser.ariaHidden = /** @type {any} */ (true);
    filechooser.ariaLabel = Localize.getMessage('player_subtitlesmenu_uploadbtn');

    filechooser.addEventListener('change', () => {
      const files = filechooser.files;
      if (!files || !files[0]) return;
      const file = files[0];
      const name = file.name;

      // A file that is no subtitles, or one that failed to parse, vanished without a word:
      // the URL and OpenSubtitles paths say so.
      file.arrayBuffer().then((bytes) => {
        const track = new SubtitleTrack(name, null);
        track.loadText(SubtitleUtils.decodeSubtitleBytes(bytes));
        track.checkHasCues();

        // On, as a downloaded one is: it was only listed, and nothing showed.
        this.activateTrack(this.addTrack(track));
        // As the URL path says: nothing else showed that the file was taken.
        AlertPolyfill.toast('success', Localize.getMessage('player_subtitles_addtrack_success'));
      }).catch((e) => {
        AlertPolyfill.toast('error', Localize.getMessage('player_subtitles_addtrack_error'), e?.message);
      });
      // Picking the file the input still holds fires no change, so the same file could not
      // be added again (after removing it, say).
      filechooser.value = '';
    });
    DOMElements.playerContainer.appendChild(filechooser);

    const filebutton = document.createElement('div');
    filebutton.classList.add('subtitle-menu-option');
    WebUtils.setupTabIndex(filebutton);
    filebutton.textContent = Localize.getMessage('player_subtitlesmenu_uploadbtn');

    filebutton.addEventListener('click', (e) => {
      filechooser.click();
    });
    DOMElements.subtitlesView.appendChild(filebutton);

    const urlbutton = document.createElement('div');
    urlbutton.classList.add('subtitle-menu-option');
    urlbutton.textContent = Localize.getMessage('player_subtitlesmenu_urlbtn');
    WebUtils.setupTabIndex(urlbutton);
    urlbutton.addEventListener('click', async (e) => {
      const url = await AlertPolyfill.prompt(Localize.getMessage('player_subtitlesmenu_urlprompt'), '', undefined, 'url');

      if (url) this.addTrackFromUrl(url);
    });

    DOMElements.subtitlesView.appendChild(urlbutton);

    const internetbutton = document.createElement('div');
    internetbutton.textContent = Localize.getMessage('player_subtitlesmenu_searchbtn');
    internetbutton.classList.add('subtitle-menu-option');
    internetbutton.classList.add('disable-when-mini');
    WebUtils.setupTabIndex(internetbutton);
    internetbutton.addEventListener('click', (e) => {
      this.openSubtitlesSearch.toggleUI();
    });
    DOMElements.subtitlesView.appendChild(internetbutton);

    const clearbutton = document.createElement('div');
    clearbutton.textContent = Localize.getMessage('player_subtitlesmenu_clearbtn');
    WebUtils.setupTabIndex(clearbutton);
    clearbutton.classList.add('subtitle-menu-option');

    clearbutton.addEventListener('click', (e) => {
      this.clearTracks();
    });
    DOMElements.subtitlesView.appendChild(clearbutton);

    const optionsbutton = document.createElement('div');
    optionsbutton.classList.add('subtitle-menu-option');
    optionsbutton.textContent = Localize.getMessage('player_subtitlesmenu_settingsbtn');
    WebUtils.setupTabIndex(optionsbutton);

    optionsbutton.addEventListener('click', (e) => {
      this.settingsManager.openUI();
    });

    WebUtils.setupTabIndex(DOMElements.subtitlesOptionsBackButton);

    DOMElements.subtitlesView.appendChild(optionsbutton);

    DOMElements.subtitlesMenu.addEventListener('click', (e) => {
      e.stopPropagation();
    });

    window.addEventListener('resize', () => {
      this.checkTrackBounds();
    });

    DOMElements.subtitlesMenu.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });

    DOMElements.subtitlesMenu.addEventListener('mouseup', (e) => {
      e.stopPropagation();
    });
  }

  /**
   * Makes a track's row in the subtitles menu.
   * @param {number} i - The track's place in the list.
   */
  createTrackEntryElements(i) {
    const trackElement = document.createElement('div');
    trackElement.classList.add('subtitle-track-element');

    trackElement.addEventListener('click', (e) => {
      const track = this.tracks[i];
      const ind = this.activeTracks.indexOf(track);
      if (ind !== -1) {
        this.deactivateTrack(track);
      } else {
        this.activateTrack(track);
      }
      e.stopPropagation();
    });

    WebUtils.setupTabIndex(trackElement);

    const trackName = document.createElement('div');
    trackElement.appendChild(trackName);
    trackName.classList.add('subtitle-track-name');

    const resyncTool = document.createElement('div');
    resyncTool.title = Localize.getMessage('player_subtitlesmenu_resynctool_label');
    resyncTool.className = 'fluid_button fluid_button_wand subtitle-resync-tool subtitle-tool';
    trackElement.appendChild(resyncTool);
    // svg use
    const svgIconHourglass = WebUtils.createSVGIcon('assets/fluidplayer/static/icons.svg#hourglass');
    resyncTool.appendChild(svgIconHourglass);

    resyncTool.addEventListener('click', async (e) => {
      e.stopPropagation();
      const track = this.tracks[i];
      if (await this.readTrack(track) && this.tracks.includes(track)) this.subtitleSyncer.toggleTrack(track);
    }, true);

    const downloadTrack = document.createElement('div');
    downloadTrack.title = Localize.getMessage('player_subtitlesmenu_savetool_label');
    downloadTrack.className = 'fluid_button fluid_button_download subtitle-download-tool subtitle-tool';

    // svg use
    const svgIconDownload = WebUtils.createSVGIcon('assets/fluidplayer/static/icons.svg#download');
    downloadTrack.appendChild(svgIconDownload);

    trackElement.appendChild(downloadTrack);

    downloadTrack.addEventListener('click', async (e) => {
      e.stopPropagation();
      // Taken now: the prompt below waits, and tracks that changed meanwhile (a new video)
      // had another track saved under this one's name, or an emptied list threw.
      const track = this.tracks[i];
      // The track's name, as its tooltip has it: the row shows it cut to 30 characters and,
      // with more than one track on, after its place ("1: "). Suggested and typed alike as a
      // file name (SubtitleUtils.downloadName).
      const suggestedName = SubtitleUtils.downloadName((trackName.title || trackElement.textContent).replaceAll(' ', '_'));
      if (!track || !await this.readTrack(track)) {
        return;
      }
      // Asked in a private window too: a Firefox save lands straight in the download
      // directory under whatever name is passed, as SaveManager says.
      const typed = await AlertPolyfill.prompt(Localize.getMessage('player_filename_prompt'), suggestedName);
      const dlname = typed && SubtitleUtils.downloadName(typed);

      if (!dlname) {
        return;
      }

      const srt = SubtitleUtils.cuesToSrt(track.cues);
      const blob = new Blob([srt], {
        type: 'text/plain',
      });
      const url = window.URL.createObjectURL(blob);
      Utils.revokeWhenDownloaded(url, await Utils.downloadURL(url, dlname + '.srt'));
    }, true);

    const removeTrack = document.createElement('div');
    removeTrack.classList.add('subtitle-remove-tool');
    removeTrack.classList.add('subtitle-tool');
    removeTrack.title = Localize.getMessage('player_subtitlesmenu_removetool_label');
    trackElement.appendChild(removeTrack);

    removeTrack.addEventListener('click', (e) => {
      this.removeTrack(this.tracks[i]);
      e.stopPropagation();
    }, true);


    const shiftLTrack = document.createElement('div');
    shiftLTrack.classList.add('subtitle-shiftl-tool');
    shiftLTrack.classList.add('subtitle-tool');
    shiftLTrack.title = Localize.getMessage('player_subtitlesmenu_shifttool_label', ['-0.2']);
    trackElement.appendChild(shiftLTrack);

    shiftLTrack.addEventListener('click', (e) => {
      this.tracks[i].shift(-0.2);
      this.renderSubtitles();
      // The shift so far, not the click's: five clicks said "-0.2" five times.
      this.client.interfaceController.setStatusMessage('subtitles', Localize.getMessage('player_subtitlesmenu_shifttool_message', [SubtitleSyncUtils.formatShift(this.tracks[i].shiftTotal)]), 'info', 1500);
      e.stopPropagation();
    }, true);

    const shiftRTrack = document.createElement('div');
    shiftRTrack.classList.add('subtitle-shiftr-tool');
    shiftRTrack.classList.add('subtitle-tool');
    shiftRTrack.title = Localize.getMessage('player_subtitlesmenu_shifttool_label', ['+0.2']);
    trackElement.appendChild(shiftRTrack);

    shiftRTrack.addEventListener('click', (e) => {
      this.tracks[i].shift(0.2);
      this.renderSubtitles();
      this.client.interfaceController.setStatusMessage('subtitles', Localize.getMessage('player_subtitlesmenu_shifttool_message', [SubtitleSyncUtils.formatShift(this.tracks[i].shiftTotal)]), 'info', 1500);
      e.stopPropagation();
    }, true);


    trackElement.addEventListener('mouseenter', () => {
      // Not from a field being typed in (the subtitle search): the next letters went to the
      // row's keys (D saves the track, R opens the resync tool).
      if (!isTextEntryTarget(document.activeElement)) trackElement.focus();
    });

    trackElement.addEventListener('mouseleave', () => {
      trackElement.blur();
    });


    // The row's own keys, named as the player's keybinds are (WebUtils.getKeyString): by the
    // character the layout types and by what a key does. By position (e.code), the numpad's
    // Delete was none of them, and on a German keyboard its '+' shifted the subtitles (the US
    // ']' key) while its ']' (AltGr+9) did not.
    /** @type {Object<string, HTMLElement>} */
    const rowKeys = {
      'Delete': removeTrack,
      'Backspace': removeTrack,
      'BracketRight': shiftRTrack,
      'BracketLeft': shiftLTrack,
      'KeyD': downloadTrack,
      'KeyR': resyncTool,
    };
    trackElement.addEventListener('keydown', (e) => {
      // The row has the focus whenever the mouse is over it; a combination is the player's
      // or the browser's (Shift+Backspace undoes a seek, Ctrl+D bookmarks), not the row's: its
      // name carries the modifier and is none of these.
      const button = rowKeys[WebUtils.getKeyString(e)];
      if (button) {
        e.stopPropagation();
        button.click();
      }
    });

    return {
      trackElement,
      update: () => {
        const track = this.tracks[i];
        const activeIndex = this.activeTracks.indexOf(track);
        const fullName = this.trackName(track);
        let name = fullName;
        // limit to 30 chars
        if (name.length > 30) {
          name = name.substring(0, 30) + '...';
        }

        if (activeIndex !== -1) {
          trackElement.classList.add('subtitle-track-active');

          if (this.activeTracks.length > 1) {
            trackName.textContent = (activeIndex + 1) + ': ' + name;
          } else {
            trackName.textContent = name;
          }
        } else {
          trackElement.classList.remove('subtitle-track-active');
          trackName.textContent = name;
        }

        trackName.title = fullName;
      },
    };
  }

  updateTrackList() {
    const cachedElements = this.subtitleTrackListElements;
    const tracks = this.tracks;

    // Remove extra elements
    for (let i = cachedElements.length - 1; i >= tracks.length; i--) {
      const el = cachedElements[i];
      el.trackElement.remove();
      cachedElements.splice(i, 1);
    }

    // Add new elements
    for (let i = cachedElements.length; i < tracks.length; i++) {
      const elements = this.createTrackEntryElements(i);
      cachedElements.push(elements);
      DOMElements.subtitlesList.appendChild(elements.trackElement);
    }

    // Update elements
    for (let i = 0; i < tracks.length; i++) {
      cachedElements[i].update();
    }

    this.updateButton();
    this.renderSubtitles();
    // Shown by a click, a key or by itself: each comes here.
    for (const track of this.activeTracks) if (track.readText && !track.reading) this.readTrack(track);
  }

  /** @param {HTMLElement} trackContainer */
  applyStyles(trackContainer) {
    return this.settingsManager.applyStyles(trackContainer);
  }

  refreshSubtitleStyles() {
    this.subtitleTrackDisplayElements.forEach((el) => {
      this.applyStyles(el);
    });
  }

  /**
   * Makes the box an active track's cues are shown in, over the video.
   * @param {number} i - The track's place among the active ones.
   */
  createSubtitleDisplayElements(i) {
    const trackContainer = document.createElement('div');
    trackContainer.className = 'subtitle-track';
    this.applyStyles(trackContainer);

    const wrapper = document.createElement('div');
    wrapper.className = 'subtitle-track-wrapper';
    wrapper.appendChild(trackContainer);

    wrapper.style.marginBottom = '5px';


    let yStart = 0;

    /** @param {MouseEvent|TouchEvent} event */
    const mousemove = (event) => {
      const e = /** @type {MouseEvent} */ (event);
      // drag by adjusting margin-bottom
      const oldDiff = yStart - e.clientY;
      let diff = oldDiff;
      let current = wrapper;
      do {
        const marginBottom = parseInt(current.style.marginBottom) || 0;
        const newMarginBottom = Math.max(marginBottom + diff, 5);
        current.style.marginBottom = newMarginBottom + 'px';
        diff -= (newMarginBottom - marginBottom);
        current = /** @type {HTMLDivElement} */ (current.nextElementSibling);
      } while (current && diff < 0);

      const adjustedDiff = oldDiff - diff;

      const previousSibling = /** @type {HTMLElement} */ (wrapper.previousElementSibling);
      if (previousSibling) {
        const previousMarginBottom = parseInt(previousSibling.style.marginBottom) || 0;
        const newPreviousMarginBottom = Math.max(previousMarginBottom - adjustedDiff, 5);
        previousSibling.style.marginBottom = newPreviousMarginBottom + 'px';
      }

      yStart = e.clientY;
      this.checkTrackBounds();
    };

    wrapper.addEventListener('mousedown', (e) => {
      e.stopPropagation();
      // Only the left button drags. A right-click's context menu takes the mouseup, and the
      // subtitles then followed the mouse until the next click.
      if (e.button !== 0) {
        return;
      }
      yStart = e.clientY;
      // Until the button is let go, wherever, or the press ends without a release
      // (PressTracker): the subtitles stay where they were dragged to.
      PressTracker.follow(e, {move: mousemove, end: () => {}});
    });


    return {
      trackContainer,
      wrapper,
    };
  }

  // Make sure subtitles are not outside of the video
  checkTrackBounds() {
    const trackElements = this.subtitleTrackDisplayElements;
    // Nothing to keep in bounds. This runs on every time update (each frame for a short
    // video), and the style read below makes the browser lay the page out each time.
    if (trackElements.length === 0) {
      return;
    }
    const playerHeight = DOMElements.playerContainer.offsetHeight - parseInt(window.getComputedStyle(DOMElements.subtitlesContainer).bottom);

    let totalTrackHeight = 0;
    for (let i = 0; i < trackElements.length; i++) {
      // Its wrapper: a box is put in one when it is made.
      const trackWrapper = /** @type {HTMLElement} */ (trackElements[i].parentElement);
      const marginBottom = parseInt(trackWrapper.style.marginBottom);
      totalTrackHeight += trackWrapper.offsetHeight + marginBottom;
    }

    let shrinkAmount = Math.max(totalTrackHeight - playerHeight, 0);
    // shrink margin-bottom from topmost track downwards
    for (let i = 0; i < trackElements.length && shrinkAmount > 0; i++) {
      const trackWrapper = /** @type {HTMLElement} */ (trackElements[i].parentElement);
      const marginBottom = parseInt(trackWrapper.style.marginBottom) || 0;
      const newMarginBottom = Math.max(marginBottom - shrinkAmount, 5);
      trackWrapper.style.marginBottom = newMarginBottom + 'px';
      shrinkAmount -= (marginBottom - newMarginBottom);
    }
  }

  renderSubtitles() {
    const cachedElements = this.subtitleTrackDisplayElements;
    const tracks = this.activeTracks;
    let trackLen = tracks.length;

    if (this.isTestSubtitleActive) {
      trackLen++;
    }

    // Remove extra elements
    for (let i = cachedElements.length - 1; i >= trackLen; i--) {
      const el = cachedElements[i];
      /** @type {HTMLElement} */ (el.parentElement).remove();
      cachedElements.splice(i, 1);
    }

    // Add new elements
    for (let i = cachedElements.length; i < trackLen; i++) {
      const {trackContainer, wrapper} = this.createSubtitleDisplayElements(i);

      cachedElements.push(trackContainer);
      DOMElements.subtitlesContainer.appendChild(wrapper);
    }

    // Update elements
    const currentTime = this.client.state.currentTime;
    let subtitlesVisible = 0;

    for (let i = 0; i < tracks.length; i++) {
      const trackContainer = cachedElements[i];
      // trackContainer.replaceChildren();
      const toAdd = [];
      // Every cue on screen now, a long one behind shorter, later ones included.
      for (const cue of SubtitleUtils.cuesAt(tracks[i].cues, currentTime)) {
        if (!cue.dom) {
          cue.dom = WebVTT.convertCueToDOMTree(window, cue.text);
        }
        // A cue with no text (a SubRip cue with nothing under its timestamp) has no tree,
        // and appending null throws: timeUpdated() then stopped here for as long as the
        // cue lasted, before the other tracks and the skip segments.
        if (cue.dom) {
          toAdd.push(cue.dom);
        }
      }

      if (!toAdd.length) {
        trackContainer.style.opacity = '0';

        // Remove all children except one. An empty one is not kept: it may be a cue's own
        // element (a tag-only cue, `<v Bob></v>`), which took the '|' and showed it the
        // next time the cue came.
        // The box holds cues' divs.
        let fillerCue = /** @type {HTMLElement|undefined} */ (trackContainer.children[0]);
        if (!fillerCue?.textContent) {
          fillerCue = trackContainer.fillerCue ??= document.createElement('div');
          fillerCue.textContent = '|';
        }
        WebUtils.replaceChildrenPerformant(trackContainer, [fillerCue]);
      } else {
        trackContainer.style.opacity = '';

        WebUtils.replaceChildrenPerformant(trackContainer, toAdd);
        subtitlesVisible++;
      }
    }


    if (this.isTestSubtitleActive) {
      const trackContainer = cachedElements[trackLen - 1];

      trackContainer.style.opacity = '';

      if (!this.testCue) {
        const cue = document.createElement('div');
        cue.textContent = Localize.getMessage('player_testsubtitle');
        this.testCue = cue;
      }

      WebUtils.replaceChildrenPerformant(trackContainer, [this.testCue]);
      subtitlesVisible++;
    }

    if (subtitlesVisible) {
      DOMElements.subtitlesContainer.style.display = '';
      const margin = SubtitleUtils.withUnit(this.settingsManager.getSettings().bottomMargin);
      DOMElements.subtitlesContainer.style.bottom = margin === '40px' ? '' : margin;
    } else {
      DOMElements.subtitlesContainer.style.display = 'none';
    }

    this.checkTrackBounds();
  }

  mediaInfoSet() {
    this.openSubtitlesSearch.setMediaInfo(this.client.mediaInfo);
  }
}
