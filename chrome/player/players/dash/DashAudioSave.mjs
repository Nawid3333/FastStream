// @ts-check
// One audio track of a DASH stream saved as a file of its own (DashPlayer.saveAudioTrack).
import {SaveFragmentFetcher} from '../SaveFragmentFetcher.mjs';
import {allDownloaded, copyAudioOfFragments, hasMedia, mediaFragments, pinForSave, unpin} from '../AudioTrackSave.mjs';
import {limitAudioPreparation} from './DashLoader.mjs';
import {DashFragment} from './DashFragment.mjs';
import {DashTrackUtils} from './DashTrackUtils.mjs';

/** @typedef {import('./DashPlayer.mjs').default} DashPlayer */
/** @typedef {import('../../modules/dash.mjs').Representation} Representation */
/** @typedef {import('../../modules/dash.mjs').MediaInfo} MediaInfo */
/** @typedef {import('../../modules/dash.mjs').FragmentRequest} FragmentRequest */
/** @typedef {import('../AudioTrackSave.mjs').AudioSaveOptions} AudioSaveOptions */
/** @typedef {import('../AudioTrackSave.mjs').AudioSaveResult} AudioSaveResult */

/**
 * Where an audio track's sound is: a representation of its own (any language's adaptation set, the one that plays
 * or not), or the video's segments when the stream has no audio of its own.
 * @typedef {{separate: true, identifier: string, mediaInfo: MediaInfo, representationId: string}
 *   | {separate: false, identifier: string}} DashAudioSource
 */

/**
 * @param {DashPlayer} player
 * @param {string|null} levelId - A getAudioLevels id ('audio-<representation id>'); null for the sound that plays.
 * @return {?DashAudioSource} Null for an id the stream does not have.
 */
export function dashAudioSource(player, levelId) {
  const id = levelId ?? player.getCurrentAudioLevelID();
  if (id !== null) {
    const level = player.getAudioLevels().get(id);
    const parts = DashTrackUtils.deconstructLevel(id);
    if (!level?.track || typeof parts === 'string') return null;
    return {separate: true, identifier: id, mediaInfo: level.track, representationId: parts.id};
  }
  const video = player.getCurrentVideoLevelID();
  return video === null ? null : {separate: false, identifier: video};
}

/**
 * @param {DashPlayer} player
 * @return {boolean}
 */
function isLive(player) {
  try {
    return player.dash.isDynamic();
  } catch (e) {
    // Not known before the manifest is read: as for a video on demand.
    return false;
  }
}

/**
 * @param {DashPlayer} player
 * @param {string|null} levelId
 * @return {import('../AudioTrackSave.mjs').AudioSaveCheck}
 */
export function canSaveDashAudio(player, levelId) {
  const source = dashAudioSource(player, levelId);
  // A save holds one period, as the video's (DashPlayer.canSave).
  if (!source || player.dash.getStreamController().getStreams().length > 1) return {canSave: false, isComplete: false};
  const fragments = player.client.getFragments(source.identifier);
  if (hasMedia(fragments)) {
    return {canSave: true, isComplete: allDownloaded(/** @type {Array<DashFragment>} */ (fragments))};
  }
  // Segments listed for the save: a live stream's move on with it, which only the track that plays follows.
  if (source.separate && isLive(player)) return {canSave: false, isComplete: false, live: true};
  return {canSave: source.separate, isComplete: false};
}

/**
 * The representation a level names: dash.js's own for the adaptation set that plays, else one made from the
 * manifest for this save (DashAdapter.getVoRepresentations), which dash.js never sees.
 * @param {DashPlayer} player
 * @param {MediaInfo} mediaInfo
 * @param {string} representationId
 * @return {?Representation}
 */
function representationOf(player, mediaInfo, representationId) {
  const own = mediaInfo.representations?.find((rep) => String(rep.id) === representationId);
  if (own) return own;
  return player.dash.getDashAdapter().getVoRepresentations(mediaInfo)
      .find((rep) => String(rep.id) === representationId) || null;
}

/**
 * Lists a representation's segments into the store under its level, as DashPlayer.extractFragments does for the
 * adaptation sets that play: through the audio stream processor's segment controller and DashHandler, which
 * serve any audio representation of the period. One of a single file with an index (SegmentBase) has its index
 * read first.
 * @param {DashPlayer} player
 * @param {DashAudioSource & {separate: true}} source
 * @param {AbortSignal} signal
 */
export async function storeRepresentation(player, source, signal) {
  signal.throwIfAborted();
  const processor = player.dash.getStreamController().getActiveStream()?.getStreamProcessors()
      ?.find((candidate) => candidate.getType() === 'audio');
  if (!processor) throw new Error('No audio plays: no way to list another audio track\'s segments');
  const original = representationOf(player, source.mediaInfo, source.representationId);
  if (!original) throw new Error('The audio track is not in the manifest');
  // Discovery mutates the representation; neither that state nor cancellation belongs to playback.
  const rep = /** @type {Representation} */ (Object.assign(Object.create(Object.getPrototypeOf(original)), original));
  limitAudioPreparation(rep, signal);
  const segmentsController = processor.getSegmentsController();
  const dashHandler = processor.getDashHandler();
  const level = source.identifier;
  const client = player.client;

  if (!rep.hasInitialization()) {
    // An index-only file: its init segment's range is found in its first bytes.
    await segmentsController.updateInitData(rep, false);
    signal.throwIfAborted();
    if (!rep.hasInitialization()) throw new Error('Could not find the audio initialization segment');
  }

  /** @type {Array<FragmentRequest>} */
  let requests;
  if (rep.hasSegments() || /** @type {{segments?: unknown}} */ (rep).segments) {
    requests = /** @type {Array<FragmentRequest>} */ ((segmentsController.getAllSegments(rep) || [])
        .map((segment) => dashHandler._getRequestForSegment(source.mediaInfo, segment)).filter(Boolean));
  } else {
    requests = await indexedRequests(segmentsController, dashHandler, source.mediaInfo, rep);
    signal.throwIfAborted();
  }
  if (!requests.length) throw new Error('The audio track lists no segments');
  if (rep.hasInitialization() && !client.getFragment(level, -1)) {
    const init = dashHandler.getInitRequest(source.mediaInfo, rep);
    if (init) {
      init.level = level;
      init.index = -1;
      init.startTime = init.duration = 0;
      client.makeFragment(level, -1, new DashFragment(init));
    }
  }
  requests.forEach((request) => {
    request.level = level;
    const fragment = new DashFragment(request);
    if (!client.getFragment(level, fragment.sn)) {
      client.makeFragment(level, fragment.sn, fragment);
    }
  });
}

