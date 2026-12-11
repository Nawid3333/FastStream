// @ts-check
import {PlayerModes} from '../enums/PlayerModes.mjs';

const ModesMap = new Map();
ModesMap.set('webm', PlayerModes.DIRECT);
ModesMap.set('mp4', PlayerModes.ACCELERATED_MP4);
ModesMap.set('m3u8', PlayerModes.ACCELERATED_HLS);
ModesMap.set('m3u8v1', PlayerModes.ACCELERATED_HLS);
ModesMap.set('m3u', PlayerModes.ACCELERATED_HLS);
ModesMap.set('mpd', PlayerModes.ACCELERATED_DASH);

ModesMap.set('vmpatch', PlayerModes.ACCELERATED_VM);

export class URLUtils {
  /**
  * @param {string} urlStr
  */
  static is_url(urlStr) {
    try {
      new URL(urlStr);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
  * @param {string} url
  */
  static get_url_params(url) {
    try {
      const urlObj = new URL(url);
      const params = new Map();
      urlObj.searchParams.forEach((value, key) =>{
        params.set(key, value);
      });
      return params;
    } catch (e) {
      return new Map();
    }
  }

  /**
  * @param {string} url
  * @param {string} name
  */
  static get_param(url, name) {
    try {
      const urlObj = new URL(url);
      return urlObj.searchParams.get(name);
    } catch (e) {
      return null;
    }
  }
  /**
   * Sets or takes off faststream-timestamp, the rest byte for byte: URLSearchParams would
   * re-encode the query ('=' as %3D), and a signed link is then refused.
   * @param {string} url
   * @param {?number} seconds - The time, or null to take it off.
   * @return {string}
   */
  static withTimestamp(url, seconds) {
    const hashAt = url.indexOf('#');
    const hash = hashAt === -1 ? '' : url.slice(hashAt);
    const rest = hashAt === -1 ? url : url.slice(0, hashAt);
    const queryAt = rest.indexOf('?');
    const query = queryAt === -1 ? [] : rest.slice(queryAt + 1).split('&');
    const kept = query.filter((part) => !/^faststream-timestamp(=|$)/.test(part));
    if (seconds === null && kept.length === query.length) {
      return url;
    }
    if (seconds !== null) {
      kept.push('faststream-timestamp=' + seconds);
    }
    const base = queryAt === -1 ? rest : rest.slice(0, queryAt);
    return base + (kept.length ? '?' + kept.join('&') : '') + hash;
  }

  /**
   * VideoSource.identifier: the URL without its query, which a signed link renews. A fragment
   * that is a path stays (a page's service worker may read it as the video's id, #mp4/<id>/720);
   * any other (#t=30, #.mp4, #/x) goes, as the request for the file has none.
   * @param {string} url
   * @return {string}
   */
  static mediaIdentifier(url) {
    const hashAt = url.indexOf('#');
    if (hashAt === -1) return url.split('?')[0];
    const base = url.slice(0, hashAt).split('?')[0];
    const hash = url.slice(hashAt);
    return /^#[^/]+\/\S/.test(hash) ? base + hash : base;
  }

  /**
   * Exact kept-buffer identity. Preserve the query byte for byte: it can select the media.
   * @param {string} url
   * @return {string}
   */
  static bufferIdentifier(url) {
    const hashAt = url.indexOf('#');
    if (hashAt === -1) return url;
    return /^#[^/]+\/\S/.test(url.slice(hashAt)) ? url : url.slice(0, hashAt);
  }

  /**
  * @param {string} url
  */
  static strip_queryhash(url) {
    return url.split(/[#?]/)[0];
  }

  /**
  * @param {string} url
  * @param {string} domain
  */
  static hostnameMatches(url, domain) {
    try {
      const hostname = new URL(url).hostname;
      return hostname === domain || hostname.endsWith(`.${domain}`);
    } catch (e) {
      return false;
    }
  }

  static PlayableProtocols = ['http:', 'https:', 'blob:', 'data:', 'file:'];

  // A source can come from the player's address or a text field: no javascript: to video.src.
  /**
  * @param {string} url
  * @param {string} base
  */
  static playableUrl(url, base) {
    let parsed;
    try {
      parsed = new URL(url, base);
    } catch (e) {
      return null;
    }
    return URLUtils.PlayableProtocols.includes(parsed.protocol) ? parsed.href : null;
  }

  /**
  * @param {string} url
  */
  static get_url_extension(url) {
    // The last path segment's only: https://example.mp4 is no MP4. Also given bare file names.
    let path = this.strip_queryhash(url).trim();
    const authority = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(path);
    if (authority) {
      path = path.substring(authority[0].length);
    }
    const name = path.substring(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    return dot === -1 ? '' : name.substring(dot + 1).trim().toLowerCase();
  }

  /**
  * @param {string} ext
  */
  static getModeFromExtension(ext) {
    return ModesMap.get(ext);
  }

  /**
  * @param {string} url
  */
  static getModeFromURL(url) {
    const ext = URLUtils.get_url_extension(url);
    return URLUtils.getModeFromExtension(ext) || PlayerModes.DIRECT;
  }


  /**
  * @param {string} str
  */
  static validateHeadersString(str) {
    const lines = str.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const split = line.split(':');
      if (line.trim() === '') continue;

      if (split.length > 1) {
        const name = split[0].trim();
        const value = split.slice(1).join(':').trim();
        if (name.length === 0 || value.length === 0) {
          return false;
        }
      } else {
        return false;
      }
    }
    return true;
  }

  /**
  * @param {Object<string, string>} obj
  */
  static objToHeadersString(obj) {
    let str = '';
    for (const name in obj) {
      if (Object.hasOwn(obj, name)) {
        let cased = name;
        cased = cased.replace(/\w+/g,
            (w) =>{
              return w[0].toUpperCase() + w.slice(1).toLowerCase();
            });

        str += `${cased}: ${obj[name]}\n`;
      }
    }
    return str;
  }

  /**
  * @param {string} str
  */
  static headersStringToObj(str) {
    /** @type {Object<string, string>} */
    const obj = {};
    const lines = str.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const split = line.split(':');
      if (split.length > 1) {
        obj[split[0].trim().toLowerCase()] = split.slice(1).join(':').trim();
      }
    }
    return obj;
  }
}

