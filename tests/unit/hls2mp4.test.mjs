import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {HLSFragment} from '../../chrome/player/players/hls/HLSFragment.mjs';
import {
  ParameterSets,
  StreamTypes,
  TS_CLOCK,
  ac3Frame,
  audioUnits,
  h264AccessUnit,
  hevcAccessUnit,
  mp3Frame,
  muxSegment,
  videoUnits,
} from './helpers/mpegts.mjs';
import {find, readBoxes, readDuration, readMp4, readSampleEntry} from './helpers/mp4boxes.mjs';
import {fragment as fmp4Fragment, initSegment, videoTrack} from './helpers/fmp4.mjs';

// The HLS save (HLS2MP4) on transport streams through the real (patched) hls.js, read back box by
// box.

// Every blob store made, to see which were closed.
const stores = [];

vi.mock('../../chrome/player/modules/FSBlob.mjs', () => ({
  FSBlob: class {
    constructor() {
      stores.push(this);
      this.blobs = new Map();
      this.next = 0;
      this.closed = false;
      // An OPFS manager, when a test sets one up (a save written to disk as it goes).
      this.opfsManager = globalThis.__fakeOpfs?.() ?? null;
    }
    saveBlob(blob) {
      const id = `blob${this.next++}`;
      this.blobs.set(id, blob);
      return id;
    }
    getBlob(id) {
      return this.blobs.get(id);
    }
    close(removeFiles) {
      this.closed = true;
      this.removedFiles = !!removeFiles;
    }
  },
}));

// The transmuxer does not ask MSE what to produce (a browser taking bare MPEG audio broke a save).
globalThis.MediaSource = {isTypeSupported: () => true};

const {HLS2MP4, samplesFromMoof} = await import('../../chrome/player/modules/hls2mp4/hls2mp4.mjs');

const FRAME = TS_CLOCK / 25;
const RATE = 48000;
const AUDIO_FRAME = 1024 / RATE;

