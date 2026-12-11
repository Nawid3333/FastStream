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
        if (box) success({byteLength: box.size, box});
        else error();
      },
    }),
  });
  const loader = require('./src/dash/SegmentBaseLoader.js').default({}).getInstance();
  loader.setConfig({
    baseURLController: {resolve: () => ({url: 'https://media.example/audio.mp4'})},
    boxParser: {parse: ({box}) => ({getBox: () => box})},
    debug: {getLogger: () => ({debug() {}})},
    errors: {SEGMENT_BASE_LOADER_ERROR_CODE: 15},
  });
  loader.initialize();
  return {load: (range) => loader.loadSegments({id: 'audio'}, 'audio', range), requested};
}

describe('dash.js SegmentBase SIDX discovery', () => {
  it('follows a valid hierarchy and returns the media ranges in presentation order', async () => {
    const {load, requested} = discovery(new Map([
      ['100-155', index([ref(CHILD, 44), ref(CHILD, 44)], {firstOffset: 10})],
      ['166-209', index([ref(MEDIA, 100)], {firstOffset: 144, time: 1000})],
      ['210-253', index([ref(MEDIA, 100)])],
    ]));
    const {segments, error} = await load('100-155');
    expect(error).toBeUndefined();
    expect(requested).toEqual(['100-155', '166-209', '210-253']);
    expect(segments.map(({startTime, mediaRange}) => [startTime, mediaRange])).toEqual([
      [0, '254-353'],
      [1000, '354-453'],
    ]);
  });

  it('rejects an empty child range before invoking the range reader for it', async () => {
    const {load, requested} = discovery(new Map([['0-43', index([ref(CHILD, 0)])]]));
    await expect(load('0-43')).resolves.toMatchObject({segments: null, error: {code: 15}});
    expect(requested).toEqual(['0-43']);
  });

  it('stops a chain at the discovery depth limit', async () => {
    const ranges = Array.from({length: 18}, (_, i) => `${44 * i}-${44 * (i + 1) - 1}`);
    const boxes = new Map(ranges.map((range, i) => [
      range,
      index([ref(i === ranges.length - 1 ? MEDIA : CHILD, 44)]),
    ]));
    const {load, requested} = discovery(boxes);
    await expect(load(ranges[0])).resolves.toMatchObject({segments: null, error: {code: 15}});
    expect(requested).toEqual(ranges.slice(0, 17));
  });

  it('refuses an index range above the discovery byte budget without requesting it', async () => {
    const {load, requested} = discovery(new Map());
    await expect(load('0-33554432')).resolves.toMatchObject({segments: null, error: {code: 15}});
    expect(requested).toEqual([]);
  });
});
