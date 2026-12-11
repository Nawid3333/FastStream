import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

// Sound Firefox cannot play (Dolby, DTS) in streams and files other than MP4Player's (mp4UnplayableAudio.test.mjs).
// Before: an HLS master playlist with only such sound failed (manifestIncompatibleCodecsError); TS segments and
// DASH and Firefox's own player (MKV) played the picture silently, saying nothing.

const ERROR_DETAILS = {
  MANIFEST_INCOMPATIBLE_CODECS_ERROR: 'manifestIncompatibleCodecsError',
  BUFFER_ADD_CODEC_ERROR: 'bufferAddCodecError',
  BUFFER_INCOMPATIBLE_CODECS_ERROR: 'bufferIncompatibleCodecsError',
};
vi.mock('../../chrome/player/modules/hls.mjs', () => ({
  Hls: class {
    static ErrorDetails = ERROR_DETAILS;
  },
  AbrController: class {},
}));
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));
vi.mock('../../chrome/player/modules/Localize.mjs', () => ({
  Localize: {getMessage: (key, substitutions = []) => [key, ...substitutions].join('|')},
}));

const {isUnplayableAudioCodec, unplayableCodecsOfMimeType, UnplayableAudioError} = await import('../../chrome/player/players/AudioCodecSupport.mjs');
const {masterWithoutUnplayableAudio, tsAudioCodecs} = await import('../../chrome/player/players/hls/HLSUnplayableAudio.mjs');
const {manifestAudioCodecs} = await import('../../chrome/player/players/dash/DashUnplayableAudio.mjs');
const {matroskaAudioCodecs} = await import('../../chrome/player/players/MatroskaAudio.mjs');
const {default: HLSPlayer} = await import('../../chrome/player/players/hls/HLSPlayer.mjs');
const {default: DirectVideoPlayer} = await import('../../chrome/player/players/DirectVideoPlayer.mjs');
const {DefaultPlayerEvents} = await import('../../chrome/player/enums/DefaultPlayerEvents.mjs');
const {EnvUtils} = await import('../../chrome/player/utils/EnvUtils.mjs');
const {unplayableAudioFailure, unplayableAudioMessage} = await import('../../chrome/player/ui/UnplayableAudio.mjs');