beforeEach(() => {
  // hls.js and the transmuxer log every step.
  for (const method of ['log', 'debug', 'info', 'warn']) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * One fragment as HLSPlayer.saveVideo hands it over: an HLSFragment around the hls.js
 * fragment of the level, which carries sn, the EXT-X-DISCONTINUITY counter cc, its
 * duration and its level.
 * @param {number} track 0 for the level, 1 for the audio rendition
 * @param {Object} fragment {sn, cc, start}
 * @param {Uint8Array} data the segment
 * @return {Object}
 */
function fragment(track, fragment, data) {
  return {
    track,
    fragment: new HLSFragment({
      sn: fragment.sn,
      cc: fragment.cc,
      duration: 0,
      levelIdentifier: track,
    }, fragment.start, fragment.start),
    getEntry: async () => ({getDataFromBlob: async () => data.buffer}),
  };
}

/**
 * Saves fragments and reads the file back.
 * @param {Object[]} fragments in the order zipTimedFragments gives them
 * @param {Object} [options]
 * @param {boolean} [options.audioRendition] whether an audio rendition is selected
 * @param {Object} [options.converter] the HLS2MP4 to use
 * @return {Promise<Object>} readMp4() of the file
 */
async function save(fragments, {audioRendition = false, converter = new HLS2MP4()} = {}) {
  const level = {details: {totalduration: 10}, audioCodec: 'mp4a.40.2', videoCodec: 'avc1.42c014'};
  const audioLevel = audioRendition ? {audioCodec: 'mp4a.40.2'} : undefined;
  const blob = await converter.convert(level, null, audioLevel, null, fragments);
  return readMp4(new Uint8Array(await blob.arrayBuffer()));
}

/**
 * @param {number} seconds
 * @return {number} 90 kHz ticks
 */
const ticks = (seconds) => Math.round(seconds * TS_CLOCK);

describe('samplesFromMoof', () => {
  /**
   * An ISO BMFF box: size, type, content.
   * @param {string} type
   * @param {...number[]} content bytes
   * @return {number[]}
   */
  const box = (type, ...content) => {
    const body = content.flat();
    const size = 8 + body.length;
    return [size >>> 24, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff, ...[...type].map((c) => c.charCodeAt(0)), ...body];
  };
  const u32 = (n) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  // A moof as hls.js's MP4.moof writes one: mfhd, then a traf with tfhd, tfdt and trun.
  const moof = (version, trunFlags, samples) => new Uint8Array(box('moof',
      box('mfhd', u32(0), u32(1)),
      box('traf', box('tfhd', u32(0), u32(1)), box('tfdt', [1, 0, 0, 0], u32(0), u32(0)),
          box('trun', [version, (trunFlags >>> 16) & 0xff, (trunFlags >>> 8) & 0xff, trunFlags & 0xff], u32(samples.length), u32(120),
              samples.flatMap((s) => [...u32(s[0]), ...u32(s[1]), ...s[2], ...u32(s[3])])))));

  it('reads each sample back as hls.js built it, a negative video offset included', () => {
    // A key frame (depends on nothing), then a frame shown before its decode time.
    const samples = samplesFromMoof(moof(1, 0x000f01, [[3600, 1000, [0x02, 0x00, 0, 0], 7200], [3600, 200, [0x01, 0x01, 0, 0], -3600 >>> 0]]));
    const flags = {isLeading: 0, isDependedOn: 0, hasRedundancy: 0, degradPrio: 0, paddingValue: 0};
    expect(samples).toEqual([
      {duration: 3600, size: 1000, cts: 7200, flags: {...flags, dependsOn: 2, isNonSync: 0}},
      {duration: 3600, size: 200, cts: -3600, flags: {...flags, dependsOn: 1, isNonSync: 1}},
    ]);
  });

  it('refuses a moof whose trun does not carry every sample\'s four values, or that has none', () => {
    expect(() => samplesFromMoof(moof(0, 0x000301, [[1024, 10, [0, 0, 0, 0], 0]]))).toThrow(/without each sample's/);
    expect(() => samplesFromMoof(new Uint8Array(0))).toThrow(/without moof\/traf\/trun/);
  });
});

describe('HLS2MP4: a level with a separate audio rendition', () => {
  // The video decodes from `videoDts` and shows a frame later; the file keeps each stream's own
  // timeline.
  const videoSegment = (videoDts) => muxSegment({video: {
    type: StreamTypes.H264,
    units: videoUnits({start: ticks(videoDts) + FRAME, count: 50, frame: FRAME, bFrames: true, picture: h264AccessUnit}),
  }});
  const audioSegment = (audioStart, count = 94) => muxSegment({audio: {
    type: StreamTypes.AAC,
    units: audioUnits({start: ticks(audioStart), count, sampleRate: RATE}),
  }});

  it.each([
    ['before the video', 10, 9.9],
    ['after the video', 10, 10.5],
    ['with the video', 1.4, 1.4],
  ])('keeps audio that starts %s where the stream has it', async (name, videoDts, audioStart) => {
    const firstPicture = videoDts + FRAME / TS_CLOCK;
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, videoSegment(videoDts)),
      fragment(1, {sn: 0, cc: 0, start: 0}, audioSegment(audioStart)),
    ], {audioRendition: true});

    expect(tracks.vide.firstShown - tracks.soun.firstShown).toBeCloseTo(firstPicture - audioStart, 3);
    // The earlier of the two starts the file.
    expect(Math.min(tracks.vide.firstShown, tracks.soun.firstShown)).toBeCloseTo(0, 3);
  });

  it('lines up a partial save whose first audio segment is earlier than its first video segment', async () => {
    // Saved from what was downloaded: video from its fourth segment (6 s in), audio from its
    // third (4 s in). The audio starts 2 s and a frame before the first picture.
    const {tracks} = await save([
      fragment(1, {sn: 2, cc: 0, start: 4}, audioSegment(1.4 + 4)),
      fragment(0, {sn: 3, cc: 0, start: 6}, videoSegment(1.4 + 6)),
      fragment(1, {sn: 3, cc: 0, start: 6}, audioSegment(1.4 + 4 + 94 * AUDIO_FRAME)),
    ], {audioRendition: true});

    expect(tracks.vide.firstShown - tracks.soun.firstShown).toBeCloseTo(2 + FRAME / TS_CLOCK, 3);
  });

  it('keeps the offset when the stream clock wraps between the audio and the video', async () => {
    // The 33-bit clock wraps at 2^33 ticks (26.5 hours). The audio starts 0.2 s before the
    // wrap and the video is decoded from 0.5 s after it.
    const wrap = 2 ** 33 / TS_CLOCK;
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, videoSegment(0.5)),
      fragment(1, {sn: 0, cc: 0, start: 0}, audioSegment(wrap - 0.2)),
    ], {audioRendition: true});

    expect(tracks.vide.firstShown - tracks.soun.firstShown).toBeCloseTo(0.2 + 0.5 + FRAME / TS_CLOCK, 3);
  });

  it('takes the audio from the rendition only, when the level carries audio of its own', async () => {
    // hls.js plays the rendition and drops the level's own audio. The save put both into one
    // audio track, one after the other.
    const level = muxSegment({
      video: {
        type: StreamTypes.H264,
        units: videoUnits({start: ticks(1.4), count: 50, frame: FRAME, picture: h264AccessUnit}),
      },
      audio: {type: StreamTypes.AAC, units: audioUnits({start: ticks(1.4), count: 94, sampleRate: RATE})},
    });
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, level),
      fragment(1, {sn: 0, cc: 0, start: 0}, audioSegment(1.4, 60)),
    ], {audioRendition: true});

    expect(tracks.soun.durations).toHaveLength(60);
  });

  it('still saves the level\'s own audio when the selected rendition has no segments of its own', async () => {
    // An EXT-X-MEDIA rendition without a URI is the audio in the level itself.
    const level = muxSegment({
      video: {
        type: StreamTypes.H264,
        units: videoUnits({start: ticks(1.4), count: 50, frame: FRAME, picture: h264AccessUnit}),
      },
      audio: {type: StreamTypes.AAC, units: audioUnits({start: ticks(1.4), count: 94, sampleRate: RATE})},
    });
    const {tracks} = await save([fragment(0, {sn: 0, cc: 0, start: 0}, level)], {audioRendition: true});

    expect(tracks.soun.durations).toHaveLength(94);
  });
});