/**
 * The segments a single file's index (sidx) lists, as requests DashFragment takes.
 * @param {import('../../modules/dash.mjs').SegmentsController} segmentsController
 * @param {import('../../modules/dash.mjs').DashHandler} dashHandler
 * @param {MediaInfo} mediaInfo
 * @param {Representation} rep
 * @return {Promise<Array<FragmentRequest>>}
 */
async function indexedRequests(segmentsController, dashHandler, mediaInfo, rep) {
  /** @type {?{segments?: Array<{media: string|null, mediaRange: string, startTime: number, duration: number, timescale: number}>}} */
  const loaded = await segmentsController.updateSegmentData(rep, false);
  // Media time to the period's time, as dash.js's own segments are (calcPresentationTimeFromMediaTime).
  const offset = (rep.adaptation?.period?.start || 0) - (rep.presentationTimeOffset || 0);
  return (loaded?.segments || []).flatMap((segment, index) => {
    const mediaStartTime = segment.startTime / segment.timescale;
    // MP4 index entries omit the URL; DashHandler resolves the representation's BaseURL.
    const request = dashHandler._getRequestForSegment(mediaInfo, /** @type {import('../../modules/dash.mjs').Segment} */ ({
      representation: rep,
      media: segment.media,
      mediaRange: segment.mediaRange,
      duration: segment.duration / segment.timescale,
      mediaStartTime,
      presentationStartTime: mediaStartTime + offset,
      index,
    }));
    return request ? [request] : [];
  });
}

/**
 * Saves an audio track as an audio file: a representation's segments (another language's too, fetched as needed)
 * through the merger, or the sound copied out of the video's when the stream has no audio of its own.
 * @param {DashPlayer} player
 * @param {string|null} levelId
 * @param {AudioSaveOptions} options
 * @return {Promise<AudioSaveResult>}
 */
export async function saveDashAudio(player, levelId, options) {
  const source = dashAudioSource(player, levelId);
  if (!source) throw new Error('The stream has no such audio track');
  const client = player.client;
  if (source.separate && !hasMedia(client.getFragments(source.identifier))) {
    const preparation = new AbortController();
    options.registerCancel(() => preparation.abort(new Error('Cancelled')));
    const {signal} = preparation;
    signal.throwIfAborted();
    const timeout = setTimeout(() => preparation.abort(new Error('Timed out preparing the audio track')), 30000);
    try {
      // A loader may have already handed off its response when cancellation arrives.
      await Promise.race([
        new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true})),
        storeRepresentation(player, source, signal),
      ]);
      signal.throwIfAborted();
    } finally {
      clearTimeout(timeout);
      preparation.abort();
    }
  }
  const stored = /** @type {Array<DashFragment>} */ (client.getFragments(source.identifier) || []);
  const fragments = mediaFragments(stored);
  if (!fragments.length) throw new Error('Nothing of the audio track is known yet');
  const duration = source.separate && source.mediaInfo.streamInfo?.duration ||
    fragments.reduce((sum, fragment) => sum + fragment.duration, 0);

  const fetcher = new SaveFragmentFetcher(player.fragmentRequester, fragments, client.downloadManager.downloaderLimit());
  options.registerCancel(() => fetcher.cancel());

  const init = /** @type {DashFragment|undefined} */ (/** @type {Object<number, *>} */ (stored)[-1]);
  /** @type {?Uint8Array} */
  let initData = null;
  if (init) {
    const initFetcher = new SaveFragmentFetcher(player.fragmentRequester, [init], 1);
    options.registerCancel(() => initFetcher.cancel());
    const entry = await initFetcher.entry(0, () => client.downloadManager.getEntry(init.getContext()));
    initData = new Uint8Array(await entry.getDataFromBlob());
  }

  const entryOf = (/** @type {import('../Fragment.mjs').Fragment} */ fragment) => client.downloadManager.getEntry(fragment.getContext());
  const merged = source.separate && !!initData;
  const saveFragments = pinForSave(fragments, merged ? 1 : 0, fetcher, entryOf);
  try {
    if (!merged) {
      return await copyAudioOfFragments(saveFragments, initData, duration, options);
    }
    const {DASH2MP4} = await import('../../modules/dash2mp4/dash2mp4.mjs');
    const dash2mp4 = new DASH2MP4(options.registerCancel);
    dash2mp4.on('progress', options.onProgress);
    const blob = await dash2mp4.convert(null, 0, null, source.mediaInfo.mimeType, duration,
        /** @type {Uint8Array} */ (initData).buffer, saveFragments);
    return {blob, extension: 'm4a', release: (removeFiles) => dash2mp4.release(removeFiles)};
  } catch (e) {
    fetcher.cancel();
    throw e;
  } finally {
    unpin(saveFragments);
  }
}
