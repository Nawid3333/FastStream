// @ts-check
import {SubtitleTrack} from '../SubtitleTrack.mjs';
import {VideoSource} from '../VideoSource.mjs';
import {PlayerModes} from '../enums/PlayerModes.mjs';
import {audioFileName} from '../players/AudioTrackSave.mjs';
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {Localize} from '../modules/Localize.mjs';
import {streamSaver} from '../modules/StreamSaver.mjs';
import {AlertPolyfill} from '../utils/AlertPolyfill.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {FastStreamArchiveUtils} from '../utils/FastStreamArchiveUtils.mjs';
import {StringUtils} from '../utils/StringUtils.mjs';
import {SubtitleUtils} from '../utils/SubtitleUtils.mjs';
import {URLUtils} from '../utils/URLUtils.mjs';
import {Utils} from '../utils/Utils.mjs';
import {WebUtils} from '../utils/WebUtils.mjs';
import {DOMElements} from './DOMElements.mjs';
import {StatusTypes} from './StatusManager.mjs';

// How long an mpv request may go unanswered before the button sends again: past mpv's question to a window that plays
// (MpvOffer.mjs). A video that waits longer, for the questions before its own, is asked about once all the same.
const MPV_ANSWER_WAIT_MS = 30000;

/**
 * streamSaver as it is called here: StreamSaver.mjs's JSDoc lists options and size as
 * required, but createWriteStream fills in options and ignores size (deprecated).
 * @typedef {{createWriteStream: (filename: string, options?: object, size?: number) => WritableStream<Uint8Array>}} StreamSaverApi
 */

/**
 * Revokes a save's URL once every download of it is over, then closes the blob store its
 * file reads from (when it has one). A complete video saved again downloads the same URL
 * again: with only the newest download followed, its end revoked the URL and closed the
 * store under an older one still reading it (paused in the downloads panel). When Firefox
 * said every one of them is over, the file's copy on disk goes with the store: it stayed
 * until another FastStream player started.
 * @param {string} url
 * @param {Array<*>} downloads - What each Utils.downloadURL of it resolved with.
 * @param {((removeFiles?: boolean) => void)|null} release
 * @return {Promise<void>} Not awaited: the save is done before its download is.
 */
async function releaseWhenDownloaded(url, downloads, release) {
  const over = await Promise.all(downloads.map((download) => Utils.whenDownloaded(download)));
  URL.revokeObjectURL(url);
  release?.(over.every(Boolean));
}

export class SaveManager {
  /** @param {import('../FastStreamClient.mjs').FastStreamClient} client */
  constructor(client) {
    this.client = client;
    this.downloadURL = null;
    // One request at a time: a second click would send the stream twice.
    /** @type {?ReturnType<typeof setTimeout>} */
    this.mpvSending = null;
    // The newest request: the button's message is its own, also once the button is free again.
    this.mpvNewest = null;
    // What Utils.downloadURL answered for the last download of downloadURL.
    this.downloadURLDownload = undefined;
    // ... and for each of its downloads: the URL goes once all of them are over.
    /** @type {Array<*>} */
    this.downloadURLDownloads = [];
    // Closes the blob store the file behind downloadURL reads from, if it has one.
    this.downloadURLRelease = null;
    this.reuseDownloadURL = false;
    this.makingDownload = false;
    this.downloadCancel = null;
    this.pendingSave = null;
    // The audio track being saved (saveAudioTrack): undefined while none is, null for the sound that plays.
    /** @type {string|null|undefined} */
    this.savingAudioTrack = undefined;
    // Manual override for mpv's upscaler choice, cycled by right-clicking the mpv button.
    // null defers to the MPV Allowlist's per-site @anime/@movie/@native tag (UrlMatchList.mjs).
    /** @type {null|'anime'|'movie'|'native'} */
    this.mpvContentType = null;
  }

