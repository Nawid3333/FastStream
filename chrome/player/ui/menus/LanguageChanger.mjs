// @ts-check
import {Localize} from '../../modules/Localize.mjs';
import {EventEmitter} from '../../modules/eventemitter.mjs';
import {DOMElements} from '../DOMElements.mjs';
import {WebUtils} from '../../utils/WebUtils.mjs';

/** @typedef {import('../../players/Levels.mjs').VideoLevel | import('../../players/Levels.mjs').AudioLevel} Level */
export class LanguageChanger extends EventEmitter {
  constructor() {
    super();
    this.stayOpen = false;
  }

  openUI(dontSetStayVisible = false) {
    this.emit('open', {
      target: DOMElements.languageButton,
    });

    DOMElements.languageMenu.style.display = '';
    WebUtils.setExpanded(DOMElements.languageButton, true);
    if (!dontSetStayVisible) {
      this.stayOpen = true;
    }
  }

  closeUI() {
    if (DOMElements.languageMenu.style.display === 'none') {
      return false;
    }
    DOMElements.languageMenu.style.display = 'none';
    WebUtils.setExpanded(DOMElements.languageButton, false);
    this.stayOpen = false;
    return true;
  }

  isOpen() {
    return DOMElements.languageMenu.style.display !== 'none';
  }

