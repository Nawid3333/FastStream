import {deflateSync, gzipSync} from 'node:zlib';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {segmentProcessor} from '../../chrome/player/players/hls/HLSFragmentRequester.mjs';
import {HLSFragmentRequester} from '../../chrome/player/players/hls/HLSFragmentRequester.mjs';
import {HLSLoaderFactory as hlsLoaderFactory} from '../../chrome/player/players/hls/HLSLoader.mjs';
import {DownloadStatus} from '../../chrome/player/enums/DownloadStatus.mjs';
import {mediaRun, startsLikeSegment} from '../../chrome/player/utils/ContainerSniff.mjs';
import {unwrapSegment} from '../../chrome/player/utils/SegmentUnwrap.mjs';
import {fragment, initSegment, videoTrack} from './helpers/fmp4.mjs';
import {StreamTypes, TS_CLOCK, adtsFrame, h264AccessUnit, muxSegment, videoUnits} from './helpers/mpegts.mjs';

// A streaming hoster served every HLS segment as a JPEG: a whole picture (139 KB, FFD8 to FFD9), then the transport
// stream to the file's end, named .jpg and sent as image/jpeg. The site's player cut the picture off; hls.js looks for
// the stream's first packet in the first 940 bytes only, and FastStream's player failed with "fragParsingError".

