// @ts-check
import {Localize} from '../../modules/Localize.mjs';
import {EventEmitter} from '../../modules/eventemitter.mjs';
import {DOMElements} from '../DOMElements.mjs';
import {WebUtils} from '../../utils/WebUtils.mjs';
import {soundCodecName} from '../audio/AddedSounds.mjs';
import {codecName} from '../UnplayableAudio.mjs';

// mp4box's Dolby Digital codecs, which an MP4 plays converted (DolbySound.mjs).
const DOLBY_CODEC = /^(ac-3|ec-3)$/i;

/** @typedef {import('../../players/Levels.mjs').AudioLevel} AudioLevel */

// What each tool of a sound row is called.
const TOOL_TITLES = {sync: 'player_audio_tool_sync', download: 'player_audio_tool_download', remove: 'player_audio_tool_remove'};

export class AudioQualityChanger extends EventEmitter {
  constructor() {
    super();
    this.stayOpen = false;
    this.enabled = false;
    // More than one track: the button shows then, and whenever the audio output can be
    // chosen (setOutputDevice).
    this.hasChoice = false;
    /** @type {?import('../audio/AudioOutputDevice.mjs').AudioOutputDevice} */
    this.outputDevice = null;
    /** @type {?((e: *) => void)} A refused choice or a failed switch is said here. */
    this.onOutputError = null;
    /** @type {Array<HTMLElement>} The output part's rows, kept to draw the part again in place. */
    this.outputItems = [];
  }

  openUI(dontSetStayVisible = false) {
    this.emit('open', {
      target: DOMElements.audioTracksBtn,
    });

    DOMElements.audioSourceList.style.display = '';
    WebUtils.setExpanded(DOMElements.audioTracksBtn, true);
    if (!dontSetStayVisible) {
      this.stayOpen = true;
    }
  }

  closeUI() {
    if (!this.isOpen()) {
      return false;
    }
    DOMElements.audioSourceList.style.display = 'none';
    WebUtils.setExpanded(DOMElements.audioTracksBtn, false);
    this.stayOpen = false;
    return true;
  }

  isOpen() {
    return DOMElements.audioSourceList.style.display !== 'none';
  }

