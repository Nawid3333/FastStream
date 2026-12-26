// @ts-check
import {DownloadStatus} from '../enums/DownloadStatus.mjs';
import {ReferenceTypes} from '../enums/ReferenceTypes.mjs';
import {Localize} from '../modules/Localize.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {StringUtils} from '../utils/StringUtils.mjs';
import {Utils} from '../utils/Utils.mjs';
import {
  chooseToRelease,
  DEFAULT_BUDGET_BYTES,
  DISK_ONLY_ROOM_BYTES,
  HIGH,
  isFull,
  KEEP_IN_RAM_ONLY_WINDOW,
  KEEP_ON_DISK_WINDOW,
  LOW,
  shareOf,
  weightOf,
} from './MemoryBudget.mjs';
import {
  AT_PLAYHEAD_S,
  besidePlayhead,
  downloadingOutside,
  KEEP_AHEAD_S,
  KEEP_BEHIND_S,
  shouldConcentrate,
  storeHoldsPlayhead,
} from './PlayheadFirst.mjs';
import {isTimed, untimedSpans} from './UntimedSpans.mjs';

/** How long after a seek in an MP4 nothing is downloaded ahead unless playback has asked for its place. */
const PLAYBACK_ASKS_MS = 50;

/** @typedef {import('../players/Fragment.mjs').Fragment} Fragment */
/** @typedef {import('./UntimedSpans.mjs').Span} Span */
/** @typedef {Fragment & {rangeStart?: number, rangeEnd?: number}} RangeFragment - An MP4's is a range of its file. */

/**
 * What the scheduler reads of the client: its tracks and their fragments, the element and its playhead, the options,
 * the room on the disk, the other players (peers), and where it says why a video is not kept whole.
 * @typedef {Pick<import('../FastStreamClient.mjs').FastStreamClient,
 *   'destroyed'|'player'|'source'|'duration'|'options'|'state'|'storageAvailable'|'downloadManager'|'peers'|
 *   'interfaceController'|'showInfo'|'fragmentsStore'|'fragments'|'audioFragments'|'currentFragment'|'currentAudioFragment'|
 *   'currentVideo'|'getFragments'|'freeFragment'|'getVideoAhead'|'needsUserInteraction'|'isLive'|'getVideoLevels'|
 *   'getCurrentVideoLevelID'|'getAudioLevels'|'getCurrentAudioLevelID'>} SchedulerClient
 */

/**
 * Decides what downloads next, what is cancelled and what is let go of: the window around the playhead ("Buffer
 * ahead", "Buffer behind"), the next seconds first while short of video (PlayheadFirst), the RAM budget
 * (MemoryBudget), and whether the whole video fits. The client asks it on its tick and at a seek; the download
 * manager when a download can start and when playback lets go of one.
 */
export class DownloadScheduler {
  /** @param {SchedulerClient} client */
  constructor(client) {
    this.client = client;
    // Short of video: the next seconds first, on few connections (PlayheadFirst).
    this.concentrating = false;
    // This player's share of the RAM budget is used up: no downloads ahead start (keepWithinMemoryBudget).
    this.memoryFull = false;
    this.seekedAt = -Infinity;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    this.seekTimer = undefined;
    /** @type {boolean|undefined} Whether the whole video fits; unknown until measured or reset. */
    this.hasDownloadSpace = undefined;
    /** @type {*} The video player_disk_full was said for. */
    this.diskFullSaidFor = undefined;
    this.diskGoneSaid = false;
    /** @type {*} The video roomWarning was said for. */
    this.roomWarnedFor = undefined;
  }

  /** The next video starts with RAM to spare and room for all of it, until measured. */
  reset() {
    clearTimeout(this.seekTimer);
    this.seekedAt = -Infinity;
    this.memoryFull = false;
    this.hasDownloadSpace = true;
  }

  /** @return {boolean|undefined} Falsy for no; undefined without a source. */
  shouldDownloadAll() {
    const client = this.client;
    return (client.options.downloadAll && this.hasDownloadSpace) || client.source?.loadedFromArchive;
  }