  setupUI() {
    DOMElements.languageButton.tabIndex = 0;

    let isMouseDown = false;
    DOMElements.languageButton.addEventListener('mousedown', (e) => {
      isMouseDown = true;
    }, true);

    DOMElements.languageButton.addEventListener('mouseup', (e) => {
      isMouseDown = false;
    }, true);

    DOMElements.languageButton.addEventListener('click', (e) => {
      if (this.isOpen()) {
        this.closeUI();
      } else {
        this.openUI();
      }
      e.stopPropagation();
    });

    DOMElements.languageButton.addEventListener('focus', () => {
      if (!this.isOpen() && !isMouseDown) {
        this.openUI(true);
      }
    });

    DOMElements.languageButton.addEventListener('blur', () => {
      isMouseDown = false;
      if (!this.stayOpen) {
        this.closeUI();
      }

      const candidates = Array.from(DOMElements.languageMenu.getElementsByClassName('language_track'));
      let current = candidates.find((el) => el.classList.contains('candidate'));
      if (!current) {
        current = candidates.find((el) => el.classList.contains('active'));
      }
      if (!current) {
        return;
      }
      current.classList.remove('candidate');
    });
    DOMElements.languageButton.addEventListener('keydown', (e) => {
      // The button keeps the focus after a click closes the menu; its keys are then the
      // player's again (the arrows are the volume), not a choice in a menu no one sees.
      if (!this.isOpen()) return;
      // A filler is the empty cell of a language that has no track of that type.
      const candidates = Array.from(DOMElements.languageMenu.getElementsByClassName('language_track'))
          .filter((el) => !el.classList.contains('language_track_filler'));
      let current = candidates.find((el) => el.classList.contains('candidate'));
      if (!current) {
        current = candidates.find((el) => el.classList.contains('active'));
      }
      if (!current) {
        return;
      }

      const index = candidates.indexOf(current);
      if (e.key === 'ArrowDown') {
        current.classList.remove('candidate');
        if (index < candidates.length - 1) {
          candidates[index + 1].classList.add('candidate');
          candidates[index + 1].scrollIntoView({block: 'nearest'});
        } else {
          candidates[0].classList.add('candidate');
          candidates[0].scrollIntoView({block: 'nearest'});
        }
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === 'ArrowUp') {
        current.classList.remove('candidate');
        if (index > 0) {
          candidates[index - 1].classList.add('candidate');
          candidates[index - 1].scrollIntoView({block: 'nearest'});
        } else {
          candidates[candidates.length - 1].classList.add('candidate');
          candidates[candidates.length - 1].scrollIntoView({block: 'nearest'});
        }
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === 'Enter') {
        /** @type {HTMLElement} */ (current).click();
        e.preventDefault();
        e.stopPropagation();
      }
    });
    // After the menu's keys, which take an Enter that chooses: Enter and Space press the
    // button as they press the others. Enter could not open the menu again once a click had
    // closed it, and Space played or paused the video.
    WebUtils.setupKeyPress(DOMElements.languageButton);

    DOMElements.languageMenu.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    DOMElements.languageMenu.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });

    DOMElements.languageMenu.addEventListener('mouseup', (e) => {
      e.stopPropagation();
    });
  }

  /**
   * @param {Map<string, Level> | undefined} levels - A player's levels by their id.
   * @return {Map<string, Level[]>}
   */
  groupLevelsByLanguage(levels) {
    const languageMap = new Map();
    // None yet (a player still loading): the quality menu checks for that, and this threw.
    levels?.forEach((level) => {
      const lang = level.language;
      if (!languageMap.has(lang)) {
        languageMap.set(lang, []);
      }
      languageMap.get(lang).push(level);
    });
    return languageMap;
  }

  /** @param {import('../../FastStreamClient.mjs').FastStreamClient} client */
  updateLanguageTracks(client) {
    const videoLevels = client.getVideoLevels();
    const audioLevels = client.getAudioLevels();

    const videoLanguageMap = this.groupLevelsByLanguage(videoLevels);
    const audioLanguageMap = this.groupLevelsByLanguage(audioLevels);

    const currentVideoLevelID = client.getLevelManager().getCurrentVideoLevelID();
    const currentAudioLevelID = client.getLevelManager().getCurrentAudioLevelID();

    const showCount = (/** @type {number} */ count) => WebUtils.setCount(DOMElements.languageButton, DOMElements.languageBanner,
        Localize.getMessage('player_languagemenu_label'), count);
    if (videoLanguageMap.size < 2 && audioLanguageMap.size < 2) {
      showCount(0);
      DOMElements.languageButton.classList.add('hidden');
      // An open menu stayed with the previous video's languages, as
      // the audio menu once did.
      DOMElements.languageMenu.replaceChildren();
      this.closeUI();
      return;
    } else {
      DOMElements.languageButton.classList.remove('hidden');
    }

    DOMElements.languageMenu.replaceChildren();
    const languageTable = document.createElement('div');
    languageTable.classList.add('language_table');
    DOMElements.languageMenu.appendChild(languageTable);

    /** @type {string[]} */
    const languages = [];
    const hasVideoLanguages = videoLanguageMap.size > 1;
    const hasAudioLanguages = audioLanguageMap.size > 1;
    if (hasVideoLanguages) {
      videoLanguageMap.forEach((tracks, lang) => {
        if (!languages.includes(lang)) {
          languages.push(lang);
        }
      });
    }

    if (hasAudioLanguages) {
      audioLanguageMap.forEach((tracks, lang) => {
        if (!languages.includes(lang)) {
          languages.push(lang);
        }
      });
    }

    languages.sort();
    showCount(languages.length);

    const regionNames = new Intl.DisplayNames([
      navigator.language,
    ], {type: 'language'});

    languages.forEach((language) => {
      const languageElement = document.createElement('div');
      languageElement.classList.add('language_container');
      languageTable.appendChild(languageElement);

      const languageText = document.createElement('div');
      languageText.classList.add('language_text');
      try {
        languageText.textContent = /** @type {string} */ (regionNames.of(language));
      } catch (e) {
        languageText.textContent = language || 'Unknown';
      }
      languageElement.appendChild(languageText);

      const videoTracks = videoLanguageMap.get(language) || [];
      const audioTracks = audioLanguageMap.get(language) || [];
      const trackElements = ([videoTracks, audioTracks]).map((tracks, i) => {
        const type = (i === 0) ? 'video' : 'audio';

        // None for a type without languages, nor for a filler (skipped on the click below).
        if (type === 'video' && !hasVideoLanguages) return undefined;
        if (type === 'audio' && !hasAudioLanguages) return undefined;

        if (tracks.length === 0) {
          // filler element to keep layout consistent
          const filler = document.createElement('div');
          filler.classList.add('language_track');
          filler.classList.add('language_track_filler');
          languageElement.appendChild(filler);
          return undefined;
        }


        const trackElement = document.createElement('div');
        trackElement.classList.add('language_track');
        trackElement.dataset.type = type;
        trackElement.textContent = Localize.getMessage('player_languagemenu_' + type);
        // A language's sound saved as a file of its own: its best track.
        if (type === 'audio' && typeof client.player?.canSaveAudio === 'function') {
          const save = document.createElement('span');
          save.classList.add('language_save_tool');
          save.title = Localize.getMessage('player_audio_tool_download');
          save.appendChild(WebUtils.createSVGIcon('assets/fluidplayer/static/icons.svg#download'));
          save.addEventListener('click', (e) => {
            e.stopPropagation();
            const best = tracks.reduce((a, b) => ((b.bitrate || 0) > (a.bitrate || 0) ? b : a));
            this.emit('saveAudio', best.id);
          });
          trackElement.appendChild(save);
        }
        // "Unknown" as the row's text says: a track without a language was read out as "undefined".
        trackElement.setAttribute('aria-label', Localize.getMessage('player_languagemenu_' + type) + ': ' + (language || 'Unknown'));
        const currentLevelID = type === 'video' ? currentVideoLevelID : currentAudioLevelID;
        if (tracks.some((level) => level.id === currentLevelID)) {
          trackElement.classList.add('active');
        }
        languageElement.appendChild(trackElement);
        trackElement.addEventListener('click', (e) => {
          /** @type {HTMLElement[]} */ (Array.from(DOMElements.languageMenu.getElementsByClassName('active'))).forEach((element) => {
            if (element.dataset.type === type) {
              element.classList.remove('active');
            }
          });

          trackElement.classList.add('active');
          this.emit('languageChanged', type, language, tracks);
          e.stopPropagation();
        });
        return trackElement;
      });
      languageElement.addEventListener('click', (e) => {
        trackElements.forEach((element) => {
          if (element) {
            element.click();
          }
        });
        e.stopPropagation();
      });
    });
  }
}
