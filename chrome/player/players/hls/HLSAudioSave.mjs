// @ts-check
// One audio track of an HLS stream saved as a file of its own (HLSPlayer.saveAudioTrack).
import {M3U8Parser, PlaylistLevelType} from '../../modules/hls.mjs';
import {sourceHeadersFor} from '../../VideoSource.mjs';
import {SaveFragmentFetcher} from '../SaveFragmentFetcher.mjs';
import {allDownloaded, copyAudioOfFragments, hasMedia, mediaFragments, pinForSave, unpin} from '../AudioTrackSave.mjs';
import {storeLevel} from './HLSFragmentStore.mjs';
import {HLSFragmentRequester} from './HLSFragmentRequester.mjs';
import {readSaveInit} from './HLSSaveInit.mjs';

/** @typedef {import('./HLSPlayer.mjs').default} HLSPlayer */
/** @typedef {import('./HLSFragment.mjs').HLSFragment} HLSFragment */
/** @typedef {import('../AudioTrackSave.mjs').AudioSaveOptions} AudioSaveOptions */
/** @typedef {import('../AudioTrackSave.mjs').AudioSaveResult} AudioSaveResult */

/**
 * Where an audio track's sound is: a rendition with a playlist of its own (EXT-X-MEDIA with a URI), or the
 * segments of the level that plays (no renditions, or one without a URI).
 * @typedef {{rendition: true, identifier: string, index: number, track: import('../../modules/hls.mjs').MediaPlaylist}
 *   | {rendition: false, identifier: string, level: import('../../modules/hls.mjs').Level}} HLSAudioSource
 */

/**
 * @param {HLSPlayer} player
 * @param {string|null} levelId - A getAudioLevels id; null for the sound that plays.
 * @return {?HLSAudioSource} Null for an id the stream does not have.
 */
export function hlsAudioSource(player, levelId) {
  const id = levelId ?? player.getCurrentAudioLevelID();
  if (id !== null) {
    const {trackID, levelID} = player.getIndexes(id);
    const track = trackID === 1 ? player.hls.audioTracks[levelID] : undefined;
    if (!track) return null;
    if (track.url) return {rendition: true, identifier: id, index: levelID, track};
  }
  const levelIdentifier = player.getCurrentVideoLevelID();
  const level = levelIdentifier === null ? undefined : player.hls.levels[player.getIndexes(levelIdentifier).levelID];
  return level ? {rendition: false, identifier: /** @type {string} */ (levelIdentifier), level} : null;
}

/**
 * @param {HLSPlayer} player
 * @param {string|null} levelId
 * @return {import('../AudioTrackSave.mjs').AudioSaveCheck}
 */
export function canSaveHlsAudio(player, levelId) {
  const source = hlsAudioSource(player, levelId);
  if (!source) return {canSave: false, isComplete: false};
  const fragments = /** @type {Array<HLSFragment>|undefined} */ (player.client.getFragments(source.identifier));
  if (hasMedia(fragments)) {
    return {canSave: true, isComplete: allDownloaded(/** @type {Array<HLSFragment>} */ (fragments))};
  }
  // A rendition no one loaded: its playlist is read for the save, but a live one's window moves on with the
  // stream, which only the track that plays follows.
  if (source.rendition && player.isLive) return {canSave: false, isComplete: false, live: true};
  return {canSave: source.rendition, isComplete: false};
}

/**
 * Reads a rendition's playlist and stores its segments, as hls.js's own load of it would (HLSPlayer.trackUpdated).
 * @param {HLSPlayer} player
 * @param {number} index - Its place in hls.audioTracks.
 * @param {import('../../modules/hls.mjs').MediaPlaylist} track
 * @param {AudioSaveOptions['registerCancel']} registerCancel
 * @return {Promise<import('../../modules/hls.mjs').LevelDetails>}
 */