  setupUI() {
    // Its click opened the audio settings window, its right click this list; since the
    // window went, both open the list. Its keys: setupTabIndex, below.
    DOMElements.audioTracksBtn.addEventListener('click', (e) => {
      if (this.isOpen() || !this.enabled) {
        this.closeUI();
      } else {
        this.openUI();
      }
      e.stopPropagation();
    });

    let isMouseDown = false;
    DOMElements.audioTracksBtn.addEventListener('mousedown', (e) => {
      isMouseDown = true;
    }, true);

    DOMElements.audioTracksBtn.addEventListener('mouseup', (e) => {
      isMouseDown = false;
    }, true);

    DOMElements.audioTracksBtn.addEventListener('contextmenu', (e) => {
      if (this.isOpen() || !this.enabled) {
        this.closeUI();
      } else {
        this.openUI();
      }
      e.stopPropagation();
      e.preventDefault();
    });

    DOMElements.audioTracksBtn.addEventListener('focus', ()=>{
      if ( this.enabled &&!this.isOpen() && !isMouseDown) {
        this.openUI(true);
      }
    });

    DOMElements.audioTracksBtn.addEventListener('blur', ()=>{
      isMouseDown = false;
      if (!this.stayOpen) {
        this.closeUI();
      }

      const candidates = Array.from(DOMElements.audioSourceList.children);
      let current = candidates.find((el) => el.classList.contains('candidate'));
      if (!current) {
        current = candidates.find((el) => el.classList.contains('source_active'));
      }

      if (!current) {
        return;
      }

      current.classList.remove('candidate');
    });

    DOMElements.audioTracksBtn.addEventListener('keydown', (e) => {
      // The button keeps the focus after a click; with the list closed, its keys are the
      // player's again (the arrows are the volume), not a choice in a list no one sees.
      if (!this.isOpen()) return;
      const candidates = Array.from(DOMElements.audioSourceList.children);
      let current = candidates.find((el) => el.classList.contains('candidate'));
      if (!current) {
        current = candidates.find((el) => el.classList.contains('source_active'));
      }
      if (!current || !this.enabled) {
        return;
      }

      const index = candidates.indexOf(current);
      if (e.key === 'ArrowDown') {
        current.classList.remove('candidate');
        // The output part's header is no choice of its own: the walk steps over it.
        const next = this.nextItem(candidates, index, 1);
        next.classList.add('candidate');
        // scroll into view
        next.scrollIntoView({block: 'nearest'});
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === 'ArrowUp') {
        current.classList.remove('candidate');
        const next = this.nextItem(candidates, index, -1);
        next.classList.add('candidate');
        // scroll into view
        next.scrollIntoView({block: 'nearest'});
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === 'Enter') {
        // The track playing already: nothing to choose, and the key is not the player's
        // either (it reached its Enter binding).
        if (current.classList.contains('source_active')) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        /** @type {HTMLElement} */ (current).click();
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
    // After the list's keys, whatever order Firefox calls two listeners of one element in: the
    // button's own Enter came first, closed the list, and the list's Enter then chose nothing.
    // It now leaves an Enter the list took (preventDefault) alone.
    WebUtils.setupTabIndex(DOMElements.audioTracksBtn);

    DOMElements.audioSourceList.addEventListener('mousedown', (e) => {
      e.stopPropagation();
    });

    DOMElements.audioSourceList.addEventListener('mouseup', (e) => {
      e.stopPropagation();
    });
  }

  /**
  * @param {import('../../FastStreamClient.mjs').FastStreamClient} client
  */
  updateQualityLevels(client) {
    this.client = client;
    const audioLevels = client.getLevelManager().filterAudioLevelsByLanguage(Array.from(client.getAudioLevels().values())) || [];
    const canChooseOutput = !!this.outputDevice?.isSupported();
    // A loaded video takes sounds from files: the list always has that row then.
    const canAddSound = !!client.player;
    this.hasChoice = audioLevels.length > 1 || canAddSound;
    DOMElements.audioTracksBtn.classList.toggle('hidden', !this.hasChoice && !canChooseOutput);
    // The video's own sound is one, listed track by track or not; an added one Firefox cannot play is no choice.
    const addedCount = canAddSound ? client.addedSounds?.sounds.filter((sound) => sound.playable).length || 0 : 0;
    WebUtils.setCount(DOMElements.audioTracksBtn, DOMElements.audioTracksBanner, Localize.getMessage('player_audiotracks_label'),
        Math.max(audioLevels.length, 1) + addedCount);
    this.enabled = this.hasChoice || canChooseOutput;
    // An open list kept the previous video's tracks.
    DOMElements.audioSourceList.replaceChildren();
    if (!this.enabled) {
      this.closeUI();
      return;
    }

    // sort levels by bitrate ascending
    audioLevels.sort((a, b) => {
      return a.bitrate - b.bitrate;
    });

    const added = client.addedSounds;
    const addedActive = !!added?.active();
    const currentAudioLevelID = client.getCurrentAudioLevelID();

    audioLevels.forEach((level) => {
      const levelelement = document.createElement('div');

      levelelement.classList.add('fluid_audio_source_list_item');
      levelelement.addEventListener('click', (e) => {
        e.stopPropagation();
        // An added sound plays: this row brings the video's own back.
        if (added?.active()) {
          added.activate(null);
          if (level.id === client.getCurrentAudioLevelID()) return;
        }
        // if already active, do nothing
        const currentLevelID = client.getCurrentAudioLevelID();
        if (level.id === currentLevelID) {
          return;
        }

        Array.from(DOMElements.audioSourceList.getElementsByClassName('source_active')).forEach((element) => {
          element.classList.remove('source_active');
        });
        this.emit('qualityChanged', level);
        levelelement.classList.add('source_active');
      });

      const isLevelActive = (level.id === currentAudioLevelID) && !addedActive;
      if (isLevelActive) {
        levelelement.classList.add('source_active');
      }

      const icon = document.createElement('span');
      icon.classList.add('source_button_icon');

      const text = document.createElement('span');
      const mimeParts = level.mimeType ? level.mimeType.split('/') : [];
      const container = (mimeParts.length >= 2) ? mimeParts[1] : '';

      // The track's own name first, when it has one: two tracks of one language and container
      // read the same otherwise (an MP4's commentary next to its film sound). Dolby, which plays converted, by its
      // codec's name.
      const kind = DOLBY_CODEC.test(level.audioCodec || '') ? codecName(level.audioCodec || '') : container;
      const label = `${level.label ? level.label + ' - ' : ''}${kind}${level.id.includes('-drc') ? ' [DRC]' : ''} @${Math.round(level.bitrate / 1000)} kbps`;

      text.textContent = isLevelActive ? label + ' ' + Localize.getMessage('player_quality_current') : label;

      const titleParts = [];
      titleParts.push(`ID: ${level.id}`);
      if (level.label) {
        titleParts.push(`Name: ${level.label}`);
      }
      if (container) {
        titleParts.push(`Container: ${container}`);
      }
      titleParts.push(`Bitrate: ${level.bitrate + ' bps'}`);
      if (level.audioCodec) {
        titleParts.push(`Audio codec: ${level.audioCodec}`);
      }
      if (level.language) {
        titleParts.push(`Language: ${level.language}`);
      }
      levelelement.title = titleParts.join('\n');

      this.fillRow(levelelement, text, [
        isLevelActive && canAddSound ? this.makeTool('sync', () => this.emit('syncSound', null)) : null,
        this.canSaveTrack(client) ? this.makeTool('download', () => this.emit('saveTrack', level.id)) : null,
      ]);

      DOMElements.audioSourceList.appendChild(levelelement);
    });

    // Tracks Firefox cannot play (Dolby, DTS in an MP4): no choice, but saved as they are.
    if (this.canSaveTrack(client)) {
      const playable = client.getAudioLevels();
      const language = audioLevels[0]?.language;
      client.interfaceController.saveManager.savableAudioLevels().forEach((level) => {
        if (playable.has(level.id) || (language && level.language && level.language !== language)) return;
        const row = document.createElement('div');
        row.classList.add('fluid_audio_source_list_item', 'added_sound_unplayable');
        const text = document.createElement('span');
        const codec = codecName(level.audioCodec || '');
        text.textContent = `${level.label ? level.label + ' - ' : ''}${codec}`;
        row.title = Localize.getMessage('player_audio_added_unplayable', [codec]);
        row.addEventListener('click', (e) => {
          e.stopPropagation();
          this.emit('trackRefused', codec);
        });
        this.fillRow(row, text, [this.makeTool('download', () => this.emit('saveTrack', level.id))]);
        DOMElements.audioSourceList.appendChild(row);
      });
    }

    if (canAddSound && added) {
      // No track of its own to list (Firefox's own player plays it): one row stands for its sound.
      if (audioLevels.length === 0) {
        const own = document.createElement('div');
        own.classList.add('fluid_audio_source_list_item');
        if (!addedActive) own.classList.add('source_active');
        const text = document.createElement('span');
        text.textContent = Localize.getMessage('player_audio_own') + (addedActive ? '' : ' ' + Localize.getMessage('player_quality_current'));
        own.addEventListener('click', (e) => {
          e.stopPropagation();
          if (added.active()) added.activate(null);
        });
        this.fillRow(own, text, [
          !addedActive ? this.makeTool('sync', () => this.emit('syncSound', null)) : null,
          this.canSaveTrack(client) ? this.makeTool('download', () => this.emit('saveTrack', null)) : null,
        ]);
        DOMElements.audioSourceList.appendChild(own);
      }
      this.renderAddedSounds(added);
    }

    this.renderOutputs();
  }

  /**
   * The sounds added from files, and the row that adds one.
   * @param {import('../audio/AddedSounds.mjs').AddedSounds} added
   */
  renderAddedSounds(added) {
    const list = DOMElements.audioSourceList;
    if (added.sounds.length > 0) {
      const header = document.createElement('div');
      header.classList.add('fluid_audio_source_list_header');
      header.textContent = Localize.getMessage('player_audio_added_header');
      header.addEventListener('click', (e) => e.stopPropagation());
      list.appendChild(header);
    }
    added.sounds.forEach((sound) => {
      const item = document.createElement('div');
      item.classList.add('fluid_audio_source_list_item', 'added_sound_item');
      const active = added.activeId === sound.id;
      if (active) item.classList.add('source_active');
      if (!sound.playable) item.classList.add('added_sound_unplayable');
      const text = document.createElement('span');
      const codec = soundCodecName(sound.codec) || Localize.getMessage('player_audio_added_unknown');
      const parts = [sound.name, sound.language].filter(Boolean);
      let label = `${sound.file.name}${parts.length ? ' - ' + parts.join(', ') : ''} (${codec})`;
      if (added.preparingId === sound.id) {
        label += ' ' + Localize.getMessage('player_audio_added_preparing');
      } else if (active) {
        label += ' ' + Localize.getMessage('player_quality_current');
      }
      text.textContent = label;
      item.title = sound.reason ? Localize.getMessage(sound.reason, [codec]) : `${sound.file.name}\n${codec}`;
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!sound.playable) {
          this.emit('soundRefused', sound, codec);
          return;
        }
        if (!active && added.preparingId !== sound.id) added.activate(sound.id);
      });
      this.fillRow(item, text, [
        active ? this.makeTool('sync', () => this.emit('syncSound', sound.id)) : null,
        this.makeTool('remove', () => added.remove(sound.id)),
      ]);
      list.appendChild(item);
    });

    const addRow = document.createElement('div');
    addRow.classList.add('fluid_audio_source_list_item', 'added_sound_add');
    addRow.textContent = Localize.getMessage('player_audio_add_file');
    addRow.addEventListener('click', (e) => {
      e.stopPropagation();
      this.emit('addSoundFile');
    });
    list.appendChild(addRow);
  }