  /**
   * Outside the window around the playhead: past "Buffer ahead", or behind "Buffer behind".
   * @param {Span} span
   * @return {boolean}
   */
  outsideWindow(span) {
    const state = this.client.state;
    return span.start > state.currentTime + state.bufferAhead || span.end < state.currentTime - state.bufferBehind;
  }

  /**
   * The seconds ahead of the playhead that fit in RAM next to those kept behind it.
   * @param {number} room - Bits; Infinity for no limit.
   * @param {number} bitrate - Bits per second; unknown (0, NaN) fits anything.
   * @return {number}
   */
  ramAheadSeconds(room, bitrate) {
    if (room === 0) return 0;
    if (!Number.isFinite(room) || !(bitrate > 0)) return Infinity;
    // What is kept behind is let go of first (MemoryBudget.chooseToRelease): it takes nothing from the room ahead.
    return Math.floor(room / bitrate / 1.1);
  }

  /** @return {boolean} A private window, "RAM only", or no disk backend (FSBlob.diskGone). */
  keepsNothingOnDisk() {
    const client = this.client;
    return EnvUtils.isIncognito() || client.options.bufferToDisk === false || client.downloadManager?.blobStore?.diskGone === true;
  }

  /**
   * The RAM budget for all players, and this player's share of it (MemoryBudget.shareOf).
   * @return {{budget: number, share: number}} Bytes; Infinity for no limit.
   */
  memoryShare() {
    const client = this.client;
    // -1 (an empty field) is no limit, and 0 none ("Disk only"); anything else unreadable is the default.
    const setting = client.options.ramBudget;
    let budget = setting < 0 ? Infinity : Number.isFinite(setting) ? setting : DEFAULT_BUDGET_BYTES;
    // "Disk only" where nothing goes to the disk (a private window, the disk gone): the RAM it keeps anyway, what is on
    // its way to the disk. With none, nothing was downloaded ahead and the video waited for each part.
    if (budget === 0 && this.keepsNothingOnDisk()) budget = DISK_ONLY_ROOM_BYTES;
    if (!client.peers) return {budget, share: budget};
    const watched = client.peers.visible() && !!client.state.playing;
    const others = client.peers.livePeers().map((peer) => ({
      ramBytes: peer.ramBytes,
      weight: weightOf(peer.visible && peer.playing),
    }));
    return {budget, share: shareOf(budget, weightOf(watched), others)};
  }

