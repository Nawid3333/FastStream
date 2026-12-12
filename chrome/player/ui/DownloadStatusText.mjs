// @ts-check

import {StringUtils} from '../utils/StringUtils.mjs';

// The download line under the player: "3C ↓9.6 Mbit/s 50% · 1.2 GB". Its own module, so a unit test can
// read it without the player's UI (InterfaceController touches the DOM when it is imported).

/**
 * The download line's text while a video downloads.
 * @param {number} connections - Downloads running at this moment, each on a connection of its
 *   own (DownloadManager.runningCount): what the speed comes from.
 * @param {number} bytesPerSecond - The download speed.
 * @param {number} percentDone - How much of the video is downloaded, in percent.
 * @param {number} downloadedBytes - What this video's downloads brought (DownloadManager.downloaded).
 * @param {boolean} [throughVpn] - They go through Firefox VPN (VpnPrompt.downloadsThroughVpn).
 * @return {string}
 */
export function downloadStatusText(connections, bytesPerSecond, percentDone, downloadedBytes, throughVpn = false) {
  // In Mbit/s, the unit of the speed setting and of speed tests: MB/s here beside a limit in
  // Mbit/s read 8 times too low.
  const mbits = Math.round(bytesPerSecond * 8 / 1000 / 1000 * 10) / 10;
  const text = withDownloaded(`${connections}C ↓${mbits} Mbit/s ${percentDone}%`, downloadedBytes);
  return throughVpn ? `${text} · Firefox VPN` : text;
}

/**
 * A download line with the amount the video's downloads brought, from 1 MB on.
 * @param {string} text
 * @param {number} downloadedBytes
 * @return {string}
 */
export function withDownloaded(text, downloadedBytes) {
  return downloadedBytes >= 1e6 ? `${text} · ${StringUtils.formatSize(downloadedBytes)}` : text;
}