  setupUI() {
    DOMElements.playerContainer.addEventListener('drop', this.onFileDrop.bind(this), false);

    DOMElements.download.addEventListener('click', this.saveVideo.bind(this));

    DOMElements.download.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.saveVideo(e, true);
    });

    WebUtils.setupTabIndex(DOMElements.download);

    DOMElements.mpv.addEventListener('click', this.openInMpv.bind(this));
    DOMElements.mpv.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.cycleMpvContentType();
    });
    WebUtils.setupTabIndex(DOMElements.mpv);
    this.updateMpvContentBadge();

    DOMElements.screenshot.addEventListener('click', this.saveScreenshot.bind(this));
    WebUtils.setupTabIndex(DOMElements.screenshot);
  }

  /**
   * Sends the currently playing source URL to mpv through the background's
   * native messaging bridge (MPV_OPEN -> com.faststream.mpv).
   * @return {Promise<void>}
   */
  async openInMpv() {
    if (!this.client.player || !this.client.source) {
      await AlertPolyfill.alert(Localize.getMessage('player_nosource_alert'), 'error');
      return;
    }

    // The VideoSource checked above (FastStreamClient documents it as an Object).
    const source = /** @type {VideoSource} */ (this.client.source);
    const headers = Object.entries(source.headers || {}).map(([name, value]) => {
      return {name, value};
    });

    if (this.mpvSending) return;
    // A background that went away never answers: the button is freed after a while. Only this request's answer frees it
    // earlier: one before it can be answered later than that.
    const sending = this.mpvNewest = this.mpvSending = setTimeout(() => answered(), MPV_ANSWER_WAIT_MS);
    const answered = () => {
      clearTimeout(sending);
      if (this.mpvSending === sending) this.mpvSending = null;
      return this.mpvNewest === sending;
    };
    this.setStatusMessage(StatusTypes.MPV, Localize.getMessage('player_mpv_sending'), 'info');

    // mpv carries on where this player is, with the subtitles it shows (as SubRip,
    // shifts and edits included).
    const startTime = this.client.currentTime;
    const subtitles = this.client.interfaceController.subtitlesManager.activeTracks.map((/** @type {SubtitleTrack} */ track) => ({
      label: track.label || track.language || '',
      srt: SubtitleUtils.cuesToSrt(track.cues),
    }));

    try {
      this.sendMpvOpen(source, headers, startTime, subtitles, answered);
    } catch (e) {
      answered();
      console.warn('Sending to mpv failed', e);
      this.setStatusMessage(StatusTypes.MPV, Localize.getMessage('player_mpv_fail'), 'error', 3000);
    }
  }

  /** mpv asks whether to play the stream here or in a new window: the player waits paused, as a page does. */
  whileMpvAsks() {
    if (/** @type {{mpvPausePage?: boolean}} */ (this.client.options).mpvPausePage) {
      this.client.pause().catch(() => {});
    }
  }

  /**
   * @param {VideoSource} source
   * @param {Array<{name: string, value: string}>} headers
   * @param {number} startTime
   * @param {Array<{label: string, srt: string}>} subtitles
   * @param {() => boolean} answered - Called first when the background answers; whether no newer request was sent.
   */
  sendMpvOpen(source, headers, startTime, subtitles, answered) {
    chrome.runtime.sendMessage({
      type: MessageTypes.MPV_OPEN,
      url: source.url,
      headers: headers,
      contentType: this.mpvContentType || undefined,
      // The page's other qualities of this video, for mpv's own quality menu; the page frame switches to one without
      // a file (MpvMenuQuality.mjs).
      qualities: source.qualities || undefined,
      pageFrameId: source.pageFrameId,
      startTime: startTime >= 1 ? startTime : undefined,
      subtitles: subtitles.length > 0 ? subtitles : undefined,
    }, (response) => {
      const newest = answered();
      /**
       * Sent again meanwhile: the message is the newer request's.
       * @param {?string} message
       * @param {string} type
       * @param {number} [expiry]
       */
      const say = (message, type, expiry) => {
        if (newest) this.setStatusMessage(StatusTypes.MPV, message, type, expiry);
      };
      if (chrome.runtime.lastError) {
        say(Localize.getMessage('player_mpv_fail'), 'error', 3000);
        return;
      }
      // The host's own reason when it gave one ("mpv executable not found", "mpv is
      // busy..."); "is the host installed?" only when the host itself was not reached.
      const reason = response && !response.ok && !response.noHost && typeof response.error === 'string' ?
        response.error : '';
      if (response && response.vpn) {
        say(Localize.getMessage('player_mpv_vpn'), 'warning', 12000);
        return;
      }
      // Asked about for a newer request: this player's, or another tab's.
      if (response && response.dropped) {
        say(null, 'info');
        return;
      }
      // Answered no in mpv, or not at all: nothing failed.
      if (response && response.declined) {
        say(Localize.getMessage('player_mpv_declined'), 'info', 3000);
        return;
      }
      if (response && response.ok) {
        say(Localize.getMessage('player_mpv_sent'), 'info', 2000);
        // mpv has the stream now, so stop playing it here too: otherwise both
        // players run at once and the user has to come back just to pause.
        if (/** @type {{mpvPausePage?: boolean}} */ (this.client.options).mpvPausePage) {
          this.client.pause().catch(() => {});
        }
      } else if (reason) {
        say(Localize.getMessage('player_mpv_fail_reason', [reason]), 'error', 6000);
      } else {
        say(Localize.getMessage('player_mpv_fail'), 'error', 3000);
      }
    });
  }

  /**
   * @param {string} key
   * @param {string|null} message - null clears it.
   * @param {string} type
   * @param {number=} expiry
   */
  setStatusMessage(key, message, type, expiry) {
    this.client.interfaceController.setStatusMessage(key, message, type, expiry);
  }

  /**
   * Cycles the manual mpv content-type override: Unset -> Anime -> Movie -> Native ->
   * Unset. Right-click on the mpv button, since the button's main click
   * already does the "send to mpv" action.
   * @return {void}
   */
  cycleMpvContentType() {
    const order = [null, 'anime', 'movie', 'native'];
    const next = /** @type {null|'anime'|'movie'|'native'} */ (order[(order.indexOf(this.mpvContentType) + 1) % order.length]);
    this.mpvContentType = next;
    this.updateMpvContentBadge();
  }

  /**
   * Clears the manual override back to Unset (deferring to the MPV
   * Allowlist's per-site tag) for a newly loaded video.
   * @return {void}
   */
  resetMpvContentType() {
    this.mpvContentType = null;
    this.updateMpvContentBadge();
  }

  /**
   * Reflects the current mpvContentType on the mpv button: a small A/M/N
   * badge, and a tooltip naming the active state.
   * @return {void}
   */
  updateMpvContentBadge() {
    const banner = DOMElements.mpvContentBanner;
    const type = this.mpvContentType;
    const [badge, key] = (type && {
      anime: ['A', 'player_mpv_content_anime'],
      movie: ['M', 'player_mpv_content_movie'],
      native: ['N', 'player_mpv_content_native'],
    }[type]) || ['', 'player_mpv_content_unset'];
    if (banner) {
      banner.textContent = badge;
      banner.style.display = badge ? '' : 'none';
    }
    WebUtils.setLabels(DOMElements.mpv, Localize.getMessage(key));
  }

  /**
   * Whether a video shows a picture a screenshot can take. Its size is known from the
   * metadata, but drawImage draws nothing until a frame is decoded (readyState 2): during a
   * slow seek, or the first moments of a video, the screenshot was an empty file that said
   * "saved".
   * @param {?HTMLVideoElement} video
   * @return {boolean}
   */
  static hasPicture(video) {
    return !!video?.videoWidth && !!video?.videoHeight && video.readyState >= 2;
  }

  /**
   * Called with the click or the key press that asked for it (KeybindManager), which it
   * does not read.
   * @type {(e?: Event) => Promise<void>}
   */
  async saveScreenshot() {
    if (!this.client.player) {
      await AlertPolyfill.alert(Localize.getMessage('player_nosource_alert'), 'error');
      return;
    }

    // No picture (audio, or a video not showing one yet): the screenshot was an empty file,
    // and said "saved".
    if (!SaveManager.hasPicture(this.client.player.getVideo())) {
      await AlertPolyfill.alert(Localize.getMessage('player_screenshot_nopicture'), 'error');
      return;
    }

    // What the tab's title tells (FastStreamClient documents it as an Object): MediaTitle's
    // guess, none for a player in a tab of its own.
    const suggestedName = (/** @type {?ReturnType<typeof import('../utils/MediaTitle.mjs').guessMediaInfo>|undefined} */ (this.client.mediaInfo)?.name || 'video').replaceAll(' ', '_') + '@' + StringUtils.formatTime(this.client.currentTime);
    const name = await AlertPolyfill.prompt(Localize.getMessage('player_filename_prompt'), suggestedName);

    if (!name) {
      return;
    }

    this.setStatusMessage('save-screenshot', Localize.getMessage('player_screenshot_saving'), 'info');
    try {
      const video = this.client.player.getVideo();
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const url = canvas.toDataURL('image/png'); // For some reason this is faster than async toBlob
      const download = await Utils.downloadURL(url, name + '.png');
      // The user cancelled Firefox's Save As: nothing failed, and nothing was saved.
      if (download === false) {
        this.setStatusMessage('save-screenshot', null, 'info');
        return;
      }
      // null: Firefox refused the download; it said "saved".
      if (download === null) {
        throw new Error('The download was refused');
      }
      this.setStatusMessage('save-screenshot', Localize.getMessage('player_screenshot_saved'), 'info', 1000);
    } catch (e) {
      console.error(e);
      this.setStatusMessage('save-screenshot', Localize.getMessage('player_screenshot_fail'), 'error', 2000);
    }
  }

  /**
   * @param {MouseEvent|KeyboardEvent} e - The click or key: Alt saves what is loaded, Shift dumps.
   * @param {boolean} [allowPartial]
   */
  async saveVideo(e, allowPartial = false) {
    // A second click while the first still asks (a confirm, the file name) started a second
    // save: makingDownload is set only once the save begins, which clears this.
    if (this.askingToSave) return;
    this.askingToSave = true;
    this.showSaveFailed(false);
    try {
      await this.saveVideoAsked(e, allowPartial);
    } finally {
      this.askingToSave = false;
    }
  }

  /**
   * @param {MouseEvent|KeyboardEvent} e
   * @param {boolean} allowPartial
   */
  async saveVideoAsked(e, allowPartial) {
    if (!this.client.player) {
      await AlertPolyfill.alert(Localize.getMessage('player_nosource_alert'), 'error');
      return;
    }

    if (this.makingDownload) {
      if (this.downloadCancel) {
        this.downloadCancel();
        DOMElements.saveNotifBanner.style.color = 'gold';
        this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_cancelling'), 'info');
      } else {
        await AlertPolyfill.alert(Localize.getMessage('player_savevideo_inprogress_alert'), 'error');
      }
      return;
    }

    const doDump = e.shiftKey;
    const player = this.client.player;

    const {canSave, isComplete, canStream, extension, onlyLoaded} = /** @type {{canSave: boolean, isComplete: boolean, canStream?: boolean, extension?: string, onlyLoaded?: boolean}} */ (player.canSave());
    const doPartial = e.altKey || allowPartial || !!onlyLoaded;
    const saveExtension = extension || 'mp4';

    if (!canSave && !doDump) {
      await AlertPolyfill.alert(Localize.getMessage('player_savevideo_unsupported'), 'error');
      return;
    }

    if (doPartial && !isComplete) {
      const res = await AlertPolyfill.confirm(Localize.getMessage('player_savevideo_partial_confirm'), 'warning',
          Localize.getMessage('player_savevideo_partial_confirm_button'));
      if (!res || this.client.player !== player) {
        return;
      }
    }

    if (!doPartial && !isComplete && EnvUtils.isIncognito()) {
      const res = await AlertPolyfill.confirm(Localize.getMessage('player_savevideo_incognito_confirm'), 'warning');
      if (!res || this.client.player !== player) {
        return;
      }
    }

    // A Firefox save, private window or not, lands straight in the download directory
    // under whatever name is passed, so the name is always asked for.
    // What the tab's title tells (FastStreamClient documents it as an Object), as above.
    const suggestedName = (/** @type {?ReturnType<typeof import('../utils/MediaTitle.mjs').guessMediaInfo>|undefined} */ (this.client.mediaInfo)?.name || 'video').replaceAll(' ', '_');

    if (doDump) {
      const name = await AlertPolyfill.prompt(Localize.getMessage('player_filename_prompt'), suggestedName);
      if (!name || this.client.player !== player) {
        return;
      }
      this.dumpBuffer(name);
      return;
    }

    let url;
    let filestream;
    let name;
    // A stream is written to its file as it is made, so the file has to be named first;
    // anything else is named once it is complete.
    if (canStream) {
      name = await AlertPolyfill.prompt(Localize.getMessage('player_filename_prompt'), suggestedName);
      if (!name || this.client.player !== player) {
        return;
      }
      filestream = /** @type {StreamSaverApi} */ (streamSaver).createWriteStream(name + '.' + saveExtension);
    }

    // The file kept is of the quality and audio track it was made of: saved again after a
    // change of either, it was the previous one's file under the new name.
    const levels = String(player.getCurrentVideoLevelID?.()) + '|' + String(player.getCurrentAudioLevelID?.());
    if (this.reuseDownloadURL && this.downloadURL && isComplete && /** @type {string|undefined} */ (this.downloadURLLevels) === levels) {
      url = this.downloadURL;
    } else {
      this.reuseDownloadURL = isComplete;
      let result;
      this.makingDownload = true;
      this.askingToSave = false;
      this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_start'), 'info');
      DOMElements.saveNotifBanner.style.display = '';
      DOMElements.saveNotifBanner.style.color = '';
      try {
        const start = performance.now();
        this.pendingSave = player.saveVideo({
          onProgress: (/** @type {number} */ progress) => {
            this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_progress', [Math.floor(progress * 100)]), 'info');
          },
          registerCancel: (/** @type {() => void} */ cancel) => {
            // Multiple layers (the player itself, and any muxer it hands
            // off to) each register their own cancel callback. Compose
            // rather than overwrite, or only the last one registered would
            // ever run.
            const previousCancel = this.downloadCancel;
            this.downloadCancel = () => {
              if (previousCancel) previousCancel();
              cancel();
            };
          },
          filestream,
          partialSave: doPartial,
        });
        result = await this.pendingSave;
        this.pendingSave = null;
        const end = performance.now();
        console.log('Save took ' + (end - start) / 1000 + 's');
      } catch (e) {
        console.error(e);
        // A stream the player never wrote to (a direct download whose server said no) is
        // ended here; one it wrote to, it aborted itself, and this does nothing.
        filestream?.abort(e).catch(() => {});
        this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_fail'), 'error', 2000);
        this.makingDownload = false;
        this.downloadCancel = null;
        this.pendingSave = null;
        DOMElements.saveNotifBanner.style.display = 'none';

        if (/** @type {Error} */ (e).message === 'Cancelled') {
          console.error(e);
          this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_cancelled'), 'info', 2000);
        } else {
          this.showSaveFailed(true);
          if (await AlertPolyfill.confirm(Localize.getMessage('player_savevideo_failed_ask_archive'), 'error',
              Localize.getMessage('player_savevideo_archive_button'))) {
            if (!name) {
              name = await AlertPolyfill.prompt(Localize.getMessage('player_filename_prompt'), suggestedName);
            }
            if (name) {
              this.dumpBuffer(name);
            }
          }
        }
        return;
      }

      DOMElements.saveNotifBanner.style.display = 'none';
      this.downloadCancel = null;
      this.makingDownload = false;
      this.askingToSave = true;


      this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_complete'), 'info', 2000);

      if (!canStream) {
        url = URL.createObjectURL(result.blob);
      }

      // The url this one replaces goes once its download is over (revoking it
      // at once would kill a download still reading it). A sweep 10 s after
      // each save used to reap it, and left it alone when it was still the
      // current one then: a save made later than that kept the previous file
      // in memory, or its OPFS file pinned, for the rest of the session.
      this.releaseDownloadURL();
      this.downloadURL = url;
      this.downloadURLLevels = levels;
      this.downloadURLRelease = result.release || null;
    }

    if (!canStream) {
      if (!name) {
        name = await AlertPolyfill.prompt(Localize.getMessage('player_filename_prompt'), suggestedName);
      }
      if (!name) {
        this.releaseDownloadURL();
        this.reuseDownloadURL = false;
        return;
      }

      this.downloadURLDownload = await Utils.downloadURL(/** @type {string} */ (url), name + '.' + saveExtension);
      this.downloadURLDownloads.push(this.downloadURLDownload);
      this.showSaveFailed(this.downloadURLDownload === null, player);
      // null: Firefox refused the download (no room, a folder it cannot write to), and after
      // "Save complete" nothing said so. false: the user cancelled its Save As, and nothing was saved.
      if (this.downloadURLDownload === null) {
        this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_fail'), 'error', 4000);
      } else if (this.downloadURLDownload === false) {
        this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_cancelled'), 'info', 2000);
      }
    }
  }

  /**
   * Saves one audio track as a file of its own, `<name>.audio.<language or label>.m4a`, its parts fetched as
   * needed: one not playing too. As the video's save: the name asked for, the progress in the status line, one
   * save at a time; asked again for the track it is saving, it cancels. Never rejects: a failure shows in the
   * status line.
   * @param {string|null} levelId - An id of the player's audio levels (getSavableAudioLevels where it has them,
   *   else getAudioLevels); null for the sound that plays, the only one of a video without audio levels.
   * @return {Promise<void>}
   */
  async saveAudioTrack(levelId) {
    // A click while a question is open would start a second save (saveVideo).
    if (this.askingToSave) return;
    this.askingToSave = true;
    try {
      await this.saveAudioTrackAsked(levelId);
    } catch (e) {
      console.error(e);
      this.setStatusMessage('save-video', Localize.getMessage('player_saveaudio_fail'), 'error', 4000);
    } finally {
      this.askingToSave = false;
    }
  }

  /**
   * The audio tracks saveAudioTrack takes, by id: the player's audio levels, and an MP4's tracks Firefox cannot
   * play (Dolby, DTS) too. Empty for a video without audio levels: its sound saves as saveAudioTrack(null).
   * @return {Map<string, import('../players/Levels.mjs').AudioLevel>}
   */
  savableAudioLevels() {
    const player = this.client.player;
    if (!player) return new Map();
    return ('getSavableAudioLevels' in player ? player.getSavableAudioLevels() : player.getAudioLevels()) || new Map();
  }

  /**
   * The level an audio save is named after: none for a video without audio levels.
   * @param {import('../FastStreamClient.mjs').Player} player
   * @param {string|null} levelId
   * @return {import('../players/Levels.mjs').AudioLevel|undefined}
   */
  audioLevelOf(player, levelId) {
    const id = levelId ?? player.getCurrentAudioLevelID();
    return id === null ? undefined : this.savableAudioLevels().get(/** @type {string} */ (id));
  }

  /** @param {string|null} levelId */
  async saveAudioTrackAsked(levelId) {
    const player = this.client.player;
    if (!player) {
      await AlertPolyfill.alert(Localize.getMessage('player_nosource_alert'), 'error');
      return;
    }

    if (this.makingDownload) {
      if (this.savingAudioTrack === levelId && this.downloadCancel) {
        this.downloadCancel();
        DOMElements.saveNotifBanner.style.color = 'gold';
        this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_cancelling'), 'info');
      } else {
        await AlertPolyfill.alert(Localize.getMessage('player_savevideo_inprogress_alert'), 'error');
      }
      return;
    }

    const check = player.canSaveAudio(levelId);
    if (!check.canSave) {
      await AlertPolyfill.alert(Localize.getMessage(check.live ? 'player_saveaudio_live' : 'player_saveaudio_unsupported'), 'error');
      return;
    }
    if (!check.isComplete && EnvUtils.isIncognito()) {
      const res = await AlertPolyfill.confirm(Localize.getMessage('player_saveaudio_incognito_confirm'), 'warning');
      if (!res || this.client.player !== player) return;
    }

    // Named as the video's save names the video (saveVideoAsked).
    const videoName = (/** @type {?ReturnType<typeof import('../utils/MediaTitle.mjs').guessMediaInfo>|undefined} */ (this.client.mediaInfo)?.name || 'video').replaceAll(' ', '_');
    const suggestedName = audioFileName(videoName, this.audioLevelOf(player, levelId));

    this.makingDownload = true;
    this.savingAudioTrack = levelId;
    // A cancel holds from the start: one that came before a step of the save registered its own (a playlist still
    // fetched, the next video's reset) cancels that step as it registers.
    let cancelled = false;
    this.downloadCancel = () => {
      cancelled = true;
    };
    // A click now cancels: makingDownload is set.
    this.askingToSave = false;
    this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_start'), 'info');
    DOMElements.saveNotifBanner.style.display = '';
    DOMElements.saveNotifBanner.style.color = '';
    this.showSaveFailed(false);
    let result;
    try {
      this.pendingSave = player.saveAudioTrack(levelId, {
        onProgress: (/** @type {number} */ progress) => {
          this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_progress', [Math.floor(progress * 100)]), 'info');
        },
        // Composed, as the video's: the player and its converter each register one.
        registerCancel: (/** @type {() => void} */ cancel) => {
          if (cancelled) {
            cancel();
            return;
          }
          const previousCancel = this.downloadCancel;
          this.downloadCancel = () => {
            if (previousCancel) previousCancel();
            cancel();
          };
        },
      });
      result = await this.pendingSave;
    } catch (e) {
      console.error(e);
      const cancelled = /** @type {Error} */ (e)?.message === 'Cancelled';
      this.setStatusMessage('save-video', Localize.getMessage(cancelled ? 'player_savevideo_cancelled' : 'player_saveaudio_fail'),
          cancelled ? 'info' : 'error', cancelled ? 2000 : 4000);
      this.showSaveFailed(!cancelled);
      return;
    } finally {
      DOMElements.saveNotifBanner.style.display = 'none';
      this.makingDownload = false;
      this.savingAudioTrack = undefined;
      this.downloadCancel = null;
      this.pendingSave = null;
      // The name is asked for next: a click meanwhile starts nothing.
      this.askingToSave = true;
    }
    // Cancelled when it was done, or the next video came: its file is not offered.
    if (cancelled || this.client.player !== player) {
      result.release(true);
      return;
    }
    this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_complete'), 'info', 2000);

    const url = URL.createObjectURL(result.blob);
    const name = await AlertPolyfill.prompt(Localize.getMessage('player_filename_prompt'), suggestedName);
    if (!name) {
      URL.revokeObjectURL(url);
      result.release(true);
      return;
    }
    const download = await Utils.downloadURL(url, name + '.' + result.extension);
    this.showSaveFailed(download === null, player);
    // null: Firefox refused it; false: the user cancelled its Save As (saveVideoAsked).
    if (download === null) {
      this.setStatusMessage('save-video', Localize.getMessage('player_saveaudio_fail'), 'error', 4000);
    } else if (download === false) {
      this.setStatusMessage('save-video', Localize.getMessage('player_savevideo_cancelled'), 'info', 2000);
    }
    // Not kept for another download, as the video's is: the next save of the track makes it again.
    releaseWhenDownloaded(url, [download], result.release);
  }

  /**
   * Lets go of this.downloadURL: it is revoked once its last download is over, and the
   * blob store its file reads from (a merged save's OPFS session) is closed then. The
   * store used to close two minutes after the save, and a closed session is deleted by the
   * next player or save that starts: a longer download, or the same file saved again (a
   * complete save's URL is reused), lost its file.
   */
  releaseDownloadURL() {
    const release = this.downloadURLRelease;
    if (this.downloadURL) {
      releaseWhenDownloaded(this.downloadURL, this.downloadURLDownloads, release);
    } else {
      release?.();
    }
    this.downloadURL = null;
    this.downloadURLDownload = undefined;
    this.downloadURLDownloads = [];
    this.downloadURLRelease = null;
  }

  /**
   * @param {string} name
   */
  async dumpBuffer(name) {
    const {player} = this.client;
    const entries = this.client.downloadManager.getCompletedEntries();
    const filestream = /** @type {StreamSaverApi} */ (streamSaver).createWriteStream(name + '.fsa');
    try {
      await FastStreamArchiveUtils.writeFSAToStream(filestream, player, entries, (/** @type {number} */ progress)=>{
        this.setStatusMessage('save-video', Localize.getMessage('player_archiver_progress', [Math.floor(progress * 100)]), 'info');
      });

      this.setStatusMessage('save-video', Localize.getMessage('player_archiver_saved'), 'info', 2000);
    } catch (e) {
      console.error(e);
      this.setStatusMessage('save-video', Localize.getMessage('player_archiver_fail'), 'error', 2000);
      this.showSaveFailed(true, player);
      AlertPolyfill.errorSendToDeveloper(/** @type {Error} */ (e));
    }
  }

  /**
   * @param {DragEvent} e
   */
  async onFileDrop(e) {
    e.stopPropagation();
    e.preventDefault();

    // A drop event carries its data.
    const dt = /** @type {DataTransfer} */ (e.dataTransfer);
    const files = dt.files;
    if (files.length === 0) {
      return;
    }
    const captions = [];
    const audioFormats = [
      'mp3',
      'wav',
      'm4a',
      'm4r',
      'mkv',
      'webm',
    ];

    const subtitleFormats = [
      'vtt',
      'srt',
      'xml',
    ];

    /** @type {?VideoSource} */
    let newSource = null;
    // An archive's stored downloads (parseFSA's entries), for the download manager.
    /** @type {?Array<import('../network/DownloadEntry.mjs').DownloadEntry>} */
    let newEntries = null;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const ext = URLUtils.get_url_extension(file.name);

      if (ext === 'json') {
        // An exported audio profile, the only .json the player took: skipped since the
        // audio settings went, rather than tried as a video.
        continue;
      } else if (subtitleFormats.includes(ext)) {
        captions.push({
          url: window.URL.createObjectURL(file),
          name: file.name.substring(0, file.name.length - 4),
        });
      } else if (audioFormats.includes(ext)) {
        // The File itself: VideoSource makes its blob: URL (fromFile). That URL is not
        // revoked when another source replaces this one: the client plays and lists a copy
        // (addSource), which does not carry shouldRevoke, and the Sources browser plays the
        // file again from that URL. It lives as long as the player page.
        newSource = new VideoSource(file, {}, PlayerModes.DIRECT);
        newSource.identifier = file.name + 'size' + file.size;
      } else if (URLUtils.getModeFromExtension(ext)) {
        let mode = URLUtils.getModeFromExtension(ext);
        if (mode === PlayerModes.ACCELERATED_MP4) {
          mode = PlayerModes.DIRECT;
        }
        newSource = new VideoSource(file, {}, mode);
        newSource.identifier = file.name + 'size' + file.size;
      } else if (ext === 'fsa') {
        try {
          // What parseFSA returns, as parseFSAFile says (its type says Object).
          const {source, entries, currentLevel, currentAudioLevel} = /** @type {Awaited<ReturnType<typeof FastStreamArchiveUtils.parseFSA>>} */ (await FastStreamArchiveUtils.parseFSAFile(file, (/** @type {number} */ progress)=>{
            this.setStatusMessage('save-video', Localize.getMessage('player_archive_loading', [Math.floor(progress * 100)]), 'info');
          }, this.client.downloadManager));

          newEntries = entries;

          newSource = new VideoSource(source.url, null, source.mode);
          newSource.identifier = source.identifier;
          newSource.headers = source.headers;
          newSource.loadedFromArchive = true;
          newSource.defaultLevelInfo = {
            level: currentLevel,
            audioLevel: currentAudioLevel,
          };
        } catch (e) {
          console.error(e);
          this.setStatusMessage('save-video', Localize.getMessage('player_archive_fail'), 'error', 2000);
        }
      }
    }

    if (newSource) {
      if (newEntries) {
        this.client.downloadManager.resetOverride(true);
        this.client.downloadManager.setEntries(newEntries);
      }

      try {
        await this.client.addSource(newSource, true);
        // Once loaded: "loaded" came before, and a source that would not load said nothing.
        if (newSource.loadedFromArchive) {
          this.setStatusMessage('save-video', Localize.getMessage('player_archive_loaded'), 'info', 2000);
        }
      } catch (e) {
        console.error(e);
        if (/** @type {VideoSource} */ (newSource).loadedFromArchive) {
          this.setStatusMessage('save-video', Localize.getMessage('player_archive_fail'), 'error', 4000);
        }
      }

      if (newEntries) {
        this.client.downloadManager.resetOverride(false);
      }
    }

    // One file that cannot be read is left out: its error dropped every caption of the drop,
    // and the video dropped with them never started.
    /** @type {SubtitleTrack[]} */ ((await Promise.all(captions.map(async (file) => {
      const track = new SubtitleTrack(file.name);
      try {
        await track.loadURL(file.url);
      } catch (e) {
        console.warn('A dropped subtitle file could not be read', file.name, e);
        return null;
      } finally {
        // loadURL() only ever fetches this once - nothing holds onto the
        // blob URL afterward, so it would otherwise leak for the tab's
        // whole lifetime instead of being freed right after use.
        window.URL.revokeObjectURL(file.url);
      }
      return track;
    }))).filter(Boolean)).forEach((/** @type {SubtitleTrack} */ track) => {
      // A track: filter(Boolean) left no null.
      const returnedTrack = this.client.loadSubtitleTrack(track);
      this.client.interfaceController.subtitlesManager.activateTrack(returnedTrack);
    });

    // Only a dropped video plays: a subtitle file or an audio profile started the video.
    if (newSource) {
      this.client.play().catch((e) => console.warn('Could not play', e));
    }
  }

  /**
   * @param {boolean} failed - Red with a "!" on the save button until it is clicked: its message is gone after seconds.
   * @param {Object|null} [player] - The one saved from: its late answer does not mark the next video's button.
   */
  showSaveFailed(failed, player = this.client.player) {
    if (player !== this.client.player) return;
    DOMElements.download.classList.toggle('failed', failed);
  }

  reset() {
    this.showSaveFailed(false);
    this.reuseDownloadURL = false;
    this.releaseDownloadURL();

    // Second line of defense: the caller (FastStreamClient.resetPlayer)
    // should already have canceled and awaited any in-flight save before
    // reaching this point. Clear the flags anyway so a save that somehow
    // wasn't canceled first can't leave the Save button permanently stuck.
    this.makingDownload = false;
    this.savingAudioTrack = undefined;
    this.downloadCancel = null;
    this.pendingSave = null;
  }

  destroy() {
    this.releaseDownloadURL();
    this.makingDownload = false;
    this.savingAudioTrack = undefined;
    this.downloadCancel = null;
    this.pendingSave = null;
  }
}