/** Bytes that look like nothing: a picture's compressed data. */
function noise(length, seed = 7) {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const ascii = (text) => Uint8Array.from([...text].map((c) => c.charCodeAt(0)));
const u32 = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

/** A JPEG as the hoster's: SOI, Exif segments of up to 64 KB, the image data, EOI. */
function jpeg(length = 139162) {
  const parts = [Uint8Array.of(0xFF, 0xD8)];
  let left = length - 4;
  while (left > 0) {
    const size = Math.min(left - 4, 65533);
    if (size <= 0) {
      parts.push(new Uint8Array(left));
      break;
    }
    parts.push(Uint8Array.of(0xFF, 0xE1, (size + 2) >> 8, (size + 2) & 255), noise(size, left));
    left -= size + 4;
  }
  parts.push(Uint8Array.of(0xFF, 0xD9));
  return join(...parts);
}

const png = () => join(Uint8Array.of(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A),
    Uint8Array.of(...u32(13)), ascii('IHDR'), noise(17), Uint8Array.of(...u32(40000)), ascii('IDAT'), noise(40004),
    Uint8Array.of(...u32(0)), ascii('IEND'), Uint8Array.of(0xAE, 0x42, 0x60, 0x82));
const gif = () => join(ascii('GIF89a'), noise(30000), Uint8Array.of(0x3B));

/** A transport stream segment: 2 s of H.264. */
const ts = () => muxSegment({video: {
  type: StreamTypes.H264,
  units: videoUnits({start: TS_CLOCK, count: 50, frame: TS_CLOCK / 25, picture: h264AccessUnit}),
}});

const track = videoTrack({timescale: 90000});
const fmp4Init = () => new Uint8Array(initSegment(track));
const fmp4Media = async () => new Uint8Array(await fragment(track, 1, 0,
    Array.from({length: 25}, (_, i) => ({duration: 3600, cts: 0, key: i === 0}))).arrayBuffer());

/** Where media after something else starts, 0 when the bytes start as a segment or hold none. */
const wrappedMediaStart = (bytes) => startsLikeSegment(bytes) ? 0 : mediaRun(bytes, 1)?.start ?? 0;

describe('mediaRun', () => {
  it.each([
    ['a JPEG', jpeg],
    ['a small JPEG', () => jpeg(2000)],
    ['a PNG', png],
    ['a GIF', gif],
    ['text', () => ascii('<html><body>not an image either</body></html>\n'.repeat(40))],
  ])('finds a transport stream after %s', (name, picture) => {
    const head = picture();
    const media = ts();
    const segment = join(head, media);
    const start = wrappedMediaStart(segment);
    expect(start).toBe(head.length);
    expect(segment.subarray(start)).toEqual(media);
  });

  it('finds a fragmented MP4 init segment and a media segment after a picture', async () => {
    for (const media of [fmp4Init(), await fmp4Media()]) {
      const head = jpeg(20000);
      expect(wrappedMediaStart(join(head, media))).toBe(head.length);
    }
  });

  it('finds the stream whose last packet is cut short', () => {
    const media = ts();
    const head = jpeg(5000);
    expect(wrappedMediaStart(join(head, media.subarray(0, media.length - 100)))).toBe(head.length);
  });

  it('passes over sync bytes in the picture that do not run to the end', () => {
    // Three packets' sync bytes 188 apart inside the picture, then other bytes.
    const head = jpeg(10000);
    for (const at of [3000, 3188, 3376]) head[at] = 0x47;
    head[3564] = 0x00;
    const media = ts();
    expect(wrappedMediaStart(join(head, media))).toBe(head.length);
  });

  it('starts at the stream\'s PAT when the picture ends with a sync byte one packet before it', () => {
    // 1 picture in 256 has 0x47 there by chance: the run of sync bytes then starts 188 bytes early.
    const head = jpeg(10000);
    head[head.length - 188] = 0x47;
    const media = ts();
    expect(wrappedMediaStart(join(head, media))).toBe(head.length);
  });

  it('finds a stream followed by fewer than 188 other bytes', () => {
    const head = jpeg(5000);
    expect(wrappedMediaStart(join(head, ts(), noise(100)))).toBe(head.length);
  });

  it('reads a segment made to be slow once: long runs of sync bytes, a chain of tiny boxes', () => {
    // Every sync byte walked its run to where it broke, every box head its chain: hours for a few MB.
    const syncs = join(new Uint8Array(1000), new Uint8Array(2500000).fill(0x47), new Uint8Array(188),
        new Uint8Array(500000).fill(0x47));
    const tiny = new Uint8Array(8 * 60000);
    for (let at = 0; at < tiny.length; at += 8) tiny.set([0, 0, 0, 8, 0x6D, 0x6F, 0x6F, 0x66], at);
    const boxes = join(jpeg(2000), tiny, Uint8Array.of(0, 0, 0, 3));
    const started = performance.now();
    wrappedMediaStart(syncs);
    expect(wrappedMediaStart(boxes)).toBe(0);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('reads a view of a larger buffer from where the view starts', () => {
    const head = jpeg(3000);
    const segment = join(Uint8Array.of(0x47, 0x47, 0x47), head, ts());
    expect(wrappedMediaStart(segment.subarray(3))).toBe(head.length);
  });

  it.each([
    ['a transport stream', () => ts()],
    ['a transport stream with a few bytes before its first packet, which hls.js finds', () => join(noise(500), ts())],
    ['a fragmented MP4 init segment', fmp4Init],
    ['a fragmented MP4 media segment', fmp4Media],
    ['ADTS audio with an ID3 tag', () => join(ascii('ID3'), Uint8Array.of(4, 0, 0, 0, 0, 0, 10), noise(10),
        ...Array.from({length: 40}, () => adtsFrame(48000)))],
    ['ADTS audio', () => join(...Array.from({length: 40}, () => adtsFrame(48000)))],
    ['WebVTT with a byte order mark', () => join(Uint8Array.of(0xEF, 0xBB, 0xBF), ascii('WEBVTT\n\n00:00.000 --> 00:01.000\nHi\n'))],
  ])('leaves %s as it is', async (name, make) => {
    expect(wrappedMediaStart(await make())).toBe(0);
  });

  it('leaves a transport stream broken in its middle whole, rather than cutting off its start', () => {
    const media = ts();
    const broken = join(media.subarray(0, 188 * 20), noise(50), media.subarray(188 * 20));
    expect(wrappedMediaStart(broken)).toBe(0);
  });

  it('finds nothing in a picture alone, or in nothing', () => {
    expect(wrappedMediaStart(jpeg())).toBe(0);
    expect(wrappedMediaStart(new Uint8Array(0))).toBe(0);
    expect(wrappedMediaStart(Uint8Array.of(0xFF, 0xD8))).toBe(0);
  });
});

/** A PNG chunk: length, type, data, and a CRC nothing here checks. */
const chunk = (type, data) => join(Uint8Array.of(...u32(data.length)), ascii(type), data, new Uint8Array(4));

/**
 * A PNG whose pixels' bytes are `payload`, then zeros to fill the picture; each row filtered with the next of the five
 * filters, as an encoder picks them.
 */
function pixelPng(payload, {channels = 3, width = 256, before = []} = {}) {
  const stride = width * channels;
  const height = Math.ceil(payload.length / stride) + 1;
  const pixels = new Uint8Array(stride * height);
  pixels.set(payload);
  const rows = new Uint8Array((stride + 1) * height);
  for (let row = 0; row < height; row++) {
    const filter = row % 5;
    rows[row * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const at = row * stride + x;
      const left = x >= channels ? pixels[at - channels] : 0;
      const up = row ? pixels[at - stride] : 0;
      const upLeft = row && x >= channels ? pixels[at - stride - channels] : 0;
      const p = left + up - upLeft;
      const paeth = Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft) ? left :
        Math.abs(p - up) <= Math.abs(p - upLeft) ? up : upLeft;
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter];
      rows[row * (stride + 1) + 1 + x] = (pixels[at] - predicted) & 255;
    }
  }
  const header = Uint8Array.of(...u32(width), ...u32(height), 8, {1: 0, 2: 4, 3: 2, 4: 6}[channels], 0, 0, 0);
  return join(Uint8Array.of(0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A), chunk('IHDR', header), ...before,
      chunk('IDAT', deflateSync(rows)), chunk('IEND', new Uint8Array(0)));
}

/** A WebP: a picture chunk, the given chunks, a last one. */
const webp = (...chunks) => {
  const body = join(ascii('WEBP'), riffChunk('VP8 ', noise(3001)), ...chunks, riffChunk('XMP ', noise(200)));
  return join(ascii('RIFF'), Uint8Array.of(...u32(body.length).reverse()), body);
};
const riffChunk = (type, data) => join(ascii(type), Uint8Array.of(...u32(data.length).reverse()), data,
    new Uint8Array(data.length & 1));

describe('unwrapSegment', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['RGB', 3],
    ['RGBA', 4],
    ['grey', 1],
  ])('takes a gzipped stream, its length before it, out of a PNG\'s %s pixels', async (name, channels) => {
    const media = ts();
    const gz = gzipSync(media);
    const segment = pixelPng(join(ascii('MADEUPPX'), Uint8Array.of(...u32(gz.length)), gz), {channels});
    expect(await unwrapSegment(segment)).toEqual(media);
  });

  it('takes a gzipped stream with no length out of pixels, whatever it ends in', async () => {
    const media = ts();
    // A gzip ends with the stream's length: zeros there run into the picture's zeros after it.
    for (const tail of [Uint8Array.of(0), Uint8Array.of(0, 0, 0), noise(1)]) {
      const segment = pixelPng(join(ascii('OTHER'), gzipSync(join(media, tail))));
      expect(await unwrapSegment(segment)).toEqual(join(media, tail).subarray(0, media.length));
    }
  });

  it('takes a stream packed into pixels as it is, after a marker, out of the zeros after it', async () => {
    const media = ts();
    expect(await unwrapSegment(pixelPng(join(ascii('RAWMARK'), media)))).toEqual(media);
  });

  it('takes a stream with its length before it out of pixels followed by other bytes', async () => {
    const media = ts();
    expect(await unwrapSegment(pixelPng(join(Uint8Array.of(...u32(media.length)), media, noise(5000)))))
        .toEqual(media);
  });

  it('takes a stream with its length before it that starts with another table than the PAT, as ffmpeg\'s', async () => {
    const media = ts();
    const sdt = new Uint8Array(188).fill(0xFF);
    sdt.set([0x47, 0x40, 0x11, 0x10, 0x00, 0x42]);
    const framed = join(sdt, media);
    expect(await unwrapSegment(pixelPng(join(Uint8Array.of(...u32(framed.length)), framed, noise(900)))))
        .toEqual(media);
  });

  it('spends a bounded amount on a segment full of gzip streams that unpack to much', async () => {
    // Each part holds gzip streams of 60 MB of zeros, each followed by filler: every one was tried at 11 lengths,
    // in every part.
    const bomb = gzipSync(new Uint8Array(60 * 1024 * 1024));
    const part = join(...Array.from({length: 8}, () => join(bomb, new Uint8Array(40).fill(7))));
    const segment = pixelPng(noise(3000), {before: Array.from({length: 10}, () => chunk('abCd', part))});
    const started = performance.now();
    expect(await unwrapSegment(segment)).toBeNull();
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('takes a fragmented MP4 with its length before it out of pixels', async () => {
    const media = await fmp4Media();
    expect(await unwrapSegment(pixelPng(join(Uint8Array.of(...u32(media.length)), media, noise(700)))))
        .toEqual(media);
  });

  it('takes a stream out of a PNG chunk of its own, before the picture', async () => {
    const media = ts();
    const segment = pixelPng(noise(20000),
        {before: [chunk('tEXt', join(ascii('Comment\0'), noise(3000))), chunk('tsDa', media), chunk('tIME', noise(7))]});
    expect(await unwrapSegment(segment)).toEqual(media);
  });

  it('takes a stream out of a PNG\'s compressed text', async () => {
    const media = ts();
    const segment = pixelPng(noise(20000),
        {before: [chunk('zTXt', join(ascii('Comment\0\0'), deflateSync(media)))]});
    expect(await unwrapSegment(segment)).toEqual(media);
  });

  it('does not start another decompressor after using the entire byte budget', async () => {
    const opened = vi.fn();
    const output = new Uint8Array(32 * 1024 * 1024);
    vi.stubGlobal('DecompressionStream', class extends TransformStream {
      constructor(format) {
        super({flush: (controller) => controller.enqueue(output)});
        opened(format);
      }
    });
    const text = chunk('zTXt', ascii('Comment\0\0x'));
    expect(await unwrapSegment(pixelPng(noise(3000), {before: [text, text, text]}))).toBeNull();
    expect(opened.mock.calls).toEqual([['deflate'], ['deflate']]);
  });

  it('counts empty gzip and failed deflate streams against one limit and still reads raw chunks', async () => {
    const opened = vi.fn();
    vi.stubGlobal('DecompressionStream', class extends TransformStream {
      constructor(format) {
        super({flush: (controller) => {
          if (format === 'deflate') controller.error(new Error('invalid compressed text'));
        }});
        opened(format);
      }
    });
    const media = ts();
    const paddedMedia = join(media, new Uint8Array(188).fill(7));
    const segment = pixelPng(noise(3000), {before: [
      chunk('tEXt', join(ascii('Comment\0'), gzipSync(''))),
      ...Array(24).fill(chunk('iTXt', ascii('Comment\0\x01\0\0\0x'))),
      chunk('tsDa', paddedMedia),
    ]});
    expect(await unwrapSegment(segment)).toEqual(media);
    expect(opened).toHaveBeenCalledTimes(24);
    expect(opened).toHaveBeenCalledWith('gzip');
    expect(opened).toHaveBeenCalledWith('deflate');
  });

  it('takes a stream out of a WebP\'s Exif chunk that other chunks follow', async () => {
    const media = ts();
    expect(await unwrapSegment(webp(riffChunk('EXIF', join(ascii('Exif\0\0'), media))))).toEqual(media);
    const odd = media.subarray(0, media.length - 1);
    expect(await unwrapSegment(webp(riffChunk('EXIF', odd)))).toEqual(odd.subarray(0, media.length - 188));
  });

  it('takes a gzipped stream, its length before it, out of other bytes', async () => {
    const media = ts();
    const gz = gzipSync(media);
    const segment = join(ascii('MARKER'), Uint8Array.of(...u32(gz.length)), gz, noise(3000));
    expect(await unwrapSegment(segment)).toEqual(media);
  });

  it('takes a stream after a picture, cut where filler after it starts', async () => {
    const media = ts();
    expect(await unwrapSegment(join(jpeg(3000), media, new Uint8Array(1000)))).toEqual(media);
  });

  it.each([
    ['a JPEG', () => jpeg()],
    ['a PNG with a picture only', () => pixelPng(noise(100000))],
    ['a WebP with a picture only', () => webp()],
    ['a gzip of something else', () => join(ascii('MARKER'), gzipSync(noise(30000)))],
    ['nothing', () => new Uint8Array(0)],
  ])('finds nothing in %s', async (name, make) => {
    expect(await unwrapSegment(make())).toBeNull();
  });

  it('leaves a segment that starts as one alone', async () => {
    expect(await unwrapSegment(ts())).toBeNull();
    expect(await unwrapSegment(await fmp4Media())).toBeNull();
  });

  it('reads 8 MB that hold no media in well under a second', async () => {
    const bytes = noise(8 * 1024 * 1024);
    for (let at = 1000; at < bytes.length; at += 100000) bytes.set([0x1F, 0x8B, 0x08], at);
    const started = performance.now();
    expect(await unwrapSegment(bytes)).toBeNull();
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('a segment\'s postProcessor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('gives the stream without the picture', async () => {
    const media = ts();
    const response = await segmentProcessor(null)({}, {data: join(jpeg(), media).buffer});
    expect(new Uint8Array(response.data)).toEqual(media);
  });

  it('cuts after decrypting: the picture was encrypted with the stream', async () => {
    const media = ts();
    const flip = (bytes) => bytes.map((b) => b ^ 0x5A);
    const encrypted = flip(join(jpeg(), media));
    const decrypt = vi.fn(async (entry, response) => ({...response, data: flip(new Uint8Array(response.data)).buffer}));
    const response = await segmentProcessor(decrypt)({}, {data: encrypted.buffer});
    expect(new Uint8Array(response.data)).toEqual(media);
  });

  it('gives the stream gzipped in a picture\'s pixels', async () => {
    const media = ts();
    const gz = gzipSync(media);
    const data = pixelPng(join(ascii('MADEUPPX'), Uint8Array.of(...u32(gz.length)), gz)).buffer;
    expect(new Uint8Array((await segmentProcessor(null)({}, {data})).data)).toEqual(media);
  });

  it('gives a segment that starts as one the same buffer, uncopied', async () => {
    const data = ts().buffer;
    expect((await segmentProcessor(null)({}, {data})).data).toBe(data);
    expect((await segmentProcessor(null)({}, {data: 'WEBVTT'})).data).toBe('WEBVTT');
  });

  it('is what the player\'s segment downloads go through', async () => {
    const getFile = vi.fn(() => ({abort() {}}));
    const requester = new HLSFragmentRequester({
      emit: vi.fn(),
      source: {headers: {}},
      getClient: () => ({downloadManager: {getFile}}),
    });
    requester.requestFragment({
      status: DownloadStatus.WAITING,
      getFrag: () => ({}),
      getContext: () => ({url: 'http://127.0.0.1/a.jpg', responseType: 'arraybuffer'}),
    }, {onSuccess: vi.fn(), onFail: vi.fn(), onAbort: vi.fn()}, null, 1);
    const media = ts();
    const response = await getFile.mock.calls[0][0].postProcessor({}, {data: join(jpeg(), media).buffer});
    expect(new Uint8Array(response.data)).toEqual(media);
  });

  it('is what a segment HLSLoader downloads itself goes through, and not a playlist', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const getFile = vi.fn(() => ({abort() {}}));
    const player = {
      source: {headers: {}},
      activeRequests: [],
      loadedManifests: new Set(),
      withPlayableAudio: (text) => text,
      checkSegmentAudio: () => {},
      getIdentifier: (trackID, level) => `${trackID}:${level}`,
      client: {getFragment: () => null, getFragments: () => undefined},
      getClient: () => ({downloadManager: {getFile, getIdentifier: (details) => details.url, forgetCompletedFile: vi.fn()}}),
      fragmentRequester: {decryptionFor: () => null},
    };
    const Loader = hlsLoaderFactory(player);
    const callbacks = {onSuccess: vi.fn(), onError: vi.fn(), onTimeout: vi.fn(), onAbort: vi.fn()};
    // Not in the store: HLSLoader downloads it itself.
    new Loader().load({url: 'http://127.0.0.1/a.jpg', frag: {sn: 5, trackID: 0, level: 0}, responseType: 'arraybuffer'}, {}, callbacks);
    const media = ts();
    const response = await getFile.mock.calls[0][0].postProcessor({}, {data: join(png(), media).buffer});
    expect(new Uint8Array(response.data)).toEqual(media);

    new Loader().load({url: 'http://127.0.0.1/a.m3u8', type: 'manifest', responseType: 'text'}, {}, callbacks);
    expect(getFile.mock.calls[1][0].postProcessor).toBeUndefined();
  });
});