  updateHasDownloadSpace() {
    const client = this.client;
    const levels = client.getVideoLevels();
    if (!levels) return;

    const currentVideoLevelID = client.getCurrentVideoLevelID();
    const level = levels.get(/** @type {string} */ (currentVideoLevelID));
    if (!level) return;

    if (client.source?.loadedFromArchive) {
      return;
    }

    let bitrate = level.bitrate;
    const fragments = client.fragments;
    if (fragments) {
      bitrate = Utils.measuredBitrate(fragments) ?? bitrate;
    }
    // A separate audio track (DASH, HLS with its own audio) is held beside the video: fitted on the video alone, the
    // two outgrew the RAM budget, which let go of what predownload fetched again, round and round.
    const audioLevelID = client.getCurrentAudioLevelID();
    const audioFragments = client.audioFragments;
    if (bitrate && audioFragments && audioLevelID !== currentVideoLevelID) {
      const audioLevel = client.getAudioLevels().get(/** @type {string} */ (audioLevelID));
      bitrate += Utils.measuredBitrate(audioFragments) ?? audioLevel?.bitrate ?? 0;
    }
    // With nothing on disk (a private window, "RAM only", no disk backend or a full disk: FSBlob.diskGone),
    // what is kept must fit in this player's RAM share below MemoryBudget.LOW, or it is fetched again and again.
    const blobStore = client.downloadManager?.blobStore;
    const diskGone = blobStore?.diskGone === true;
    if (diskGone && blobStore?.diskFull === true) {
      // Once per video: the next one tries the disk again (FSBlob.clear).
      if (this.diskFullSaidFor !== client.source) {
        this.diskFullSaidFor = client.source;
        client.showInfo(Localize.getMessage('player_disk_full'), 'warning', 10000);
      }
    } else if (diskGone && !this.diskGoneSaid) {
      this.diskGoneSaid = true;
      client.showInfo(Localize.getMessage('player_outofstorage'), 'warning', 10000);
    }
    const incognito = EnvUtils.isIncognito();
    const ramOnly = this.keepsNothingOnDisk();
    // Bits: RAM is filled first, and the disk takes only what goes beyond this player's share.
    const ramShare = this.memoryShare().share * 8 * LOW;
    const ramRoom = ramOnly ? ramShare : Infinity;

    // "Buffer ahead" decides on every tick where the room does not; the RAM fit only lowers it.
    if (client.isLive()) {
      // A live stream has no size to fit, and is freed behind playback.
      client.state.bufferAhead = client.options.bufferAhead;
      this.hasDownloadSpace = false;
    } else if (bitrate && client.duration) {
      // The RAM share, and with a disk 60 % of its free quota too: a small quota (Firefox's is a tenth of the
      // device's storage) left no room for a video the RAM budget holds.
      const room = ramOnly ? ramShare : ramShare + (/** @type {number} */ (client.storageAvailable) * 8) * 0.6;
      // -1 is no limit.
      const capped = client.options.maxVideoSize >= 0 && client.options.maxVideoSize * 8 < room;
      const storageAvailable = capped ? client.options.maxVideoSize * 8 : room;

      const canBufferTime = storageAvailable / bitrate / 1.1;
      let bufferAhead = Math.max(Math.floor(canBufferTime - client.state.bufferBehind), 0);

      if (bufferAhead < client.options.bufferAhead || !client.options.downloadAll) {
        client.state.bufferAhead = client.options.bufferAhead;
        bufferAhead = 0;
      } else if (bufferAhead > 0 && Math.abs(client.state.bufferAhead - bufferAhead) > 30) {
        client.state.bufferAhead = Math.max(bufferAhead, client.options.bufferAhead);
      }

      const newHasDownloadSpace = (bitrate * client.duration) * (this.hasDownloadSpace ? 1 : 1.1) < storageAvailable;
      // Only with predownload on: without it the maximum size is not used.
      if (!newHasDownloadSpace && this.hasDownloadSpace && client.options.downloadAll) {
        // Storage ran out mid-session: what is downloaded is grandfathered, so the window only holds back new downloads.
        // With nothing on disk, nothing is pinned: the RAM budget could not let go of it.
        /** @param {Fragment} frag */
        const grandfather = (frag) => {
          if (frag && frag.status === DownloadStatus.DOWNLOAD_COMPLETE) {
            frag.addReference(ReferenceTypes.GRANDFATHERED);
          }
        };
        // The quality on now may have no fragments yet (just switched to)
        if (fragments && !ramOnly) fragments.forEach(grandfather);
        if (client.audioFragments && !ramOnly) client.audioFragments.forEach(grandfather);
        // Once per video: a bitrate that moves (measured, another quality) crosses the line again and again.
        const warning = this.roomWarnedFor === client.source ? null : this.roomWarning({
          capped,
          incognito,
          diskGone,
          ramShare,
          room,
          ahead: Math.min(client.state.bufferAhead, this.ramAheadSeconds(ramRoom, bitrate)),
          size: bitrate * client.duration / 8,
        });
        if (warning) {
          this.roomWarnedFor = client.source;
          client.showInfo(warning, 'info', 12000);
        }
      }
      this.hasDownloadSpace = newHasDownloadSpace || !client.options.downloadAll;
    } else {
      client.state.bufferAhead = client.options.bufferAhead;
      this.hasDownloadSpace = true;
    }

    // Ahead, too, only what fits in RAM.
    if (ramOnly && client.state.bufferAhead > this.ramAheadSeconds(ramRoom, bitrate)) {
      client.state.bufferAhead = this.ramAheadSeconds(ramRoom, bitrate);
    }
  }