describe('HLS2MP4: discontinuities', () => {
  /**
   * A muxed segment of 50 pictures and the audio under them.
   * @param {number} start where its timestamps start, in seconds
   * @return {Uint8Array}
   */
  const muxed = (start) => muxSegment({
    video: {
      type: StreamTypes.H264,
      units: videoUnits({start: ticks(start) + FRAME, count: 50, frame: FRAME, bFrames: true, picture: h264AccessUnit}),
    },
    audio: {type: StreamTypes.AAC, units: audioUnits({start: ticks(start), count: 94, sampleRate: RATE})},
  });

  it('shows every piece when the timestamps start over at an EXT-X-DISCONTINUITY', async () => {
    // Two pieces both stamped from 1.4 s (programme and ad break): the edit list covers both.
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, muxed(1.4)),
      fragment(0, {sn: 1, cc: 1, start: 2}, muxed(1.4)),
    ]);

    for (const track of [tracks.vide, tracks.soun]) {
      expect(track.mediaEnd).toBeGreaterThan(3.99);
      // Down to the movie's rounding of the two ends.
      expect(track.editEnd - track.firstShown).toBeGreaterThanOrEqual(track.mediaEnd - 1 / track.movieTimescale);
    }
  });

  it('keeps the time of a segment that is missing from a partial save, as the DASH save does', async () => {
    // A segment never downloaded: the last sample before the hole lasts over it.
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, muxed(1.4)),
      fragment(0, {sn: 2, cc: 0, start: 4}, muxed(5.4)),
    ]);

    expect(decodedAt(tracks.vide, 50)).toBeCloseTo(4, 3);
    expect(decodedAt(tracks.soun, 94)).toBeCloseTo(4, 3);
    for (const track of [tracks.vide, tracks.soun]) {
      expect(track.editEnd - track.firstShown).toBeCloseTo(track.mediaEnd, 2);
      expect(track.mediaEnd).toBeCloseTo(6, 1);
    }
  });

  it('keeps the audio rendition in step with the video when only the video has a hole', async () => {
    // The level's segment 1 is missing, the audio rendition has all three. The video after
    // the hole came 2 s early against the audio, to the end of the file.
    const video = (start) => muxSegment({video: {
      type: StreamTypes.H264,
      units: videoUnits({start: ticks(start), count: 50, frame: FRAME, picture: h264AccessUnit}),
    }});
    const audio = (start) => muxSegment({audio: {
      type: StreamTypes.AAC,
      units: audioUnits({start: ticks(start), count: 94, sampleRate: RATE}),
    }});
    const audioLength = 94 * AUDIO_FRAME;
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, video(1.4)),
      fragment(1, {sn: 0, cc: 0, start: 0}, audio(1.4)),
      fragment(1, {sn: 1, cc: 0, start: 2}, audio(1.4 + audioLength)),
      fragment(0, {sn: 2, cc: 0, start: 4}, video(5.4)),
      fragment(1, {sn: 2, cc: 0, start: 4}, audio(1.4 + 2 * audioLength)),
    ], {audioRendition: true});

    // The first picture after the hole is shown 4 s after the first, where the stream has it,
    // and the audio frame under it plays then too.
    expect(tracks.vide.firstShown + decodedAt(tracks.vide, 50)).toBeCloseTo(4, 3);
    expect(tracks.soun.firstShown + decodedAt(tracks.soun, 188)).toBeCloseTo(2 * audioLength, 3);

    // And the other way round: the rendition's segment 1 is missing, the level has all three.
    const audioHole = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, video(1.4)),
      fragment(1, {sn: 0, cc: 0, start: 0}, audio(1.4)),
      fragment(0, {sn: 1, cc: 0, start: 2}, video(3.4)),
      fragment(0, {sn: 2, cc: 0, start: 4}, video(5.4)),
      fragment(1, {sn: 2, cc: 0, start: 4}, audio(1.4 + 2 * audioLength)),
    ], {audioRendition: true});
    expect(audioHole.tracks.vide.firstShown + decodedAt(audioHole.tracks.vide, 100)).toBeCloseTo(4, 3);
    expect(audioHole.tracks.soun.firstShown + decodedAt(audioHole.tracks.soun, 94)).toBeCloseTo(2 * audioLength, 3);
  });

  it('does not pad across an EXT-X-DISCONTINUITY, where the clock starts over', async () => {
    // A hole just before an ad break: the break's timestamps say nothing of its length.
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, muxed(1.4)),
      fragment(0, {sn: 2, cc: 1, start: 4}, muxed(9.4)),
    ]);

    expect(decodedAt(tracks.vide, 50)).toBeCloseTo(2, 3);
    expect(tracks.vide.mediaEnd).toBeLessThan(4.2);
  });

  it('pads nothing when a fragment starts before the one before it ended', async () => {
    // Fragments that overlap by a frame: the samples stay as they are.
    const {tracks} = await save([
      fragment(0, {sn: 0, cc: 0, start: 0}, muxed(1.4)),
      fragment(0, {sn: 2, cc: 0, start: 4}, muxed(3.36)),
    ]);

    expect(decodedAt(tracks.vide, 50)).toBeCloseTo(2, 3);
  });
});