  /**
   * @param {import('../../FastStreamClient.mjs').FastStreamClient} client
   * @return {boolean} Whether a track of the video's own saves by itself.
   */
  canSaveTrack(client) {
    return !!client.interfaceController?.saveManager && typeof client.player?.canSaveAudio === 'function';
  }

  /**
   * A row's text, then its tools.
   * @param {HTMLElement} row
   * @param {HTMLElement} text
   * @param {Array<?HTMLElement>} tools
   */
  fillRow(row, text, tools) {
    row.classList.add('audio_track_row');
    text.classList.add('audio_track_label');
    row.appendChild(text);
    tools.forEach((tool) => {
      if (tool) row.appendChild(tool);
    });
  }

  /**
   * A tool of a row: its click is its own, not the row's.
   * @param {'sync'|'download'|'remove'} kind
   * @param {() => void} action
   * @return {HTMLElement}
   */
  makeTool(kind, action) {
    const tool = document.createElement('div');
    tool.classList.add('audio_tool', `audio_${kind}_tool`);
    tool.title = Localize.getMessage(TOOL_TITLES[kind]);
    if (kind !== 'remove') {
      tool.appendChild(WebUtils.createSVGIcon(`assets/fluidplayer/static/icons.svg#${kind === 'sync' ? 'hourglass' : 'download'}`));
    }
    tool.addEventListener('click', (e) => {
      e.stopPropagation();
      action();
    });
    return tool;
  }