  /**
   * Why a video is not predownloaded whole, and what would change it: a setting, a private window or the disk.
   * Each says the video plays as usual: read as an error, the old "does not fit in the limits" became an issue.
   * @param {{capped: boolean, incognito: boolean, diskGone: boolean, ramShare: number, room: number,
   *   ahead: number, size: number}} why - ramShare and room (what the video may fill) in bits, ahead in seconds,
   *   size in bytes.
   * @return {?string} Null for no disk backend or a full disk (player_outofstorage, player_disk_full said it).
   */
  roomWarning({capped, incognito, diskGone, ramShare, room, ahead, size}) {
    const options = this.client.options;
    // Nothing kept ahead (a RAM share too small for a second of it): "plays normally" would not hold.
    if (!Number.isFinite(ahead) || ahead <= 0) return null;
    const video = StringUtils.formatSize(size);
    const kept = StringUtils.formatDuration(ahead);
    if (capped) {
      return Localize.getMessage('player_buffer_size_warning', [video, StringUtils.formatSize(options.maxVideoSize), kept]);
    }
    if (incognito) {
      return Localize.getMessage('player_buffer_private_warning', [video, StringUtils.formatSize(ramShare / 8), kept]);
    }
    if (diskGone) return null;
    if (options.bufferToDisk === false) {
      return Localize.getMessage('player_buffer_ram_warning', [video, StringUtils.formatSize(ramShare / 8), kept]);
    }
    // What the video may fill (the RAM share and 60 % of the quota), not the whole quota: a video between the two was
    // "larger" than a bigger number.
    return Localize.getMessage('player_buffer_disk_warning', [video, StringUtils.formatSize(room / 8), kept]);
  }

  /**
   * Keeps this player's RAM-held video within its share of the RAM budget (MemoryBudget): over HIGH it lets go
   * down to LOW, furthest behind first, then furthest ahead, never the next seconds; to disk where it can.
   * Until then no downloads ahead start (memoryFull).
   * @param {boolean} [holdDownloads] - Says whether downloads ahead wait (memoryFull): on the tick. As each download
   *   finishes it only lets go: a share smaller than the next seconds, which stay in RAM, is full at every download,
   *   and the downloads ahead go on to the disk between ticks.
   */
  enforceMemoryBudget(holdDownloads = true) {
    // On the client's tick: a throw here skipped the rest of it, the downloads ahead with it.
    try {
      this.keepWithinMemoryBudget(holdDownloads);
    } catch (e) {
      console.warn('Could not keep within the RAM budget', e);
    }
  }

  /** @param {boolean} [holdDownloads] - enforceMemoryBudget's. */
  keepWithinMemoryBudget(holdDownloads = true) {
    const client = this.client;
    const manager = client.downloadManager;
    if (!manager?.blobStore || !client.peers) return;
    // A budget of 0 keeps nothing in RAM: all of it on disk (DISK_ONLY_ROOM_BYTES), or, with
    // nothing on disk, nothing ahead.
    const {budget, share} = this.memoryShare();
    const held = manager.ramBytes();
    const leaving = manager.spillingBytes();
    const toDisk = manager.canSpill();
    // With no disk, letting go between ticks without holding the downloads ahead would download the
    // same fragments again at once: the tick does both.
    if (!holdDownloads && !toDisk) return;
    const room = budget === 0 && toDisk ? DISK_ONLY_ROOM_BYTES : share;
    const full = isFull(held, leaving, room, this.memoryFull);
    if (holdDownloads) this.memoryFull = full;
    // Let go down to LOW, not just under HIGH: downloads in flight land a little over LOW, and "full" must end.
    if (held - leaving <= share * (full ? LOW : HIGH)) return;

    const time = client.state.currentTime;
    const current = client.currentFragment;
    const candidates = [];
    for (const fragments of Object.values(client.fragmentsStore || {})) {
      for (const fragment of fragments || []) {
        // Init segments (sn -1) every fragment of their level needs.
        if (!fragment || fragment.sn < 0 || fragment.status !== DownloadStatus.DOWNLOAD_COMPLETE) continue;
        // A grandfathered one may still go to disk, or RAM stays "full" for the rest of the video.
        if (!fragment.canFree() && !(toDisk && fragment.references.every((type) => type === ReferenceTypes.GRANDFATHERED))) continue;
        const bytes = manager.ramBytesOf(fragment.getContext());
        if (!(bytes > 0)) continue;
        // On its way to disk already, counted as leaving; chosen again, its spill would answer false and drop it.
        if (manager.isSpilling(fragment.getContext())) continue;
        let start = fragment.start;
        let end = fragment.end;
        if (!isTimed(fragment)) {
          // No times yet (a fragmented MP4 before parsing): placed by sn distance from the one playing; next to it, kept.
          // Never released, they would let a private window's RAM grow without bound.
          if (!current || current.level !== fragment.level || Math.abs(fragment.sn - current.sn) <= 2) continue;
          const distance = fragment.sn - current.sn;
          start = distance > 0 ? time + 1e7 + distance : time - 1e7 + distance;
          end = start;
        }
        candidates.push({fragment, start, end, bytes});
      }
    }
    const keep = toDisk ? KEEP_ON_DISK_WINDOW : KEEP_IN_RAM_ONLY_WINDOW;
    const chosen = chooseToRelease(candidates, time, keep, held - leaving - share * LOW);
    // Only the next seconds are left, more than the share by themselves: nothing would end "full" any more, and what
    // comes ahead goes to the disk.
    if (holdDownloads && toDisk && !leaving && !chosen.length) this.memoryFull = false;
    for (const {fragment} of chosen) {
      if (toDisk) {
        // One that cannot go to disk (the disk full) is let go of instead of staying in RAM; kept for good is kept on
        // disk, so with the disk full that goes too, or RAM stays full for the rest of the video.
        manager.spill(fragment.getContext()).then((stored) => {
          if (stored) this.spilled();
          if (stored || fragment.status !== DownloadStatus.DOWNLOAD_COMPLETE || !(manager.ramBytesOf(fragment.getContext()) > 0)) {
            return;
          }
          if (fragment.references.length && fragment.references.every((type) => type === ReferenceTypes.GRANDFATHERED)) {
            fragment.removeReference(ReferenceTypes.GRANDFATHERED);
          }
          if (fragment.canFree()) client.freeFragment(fragment);
        }).catch((e) => console.warn('Could not write a fragment to disk', e));
      } else {
        client.freeFragment(fragment);
      }
    }
  }