beforeEach(() => {
  // Firefox on Windows: no Dolby or DTS decoder.
  vi.stubGlobal('MediaSource', {isTypeSupported: (type) => !/"(ac-3|ec-3|ec\+3|ac-4|mlpa|dts.)"/.test(type)});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('which sound Firefox cannot play', () => {
  it('is Dolby and DTS that MediaSource refuses', () => {
    expect(isUnplayableAudioCodec('ec-3')).toBe(true);
    expect(isUnplayableAudioCodec('AC-3')).toBe(true);
    expect(isUnplayableAudioCodec('dtsl')).toBe(true);
    // Dolby Atmos in E-AC-3, as Apple's HLS writes it.
    expect(isUnplayableAudioCodec('ec+3')).toBe(true);
    expect(isUnplayableAudioCodec('mp4a.40.2')).toBe(false);
    expect(isUnplayableAudioCodec('avc1.64001f')).toBe(false);
  });

  it('is none once Firefox decodes it', () => {
    vi.stubGlobal('MediaSource', {isTypeSupported: () => true});
    expect(isUnplayableAudioCodec('ec-3')).toBe(false);
  });

  it('is read from a SourceBuffer\'s MIME type', () => {
    expect(unplayableCodecsOfMimeType('video/mp4;codecs="avc1.64001f,ec-3"')).toEqual(['ec-3']);
    expect(unplayableCodecsOfMimeType('audio/mp4; codecs=mp4a.40.2')).toEqual([]);
    expect(unplayableCodecsOfMimeType(undefined)).toEqual([]);
  });

  it('is not the reason when the picture of that MIME type is refused too', () => {
    vi.stubGlobal('MediaSource', {isTypeSupported: (type) => !/(ac-3|ec-3|hev1)/.test(type)});
    expect(unplayableCodecsOfMimeType('video/mp4;codecs="hev1.2.4.L153.B0,ec-3"')).toEqual([]);
    expect(unplayableCodecsOfMimeType('video/mp4;codecs="avc1.64001f,ec-3"')).toEqual(['ec-3']);
  });
});

// As ffmpeg writes it (-master_pl_name with var_stream_map): a sound-only version besides the picture's.
const FFMPEG_MASTER = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="group_aud",NAME="audio_1",DEFAULT=YES,LANGUAGE="eng",CHANNELS="1",URI="venglish.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=909888,AVERAGE-BANDWIDTH=811727,RESOLUTION=640x360,CODECS="avc1.64001f,ec-3",AUDIO="group_aud"
v0.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=194812,AVERAGE-BANDWIDTH=193465,CODECS="ec-3",AUDIO="group_aud"
venglish.m3u8
`;

describe('an HLS master playlist whose every version has only such sound', () => {
  it('loses that sound, so hls.js keeps the picture', () => {
    const rewritten = masterWithoutUnplayableAudio(FFMPEG_MASTER);
    expect(rewritten.codecs).toEqual(['ec-3']);
    expect(rewritten.text).toBe(`#EXTM3U
#EXT-X-VERSION:7
#EXT-X-STREAM-INF:BANDWIDTH=909888,AVERAGE-BANDWIDTH=811727,RESOLUTION=640x360,CODECS="avc1.64001f"
v0.m3u8

`);
  });

  it('keeps muxed versions, their sound codec left out, and attributes in any order', () => {
    const rewritten = masterWithoutUnplayableAudio(`#EXTM3U
#EXT-X-STREAM-INF:AUDIO="dd",BANDWIDTH=2000000,CODECS="hvc1.2.4.L123.B0,ac-3",RESOLUTION=1920x1080
hd.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.4d401f,ac-3"
sd.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,CODECS="avc1.4d401f",URI="iframes.m3u8"`);
    expect(rewritten.codecs).toEqual(['ac-3']);
    expect(rewritten.text.split('\n')).toEqual([
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="hvc1.2.4.L123.B0",RESOLUTION=1920x1080',
      'hd.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.4d401f"',
      'sd.m3u8',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,CODECS="avc1.4d401f",URI="iframes.m3u8"',
    ]);
  });

  it('has no picture left when it is sound alone', () => {
    expect(masterWithoutUnplayableAudio(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=640000,CODECS="ec-3"
a.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=384000,CODECS="ac-3"
b.m3u8`)).toEqual({text: null, codecs: ['ec-3', 'ac-3']});
  });

  it('is left alone when one version has sound Firefox plays: hls.js drops the others itself', () => {
    expect(masterWithoutUnplayableAudio(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.64001f,ec-3",AUDIO="dd"
a.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aac"
b.m3u8`)).toBe(null);
  });

  it('is read whatever its line endings', () => {
    const rewritten = masterWithoutUnplayableAudio(FFMPEG_MASTER.replaceAll('\n', '\r'));
    expect(rewritten.codecs).toEqual(['ec-3']);
    expect(rewritten.text).toContain('CODECS="avc1.64001f"\nv0.m3u8');
  });

  it('is left alone without CODECS, without such sound, and when it is no master playlist', () => {
    // The tag only inside a line: no version at all.
    expect(masterWithoutUnplayableAudio('#EXTM3U\n# see #EXT-X-STREAM-INF:CODECS="ec-3"\n#EXTINF:4,\na.ts')).toBe(null);
    expect(masterWithoutUnplayableAudio('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8')).toBe(null);
    expect(masterWithoutUnplayableAudio('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001f"\na.m3u8')).toBe(null);
    expect(masterWithoutUnplayableAudio('#EXTM3U\n#EXTINF:4,\na.ts\n#EXT-X-ENDLIST')).toBe(null);
  });
});

/**
 * A TS packet with a section (PAT or PMT) at its start.
 * @param {number} pid
 * @param {number[]} section - From its table id, without its CRC.
 * @return {Uint8Array}
 */
function sectionPacket(pid, section) {
  const packet = new Uint8Array(188).fill(0xff);
  // Payload only, a unit's start; the section length counts the 4 CRC bytes.
  packet.set([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, 0x00]);
  const length = section.length - 3 + 4;
  const withLength = [section[0], 0xb0 | (length >> 8), length & 0xff, ...section.slice(3), 0, 0, 0, 0];
  packet.set(withLength, 5);
  return packet;
}

const PMT_PID = 0x1000;
const pat = () => sectionPacket(0, [0x00, 0, 0, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]);

/**
 * @param {{type: number, descriptors?: number[]}[]} streams
 * @return {Uint8Array}
 */
function pmt(streams) {
  const entries = streams.flatMap(({type, descriptors = []}, i) =>
    [type, 0xe1, i, 0xf0, descriptors.length, ...descriptors]);
  return sectionPacket(PMT_PID, [0x02, 0, 0, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0, 0x00, ...entries]);
}

/**
 * @param {...Uint8Array} packets
 * @return {Uint8Array}
 */
function segment(...packets) {
  const bytes = new Uint8Array(188 * packets.length);
  packets.forEach((packet, i) => bytes.set(packet, i * 188));
  return bytes;
}

const H264 = {type: 0x1b};
const ascii = (text) => [...text].map((c) => c.charCodeAt(0));

describe('the sound of a TS segment, from its program map', () => {
  it('finds ATSC AC-3 and E-AC-3', () => {
    expect(tsAudioCodecs(segment(pat(), pmt([H264, {type: 0x81}])))).toEqual({unplayable: ['ac-3'], playable: false, picture: true});
    expect(tsAudioCodecs(segment(pat(), pmt([H264, {type: 0x87, descriptors: [0x05, 4, ...ascii('EAC3')]}]))))
        .toEqual({unplayable: ['ec-3'], playable: false, picture: true});
    // A radio stream: sound alone.
    expect(tsAudioCodecs(segment(pat(), pmt([{type: 0x81}])))).toEqual({unplayable: ['ac-3'], playable: false, picture: false});
  });

  it('finds DVB AC-3, E-AC-3 and DTS by their descriptors', () => {
    // As ffmpeg writes them with mpegts_flags=system_b: the registration, then the DVB descriptor.
    expect(tsAudioCodecs(segment(pat(), pmt([
      H264,
      {type: 0x06, descriptors: [0x05, 4, ...ascii('EAC3'), 0x7a, 1, 0x00, 0x0a, 4, ...ascii('und'), 0]},
    ]))))
        .toEqual({unplayable: ['ec-3'], playable: false, picture: true});
    expect(tsAudioCodecs(segment(pat(), pmt([H264, {type: 0x06, descriptors: [0x6a, 1, 0x00]}]))).unplayable).toEqual(['ac-3']);
    expect(tsAudioCodecs(segment(pat(), pmt([H264, {type: 0x06, descriptors: [0x7b, 0]}]))).unplayable).toEqual(['dtsc']);
    expect(tsAudioCodecs(segment(pat(), pmt([H264, {type: 0x06, descriptors: [0x05, 4, ...ascii('AC-3')]}]))).unplayable).toEqual(['ac-3']);
  });

  it('says when AAC plays beside it', () => {
    expect(tsAudioCodecs(segment(pat(), pmt([H264, {type: 0x0f}, {type: 0x81}])))).toEqual({unplayable: ['ac-3'], playable: true, picture: true});
  });

  it('leaves alone a private stream that is no sound, such as DVB subtitles', () => {
    expect(tsAudioCodecs(segment(pat(), pmt([H264, {type: 0x0f}, {type: 0x06, descriptors: [0x59, 0]}]))))
        .toEqual({unplayable: [], playable: true, picture: true});
  });

  it('takes a picture as there when the map goes on in the next packet', () => {
    const map = pmt([{type: 0x81}]);
    // The section length says more than this packet holds.
    map[6] = 0xb3;
    map[7] = 0x00;
    expect(tsAudioCodecs(segment(pat(), map))).toEqual({unplayable: ['ac-3'], playable: false, picture: true});
  });

  it('joins a map that goes on in the next packet', () => {
    // The picture's entry with 170 bytes of descriptors pushes the AC-3 entry into the second packet.
    const entries = [0x1b, 0xe1, 0x00, 0xf0, 170, 0x80, 168, ...new Array(168).fill(0x20), 0x81, 0xe1, 0x01, 0xf0, 0x00];
    const body = [0x00, 0x01, 0xc1, 0x00, 0x00, 0xe1, 0x00, 0xf0, 0x00, ...entries];
    const length = body.length + 4;
    const section = [0x02, 0xb0 | (length >> 8), length & 0xff, ...body, 0, 0, 0, 0];
    const first = new Uint8Array(188).fill(0xff);
    first.set([0x47, 0x40 | (PMT_PID >> 8), PMT_PID & 0xff, 0x10, 0x00, ...section.slice(0, 183)]);
    const second = new Uint8Array(188).fill(0xff);
    second.set([0x47, PMT_PID >> 8, PMT_PID & 0xff, 0x11, ...section.slice(183)]);
    expect(tsAudioCodecs(segment(pat(), first, second))).toEqual({unplayable: ['ac-3'], playable: false, picture: true});
    // Cut after its first packet: what it lists so far, a picture taken as there.
    expect(tsAudioCodecs(segment(pat(), first))).toEqual({unplayable: [], playable: false, picture: true});
  });

  it('reads a map after other packets, and nothing from what is no TS', () => {
    const video = new Uint8Array(188).fill(0);
    video.set([0x47, 0x41, 0x00, 0x10]);
    expect(tsAudioCodecs(segment(video, pat(), video, pmt([H264, {type: 0x81}])))?.unplayable).toEqual(['ac-3']);
    expect(tsAudioCodecs(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]))).toBe(null);
    expect(tsAudioCodecs(segment(pat()))).toBe(null);
  });
});

describe('the sound of a DASH manifest, before dash.js drops what Firefox cannot play', () => {
  const period = (...sets) => ({Period: [{AdaptationSet: sets}]});
  const video = {contentType: 'video', Representation: [{mimeType: 'video/mp4', codecs: 'avc1.64001f'}]};

  it('finds such sound in the representations or the adaptation set', () => {
    expect(manifestAudioCodecs(period(video, {contentType: 'audio', Representation: [{mimeType: 'audio/mp4', codecs: 'ec-3'}]})))
        .toEqual({unplayable: ['ec-3'], playable: false, picture: true});
    expect(manifestAudioCodecs(period(video, {mimeType: 'audio/mp4', codecs: 'ac-3', Representation: [{id: '1'}]})))
        .toEqual({unplayable: ['ac-3'], playable: false, picture: true});
    expect(manifestAudioCodecs(period({contentType: 'audio', Representation: [{codecs: 'ec-3'}]})))
        .toEqual({unplayable: ['ec-3'], playable: false, picture: false});
  });

  it('says when sound Firefox plays is there too', () => {
    expect(manifestAudioCodecs(period(video,
        {contentType: 'audio', Representation: [{codecs: 'ec-3'}]},
        {contentType: 'audio', Representation: [{codecs: 'mp4a.40.2'}]}))).toEqual({unplayable: ['ec-3'], playable: true, picture: true});
  });

  it('finds nothing in a manifest without sound, or none at all', () => {
    expect(manifestAudioCodecs(period(video))).toEqual({unplayable: [], playable: false, picture: true});
    expect(manifestAudioCodecs(undefined)).toEqual({unplayable: [], playable: false, picture: false});
  });
});

/**
 * An EBML element.
 * @param {number[]} id
 * @param {number[]} body
 * @return {number[]}
 */
const element = (id, body) => [...id, 0x80 | body.length, ...body];
const track = (codecId) => element([0xae], [...element([0xd7], [1]), ...element([0x86], ascii(codecId))]);

/**
 * The start of a Matroska file with these tracks.
 * @param {...string} codecIds
 * @return {Uint8Array}
 */
function matroska(...codecIds) {
  const header = element([0x1a, 0x45, 0xdf, 0xa3], element([0x42, 0x82], ascii('matroska')));
  const tracks = codecIds.flatMap(track);
  // The segment's size unknown, as a live writer leaves it; the track list's two bytes long.
  return new Uint8Array([
    ...header,
    0x18,
    0x53,
    0x80,
    0x67,
    0x01,
    0xff,
    0xff,
    0xff,
    0xff,
    0xff,
    0xff,
    0xff,
    0x16,
    0x54,
    0xae,
    0x6b,
    0x40 | (tracks.length >> 8),
    tracks.length & 0xff,
    ...tracks,
    0x1f,
    0x43,
    0xb6,
    0x75,
  ]);
}

/**
 * An EBML element of any length (two size bytes past 126).
 * @param {number[]} id
 * @param {number[]} body
 * @return {number[]}
 */
const sized = (id, body) => body.length < 127 ? element(id, body) :
  [...id, 0x40 | (body.length >> 8), body.length & 0xff, ...body];

/**
 * The start of a Matroska file as muxers write it: SeekHead, a padding (Void) element, Info, then the tracks.
 * @param {string[]} codecIds
 * @param {number} padding - The Void element's size.
 * @param {number[]} [codecPrivate] - The first track's CodecPrivate.
 * @return {Uint8Array}
 */
function asMuxersWrite(codecIds, padding, codecPrivate = []) {
  const header = element([0x1a, 0x45, 0xdf, 0xa3], element([0x42, 0x82], ascii('matroska')));
  const seek = element([0x4d, 0xbb], [...element([0x53, 0xab], [0x16, 0x54, 0xae, 0x6b]), ...element([0x53, 0xac], [0x13, 0xac])]);
  const seekHead = element([0x11, 0x4d, 0x9b, 0x74], seek);
  const tracks = codecIds.flatMap((codecId, i) => sized([0xae], [
    ...element([0xd7], [i + 1]),
    ...(i === 0 ? sized([0x63, 0xa2], codecPrivate) : []),
    ...element([0x86], ascii(codecId)),
  ]));
  return new Uint8Array([
    ...header,
    0x18,
    0x53,
    0x80,
    0x67,
    0x01,
    0xff,
    0xff,
    0xff,
    0xff,
    0xff,
    0xff,
    0xff,
    ...seekHead,
    ...sized([0xec], new Array(padding).fill(0)),
    ...element([0x15, 0x49, 0xa9, 0x66], element([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40])),
    ...sized([0x16, 0x54, 0xae, 0x6b], tracks),
    0x1f,
    0x43,
    0xb6,
    0x75,
  ]);
}

describe('the sound of a Matroska file, from its track list', () => {
  it('finds Dolby and DTS sound', () => {
    expect(matroskaAudioCodecs(matroska('V_MPEGH/ISO/HEVC', 'A_EAC3'))).toEqual({unplayable: ['ec-3'], playable: false});
    expect(matroskaAudioCodecs(matroska('V_MPEG4/ISO/AVC', 'A_AC3/BSID9', 'A_TRUEHD', 'A_DTS/LOSSLESS', 'A_AC4')))
        .toEqual({unplayable: ['ac-3', 'mlpa', 'dtsl', 'ac-4'], playable: false});
  });

  it('finds the track list behind the SeekHead that names its ID, and a padding element', () => {
    // As mkvmerge and ffmpeg write it: the SeekHead's SeekID holds the track list's ID bytes.
    const bytes = asMuxersWrite(['V_MPEGH/ISO/HEVC', 'A_EAC3'], 6000);
    expect(bytes.indexOf(0x16)).toBeLessThan(40);
    expect(matroskaAudioCodecs(bytes)).toEqual({unplayable: ['ec-3'], playable: false});
  });

  it('skips codec data that holds a CodecID\'s bytes', () => {
    expect(matroskaAudioCodecs(asMuxersWrite(['V_MPEGH/ISO/HEVC', 'A_AAC'], 10, [0x86, 0x86, ...ascii('A_EAC3')])))
        .toEqual({unplayable: [], playable: true});
  });

  it('says when sound Firefox plays is there too', () => {
    expect(matroskaAudioCodecs(matroska('V_VP9', 'A_EAC3', 'A_OPUS'))).toEqual({unplayable: ['ec-3'], playable: true});
    expect(matroskaAudioCodecs(matroska('V_VP9', 'A_AAC'))).toEqual({unplayable: [], playable: true});
  });

  it('reads nothing from what is no Matroska file or has no track list in it', () => {
    expect(matroskaAudioCodecs(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]))).toBe(null);
    expect(matroskaAudioCodecs(matroska().subarray(0, 30))).toBe(null);
  });
});

/**
 * An HLSPlayer as far as its sound checks go.
 * @param {Object} [hls] - hls.js's side.
 * @return {Object}
 */
function hlsPlayer(hls = {audioTracks: [], levels: [], stopLoad: vi.fn()}) {
  const player = Object.create(HLSPlayer.prototype);
  Object.assign(player, {
    hls,
    isPreview: false,
    isAudioOnly: false,
    unplayableAudio: null,
    audioFailure: null,
    failedForAudio: false,
    saidUnplayableAudio: false,
    checkedSegmentAudio: false,
    emit: vi.fn(),
  });
  return player;
}

const emitted = (player, event) => player.emit.mock.calls.filter(([name]) => name === event).map(([, value]) => value);
const MAIN = {type: 'main', sn: 0};

describe('HLSPlayer with such sound', () => {
  it('gives hls.js the master playlist without it, and fails naming it when nothing has a picture', () => {
    const player = hlsPlayer();
    expect(player.withPlayableAudio(FFMPEG_MASTER)).not.toContain('ec-3');
    expect(player.unplayableAudio).toEqual(['ec-3']);
    expect(player.audioFailure).toBe(null);
    const soundOnly = hlsPlayer();
    const text = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="ec-3"\na.m3u8';
    expect(soundOnly.withPlayableAudio(text)).toBe(text);
    const failure = soundOnly.failureOf({details: ERROR_DETAILS.MANIFEST_INCOMPATIBLE_CODECS_ERROR, fatal: true});
    expect(failure).toBeInstanceOf(UnplayableAudioError);
    expect(failure.codecs).toEqual(['ec-3']);
    // Another error stays hls.js's.
    const other = {details: 'levelLoadError', fatal: true};
    expect(soundOnly.failureOf(other)).toBe(other);
    // A picture Firefox cannot decode either: the error is hls.js's, not the sound's.
    vi.stubGlobal('MediaSource', {isTypeSupported: (type) => !/(ac-3|ec-3|hev1)/.test(type)});
    const hevc = hlsPlayer();
    hevc.withPlayableAudio('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="hev1.2.4.L153.B0,ec-3"\na.m3u8');
    expect(hevc.unplayableAudio).toEqual(['ec-3']);
    const incompatible = {details: ERROR_DETAILS.MANIFEST_INCOMPATIBLE_CODECS_ERROR, fatal: true};
    expect(hevc.failureOf(incompatible)).toBe(incompatible);
    // A playlist of any other kind as it is.
    const plain = hlsPlayer();
    expect(plain.withPlayableAudio('#EXTM3U\n#EXTINF:4,\na.ts')).toBe('#EXTM3U\n#EXTINF:4,\na.ts');
    expect(plain.unplayableAudio).toBe(null);
  });

  it('says so from the first TS segment\'s program map, once', () => {
    const player = hlsPlayer();
    const bytes = segment(pat(), pmt([H264, {type: 0x81}]));
    player.checkSegmentAudio({type: 'main', sn: 'initSegment'}, new ArrayBuffer(8));
    player.checkSegmentAudio(MAIN, bytes.buffer);
    player.checkSegmentAudio({type: 'main', sn: 1}, bytes.buffer);
    expect(emitted(player, DefaultPlayerEvents.AUDIO_UNPLAYABLE)).toEqual([['ac-3']]);
  });

  it('fails a TS stream of such sound alone, which hls.js leaves out: nothing would play', () => {
    const player = hlsPlayer();
    player.checkSegmentAudio(MAIN, segment(pat(), pmt([{type: 0x81}])).buffer);
    expect(emitted(player, DefaultPlayerEvents.AUDIO_UNPLAYABLE)).toEqual([]);
    const [failure] = emitted(player, DefaultPlayerEvents.ERROR);
    expect(failure).toBeInstanceOf(UnplayableAudioError);
    expect(failure.codecs).toEqual(['ac-3']);
    expect(player.hls.stopLoad).toHaveBeenCalled();
  });

  it('does not fail on a sound-only version when another version has a picture', () => {
    const player = hlsPlayer({audioTracks: [], levels: [{audioCodec: 'ac-3'}, {videoCodec: 'avc1.64001f', width: 1280}], stopLoad: vi.fn()});
    player.checkSegmentAudio(MAIN, segment(pat(), pmt([{type: 0x81}])).buffer);
    expect(player.emit).not.toHaveBeenCalled();
    expect(player.hls.stopLoad).not.toHaveBeenCalled();
  });

  it('says nothing when the segment has sound it plays, or the sound has its own playlist', () => {
    const withAac = hlsPlayer();
    withAac.checkSegmentAudio(MAIN, segment(pat(), pmt([H264, {type: 0x0f}, {type: 0x81}])).buffer);
    const ownPlaylist = hlsPlayer({audioTracks: [{name: 'English'}], levels: [], stopLoad: vi.fn()});
    ownPlaylist.checkSegmentAudio(MAIN, segment(pat(), pmt([H264, {type: 0x81}])).buffer);
    const preview = hlsPlayer();
    preview.isPreview = true;
    preview.checkSegmentAudio(MAIN, segment(pat(), pmt([H264, {type: 0x81}])).buffer);
    for (const player of [withAac, ownPlaylist, preview]) {
      expect(emitted(player, DefaultPlayerEvents.AUDIO_UNPLAYABLE)).toEqual([]);
    }
  });
});

describe('Firefox\'s own player, which plays a Matroska file without its sound', () => {
  /**
   * A DirectVideoPlayer whose <video> loaded a file's metadata.
   * @param {?boolean} mozHasAudio - What Firefox says of its sound.
   * @param {Uint8Array} bytes - What the server sends.
   * @return {{player: DirectVideoPlayer, fetch: Function}}
   */
  function loaded(mozHasAudio, bytes) {
    const fetch = vi.fn(async () => new Response(bytes, {status: 206}));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('document', {baseURI: 'http://127.0.0.1/player/index.html'});
    const player = Object.create(DirectVideoPlayer.prototype);
    Object.assign(player, {
      video: {mozHasAudio},
      source: {url: 'http://127.0.0.1/film.mkv', headers: {}},
      isPreview: false,
      isAudioOnly: false,
      checkedAudioOf: null,
      emit: vi.fn(),
    });
    return {player, fetch};
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('names the sound its track list has, once', async () => {
    const {player, fetch} = loaded(false, matroska('V_MPEGH/ISO/HEVC', 'A_EAC3'));
    player.checkSilentAudio();
    player.checkSilentAudio();
    await vi.waitFor(() => expect(player.emit).toHaveBeenCalled());
    expect(emitted(player, DefaultPlayerEvents.AUDIO_UNPLAYABLE)).toEqual([['ec-3']]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].headers.Range).toBe('bytes=0-262143');
  });

  it('reads nothing while Firefox plays sound, and names none for sound it plays or a file of another kind', async () => {
    const playing = loaded(true, matroska('V_VP9', 'A_EAC3'));
    playing.player.checkSilentAudio();
    expect(playing.fetch).not.toHaveBeenCalled();
    for (const bytes of [matroska('V_VP9', 'A_EAC3', 'A_OPUS'), new Uint8Array(64)]) {
      const {player, fetch} = loaded(false, bytes);
      player.checkSilentAudio();
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      await settle();
      expect(player.emit).not.toHaveBeenCalled();
    }
  });

  it('sends no request for a silent file of a kind that holds no such sound', () => {
    const {player, fetch} = loaded(false, matroska('V_VP9', 'A_EAC3'));
    player.source = {url: 'http://127.0.0.1/clip.mp4?sig=1', headers: {}};
    player.checkSilentAudio();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('says nothing for a source that changed meanwhile', async () => {
    const {player, fetch} = loaded(false, matroska('V_VP9', 'A_EAC3'));
    player.checkSilentAudio();
    player.source = {url: 'http://127.0.0.1/other.mkv', headers: {}};
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await settle();
    await settle();
    expect(player.emit).not.toHaveBeenCalled();
  });
});

describe('the load error for such sound', () => {
  it('points to mpv as the notice does', () => {
    expect(unplayableAudioMessage({isAndroid: false, isExtension: true, mpvMode: true}, true))
        .toEqual({key: 'player_error_audio_unplayable_mpv', mpv: true});
    expect(unplayableAudioMessage({isAndroid: false, isExtension: true, mpvMode: false}, true))
        .toEqual({key: 'player_error_audio_unplayable_mpv_off', mpv: false});
    expect(unplayableAudioMessage({isAndroid: true, isExtension: true, mpvMode: true}, true))
        .toEqual({key: 'player_error_audio_unplayable', mpv: false});
  });

  it('names the codec, and a click opens the video in mpv', () => {
    vi.spyOn(EnvUtils, 'isExtension').mockReturnValue(true);
    vi.spyOn(EnvUtils, 'isAndroid').mockReturnValue(false);
    const openInMpv = vi.fn(() => Promise.resolve());
    const {message, onClick} = unplayableAudioFailure({
      options: {mpvMode: true},
      interfaceController: {saveManager: {openInMpv}},
    }, ['ec-3']);
    expect(message).toBe('player_error_audio_unplayable_mpv|Dolby Digital Plus (E-AC-3)');
    onClick();
    expect(openInMpv).toHaveBeenCalledOnce();
  });
});
