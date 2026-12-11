import {describe, expect, it} from 'vitest';
import {MATROSKA} from '../../chrome/player/modules/remux/mediabunny.mjs';

// Test the installed bundle's allocation guard directly with small byte arrays.
const track = {
  headerStrippingPrefixBytes: 2,
  decodingInstructions: [
    {data: {settings: Uint8Array.of(1)}},
    {data: {settings: Uint8Array.of(2)}},
  ],
};
const payload = Uint8Array.of(3);
const clusterLimit = 32 * 2 ** 20;
const inputLimit = 64 * 2 ** 20;

describe('Matroska header stripping', () => {
  it('restores the prefixes in order and leaves ordinary packet data untouched', () => {
    const demuxer = MATROSKA._createDemuxer({});
    const cluster = {headerStrippingClusterBytes: clusterLimit - 3};
    expect(demuxer.decodeBlockData(track, payload, cluster)).toEqual(Uint8Array.of(2, 1, 3));
    expect(cluster.headerStrippingClusterBytes).toBe(clusterLimit);
    expect(demuxer.headerStrippingInputBytes).toBe(2);
    expect(demuxer.decodeBlockData({headerStrippingPrefixBytes: 0}, payload, cluster)).toBe(payload);
  });

  it('checks the full block allocation against the shared cluster budget', () => {
    const demuxer = MATROSKA._createDemuxer({});
    const cluster = {headerStrippingClusterBytes: clusterLimit - 2};
    expect(() => demuxer.decodeBlockData(track, payload, cluster)).toThrow('cluster expansion limit');
    expect(cluster.headerStrippingClusterBytes).toBe(clusterLimit - 2);
    expect(demuxer.headerStrippingInputBytes).toBe(0);
  });

  it('keeps charging added bytes after moving to a new cluster', () => {
    const demuxer = MATROSKA._createDemuxer({});
    demuxer.headerStrippingInputBytes = inputLimit - 2;
    demuxer.decodeBlockData(track, payload, {headerStrippingClusterBytes: 0});
    const nextCluster = {headerStrippingClusterBytes: 0};
    expect(() => demuxer.decodeBlockData(track, payload, nextCluster)).toThrow('input expansion limit');
    expect(nextCluster.headerStrippingClusterBytes).toBe(0);
  });
});