  /**
   * A write to disk finished: what it freed is downloaded into now, not at the next tick, which in a background tab
   * Firefox may hold back for seconds.
   */
  spilled() {
    const client = this.client;
    if (!this.memoryFull || client.destroyed || !client.player) return;
    this.enforceMemoryBudget();
    if (!this.memoryFull) this.predownloadFragments();
  }

  /**
   * Whether this player has video to download ahead that it would start now with the network to itself
   * (PlayerTurns); not a live stream, paused or limited downloads, or a used-up RAM share.
   * @return {boolean}
   */
  wantsNetwork() {
    const client = this.client;
    const manager = client.downloadManager;
    if (client.destroyed || !client.player || !manager?.downloaders || manager.paused || this.memoryFull) return false;
    if (!navigator.onLine || client.needsUserInteraction() || client.options.maxSpeed === 0 || client.isLive()) return false;
    if (manager.activeCount() > 0) return true;
    const next = this.getNextToDownload();
    if (!next) return false;
    // Placed as predownloadFragments places them, or a background player wants nothing it would download.
    if (next.canFree() && !this.shouldDownloadAll()) {
      const span = this.windowSpan(next, new Map());
      if (span && this.outsideWindow(span)) {
        return false;
      }
    }
    return true;
  }

  /** @return {Fragment|null|undefined} None when nothing waits. */
  getNextToDownload() {
    const client = this.client;
    const currentFragment = client.currentFragment;
    const audioFragment = client.currentAudioFragment;

    const nextVideo = this.getNextToDownloadTrack(currentFragment);
    const nextAudio = this.getNextToDownloadTrack(audioFragment);

    if (!nextVideo) {
      return nextAudio;
    }

    if (!nextAudio) {
      return nextVideo;
    }
    const diffV = Math.abs(nextVideo.start - client.state.currentTime);
    const diffA = Math.abs(nextAudio.start - client.state.currentTime);

    if (diffV < diffA) {
      return nextVideo;
    } else {
      return nextAudio;
    }
  }

