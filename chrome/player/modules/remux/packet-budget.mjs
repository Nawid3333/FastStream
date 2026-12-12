// @ts-check

// Far above what a real copy adds: a few bytes a packet (Matroska's header stripping), and the muxer's entry for each.
const MAX_EXPANSION = 2;
const SPARE_BYTES = 256 * 1024 * 1024;
const PACKET_OVERHEAD = 64;

/**
 * Ends a copy whose packets add up to far more than the file they come from: a crafted file has them all read the
 * same bytes, or a long prefix added to each.
 * @param {number|null} sourceSize - Null when not known: no limit then.
 * @return {(packet: {data: Uint8Array}) => void} Told each packet; throws at the one past the budget.
 */
export function packetBudget(sourceSize) {
  let left = sourceSize === null ? Infinity : sourceSize * MAX_EXPANSION + SPARE_BYTES;
  return (packet) => {
    left -= packet.data.byteLength + PACKET_OVERHEAD;
    if (left < 0) throw new Error('The file\'s packets add up to far more than the file');
  };
}