/**
 * @param {Object} track describeTrack() of a track
 * @param {number} index a sample
 * @return {number} when the sample is decoded, in seconds from the track's first sample
 */
function decodedAt(track, index) {
  return track.durations.slice(0, index).reduce((sum, duration) => sum + duration, 0) / track.timescale;
}

describe('HLS2MP4: damaged input', () => {
  it('saves a segment with a damaged packet, as hls.js plays it', async () => {
    // TSDemuxer gets a logger: hls.js reports a packet without 0x47 through it and carries on.
    const segment = muxSegment({
      video: {
        type: StreamTypes.H264,
        units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: h264AccessUnit}),
      },
      audio: {type: StreamTypes.AAC, units: audioUnits({start: ticks(1.4), count: 47, sampleRate: RATE})},
    });
    // The last packet, an audio one (the queue is in time order and the audio ends last).
    segment[segment.length - 188] = 0x00;
    const {tracks} = await save([fragment(0, {sn: 0, cc: 0, start: 0}, segment)]);

    expect(tracks.vide.durations).toHaveLength(25);
    expect(tracks.soun.durations.length).toBeGreaterThan(40);
  });

  it('names data no demuxer takes, rather than failing on a missing demuxer', async () => {
    // the transmuxer's own error is reported
    const junk = new Uint8Array(4096).fill(0x42);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(save([fragment(0, {sn: 0, cc: 0, start: 0}, junk)])).rejects.toThrow('Failed to find demuxer by probing fragment data');
  });
});

