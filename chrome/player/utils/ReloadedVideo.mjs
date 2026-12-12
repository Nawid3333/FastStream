// @ts-check
// A page loaded again for a new link (LinkRecovery.mjs): which of its streams is the video that played.

/**
 * The same file, or one as long: a hoster's new link may name another server and path.
 * @param {{url: string, time: number, duration: number}|undefined} resume - The video before the reload.
 * @param {{url: string, duration?: ?number}} source - One of the page's streams.
 * @return {boolean}
 */
export function resumesIn(resume, source) {
  if (!resume) return false;
  return source.url.split(/[?#]/)[0] === resume.url.split(/[?#]/)[0] ||
    (typeof source.duration === 'number' && Math.abs(source.duration - resume.duration) < 2);
}