  /**
   * The device the output part chooses with (AudioOutputDevice), and where its failures go.
   * @param {import('../audio/AudioOutputDevice.mjs').AudioOutputDevice} device
   * @param {(e: *) => void} onError
   */
  setOutputDevice(device, onError) {
    this.outputDevice = device;
    this.onOutputError = onError;
    this.renderOutputs();
  }

  /**
   * The "Audio output" part, after the tracks: a header, the system's default output, the
   * device chosen (when there is one), and "Choose an output..." for Firefox's own chooser.
   * The row playing is marked as a track's is. Drawn again in place, the tracks untouched.
   */
  renderOutputs() {
    this.outputItems.forEach((element) => element.remove());
    this.outputItems = [];
    const device = this.outputDevice;
    if (!device?.isSupported()) return;
    const list = DOMElements.audioSourceList;
    const header = document.createElement('div');
    header.classList.add('fluid_audio_source_list_header');
    header.textContent = Localize.getMessage('player_audio_output_label');
    // No choice of its own: a click on it is no click on the video either.
    header.addEventListener('click', (e) => e.stopPropagation());
    this.outputItems.push(header);
    this.outputItems.push(this.makeOutputItem(Localize.getMessage('player_audio_output_default'), !device.playing,
        () => device.useDefault()));
    if (device.choice) {
      const chosen = device.choice;
      this.outputItems.push(this.makeOutputItem(chosen.label || chosen.deviceId, device.playing === chosen,
          // Not playing (gone or not allowed at the start): the chooser again, with it picked.
          () => (device.playing === chosen ? Promise.resolve() : device.choose())));
    }
    this.outputItems.push(this.makeOutputItem(Localize.getMessage('player_audio_output_choose'), false,
        () => device.choose(null)));
    this.outputItems.forEach((element) => list.appendChild(element));
    // A list with the output part is one to open, tracks or none.
    DOMElements.audioTracksBtn.classList.remove('hidden');
    this.enabled = true;
  }

  /**
   * A row of the output part, built as a track's. Its click runs the switch in the click
   * itself (Firefox's chooser needs the user's click), draws the part again when it is done,
   * and gives a failure to onOutputError.
   * @param {string} label
   * @param {boolean} active
   * @param {() => Promise<*>} action
   * @return {HTMLElement}
   */
  makeOutputItem(label, active, action) {
    const item = document.createElement('div');
    item.classList.add('fluid_audio_source_list_item');
    if (active) item.classList.add('source_active');
    const text = document.createElement('span');
    text.textContent = active ? label + ' ' + Localize.getMessage('player_quality_current') : label;
    item.appendChild(text);
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      action().then(() => this.renderOutputs(), (error) => {
        this.renderOutputs();
        this.onOutputError?.(error);
      });
    });
    return item;
  }

  /**
   * The row above or below one, wrapping, past the output part's header.
   * @param {Array<Element>} candidates
   * @param {number} index
   * @param {number} step - 1 down, -1 up.
   * @return {Element}
   */
  nextItem(candidates, index, step) {
    const count = candidates.length;
    let next = (index + step + count) % count;
    while (next !== index && candidates[next].classList.contains('fluid_audio_source_list_header')) {
      next = (next + step + count) % count;
    }
    return candidates[next];
  }
}