  /**
   * @param {Fragment|null} currentFragment - The track's fragment playing, if any.
   * @return {Fragment|null|undefined} None when nothing of the track waits.
   */
  getNextToDownloadTrack(currentFragment) {
    if (!currentFragment) {
      return null;
    }

    const fragments = this.client.getFragments(currentFragment.level);
    if (!fragments) {
      return null;
    }

    // An HLS level's array has no slots for missing segments (HLSFragmentStore): its place is not its sn then.
    const index = fragments.snBase === undefined || fragments[currentFragment.sn] === currentFragment ?
      currentFragment.sn : fragments.indexOf(currentFragment);
    if (index < 0) return null;

    const nextItem = this.getNextForward(fragments, index) || this.getNextBackward(fragments, index);

    return nextItem;
  }

  /**
   * @param {Array<Fragment>} fragments - A level's, in sequence order.
   * @param {number} index
   * @return {Fragment|undefined}
   */
  getNextForward(fragments, index) {
    const apart = this.rangesApart(fragments);
    /** @type {Fragment|undefined} */
    let nearest;
    // Where the last ranges on their way before the fragment end. Two run side by side at the playhead, so that the
    // next one there is asked for before the last is in.
    let busyEnd = -Infinity;
    let busyEndBefore = -Infinity;
    const near = (/** @type {RangeFragment|undefined} */ (fragments[index])?.rangeEnd ?? 0) + apart;
    const placed = new Map();
    for (let i = index; i < fragments.length; i++) {
      const fragment = /** @type {RangeFragment} */ (fragments[i]);
      if (!fragment) continue;
      if (fragment.status === DownloadStatus.WAITING) {
        if (!apart || fragment.rangeStart === undefined) return nearest ?? fragment;
        nearest ??= fragment;
        if (this.tooFar(fragment, placed)) return nearest;
        if (fragment.rangeStart - (fragment.rangeStart < near ? busyEndBefore : busyEnd) >= apart) return fragment;
      } else if (apart && fragment.status === DownloadStatus.DOWNLOAD_INITIATED) {
        busyEndBefore = busyEnd;
        busyEnd = fragment.rangeEnd ?? busyEnd;
      }
    }
    return nearest;
  }

  /**
   * @param {Array<Fragment>} fragments
   * @return {number} How far apart ranges on their way at once should lie (RangeOrder), in bytes; 0: side by side.
   */
  rangesApart(fragments) {
    const {downloadManager, duration} = this.client;
    const size = /** @type {RangeFragment|undefined} */ (fragments[fragments.length - 1])?.rangeEnd;
    return size && duration > 0 ? downloadManager.rangesApart(this.concentrating, size / duration) : 0;
  }

  /**
   * @param {Fragment} fragment
   * @param {Map<string|number, Map<number, Span>>} placed - windowSpan's, for this pass.
   * @return {boolean} Whether predownloadFragments would not download it now, for its place.
   */
  tooFar(fragment, placed) {
    const client = this.client;
    if (this.concentrating && !client.isLive() && fragment.start > client.state.currentTime + KEEP_AHEAD_S) return true;
    if (!fragment.canFree() || this.shouldDownloadAll()) return false;
    const span = this.windowSpan(fragment, placed);
    return !!span && this.outsideWindow(span);
  }

  /**
   * @param {Array<Fragment>} fragments - A level's, in sequence order.
   * @param {number} index
   * @return {Fragment|undefined}
   */
  getNextBackward(fragments, index) {
    for (let i = index - 1; i >= 0; i--) {
      const fragment = fragments[i];
      if (fragment && fragment.status === DownloadStatus.WAITING) {
        return fragment;
      }
    }
    return undefined;
  }

  /** Cancels the downloads ahead outside the next seconds around the playhead (PlayheadFirst). */
  cancelFarDownloads() {
    const client = this.client;
    if (client.isLive() || !client.downloadManager) return;
    const time = client.state.currentTime;
    for (const fragments of [client.fragments, client.audioFragments]) {
      for (const fragment of downloadingOutside(fragments, time, KEEP_BEHIND_S, KEEP_AHEAD_S)) {
        // A fragment a save or the analyzer holds is theirs to finish.
        if (fragment.canFree()) client.downloadManager.cancelIfCheap(fragment.getContext());
      }
    }
  }