describe('HLS2MP4: the blob store of a save', () => {
  it('keeps the store the saved file is made of until release()', async () => {
    // SaveManager releases the OPFS session once nothing reads the file (a closed one is deleted by
    // the next player).
    vi.useFakeTimers();
    try {
      const segment = muxSegment({video: {
        type: StreamTypes.H264,
        units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: h264AccessUnit}),
      }});
      const converter = new HLS2MP4();
      await save([fragment(0, {sn: 0, cc: 0, start: 0}, segment)], {converter});
      const store = stores.at(-1);

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
      expect(store.closed).toBe(false);
      converter.release();
      expect(store.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('HLS2MP4: a save that does not finish', () => {
  const segment = () => muxSegment({video: {
    type: StreamTypes.H264,
    units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: h264AccessUnit}),
  }});

  it('closes its blob store when a fragment fails', async () => {
    // the kept fragments and the store's worker go with the save
    const failed = {
      track: 0,
      fragment: {sn: 1, cc: 0, start: 1},
      getEntry: async () => {
        throw new Error('Bad status code: 404');
      },
    };
    const converter = new HLS2MP4();
    await expect(save([fragment(0, {sn: 0, cc: 0, start: 0}, segment()), failed], {converter}))
        .rejects.toThrow('Bad status code: 404');

    expect(stores.at(-1).closed).toBe(true);
  });

  it('closes its blob store when it is cancelled', async () => {
    let cancel;
    const converter = new HLS2MP4((fn) => {
      cancel = fn;
    });
    const cancelling = {
      track: 0,
      fragment: {sn: 1, cc: 0, start: 1},
      getEntry: async () => {
        cancel();
        return {getDataFromBlob: async () => segment().buffer};
      },
    };
    await expect(save([cancelling, fragment(0, {sn: 2, cc: 0, start: 2}, segment())], {converter}))
        .rejects.toThrow('Cancelled');

    expect(stores.at(-1).closed).toBe(true);
  });
});

describe('HLS2MP4: sample entries', () => {
  /**
   * @param {Uint8Array} haystack
   * @param {Uint8Array} needle
   * @return {boolean}
   */
  const contains = (haystack, needle) => Buffer.from(haystack).indexOf(Buffer.from(needle)) !== -1;

  // Exercise the collector with metadata returned after the real TS remuxer runs.
  function avcFragments(...parameterSets) {
    const converter = new HLS2MP4();
    const setup = converter.setup.bind(converter);
    vi.spyOn(converter, 'setup').mockImplementation((...args) => {
      setup(...args);
      const pushData = converter.transmuxer.pushData.bind(converter.transmuxer);
      let index = 0;
      vi.spyOn(converter.transmuxer, 'pushData').mockImplementation((...args) => {
        const result = pushData(...args);
        return {...result, videoTrack: {...result.videoTrack, ...parameterSets[index++]}};
      });
    });
    const fragments = parameterSets.map((_, sn) => fragment(0, {sn, cc: sn, start: sn}, muxSegment({
      video: {
        type: StreamTypes.H264,
        units: videoUnits({start: ticks(1.4 + sn), count: 25, frame: FRAME, picture: h264AccessUnit}),
      },
    })));
    return save(fragments, {converter});
  }

  it('writes distinct AVC parameter sets once, in encounter order', async () => {
    const {sps, pps} = ParameterSets.H264;
    const nextPps = Uint8Array.of(0x68, 0x51, 0x19, 0x40);
    const {tracks} = await avcFragments({pps: [pps]}, {pps: [nextPps, pps]}, {pps: [nextPps]});
    const {entry} = readSampleEntry(find(tracks.vide.trak.children, 'mdia/minf/stbl/stsd'));
    const {body} = find(readBoxes(entry, 86), 'avcC');
    expect(new Uint8Array(body.buffer, body.byteOffset, body.byteLength)).toEqual(Uint8Array.of(
        1, ...sps.subarray(1, 4), 0xff, 0xe1, 0, sps.length, ...sps,
        2, 0, pps.length, ...pps, 0, nextPps.length, ...nextPps,
    ));
  });

  it('saves a stream with more parameter sets than the sample entry counts, or one too long, with the first', async () => {
    const {sps, pps} = ParameterSets.H264;
    const manySps = Array.from({length: 40}, (_, i) => Uint8Array.of(...sps, i));
    const manyPps = Array.from({length: 300}, (_, i) => Uint8Array.of(...pps, i >> 8, i & 0xff));
    const {tracks} = await avcFragments({sps: manySps, pps: [new Uint8Array(0x10000), ...manyPps]});
    const {entry} = readSampleEntry(find(tracks.vide.trak.children, 'mdia/minf/stbl/stsd'));
    const {body} = find(readBoxes(entry, 86), 'avcC');
    expect(body.getUint8(5) & 0x1f).toBe(31);
    const ppsAt = 6 + 31 * (2 + sps.length + 1);
    expect(body.getUint8(ppsAt)).toBe(255);
    expect(body.byteLength).toBe(ppsAt + 1 + 255 * (2 + pps.length + 2));
  });

  it('describes HEVC video as hvc1 with its VPS, SPS and PPS', async () => {
    // hls.js demuxes HEVC from a transport stream; the save wrote it under an avc1 entry
    // with an avcC made of HEVC parameter sets, which nothing decodes.
    const segment = muxSegment({
      video: {
        type: StreamTypes.HEVC,
        units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: hevcAccessUnit}),
      },
      audio: {type: StreamTypes.AAC, units: audioUnits({start: ticks(1.4), count: 47, sampleRate: RATE})},
    });
    const {tracks} = await save([fragment(0, {sn: 0, cc: 0, start: 0}, segment)]);

    const {type, entry} = readSampleEntry(find(tracks.vide.trak.children, 'mdia/minf/stbl/stsd'));
    expect(type).toBe('hvc1');
    // The sample entry's 78 bytes, then its boxes.
    const hvcC = find(readBoxes(entry, 86), 'hvcC');
    expect(hvcC).toBeDefined();
    const config = new Uint8Array(hvcC.body.buffer, hvcC.body.byteOffset, hvcC.body.byteLength);
    expect(config[0]).toBe(1);
    // Four-byte NAL lengths, as the samples are written.
    expect(config[21] & 3).toBe(3);
    for (const parameterSet of [ParameterSets.HEVC.vps, ParameterSets.HEVC.sps, ParameterSets.HEVC.pps]) {
      expect(contains(config, parameterSet)).toBe(true);
    }
    expect(tracks.vide.durations).toHaveLength(25);
  });

  it('writes MP3 audio as MP3 in MP4, whatever MSE in the browser takes', async () => {
    // hls.js remuxes MP3 into bare MPEG audio when MSE takes it: the save asks for MP4 output.
    const frames = Array.from({length: 40}, (_, i) => ({
      pts: ticks(1.4) + Math.round(i * 1152 * TS_CLOCK / 44100),
      data: mp3Frame(),
    }));
    const segment = muxSegment({
      video: {
        type: StreamTypes.H264,
        units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: h264AccessUnit}),
      },
      audio: {type: StreamTypes.MP3, units: frames},
    });
    const {boxes, tracks} = await save([fragment(0, {sn: 0, cc: 0, start: 0}, segment)]);

    expect(readSampleEntry(find(tracks.soun.trak.children, 'mdia/minf/stbl/stsd')).type).toBe('.mp3');
    expect(tracks.soun.durations).toHaveLength(40);
    expect(tracks.soun.timescale).toBe(44100);
    // Each sample where the chunk table says: the first audio chunk starts with a frame.
    const stco = find(tracks.soun.trak.children, 'mdia/minf/stbl/stco').body;
    const file = new Uint8Array(boxes.at(-1).body.buffer);
    expect([...file.subarray(stco.getUint32(8), stco.getUint32(8) + 4)]).toEqual([0xff, 0xfb, 0x90, 0x44]);
  });

  /**
   * Saves a second of H.264 with AC-3 audio and reads the audio track back.
   * @param {Object} header the AC-3 frame header, as ac3Frame() takes it
   * @param {number} sampleRate what fscod says
   * @return {Promise<Object>} the audio track and its sample entry's bytes
   */
  const saveAc3 = async (header, sampleRate) => {
    const frames = Array.from({length: 20}, (_, i) => ({
      pts: ticks(1.4) + Math.round(i * 1536 * TS_CLOCK / sampleRate),
      data: ac3Frame(header),
    }));
    const segment = muxSegment({
      video: {
        type: StreamTypes.H264,
        units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: h264AccessUnit}),
      },
      audio: {type: StreamTypes.AC3, units: frames},
    });
    const {tracks} = await save([fragment(0, {sn: 0, cc: 0, start: 0}, segment)]);
    expect(tracks.soun).toBeDefined();
    const {type, entry} = readSampleEntry(find(tracks.soun.trak.children, 'mdia/minf/stbl/stsd'));
    return {track: tracks.soun, type, entry};
  };

  it.each([
    // dac3 is fscod(2) bsid(5) bsmod(3) acmod(3) lfeon(1) bit_rate_code(5) reserved(5), where
    // bit_rate_code is frmsizecod >> 1 (ETSI TS 102 366, F.4).
    // 0b00 01000 000 111 1 01010 00000
    ['5.1 at 48 kHz, 192 kbit/s', {fscod: 0, frmsizecod: 20, bsid: 8, bsmod: 0, acmod: 7, lfeon: 1}, 48000, [0x10, 0x3d, 0x40]],
    // 0b01 00110 001 010 0 01110 00000
    ['stereo at 44.1 kHz, 384 kbit/s', {fscod: 1, frmsizecod: 28, bsid: 6, bsmod: 1, acmod: 2, lfeon: 0}, 44100, [0x4c, 0x51, 0xc0]],
  ])('writes the dac3 of an AC-3 frame header (%s)', async (name, header, sampleRate, dac3) => {
    // hls.js keeps AC-3 out unless told the output takes it, and the entry is ac-3.
    const {type, entry} = await saveAc3(header, sampleRate);

    expect(type).toBe('ac-3');
    // The audio sample entry's 28 bytes, then its boxes.
    const box = find(readBoxes(entry, 36), 'dac3');
    expect([...new Uint8Array(box.body.buffer, box.body.byteOffset, box.body.byteLength)]).toEqual(dac3);
  });

  it('writes AC-3 audio as an ac-3 track: its channels, its rate, a sample per 1536', async () => {
    const {track, entry} = await saveAc3({fscod: 0, frmsizecod: 20, bsid: 8, bsmod: 0, acmod: 7, lfeon: 1}, 48000);
    const view = new DataView(entry.buffer, entry.byteOffset, entry.byteLength);

    // channelcount, then the sample rate as 16.16 fixed point.
    expect(view.getUint16(24)).toBe(6);
    expect(view.getUint16(32)).toBe(48000);
    expect(track.timescale).toBe(48000);
    expect(track.durations).toEqual(new Array(20).fill(1536));
  });

  it('still describes H.264 video as avc1', async () => {
    const segment = muxSegment({video: {
      type: StreamTypes.H264,
      units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: h264AccessUnit}),
    }});
    const {tracks} = await save([fragment(0, {sn: 0, cc: 0, start: 0}, segment)]);

    const {type, entry} = readSampleEntry(find(tracks.vide.trak.children, 'mdia/minf/stbl/stsd'));
    expect(type).toBe('avc1');
    expect(find(readBoxes(entry, 86), 'avcC')).toBeDefined();
  });
});

