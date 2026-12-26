// @ts-check
// The "Report" button beside a red message: a GitHub issue filled in with what the player knows, for the user to read, change
// and submit there. What it holds is kept in memory, of the video that plays, and goes nowhere without that click.
import {DefaultOptions} from '../options/defaults/DefaultOptions.mjs';
import {describeLoadError} from './PlayerErrorUtils.mjs';
import {StringUtils} from './StringUtils.mjs';

const MaxEvents = 80;
const MaxLine = 200;
// GitHub refuses an address past about 8 kB: the oldest lines go first.
const MaxAddress = 7500;
const MaxPlace = 300;
const NewIssue = 'https://github.com/Nawid3333/FastStream/issues/new?';

// What decides how a video is loaded and played.
const Settings = /** @type {const} */ ([
  'downloadAll',
  'bufferAhead',
  'bufferBehind',
  'maxSpeed',
  'maxVideoSize',
  'ramBudget',
  'bufferToDisk',
  'defaultQuality',
]);

/**
 * @param {string|undefined|null} url
 * @return {string} The host: the rest of a video's address can hold a login or a key.
 */
export function hostOnly(url) {
  try {
    const {protocol, host} = new URL(String(url));
    return /^https?:$/.test(protocol) ? host : protocol.slice(0, -1);
  } catch (e) {
    return 'unknown';
  }
}

/**
 * @param {string|undefined|null} url
 * @return {string} A page's host and path, without its query and #; '' for none.
 */
function pagePlace(url) {
  try {
    const {protocol, host, pathname} = new URL(String(url));
    return /^https?:$/.test(protocol) ? (host + pathname).slice(0, MaxPlace) : '';
  } catch (e) {
    return '';
  }
}

/**
 * @param {string} text
 * @return {string} In one line, every address cut to its host, nothing that ends the log's code block. An address goes to the
 *   next space: brackets and quotes can be part of it.
 */
function clean(text) {
  return text.replace(/[a-z][a-z+.-]*:\/\/\S+/gi, (url) => hostOnly(url)).replace(/\s+/g, ' ').replaceAll('`', '\'')
      .trim().slice(0, MaxLine).toWellFormed();
}

/** What happened to the video, newest last. */
export class ProblemLog {
  constructor() {
    this.since = performance.now();
    /** @type {Array<{at: number, text: string, times: number}>} */
    this.events = [];
  }

  /** Another video: nothing of the last one. */
  start() {
    this.since = performance.now();
    this.events = [];
  }

  /** @param {string} text */
  note(text) {
    text = clean(text);
    const last = this.events.at(-1);
    if (last?.text === text) {
      last.times++;
      return;
    }
    this.events.push({at: performance.now(), text, times: 1});
    if (this.events.length > MaxEvents) this.events.shift();
  }

  /**
   * @param {{url: string, rangeStart?: number, rangeEnd?: number}} entry
   * @param {Parameters<typeof describeLoadError>[0]} error - FetchLoader's stats.error.
   */
  failed(entry, error) {
    const range = entry.rangeEnd ? ` bytes ${entry.rangeStart || 0}-${entry.rangeEnd - 1}` : '';
    this.note(`failed: ${hostOnly(entry.url)}${range}: ${describeLoadError(error) || 'no reason given'}`);
  }

  /** @return {string[]} */
  lines() {
    return this.events.map(({at, text, times}) =>
      `${StringUtils.formatTime(Math.max(0, at - this.since) / 1000)} ${text}${times > 1 ? ` (${times} times)` : ''}`);
  }
}

/**
 * What is known at the click; the page's address is the background's to tell, and another video may play by then.
 * @param {import('../FastStreamClient.mjs').FastStreamClient} client
 * @param {string} message - The red text.
 * @return {(pageUrl: string|undefined|null) => string} Gives the address of GitHub's form, filled in.
 */
export function problemReport(client, message) {
  const {source} = client;
  const time = StringUtils.formatTime;
  const video = client.currentVideo;
  const buffered = video ? Array.from({length: video.buffered.length}, (_, i) =>
    `${time(video.buffered.start(i))}-${time(video.buffered.end(i))}`).join(', ') : '';
  const downloads = client.downloadManager;
  const settings = Settings.filter((key) => client.options[key] !== DefaultOptions[key]).map((key) => `${key} ${client.options[key]}`);
  message = clean(message);
  const facts = [
    `**Message:** ${message}`,
    source && `**Video:** ${source.mode} from ${hostOnly(source.url)}, at ${time(client.currentTime || 0)} of ${time(client.duration || 0)}`,
    `**Version:** FastStream ${client.version}`,
  ].filter(Boolean).join('\n');
  const about = [
    navigator.userAgent,
    // An imported setting can hold any text.
    `changed settings: ${clean(settings.join(', ')) || 'none'}`,
    `buffered: ${buffered.slice(0, MaxLine) || 'nothing'}`,
    `connections: ${downloads.downloaders?.length || 0} (${(downloads.getSpeed() * 8 / 1e6).toFixed(1)} Mbit/s)`,
  ];
  const lines = client.problemLog.lines();
  /**
   * @param {string} page
   * @param {number} skip
   */
  const address = (page, skip) => {
    const log = [...about, ...(skip ? ['...'] : []), ...lines.slice(skip)].join('\n');
    const body = '<!-- This issue will be public: take out what you do not want to share. -->\n' +
      `**What happened?**\n\n\n${page && `**Page:** ${page}\n`}${facts}\n\n<details><summary>Log</summary>\n\n\`\`\`\n${log}\n\`\`\`\n</details>\n`;
    return `${NewIssue}title=${encodeURIComponent(`Problem${page ? ` on ${page.split('/')[0]}` : ''}: ${message.slice(0, 80)}`.toWellFormed())}` +
      `&body=${encodeURIComponent(body)}`;
  };
  return (pageUrl) => {
    const page = pagePlace(pageUrl);
    let skip = 0;
    while (skip < lines.length && address(page, skip).length > MaxAddress) skip++;
    return address(page, skip);
  };
}
