import {describe, expect, it, vi} from 'vitest';
import {EncodedPacket, EncodedPacketSink, InputAudioTrack} from '../../chrome/player/modules/remux/mediabunny.mjs';
import {packetBudget} from '../../chrome/player/modules/remux/packet-budget.mjs';
import {Remuxer} from '../../chrome/player/modules/remux/remuxer.mjs';

vi.mock('../../chrome/player/network/IndexedDBManager.mjs', () => ({IndexedDBManager: class {}}));

const MB = 1024 * 1024;

describe('packetBudget', () => {
  it('takes a real copy: every byte once, a short prefix on each, hours of tiny packets', () => {
    const take = packetBudget(5000 * MB);
    for (let i = 0; i < 5000; i++) take({data: {byteLength: MB + 4}});
    // Three hours of near-silent Opus.
    const quiet = packetBudget(5 * MB);
    for (let i = 0; i < 540000; i++) quiet({data: {byteLength: 3}});
  });

  it('ends at the packets that read the same bytes over and over, empty ones too', () => {
    const take = packetBudget(100 * MB);
    let taken = 0;
    expect(() => {
      for (; taken < 1000; taken++) take({data: {byteLength: 100 * MB}});
    }).toThrow('far more than the file');
    expect(taken).toBe(4);
    const empty = packetBudget(1000);
    expect(() => {
      for (let i = 0; i < 1e7; i++) empty({data: {byteLength: 0}});
    }).toThrow('far more than the file');
  });

  it('sets no limit without a size', () => {
    const take = packetBudget(null);
    for (let i = 0; i < 1000; i++) take({data: {byteLength: 1e9}});
  });
});

describe('Remuxer: a track far bigger than its file', () => {
  it('ends the copy and closes what it wrote', async () => {
    const remuxer = new Remuxer();
    const data = new Uint8Array(100 * MB);
    let given = 0;
    vi.spyOn(EncodedPacketSink.prototype, 'packets').mockImplementation(async function* () {
      for (; given < 100; given++) yield new EncodedPacket(data, 'key', given, 1);
    });
    vi.spyOn(remuxer, 'makeInput').mockReturnValue({getAudioTracks: async () => [Object.create(InputAudioTrack.prototype)], dispose() {}});
    vi.spyOn(remuxer, 'describe').mockResolvedValue({codec: 'aac', decoderConfig: {}});
    const destroy = vi.spyOn(remuxer, 'destroy');
    const writer = await import('../../chrome/player/modules/remux/mp4-writer.mjs');
    vi.spyOn(writer.MP4Writer.prototype, 'start').mockResolvedValue(undefined);
    const add = vi.spyOn(writer.MP4Writer.prototype, 'add').mockResolvedValue(undefined);
    await expect(remuxer.copyAudio({getSizeOrNull: async () => MB}, async (tracks) => tracks[0], 0))
        .rejects.toThrow('far more than the file');
    expect(add).toHaveBeenCalledTimes(2);
    expect(destroy).toHaveBeenCalledWith(true);
  });
});
