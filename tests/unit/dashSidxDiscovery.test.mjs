import {describe, expect, it} from 'vitest';
import DASH_SOURCE from '../../node_modules/dashjs/dist/modern/esm/dash.all.debug.js?raw';

const CHILD = 1;
const MEDIA = 0;

function index(references, {firstOffset = 0, time = 0} = {}) {
  return {
    isComplete: true,
    offset: 0,
    size: 32 + 12 * references.length,
    first_offset: firstOffset,
    timescale: 1000,
    earliest_presentation_time: time,
    references,
  };
}

function ref(reference_type, referenced_size) {
  return {reference_type, referenced_size, subsegment_duration: 1000};
}

// Exercise the installed loader with parsed boxes and a range reader that serves only the listed fixtures.
function discovery(boxes) {
  const end = DASH_SOURCE.indexOf('var __webpack_exports__ = {};');
  expect(end).toBeGreaterThan(-1);
  const require = new Function('window', DASH_SOURCE.slice(0, end) + '\nreturn __webpack_require__;')({performance});
  const requested = [];
  require('./src/streaming/net/URLLoader.js').default = () => ({
    create: () => ({
      load({request, success, error}) {
        requested.push(request.range);
        const box = boxes.get(request.range);
        // As a network: later, not within the call.
        Promise.resolve().then(() => box ? success({byteLength: box.size, box}) : error());
      },
    }),
  });
  const loader = require('./src/dash/SegmentBaseLoader.js').default({}).getInstance();
  loader.setConfig({
    baseURLController: {resolve: () => ({url: 'https://media.example/audio.mp4'})},
    boxParser: {parse: ({box}) => ({getBox: () => box, getLastBox: () => null}), findInitRange: () => null},
    debug: {getLogger: () => ({debug() {}})},
    errors: {SEGMENT_BASE_LOADER_ERROR_CODE: 15},
  });
  loader.initialize();
  return {
    load: (range) => loader.loadSegments({id: 'audio'}, 'audio', range),
    init: (representation) => loader.loadInitialization(representation, 'audio'),
    requested,
  };
}

describe('dash.js SegmentBase SIDX discovery', () => {
  it('follows a valid hierarchy and returns the media ranges in presentation order', async () => {
    const {load, requested} = discovery(new Map([
      ['100-155', index([ref(CHILD, 44), ref(CHILD, 44)])],
      ['156-199', index([ref(MEDIA, 100)], {firstOffset: 44, time: 1000})],
      ['200-243', index([ref(MEDIA, 100)], {firstOffset: 100})],
    ]));
    const {segments, error} = await load('100-155');
    expect(error).toBeUndefined();
    expect(requested).toEqual(['100-155', '156-199', '200-243']);
    expect(segments.map(({startTime, mediaRange}) => [startTime, mediaRange])).toEqual([
      [0, '344-443'],
      [1000, '244-343'],
    ]);
  });

  it('rejects an empty child range before invoking the range reader for it', async () => {
    const {load, requested} = discovery(new Map([['0-43', index([ref(CHILD, 0)])]]));
    await expect(load('0-43')).resolves.toMatchObject({segments: null, error: {code: 15}});
    expect(requested).toEqual(['0-43']);
  });

  it('ends on an index whose references add up without end', async () => {
    // Every child range answers with the index itself: each read asks for 2000 more.
    const refs = Array.from({length: 2000}, () => ref(CHILD, 44));
    const {load, requested} = discovery({get: () => index(refs)});
    await expect(load('0-43')).resolves.toMatchObject({segments: null, error: {code: 15}});
    expect(requested.length).toBeLessThanOrEqual(5000);
  });

  it('ends a search through a file that never names an index', async () => {
    const {load, requested} = discovery({get: () => ({size: 1501, isComplete: false})});
    await expect(load()).resolves.toMatchObject({segments: null, error: {code: 15}});
    expect(requested).toHaveLength(5000);
  });
});

describe('dash.js: the search for an init segment', () => {
  /**
   * The ranges asked for, when each answer holds `lengthOf(range end)` bytes and no moov.
   * @param {(end: number) => number} lengthOf
   */
  const searched = async (lengthOf) => {
    const {init, requested} = discovery({get: (range) => ({size: lengthOf(Number(range.split('-')[1]))})});
    const representation = {id: 'audio'};
    expect(await init(representation)).toBe(representation);
    expect(representation.range).toBeUndefined();
    return requested;
  };

  it('ends with the file', async () => {
    expect(await searched((end) => Math.min(end + 1, 2000))).toEqual(['0-1500', '0-3000']);
  });

  it('ends after half a megabyte of a file that goes on', async () => {
    const ranges = await searched((end) => end + 1);
    expect(ranges.at(-1)).toBe('0-501000');
  });
});
