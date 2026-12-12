// @ts-check
// A page loaded again for a new link (LinkRecovery.mjs): which of its streams is the video that played.

/** A video's length may be told a little differently by its playlist and its player, not by this much. */
const OtherVideoSeconds = 30;

/**
 * The same file, or one as long: a hoster's new link may name another server and path.
 * @param {{url: string, time: number, duration: number}|undefined} resume - The video before the reload.
 * @param {{url: string, duration?: ?number}} source - One of the page's streams.
 * @return {boolean}
 */
export function resumesIn(resume, source) {
  if (!resume) return false;
  // NaN where either is unknown: then only the address tells.
  const apart = Math.abs((source.duration ?? NaN) - resume.duration);
  // One address may serve every video of a site, its query naming which.
  if (apart > OtherVideoSeconds) return false;
  return source.url.split(/[?#]/)[0] === resume.url.split(/[?#]/)[0] || apart < 2;
}