  /** Playback let go of a download (DownloadManager.letGo): short of video, the far ones go with it. */
  playbackLetGo() {
    if (this.concentrating) this.cancelFarDownloads();
  }

  /**
   * At a seek, once the playhead is at the new place and before the player moves there, as DownloadManager.letGo
   * cancels by it: short of video there, the old place's downloads give way at once; inside what is downloaded, they
   * go on.
   */
  beforeSeek() {
    this.concentrating = shouldConcentrate(this.client.getVideoAhead(), false);
  }

  /** At a seek, once the player and the other players know of it. */
  afterSeek() {
    this.seekedAt = performance.now();
    if (this.concentrating) this.cancelFarDownloads();
  }

  /** @return {boolean} */
  predownloadFragments() {
    const client = this.client;
    const manager = client.downloadManager;
    // The video waits for the network: a seek, or playing without data ahead (LoopPace), to a place the store does
    // not have yet, or where playback asked for more. During the speed test only a seek holds it.
    const video = client.currentVideo;
    const hasPlayed = !!video && video.played?.length > 0 && !client.isLive();
    const videoWaits = hasPlayed && (video.seeking || (!video.paused && video.readyState < 3)) &&
      (manager.playbackAsked() || !storeHoldsPlayhead([client.fragments, client.audioFragments], client.state.currentTime));
    const seeks = videoWaits && video.seeking;
    manager.holdTest(seeks);
    // Playback asks for an MP4's new place itself in a moment, from the keyframe on. Asked for here before it, as each
    // download cancelled for the seek led to, the range came from its start. A segment comes whole either way.
    const asksUntil = this.seekedAt + PLAYBACK_ASKS_MS - performance.now();
    const isRange = /** @type {RangeFragment|null|undefined} */ (client.currentFragment)?.rangeStart !== undefined;
    if (seeks && isRange && !manager.playbackAsked() && asksUntil > 0) {
      clearTimeout(this.seekTimer);
      this.seekTimer = setTimeout(() => {
        if (!client.destroyed) this.predownloadFragments();
      }, asksUntil);
      return false;
    }

    // Another watched player needs the network (setYield), or it is another player's turn (setWaiting).
    if (manager.yielding || manager.waiting) {
      return false;
    }

    // Its share of the RAM budget is used up (enforceMemoryBudget).
    if (this.memoryFull) {
      return false;
    }

    // Short of video: the next seconds first, on few connections (PlayheadFirst).
    const wasConcentrating = this.concentrating;
    this.concentrating = shouldConcentrate(client.getVideoAhead(), !!this.concentrating);
    if (this.concentrating && !wasConcentrating) {
      this.cancelFarDownloads();
    }
    // While the video waits on a shared line, only playback's requests and the playhead's fragments download:
    // a download beside them halves their line. Only once it has played, and not where each connection has its own speed.
    const playheadOnly = videoWaits &&
      (manager.sharesLine() || (seeks && manager.testing));
    // A seek: the downloads ahead already running beside the playhead's fragment go as well.
    if (playheadOnly && seeks) {
      for (const fragment of besidePlayhead([client.fragments, client.audioFragments], client.state.currentTime)) {
        manager.cancelIfCheap(fragment.getContext());
      }
    }

    if (!navigator.onLine) {
      return false;
    }

    if (client.needsUserInteraction()) {
      return false;
    }

    // A limit of 0 downloads nothing ahead; saves fetch their own and playback's requests still go.
    if (client.options.maxSpeed === 0) {
      return false;
    }
    const speed = manager.getSpeed();
    if (client.options.maxSpeed > 0 && speed > client.options.maxSpeed) {
      return false;
    }

    let nextDownload = this.getNextToDownload();
    let hasDownloaded = false;
    let index = 0;
    /** @type {Map<string|number, Map<number, Span>>} */
    const untimed = new Map();

    while (nextDownload) {
      if (nextDownload.canFree() && !this.shouldDownloadAll()) {
        // One without times and nothing to place it by is downloaded; the RAM budget lets go of it by distance.
        const span = this.windowSpan(nextDownload, untimed);
        if (span && this.outsideWindow(span)) {
          break;
        }
      }

      // (A live stream's fragments are placed on its own clock: no window there.)
      if (this.concentrating && (manager.activeCount() >= manager.urgentParallel() ||
          (!client.isLive() && nextDownload.start > client.state.currentTime + KEEP_AHEAD_S))) {
        break;
      }
      // Only the fragment the playhead is in; checked before each, as playback's request joins it once it asks.
      if (playheadOnly && (manager.playbackAsked() || (isTimed(nextDownload) &&
          (nextDownload.start > client.state.currentTime + AT_PLAYHEAD_S || nextDownload.end <= client.state.currentTime)))) {
        break;
      }

      if (!manager.canGetFile(nextDownload.getContext())) {
        break;
      }

      hasDownloaded = true;
      client.player.downloadFragment(nextDownload).catch(() => {});
      nextDownload = this.getNextToDownload();
      if (index++ > 10000) {
        throw new Error('Infinite loop detected');
      }
    }

    if (!hasDownloaded && client.interfaceController.saveManager.makingDownload) {
      hasDownloaded = this.predownloadReservedFragments();
    }
    return hasDownloaded;
  }

