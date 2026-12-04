// @ts-check
import {Localize} from '../../modules/Localize.mjs';
import {DOMElements} from '../DOMElements.mjs';
import {StatusTypes} from '../StatusManager.mjs';
import {AudioSyncer} from './AudioSyncer.mjs';
import {soundCodecName} from './AddedSounds.mjs';

// The kinds of file a sound comes from: sound files, and the sound of video files.
const ACCEPT = 'audio/*,video/*,.mkv,.mka,.webm,.mp4,.m4a,.m4b,.mov,.ogg,.oga,.opus,.flac,.mp3,.wav,.aac';

/**
 * The sound menu's tools for sounds of the video's own and sounds added from files: the file chooser, the syncer, the
 * saving of a track, and what the status line says about them.
 */
export class AddedSoundsUI {
  /**
   * @param {import('../../FastStreamClient.mjs').FastStreamClient} client
   * @param {import('../menus/AudioQualityChanger.mjs').AudioQualityChanger} menu
   */
  constructor(client, menu) {
    this.client = client;
    this.menu = menu;
    this.syncer = new AudioSyncer(client);
    const added = client.addedSounds;

    this.fileChooser = document.createElement('input');
    this.fileChooser.type = 'file';
    this.fileChooser.style.display = 'none';
    this.fileChooser.accept = ACCEPT;
    this.fileChooser.ariaHidden = /** @type {any} */ (true);
    this.fileChooser.ariaLabel = Localize.getMessage('player_audio_add_file');
    this.fileChooser.addEventListener('change', () => {
      const file = this.fileChooser.files?.[0];
      // Picking the file the input still holds fires no change: the same file could not be added again.
      this.fileChooser.value = '';
      if (file) this.addFile(file);
    });
    DOMElements.playerContainer.appendChild(this.fileChooser);

    menu.on('addSoundFile', () => this.fileChooser.click());
    menu.on('syncSound', (/** @type {?string} */ id) => this.syncer.toggle(id));
    menu.on('saveTrack', (/** @type {?string} */ levelId) => client.interfaceController.saveManager.saveAudioTrack(levelId));
    menu.on('trackRefused', (/** @type {string} */ codec) => {
      this.say(Localize.getMessage('player_audio_added_unplayable', [codec]), 'warning', 8000);
    });
    menu.on('soundRefused', (/** @type {import('./AddedSounds.mjs').AddedSound} */ sound, /** @type {string} */ codec) => {
      this.say(Localize.getMessage(sound.reason || 'player_audio_added_unplayable', [codec]), 'warning', 8000);
    });

    // The next video: a shift being dragged was the last one's.
    added.on('cleared', () => this.syncer.discard());
    // A copy's progress shows until it is over, whichever way: the line kept its last percentage after the copy.
    this.showingProgress = false;
    added.on('changed', () => {
      this.syncer.soundsChanged();
      menu.updateQualityLevels(client);
      if (this.showingProgress && added.preparingId === null) {
        this.showingProgress = false;
        this.say(null, 'info', 0);
      }
    });
    added.on('progress', (/** @type {import('./AddedSounds.mjs').AddedSound} */ sound, /** @type {number} */ fraction) => {
      this.showingProgress = true;
      this.say(Localize.getMessage('player_audio_added_copying', [String(Math.round(fraction * 100))]), 'info', 10000);
    });
    added.on('failed', (/** @type {import('./AddedSounds.mjs').AddedSound} */ sound, /** @type {*} */ error) => {
      console.warn('The added sound failed', error);
      this.say(Localize.getMessage('player_audio_added_failed', [sound.file.name]), 'error', 10000);
    });
  }

  /**
   * @param {?string} message - None clears the line.
   * @param {string} type
   * @param {number} expiry
   */
  say(message, type, expiry) {
    this.client.interfaceController.setStatusMessage(StatusTypes.ADDED_SOUND, message, type, expiry);
  }

  /**
   * Reads a file's sounds into the menu. One sound that plays starts at once; several are listed to choose from.
   * @param {File} file
   */
  async addFile(file) {
    const added = this.client.addedSounds;
    this.say(Localize.getMessage('player_audio_added_reading'), 'info', 30000);
    let sounds;
    try {
      sounds = await added.addFile(file);
    } catch (e) {
      console.warn('Could not read the added file', e);
      this.say(Localize.getMessage('player_audio_added_failed', [file.name]), 'error', 10000);
      return;
    }
    this.say(null, 'info', 0);
    if (sounds.length === 0) {
      this.say(Localize.getMessage('player_audio_added_none', [file.name]), 'warning', 8000);
      return;
    }
    const playable = sounds.filter((sound) => sound.playable);
    if (sounds.length === 1 && playable.length === 1) {
      if (await added.activate(playable[0].id)) this.say(null, 'info', 0);
      return;
    }
    if (playable.length === 0) {
      const codecs = [...new Set(sounds.map((sound) => soundCodecName(sound.codec) || Localize.getMessage('player_audio_added_unknown')))];
      this.say(Localize.getMessage('player_audio_added_unplayable', [codecs.join(', ')]), 'warning', 10000);
    } else {
      this.say(Localize.getMessage('player_audio_added_choose', [String(sounds.length)]), 'info', 8000);
    }
    this.menu.openUI();
  }
}