// As MP4Merger: the next fragment is read while this one converts, and a failed read still
// fails the save, in its turn, with nothing left unhandled.
describe('HLS2MP4: reading the next fragment while one converts', () => {
  function recorded(count, failing = -1) {
    const converter = new HLS2MP4();
    const events = [];
    converter.setup = () => {};
    converter.finalize = async () => 'file';
    converter.readFragment = async (fragData) => {
      events.push(`read ${fragData.n}`);
      await Promise.resolve();
      if (fragData.n === failing) throw new Error(`read ${fragData.n} failed`);
      return fragData.n;
    };
    const push = async (fragData, data) => {
      events.push(`convert ${data}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`converted ${data}`);
    };
    converter.pushFragment = push;
    converter.pushFragmentAudio = push;
    const zipped = Array.from({length: count}, (_, n) => ({n, track: n % 2}));
    return {converter, events, zipped};
  }

  it('starts the next fragment\'s read before the conversion of this one ends, in order', async () => {
    const {converter, events, zipped} = recorded(3);
    expect(await converter.convert(null, null, null, null, zipped)).toBe('file');
    expect(events.indexOf('read 1')).toBeLessThan(events.indexOf('converted 0'));
    expect(events.indexOf('read 2')).toBeLessThan(events.indexOf('converted 1'));
    expect(events.filter((e) => e.startsWith('convert '))).toEqual(['convert 0', 'convert 1', 'convert 2']);
  });

  it('fails the save with a read that failed while the fragment before converted', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const {converter, events, zipped} = recorded(3, 1);
      await expect(converter.convert(null, null, null, null, zipped)).rejects.toThrow('read 1 failed');
      expect(events).toContain('converted 0');
      expect(events).not.toContain('convert 1');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

// With OPFS the pieces go into one file as they are made: the saved file is that file behind the
// moov.
describe('HLS2MP4: a save written to disk as it goes', () => {
  const fragments = () => [0, 1, 2].map((sn) => fragment(0, {sn, cc: 0, start: sn}, muxSegment({video: {
    type: StreamTypes.H264,
    units: videoUnits({start: ticks(1.4 + sn), count: 25, frame: FRAME, picture: h264AccessUnit}),
  }})));
  const level = {details: {totalduration: 10}, audioCodec: 'mp4a.40.2', videoCodec: 'avc1.42c014'};
  /**
   * An OPFS manager in memory.
   * @param {{failBegin?: boolean}} [options] - failBegin: saveBegin rejects (a private window).
   * @return {Object}
   */
  const fakeOpfs = ({failBegin = false} = {}) => {
    const files = new Map();
    const log = [];
    return {
      files,
      log,
      saveBegin: async (id) => {
        if (failBegin) throw new Error('SecurityError: no OPFS here');
        files.set(id, []);
        log.push('begin');
      },
      saveAppend: async (id, data) => {
        files.get(id).push(new Uint8Array(data));
        log.push('append');
      },
      saveEnd: async () => {
        log.push('end');
      },
      getSavedFile: async (id) => new Blob(files.get(id)),
      saveAbort: async (id) => {
        files.delete(id);
        log.push('abort');
      },
    };
  };
  const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

  afterEach(() => {
    delete globalThis.__fakeOpfs;
  });

  it('writes the same file as a save kept in memory, and keeps no piece in memory', async () => {
    const inMemory = await bytesOf(await new HLS2MP4().convert(level, null, undefined, null, fragments()));
    let opfs;
    globalThis.__fakeOpfs = () => (opfs = fakeOpfs());
    const onDisk = await bytesOf(await new HLS2MP4().convert(level, null, undefined, null, fragments()));
    expect(onDisk).toEqual(inMemory);
    expect(stores.at(-1).blobs.size).toBe(0);
    expect(opfs.log[0]).toBe('begin');
    expect(opfs.log.at(-1)).toBe('end');
    expect(opfs.log.filter((step) => step === 'append').length).toBeGreaterThan(0);
  });

  it('keeps the pieces in memory where the disk save cannot begin (a private window)', async () => {
    const inMemory = await bytesOf(await new HLS2MP4().convert(level, null, undefined, null, fragments()));
    globalThis.__fakeOpfs = () => fakeOpfs({failBegin: true});
    const fallback = await bytesOf(await new HLS2MP4().convert(level, null, undefined, null, fragments()));
    expect(fallback).toEqual(inMemory);
    expect(stores.at(-1).blobs.size).toBeGreaterThan(0);
  });

  it('drops the file on disk when a fragment fails', async () => {
    let opfs;
    globalThis.__fakeOpfs = () => (opfs = fakeOpfs());
    const failed = {track: 0, fragment: {sn: 3, cc: 0, start: 3}, getEntry: async () => {
      throw new Error('Bad status code: 404');
    }};
    await expect(new HLS2MP4().convert(level, null, undefined, null, [...fragments(), failed]))
        .rejects.toThrow('Bad status code: 404');
    expect(opfs.log.at(-1)).toBe('abort');
    expect(opfs.files.size).toBe(0);
    expect(stores.at(-1).closed).toBe(true);
  });
});

// HLS2MP4 hands the transmuxer each fragment as a Uint8Array, and the transmuxer copied it
// before demuxing: a 458 MB save copied 458 MB more, a fragment at a time.
describe('Transmuxer: the fragment it is given', () => {
  it.each([false, true])('rejects fMP4 in the transport stream save (init data: %s)', async (hasInit) => {
    const track = videoTrack({timescale: 90000});
    const media = await fmp4Fragment(track, 1, 0, [{duration: FRAME, cts: 0, key: true}]).arrayBuffer();
    const init = hasInit ? new Uint8Array(initSegment(track)) : null;
    const converter = new HLS2MP4();
    const level = {details: {totalduration: 1}, videoCodec: 'avc1.42c014'};

    await expect(converter.convert(level, init, undefined, null, [
      fragment(0, {sn: 0, cc: 0, start: 0}, new Uint8Array(media)),
    ])).rejects.toThrow('Failed to find demuxer by probing fragment data');
    expect(stores.at(-1).closed).toBe(true);
  });

  it('demuxes the bytes it is given, not a copy of them', async () => {
    const {default: Transmuxer} = await import('../../chrome/player/modules/hls2mp4/transmuxer.mjs');
    const transmuxer = new Transmuxer({audioCodec: 'mp4a.40.2', videoCodec: 'avc1.42c014', initSegmentData: [], duration: 10, defaultInitPts: 0});
    const segment = muxSegment({video: {
      type: StreamTypes.H264,
      units: videoUnits({start: ticks(1.4), count: 25, frame: FRAME, picture: h264AccessUnit}),
    }});
    const data = new Uint8Array(segment);
    transmuxer.configureTransmuxer(data);
    const demux = vi.spyOn(transmuxer.demuxer, 'demux');
    const result = transmuxer.pushData(data, true);
    expect(result.video).toBeTruthy();
    // hls.js's own reset demuxes an empty array first.
    const demuxed = demux.mock.calls.map((call) => call[0]).filter((arg) => arg instanceof Uint8Array);
    expect(demuxed).toHaveLength(1);
    expect(demuxed[0].buffer).toBe(data.buffer);
    transmuxer.destroy();
  });
});

// A partial save writes its own duration, not the stream's (Firefox reads it from the moov).
describe('HLS2MP4: the length a partial save says it has', () => {
  it('is the length of the fragments saved, in mdhd, tkhd and mvhd', async () => {
    // Three 1 s segments of a stream hls.js says lasts 10 s (save() gives it totalduration 10).
    const {boxes, tracks} = await save([0, 1, 2].map((sn) => fragment(0, {sn, cc: 0, start: sn}, muxSegment({video: {
      type: StreamTypes.H264,
      units: videoUnits({start: ticks(1.4 + sn), count: 25, frame: FRAME, picture: h264AccessUnit}),
    }}))));
    const trak = tracks.vide.trak;
    expect(readDuration(find(trak.children, 'mdia/mdhd')) / tracks.vide.timescale).toBeCloseTo(3, 1);
    expect(readDuration(find(trak.children, 'tkhd')) / tracks.vide.movieTimescale).toBeCloseTo(3, 1);
    expect(readDuration(find(boxes, 'moov/mvhd')) / tracks.vide.movieTimescale).toBeCloseTo(3, 1);
  });

  it('gives each track its own length, and the movie that of the longer', async () => {
    const segment = (sn) => muxSegment({
      video: {type: StreamTypes.H264, units: videoUnits({start: ticks(1.4 + sn), count: 25, frame: FRAME, picture: h264AccessUnit})},
      audio: {type: StreamTypes.AAC, units: audioUnits({start: ticks(1.4 + sn), count: 47, sampleRate: RATE})},
    });
    const {boxes, tracks} = await save([0, 1, 2].map((sn) => fragment(0, {sn, cc: 0, start: sn}, segment(sn))));
    const ticksOf = (track) => readDuration(find(track.trak.children, 'tkhd'));
    expect(readDuration(find(tracks.soun.trak.children, 'mdia/mdhd')) / tracks.soun.timescale).toBeCloseTo(3, 1);
    expect(ticksOf(tracks.soun) / tracks.soun.movieTimescale).toBeCloseTo(3, 1);
    expect(readDuration(find(boxes, 'moov/mvhd'))).toBe(Math.max(ticksOf(tracks.vide), ticksOf(tracks.soun)));
  });
});