  /**
   * Where a fragment lies in the video for the download window: its times, or, for one without times yet,
   * about where (UntimedSpans).
   * @param {Fragment} fragment
   * @param {Map<string|number, Map<number, Span>>} placed - The levels placed in this pass.
   * @return {Span|null} None when nothing tells.
   */
  windowSpan(fragment, placed) {
    if (isTimed(fragment)) return fragment;
    let spans = placed.get(fragment.level);
    if (!spans) {
      spans = untimedSpans(this.client.getFragments(fragment.level) || []);
      placed.set(fragment.level, spans);
    }
    return spans.get(fragment.sn) || null;
  }

  /** @return {boolean} */
  predownloadReservedFragments() {
    const client = this.client;
    const fragments = this.getWaitingReservedFragments(client.fragments);
    const audioFragments = this.getWaitingReservedFragments(client.audioFragments);

    let hasDownloaded = false;

    if (audioFragments.length > 0 && (
      fragments.length === 0 || fragments[0].start > audioFragments[0].start
    )) {
      audioFragments.every((fragment) => {
        if (!client.downloadManager.canGetFile(fragment.getContext())) {
          return false;
        }
        client.player.downloadFragment(fragment).catch(() => {});
        hasDownloaded = true;
        return true;
      });
    }

    if (hasDownloaded) {
      return true;
    }

    fragments.every((fragment) => {
      if (!client.downloadManager.canGetFile(fragment.getContext())) {
        return false;
      }
      client.player.downloadFragment(fragment).catch(() => {});
      hasDownloaded = true;
      return true;
    });

    return hasDownloaded;
  }

  /**
   * @param {Array<Fragment>|undefined} fragments - None for a level with no fragments yet.
   * @return {Array<Fragment>}
   */
  getWaitingReservedFragments(fragments) {
    if (!fragments) return [];
    return fragments.filter((fragment) => {
      return fragment && fragment.status === DownloadStatus.WAITING && !fragment.canFree();
    });
  }

  /** Lets go of what the window has passed, video and audio, unless the whole video is kept. */
  freeOutsideWindow() {
    if (this.shouldDownloadAll()) return;
    const client = this.client;
    if (client.fragments) this.freeFragments(client.fragments);
    if (client.audioFragments) this.freeFragments(client.audioFragments);
  }

  /** @param {Array<Fragment>} fragments - A level's, in sequence order. */
  freeFragments(fragments) {
    /** @type {Map<number, Span>|null} */
    let untimed = null;
    for (let i = 0; i < fragments.length; i++) {
      const fragment = fragments[i];
      if (fragment && fragment.status === DownloadStatus.DOWNLOAD_COMPLETE && fragment.canFree()) {
        /** @type {Span|undefined} */
        let span = fragment;
        if (!isTimed(fragment)) {
          // Downloaded ahead of the parser (windowSpan): placed by UntimedSpans; one nothing places stays.
          untimed ??= untimedSpans(fragments);
          span = untimed.get(i);
        }
        if (span && this.outsideWindow(span)) {
          this.client.freeFragment(fragment);
        }
      }
    }
  }
}
