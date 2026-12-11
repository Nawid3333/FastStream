// @ts-check
import {MultiRegexMatcher} from './MultiRegexMatcher.mjs';
import {detect} from './SourcePatternRunner.mjs';

/** @type {DedicatedWorkerGlobalScope} */
const worker = /** @type {*} */ (self);
const matcher = new MultiRegexMatcher();

/** @param {MessageEvent<import('./SourcePatternRunner.mjs').Work>} event */
worker.onmessage = ({data}) => {
  if ('patterns' in data) {
    for (const {ext, regex, flags} of data.patterns) matcher.addRegex(regex, flags, ext);
    matcher.compile();
    return;
  }
  worker.postMessage({id: data.id, result: detect(data.detection, matcher)});
};
