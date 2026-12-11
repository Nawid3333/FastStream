// Media files for the audio-save tests, written by the real Mediabunny (packet copies: the payloads are not real
// media, the sample entries are), and read back the same way.

import {ac3Frame, ParameterSets} from './mpegts.mjs';
import {readBoxes} from './mp4boxes.mjs';

const mb = await import('../../../chrome/player/modules/remux/mediabunny.mjs');

const RATE = 48000;
const AAC_FRAME = 1024 / RATE;
const AC3_FRAME = 1536 / RATE;

// avcC with the parameter sets the transport stream tests use.
const {sps, pps} = ParameterSets.H264;
const AVCC = Uint8Array.from([
  1,
  sps[1],
  sps[2],
  sps[3],
  0xff,
  0xe1,
  sps.length >> 8,
  sps.length & 0xff,
  ...sps,
  1,
  pps.length >> 8,
  pps.length & 0xff,
  ...pps,
]);

/**
 * @typedef {{codec: 'aac'|'ac3', language?: string, name?: string, seconds?: number, marker?: number, default?: boolean}} AudioSpec
 *   marker: the first payload byte of each AAC packet, to tell tracks apart after a copy.
 */

/**
 * An MP4 with an H.264 track (pictures large enough that ranges of the file hold only picture) and the audio tracks asked
 * for, interleaved as a muxer writes them.
 * @param {{audio: AudioSpec[], video?: boolean, fastStart?: false|'in-memory'|'fragmented', seconds?: number,
 *   pictureBytes?: number}} spec
 * @return {Promise<Uint8Array>}
 */
export async function makeMp4({audio, video = true, fastStart = 'in-memory', seconds = 2, pictureBytes = 6000}) {
  const target = new mb.BufferTarget();
  const output = new mb.Output({format: new mb.Mp4OutputFormat({fastStart}), target});
  const videoSource = video ? new mb.EncodedVideoPacketSource('avc') : null;
  if (videoSource) output.addVideoTrack(videoSource);
  const audioSources = audio.map((track) => {
    const source = new mb.EncodedAudioPacketSource(track.codec);
    output.addAudioTrack(source, {languageCode: track.language, name: track.name, disposition: {default: track.default ?? true}});
    return source;
  });
  await output.start();

  /** @type {Array<{at: number, add: () => Promise<void>}>} */
  const packets = [];
  if (videoSource) {
    for (let i = 0; i < seconds * 10; i++) {
      const data = new Uint8Array(pictureBytes).fill(0x65);
      packets.push({at: i * 0.1, add: () => videoSource.add(new mb.EncodedPacket(data, i % 10 ? 'delta' : 'key', i * 0.1, 0.1),
          i ? undefined : {decoderConfig: {codec: 'avc1.42c014', codedWidth: 64, codedHeight: 64, description: AVCC}})});
    }
  }
  audio.forEach((track, t) => {
    const source = audioSources[t];
    const frame = track.codec === 'aac' ? AAC_FRAME : AC3_FRAME;
    const count = Math.round((track.seconds ?? seconds) / frame);
    for (let i = 0; i < count; i++) {
      const data = track.codec === 'aac' ? Uint8Array.from([track.marker ?? 0x21, 0x10, i & 0xff]) :
        ac3Frame({fscod: 0, frmsizecod: 20, bsid: 8, bsmod: 0, acmod: 7, lfeon: 1});
      const config = track.codec === 'aac' ?
        {codec: 'mp4a.40.2', sampleRate: RATE, numberOfChannels: 2, description: Uint8Array.from([0x11, 0x90])} :
        {codec: 'ac-3', sampleRate: RATE, numberOfChannels: 6};
      packets.push({at: i * frame, add: () => source.add(new mb.EncodedPacket(data, 'key', i * frame, frame),
          i ? undefined : {decoderConfig: config})});
    }
  });
  // In time order, as a muxer is fed.
  packets.sort((a, b) => a.at - b.at);
  for (const packet of packets) await packet.add();
  await output.finalize();
  return new Uint8Array(/** @type {ArrayBuffer} */ (target.buffer));
}

/**
 * A fragmented MP4 cut as a DASH or HLS stream serves it: its init segment, then each moof with its mdat.
 * @param {Uint8Array} file - From makeMp4 with fastStart 'fragmented'.
 * @return {{init: Uint8Array, fragments: Uint8Array[]}}
 */
export function cutFragments(file) {
  const boxes = readBoxes(file);
  const moofs = boxes.filter((box) => box.type === 'moof');
  return {
    init: file.slice(0, moofs[0].start),
    fragments: moofs.map((moof) => {
      const mdat = boxes.find((box) => box.type === 'mdat' && box.start === moof.start + moof.size);
      return file.slice(moof.start, mdat ? mdat.start + mdat.size : moof.start + moof.size);
    }),
  };
}

/**
 * Each track of a file: its kind, codec, language, name and packets.
 * @param {Blob|Uint8Array} file
 * @return {Promise<Array<{type: string, codec: ?string, language: string, name: ?string, packets: Uint8Array[], times: number[]}>>}
 */
export async function tracksOf(file) {
  const blob = file instanceof Blob ? file : new Blob([file]);
  const input = new mb.Input({source: new mb.BlobSource(blob), formats: mb.ALL_FORMATS});
  try {
    const out = [];
    for (const track of await input.getTracks()) {
      const packets = [];
      const times = [];
      for await (const packet of new mb.EncodedPacketSink(track).packets()) {
        packets.push(packet.data);
        times.push(packet.timestamp);
      }
      out.push({
        type: track.type,
        codec: await track.getCodec(),
        language: await track.getLanguageCode(),
        name: await track.getName(),
        packets,
        times,
      });
    }
    return out;
  } finally {
    input.dispose();
  }
}