export async function loadRendition(player, index, track, registerCancel) {
  const source = /** @type {import('../../VideoSource.mjs').VideoSource} */ (player.source);
  /** @type {{url: string, text: string}} */
  const loaded = await new Promise((resolve, reject) => {
    const watcher = player.client.downloadManager.getFile({
      url: track.url,
      responseType: 'text',
      // Login headers only to the source's own site (VideoSource.headersFor).
      headers: sourceHeadersFor(source, track.url),
    }, {
      onSuccess: async (entry) => {
        try {
          resolve({url: entry.url, text: /** @type {string} */ (await entry.getDataFromBlob())});
        } catch (e) {
          reject(e);
        }
      },
      onFail: () => reject(new Error('The audio track\'s playlist could not be loaded')),
      onAbort: () => reject(new Error('Aborted download')),
    });
    registerCancel(() => {
      // A shared download can keep running without notifying the watcher that left.
      reject(new Error('Cancelled'));
      watcher.abort();
    });
  });
  // The redirected address: the segments' relative addresses are relative to it, as hls.js reads them.
  const details = M3U8Parser.parseLevelPlaylist(loaded.text, loaded.url || track.url, index, PlaylistLevelType.AUDIO, 0,
      player.variableList ?? null);
  if (details.playlistParsingError) throw details.playlistParsingError;
  // A delta update names only the new segments; the list it adds to was never loaded.
  if (details.skippedSegments) throw new Error('The audio track\'s playlist skips segments');
  details.trackID = 1;
  if (!details.fragments.length) {
    throw new Error('The audio track\'s playlist lists no segments');
  }
  if (!HLSFragmentRequester.takeOverDecryption(details.fragments)) {
    throw new Error('The audio track is encrypted in a way FastStream cannot decrypt');
  }
  storeLevel(player.client, details, (level) => player.getIdentifier(1, level));
  return details;
}

/**
 * Saves an audio track as an audio file: a rendition's segments, fetched as needed, or the sound demuxed out of the
 * level's own (transport streams through HLS2MP4, fMP4 through the remuxer).
 * @param {HLSPlayer} player
 * @param {string|null} levelId
 * @param {AudioSaveOptions} options
 * @return {Promise<AudioSaveResult>}
 */
export async function saveHlsAudio(player, levelId, options) {
  const source = hlsAudioSource(player, levelId);
  if (!source) throw new Error('The stream has no such audio track');
  const client = player.client;

  let details = source.rendition ? source.track.details : source.level.details;
  if (source.rendition && !hasMedia(client.getFragments(source.identifier))) {
    details = await loadRendition(player, source.index, source.track, options.registerCancel);
  }
  const stored = /** @type {Array<HLSFragment>} */ (client.getFragments(source.identifier) || []);
  const fragments = mediaFragments(stored);
  if (!fragments.length) throw new Error('Nothing of the audio track is known yet');
  const duration = details?.totalduration || fragments.reduce((sum, fragment) => sum + fragment.duration, 0);

  const fetcher = new SaveFragmentFetcher(player.fragmentRequester, fragments, client.downloadManager.downloaderLimit());
  options.registerCancel(() => fetcher.cancel());

  // Read before the fragments are pinned: a pinned fragment is unpinned only by its getEntry or unpin().
  const initData = await readSaveInit(player, /** @type {import('./HLSFragmentStore.mjs').FragmentStore} */ (stored), fragments);

  const entryOf = (/** @type {import('../Fragment.mjs').Fragment} */ fragment) => client.downloadManager.getEntry(fragment.getContext());
  // A rendition's fMP4 goes to the merger as the separate audio track it is (1); the rest as the level (0).
  const saveFragments = pinForSave(fragments, initData && source.rendition ? 1 : 0, fetcher, entryOf);
  try {
    if (initData && source.rendition) {
      const {DASH2MP4} = await import('../../modules/dash2mp4/dash2mp4.mjs');
      const dash2mp4 = new DASH2MP4(options.registerCancel);
      dash2mp4.on('progress', options.onProgress);
      const codec = source.track.audioCodec;
      // The merger reads each fragment only through getEntry: an HLS one serves as a DASH one does.
      const blob = await dash2mp4.convert(null, 0, null, codec ? `audio/mp4; codecs="${codec}"` : null, duration,
          initData.buffer, /** @type {Array<*>} */ (saveFragments));
      return {blob, extension: 'm4a', release: (removeFiles) => dash2mp4.release(removeFiles)};
    }
    if (initData) {
      return await copyAudioOfFragments(saveFragments, initData, duration, options);
    }
    const {HLS2MP4} = await import('../../modules/hls2mp4/hls2mp4.mjs');
    const hls2mp4 = new HLS2MP4(options.registerCancel, {audioOnly: true});
    hls2mp4.on('progress', options.onProgress);
    // The transmuxer takes the stream's codecs and length from a level: a rendition stands in as one.
    const level = source.rendition ?
      /** @type {import('../../modules/hls.mjs').Level} */ (/** @type {unknown} */ ({
        details: details || {totalduration: duration},
        audioCodec: source.track.audioCodec,
        videoCodec: '',
      })) : source.level;
    const blob = await hls2mp4.convert(level, null, undefined, null, saveFragments);
    return {blob, extension: 'm4a', release: (removeFiles) => hls2mp4.release(removeFiles)};
  } catch (e) {
    fetcher.cancel();
    throw e;
  } finally {
    unpin(saveFragments);
  }
}
