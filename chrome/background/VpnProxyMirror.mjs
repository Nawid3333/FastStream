// @ts-check

// Firefox VPN skips an extension's requests: FastStream's to a host go the way the page's latest request to it went.

/** Proxy types whose every setting webRequest reports, so a copy is the same proxy. */
const CopyableTypes = ['http', 'https'];

const MaxHosts = 200;

const SaveDelayMs = 200;

/**
 * Firefox VPN's proxy carries a bearer token; a proxy of the network settings or a PAC file does not.
 * @param {?{proxyAuthorizationHeader?: string, restored?: boolean}|undefined} seen
 * @return {boolean}
 */
const isFirefoxVpn = (seen) => !!seen?.restored || /^Bearer\s/i.test(seen?.proxyAuthorizationHeader || '');

/**
 * @param {?SeenProxy|undefined} seen
 * @return {boolean}
 */
const canCopy = (seen) => !!seen && !seen.restored && CopyableTypes.includes(seen.type);

/**
 * @typedef {Object} HostEntry
 * @property {string} key
 * @property {number} tabId
 */

/** Not xmlhttprequest: a content script's fetch looks like the page's and always goes direct. */
const PageLoadTypes = ['main_frame', 'sub_frame', 'script', 'stylesheet', 'image', 'font', 'media'];

/**
 * A frame's own loads, not its document: Firefox VPN decides by the loading document's site,
 * so a frame's document goes its embedder's way.
 */
const FrameLoadTypes = ['script', 'stylesheet', 'image', 'font', 'media'];

/**
 * A proxy's own refusal of a CONNECT (401, 403, 407: HttpProxyResponseToErrorCode, Firefox's nsHttp.cpp), the
 * answers Firefox VPN takes for a token it must renew. Not 502/504: the proxy works, the site did not answer it.
 */
const RefusalErrors = ['NS_ERROR_PROXY_UNAUTHORIZED', 'NS_ERROR_PROXY_FORBIDDEN', 'NS_ERROR_PROXY_AUTHENTICATION_FAILED'];

/** Per tab: a page with more frames or streams than this is not one a person watches. */
const MaxSourceFrames = 32;

/**
 * The frames of a tab's page that streams came from.
 * @typedef {Object} SourceFrames
 * @property {Map<number, string>} ways - The way each frame's loads go: a Firefox VPN proxy's key, '' for any other.
 * @property {Map<string, number>} hosts - A stream's host, and the frame it last came from.
 * @property {number} newest - The frame of the newest stream.
 * @property {Map<string, string>} links - A stream's link (linkKey), and the way it was asked for first: its site may tie it to that way.
 */

/**
 * A tab with a FastStream player: the tab and the frame its video's link is from (its own page's, or for a player in a
 * tab of its own another tab's).
 * @typedef {{home: number, frameId: number}} PlayerTab
 */

/** The player's requests: the rest of a page's do not wait for the proxy listener. */
const PlayerRequestTypes = ['xmlhttprequest', 'media'];

/**
 * @typedef {{type: string, host: string, port: number, proxyAuthorizationHeader?: string,
 *   connectionIsolationKey?: string, failoverTimeout?: number}} ProxyInfo
 */

/**
 * @typedef {Object} SeenProxy
 * @property {string} type
 * @property {string} host
 * @property {number} port
 * @property {boolean} [restored] - Firefox VPN's, known from before the background was unloaded: without its token.
 * @property {string} [proxyAuthorizationHeader]
 * @property {string} [connectionIsolationKey]
 * @property {number} [failoverTimeout]
 */

/**
 * @param {string} url
 * @return {string}
 */
function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return '';
  }
}

/**
 * A link may open its video to whoever has it, and what is kept outlives the background: only a hash of it is kept.
 * @param {string} url
 * @return {string} 53 bits (cyrb53).
 */
function linkKey(url) {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export class VpnProxyMirror {
  /**
   * @param {Object} env
   * @param {string} env.origin
   * @param {() => any} env.getProxyApi
   * @param {?{load: () => Promise<*>, save: (state: Object) => Promise<void>}} [env.store] - Outlives the event page.
   */
  constructor({origin, getProxyApi, store = null}) {
    this.origin = origin;
    this.getProxyApi = getProxyApi;
    this.store = store;
    this.saved = '';
    /** @type {?ReturnType<typeof setTimeout>} */
    this.saveTimer = null;
    /**
     * Until restore() is done, what was seen meanwhile and is newer: tabs with a new page (or closed), tabs whose
     * top page's way was seen, and the ways of tabs' frames.
     * @type {?{pages: Set<number>, tops: Set<number>, ways: Map<number, Map<number, string>>}}
     */
    this.newer = store ? {pages: new Set(), tops: new Set(), ways: new Map()} : null;
    /** @type {Map<string, HostEntry>} */
    this.hosts = new Map();
    /** @type {Map<number, string>} */
    this.tabs = new Map();
    /** @type {Map<number, SourceFrames>} */
    this.sources = new Map();
    /** @type {Map<string, SeenProxy>} */
    this.proxies = new Map();
    /** @type {Map<number, PlayerTab>} */
    this.players = new Map();
    this.permitted = false;
    /** The token the VPN last refused FastStream: Firefox may give it to a page for a while yet. */
    this.refusedToken = '';
    /** Firefox VPN carried something since Firefox started: its proxies above go with a refused token. */
    this.vpnSeen = false;
    /** @type {Array<(details: Parameters<VpnProxyMirror['proxyFor']>[0]) => ReturnType<VpnProxyMirror['proxyFor']>>} */
    this.listeners = [];
    /** What is listened for: the hosts, and the tabs. */
    this.listening = '';
  }

  /**
   * @param {{originUrl?: string, documentUrl?: string}} details
   * @return {boolean}
   */
  isOwnRequest(details) {
    const from = details.originUrl || details.documentUrl || '';
    return from.startsWith(this.origin);
  }

  /**
   * @param {SeenProxy} info
   * @return {string}
   */
  static keyOf(info) {
    return `${info.type}://${info.host}:${info.port}`;
  }

  /**
   * @param {boolean|undefined} incognito
   * @param {string} host
   * @return {string}
   */
  static hostKey(incognito, host) {
    return (incognito ? 'p|' : 'n|') + host;
  }

  /**
   * @param {?ProxyInfo|undefined} info
   * @return {?string} None for the token the VPN refused: FastStream's requests go direct until the page has the next.
   */
  rememberProxy(info) {
    if (!info || !info.type || info.type === 'direct') return null;
    if (this.refusedToken && info.proxyAuthorizationHeader === this.refusedToken) return null;
    /** @type {SeenProxy} */
    const seen = {
      type: String(info.type),
      host: String(info.host),
      port: Number(info.port),
      proxyAuthorizationHeader: info.proxyAuthorizationHeader || undefined,
      connectionIsolationKey: info.connectionIsolationKey || undefined,
      failoverTimeout: typeof info.failoverTimeout === 'number' ? info.failoverTimeout : undefined,
    };
    const key = VpnProxyMirror.keyOf(seen);
    const restored = this.proxies.get(key)?.restored;
    this.proxies.set(key, seen);
    this.vpnSeen ||= isFirefoxVpn(seen);
    if (restored) this.updateListener();
    if (this.proxies.size > MaxHosts * 2) this.forgetUnusedProxies(key);
    return key;
  }

  /**
   * Not the one just seen: its caller names it next.
   * @param {string} keep
   */
  forgetUnusedProxies(keep) {
    const used = new Set([keep, ...this.tabs.values()]);
    for (const tab of this.sources.values()) for (const key of tab.ways.values()) used.add(key);
    for (const entry of this.hosts.values()) used.add(entry.key);
    for (const key of this.proxies.keys()) {
      if (!used.has(key)) this.proxies.delete(key);
    }
  }

  /**
   * A host goes off once its own tab's page reaches it directly: a content script's fetch, or another tab, may go direct by itself.
   * @param {{url: string, tabId: number, frameId?: number, parentFrameId?: number, type?: string, incognito?: boolean,
   *   originUrl?: string, documentUrl?: string, proxyInfo?: ?ProxyInfo}} details
   */
  noteRequest(details) {
    const host = hostOf(details.url);
    if (!host) return;
    if (this.isOwnRequest(details)) {
      this.noteOwnRequest(details, host);
      return;
    }
    this.saveSoon();
    const hostKey = VpnProxyMirror.hostKey(details.incognito, host);
    const key = this.rememberProxy(details.proxyInfo);
    if (details.tabId >= 0) this.noteFrameLoad(details, key);
    if (!key) {
      // The top frame's: a frame of a site left out of the VPN loads its parts directly.
      if (details.frameId === 0 && PageLoadTypes.includes(details.type || '')) {
        this.tabs.delete(details.tabId);
        this.newer?.tops.add(details.tabId);
      }
      const entry = this.hosts.get(hostKey);
      if (entry && details.tabId >= 0 && entry.tabId === details.tabId &&
          !this.guessFor(details.tabId, {frameId: details.frameId, host})) {
        this.hosts.delete(hostKey);
        this.updateListener();
      }
      return;
    }
    // Only Firefox VPN's (a token): a network-settings or PAC proxy applies to FastStream's requests by itself, per host.
    if (details.tabId >= 0 && (details.frameId ?? 0) === 0) {
      this.newer?.tops.add(details.tabId);
      if (details.proxyInfo?.proxyAuthorizationHeader) {
        this.tabs.set(details.tabId, key);
      } else {
        this.tabs.delete(details.tabId);
      }
    }
    const entry = this.hosts.get(hostKey);
    if (entry) {
      const copyable = this.copyable(entry.key);
      entry.key = key;
      if (details.tabId >= 0) entry.tabId = details.tabId;
      if (this.copyable(key) !== copyable) this.updateListener();
    }
  }

  /**
   * @param {string} key
   * @return {boolean}
   */
  copyable(key) {
    return canCopy(this.proxies.get(key));
  }

  /**
   * A new page starts over; later, a stream's frame's own loads tell its way (the VPN turned off or on for its site).
   * @param {{tabId: number, frameId?: number, type?: string, proxyInfo?: ?ProxyInfo}} details
   * @param {?string} key
   */
  noteFrameLoad(details, key) {
    if (details.type === 'main_frame') {
      this.sources.delete(details.tabId);
      this.players.delete(details.tabId);
      this.newer?.pages.add(details.tabId);
      this.updateListener();
      return;
    }
    const known = this.sources.get(details.tabId)?.ways;
    const frameId = details.frameId ?? 0;
    if ((!known?.has(frameId) && !this.newer) || details.type === 'sub_frame') return;
    // Firefox VPN's never carries a content script's fetch, and a content script's may go direct or through a PAC file's.
    const carried = key && details.proxyInfo?.proxyAuthorizationHeader;
    if (!carried && !FrameLoadTypes.includes(details.type || '')) return;
    const way = carried ? key : '';
    if (known?.has(frameId)) {
      const before = known.get(frameId);
      known.set(frameId, way);
      if (way !== before) this.updateListener();
    } else if (this.newer) {
      // Perhaps a stream's frame, which only the store knows yet.
      const {ways} = this.newer;
      ways.set(details.tabId, (ways.get(details.tabId) || new Map()).set(frameId, way));
    }
  }

  /**
   * @param {{url: string, tabId: number, frameId?: number, incognito?: boolean, originUrl?: string,
   *   documentUrl?: string, proxyInfo?: ?ProxyInfo}} details
   * @param {{stream?: boolean}} [options] - Not a stream (a subtitle file, which a content script may fetch): its way is not the frame's.
   */
  noteSource(details, {stream = true} = {}) {
    const host = hostOf(details.url);
    if (!host || details.tabId < 0 || this.isOwnRequest(details)) return;
    this.saveSoon();
    const key = this.rememberProxy(details.proxyInfo);
    if (stream) {
      const way = key && details.proxyInfo?.proxyAuthorizationHeader ? key : '';
      this.noteSourceFrame(details.tabId, details.frameId ?? 0, host, way);
      this.noteLink(details.tabId, details.url, way);
    }
    if (key) this.addHost(VpnProxyMirror.hostKey(details.incognito, host), key, details.tabId);
  }

  /**
   * @param {number} tabId
   * @param {number} frameId
   * @param {string} host
   * @param {string} way
   */
  noteSourceFrame(tabId, frameId, host, way) {
    let tab = this.sources.get(tabId);
    if (!tab) {
      tab = {ways: new Map(), hosts: new Map(), newest: frameId, links: new Map()};
      this.sources.set(tabId, tab);
    }
    tab.ways.delete(frameId);
    tab.ways.set(frameId, way);
    tab.newest = frameId;
    // The oldest go first; never the frame just seen.
    while (tab.ways.size > MaxSourceFrames) tab.ways.delete(/** @type {number} */ (tab.ways.keys().next().value));
    VpnProxyMirror.noteFrameHost(tab, frameId, host);
  }

  /**
   * The first way stays: the page may ask for the same address again after the VPN went on or off.
   * @param {number|undefined} tabId
   * @param {string} url
   * @param {string} way
   */
  noteLink(tabId, url, way) {
    const links = tabId === undefined ? undefined : this.sources.get(tabId)?.links;
    const key = linkKey(url);
    if (!links || links.has(key)) return;
    this.saveSoon();
    links.set(key, way);
    while (links.size > MaxSourceFrames) links.delete(/** @type {string} */ (links.keys().next().value));
  }

  /**
   * @param {SourceFrames} tab
   * @param {number} frameId
   * @param {string} host
   */
  static noteFrameHost(tab, frameId, host) {
    tab.hosts.delete(host);
    tab.hosts.set(host, frameId);
    while (tab.hosts.size > MaxSourceFrames) tab.hosts.delete(/** @type {string} */ (tab.hosts.keys().next().value));
  }

  /**
   * Which frame's way a request goes: the one asking (the player's own requests name its frame as their parent), else
   * the one the host's stream came from, else the newest stream's.
   * @param {SourceFrames} tab
   * @param {{frameId?: number, host?: string}} from
   * @return {number}
   */
  static frameOf(tab, {frameId, host}) {
    if (frameId !== undefined && tab.ways.has(frameId)) return frameId;
    const frame = host ? tab.hosts.get(host) : undefined;
    return frame !== undefined && tab.ways.has(frame) ? frame : tab.newest;
  }

  /**
   * Firefox VPN decides by the site of the frame that loads: the way of the frame a stream came from, else the page's.
   * @param {number|undefined} tabId
   * @param {{frameId?: number, host?: string}} [from]
   * @return {string|undefined} The key of the Firefox VPN proxy, '' for none, undefined where nothing tells.
   */
  wayOf(tabId, from = {}) {
    if (tabId === undefined || tabId < 0) return undefined;
    const tab = this.sources.get(tabId);
    if (tab) return tab.ways.get(VpnProxyMirror.frameOf(tab, from));
    // A player in a tab of its own goes the way of the page its video is from.
    const player = this.players.get(tabId);
    const home = player && this.sources.get(player.home);
    if (home) return home.ways.get(home.ways.has(player.frameId) ? player.frameId : home.newest);
    return this.tabs.get(tabId);
  }

  /**
   * @param {number|undefined} tabId
   * @param {{frameId?: number, host?: string}} [from]
   * @return {string|undefined} The key of the Firefox VPN proxy a host the page was not seen asking would go through.
   */
  guessFor(tabId, from = {}) {
    return this.wayOf(tabId, from) || undefined;
  }

  /**
   * A player's video: its tab's requests are listened for from the first one to any host on, not only those to the
   * hosts known. Noted when the player asks about its source (VPN_STATUS).
   * @param {string} url
   * @param {number|undefined} tabId - The player's.
   * @param {number} [pageFrameId] - The frame it is in: two of a page may have a video from one host.
   * @return {?PlayerTab} Where its link is from, when known.
   */
  notePlayer(url, tabId, pageFrameId) {
    // Not a file of the user's own, which has no host.
    if (tabId === undefined || tabId < 0 || !hostOf(url)) return null;
    const known = this.players.get(tabId);
    const link = linkKey(url);
    const homes = this.sources.has(tabId) ? [tabId] : [...this.sources].filter(([, tab]) => tab.links.has(link)).map(([id]) => id);
    // The page it was found by first: another tab may play the same video, perhaps another way.
    const home = known && homes.includes(known.home) ? known.home : homes.at(-1);
    if (home === undefined) return null;
    const tab = /** @type {SourceFrames} */ (this.sources.get(home));
    const player = {home, frameId: VpnProxyMirror.frameOf(tab, {frameId: home === tabId ? pageFrameId : undefined, host: hostOf(url)})};
    // Not seen asked for (a quality's file the page named): made for the way the page goes now.
    this.noteLink(home, url, tab.ways.get(player.frameId) ?? '');
    if (known?.home !== home || known.frameId !== player.frameId) {
      this.players.set(tabId, player);
      this.updateListener();
    }
    return player;
  }

  /**
   * Whether the way of a player's page is asked for (VpnWay.mjs): not without a sign of Firefox VPN.
   * @return {boolean}
   */
  mayMatter() {
    return this.permitted || this.vpnSeen;
  }

  /**
   * The way a frame's loads go now, asked for (VpnWay.mjs): FastStream's requests for its streams go that way from
   * the next one on.
   * @param {{tabId: number, frameId?: number, incognito?: boolean, proxyInfo?: ?ProxyInfo}} details
   */
  noteWay({tabId, frameId = 0, incognito, proxyInfo}) {
    const key = this.rememberProxy(proxyInfo);
    const way = key && proxyInfo?.proxyAuthorizationHeader ? key : '';
    this.saveSoon();
    if (frameId === 0) {
      this.newer?.tops.add(tabId);
      if (way) this.tabs.set(tabId, way);
      else this.tabs.delete(tabId);
    }
    const tab = this.sources.get(tabId);
    if (!tab?.ways.has(frameId)) return;
    tab.ways.set(frameId, way);
    for (const [host, frame] of [...tab.hosts]) {
      if (frame === frameId) this.follow(VpnProxyMirror.hostKey(incognito, host), way, tabId);
    }
    this.updateListener();
  }

  /**
   * FastStream's requests to a host go a page's way from now on, the background's too, which are of no tab.
   * @param {string} hostKey
   * @param {string} way
   * @param {number} tabId
   */
  follow(hostKey, way, tabId) {
    if (way) {
      this.addHost(hostKey, way, tabId);
      return;
    }
    const entry = this.hosts.get(hostKey);
    // Its page's own, or of its video's player in another tab.
    const owner = entry && (this.players.get(entry.tabId)?.home ?? entry.tabId);
    if (entry && owner === tabId && isFirefoxVpn(this.proxies.get(entry.key))) this.hosts.delete(hostKey);
  }

  /**
   * The pages a refused stream's link is asked for anew from (FreshLink.mjs) are fetched the way its requests go: the
   * new link is made for the address that asks. Not the page of a frame that goes another way, or one not known: its
   * site would see the address the VPN hides from it, for a link made for the wrong one.
   * @param {Array<{url: string, frameId: number}>} pages - The player's tab's.
   * @param {string} url - The refused link.
   * @param {number} tabId - The player's.
   * @param {number} [pageFrameId] - The frame it is in.
   * @return {{pages: string[], noteFresh: (fresh: string) => void}} Those to ask, and what notes the new link with
   *     that way.
   */
  followPages(pages, url, tabId, pageFrameId) {
    const player = this.notePlayer(url, tabId, pageFrameId);
    if (!player) return {pages: pages.map((page) => page.url), noteFresh: () => {}};
    const way = this.permitted ? this.sources.get(player.home)?.ways.get(player.frameId) ?? '' : '';
    const home = this.sources.get(player.home);
    const ways = this.sources.get(tabId)?.ways;
    const goesAlong = (/** @type {number} */ frameId) => frameId === pageFrameId || ways?.get(frameId) === way;
    const asked = pages.filter(({frameId}) => !this.permitted || !this.vpnSeen || goesAlong(frameId)).map((page) => page.url);
    for (const page of asked) {
      const hostKey = VpnProxyMirror.hostKey(false, hostOf(page));
      // Another tab's entry would carry this page's fetch too, which is of no tab.
      const entry = this.hosts.get(hostKey);
      if (way) this.addHost(hostKey, way, player.home);
      else if (entry && isFirefoxVpn(this.proxies.get(entry.key))) this.hosts.delete(hostKey);
    }
    this.updateListener();
    return {pages: asked, noteFresh: (fresh) => {
      // Not for the tab's next page.
      if (this.sources.get(player.home) === home) this.noteLink(player.home, fresh, way);
    }};
  }

  /**
   * From the next request on: the proxy is chosen before webRequest hears of a request.
   * @param {{tabId: number, parentFrameId?: number, incognito?: boolean}} details
   * @param {string} host
   */
  noteOwnRequest(details, host) {
    const key = this.guessFor(details.tabId, {frameId: details.parentFrameId, host});
    if (!key) return;
    // The host is that frame's now: a direct fetch from another frame of the page (a content script's) leaves it on.
    const tab = this.sources.get(details.tabId);
    const frameId = details.parentFrameId;
    if (tab && frameId !== undefined && tab.ways.has(frameId)) VpnProxyMirror.noteFrameHost(tab, frameId, host);
    this.addHost(VpnProxyMirror.hostKey(details.incognito, host), key, details.tabId);
  }

  /**
   * @param {string} hostKey
   * @param {string} key
   * @param {number} tabId
   */
  addHost(hostKey, key, tabId) {
    const known = this.hosts.get(hostKey);
    // Re-inserted, so the most recently used host is the last to go.
    this.hosts.delete(hostKey);
    this.hosts.set(hostKey, {key, tabId});
    if (known) {
      if (this.copyable(known.key) !== this.copyable(key)) this.updateListener();
      return;
    }
    while (this.hosts.size > MaxHosts) {
      // Uncopyable hosts (kept only for throughBrowserVpn) go first: they must not push out those the mirror serves.
      const uncopyable = Array.from(this.hosts).find(([, entry]) =>
        !this.copyable(entry.key));
      this.hosts.delete(uncopyable ? uncopyable[0] : /** @type {string} */ (this.hosts.keys().next().value));
    }
    this.updateListener();
  }

  /**
   * Its hosts go too: no page going direct could take them off any more.
   * @param {number} tabId
   */
  forgetTab(tabId) {
    this.tabs.delete(tabId);
    this.sources.delete(tabId);
    this.players.delete(tabId);
    this.newer?.pages.add(tabId);
    this.saveSoon();
    for (const [hostKey, entry] of this.hosts) if (entry.tabId === tabId) this.hosts.delete(hostKey);
    this.updateListener();
  }

  /**
   * The proxy of a request of a tab. Its page's way comes first: a host's entry may be another tab's, or of this tab's
   * page before.
   * @param {string} host
   * @param {boolean} [incognito]
   * @param {number} [tabId]
   * @param {number} [frameId]
   * @return {?SeenProxy}
   */
  proxyOf(host, incognito, tabId, frameId) {
    if (!host) return null;
    const way = this.wayOf(tabId, {frameId, host});
    const seen = this.proxies.get(way || this.hosts.get(VpnProxyMirror.hostKey(incognito, host))?.key || '');
    return !seen || (way === '' && isFirefoxVpn(seen)) ? null : seen;
  }

  /**
   * A proxy that refuses FastStream's own request is gone (Firefox VPN paused at its data limit, or its token
   * ended): FastStream's requests go direct, as the page's do once Firefox lets them, until the page's way is asked
   * for again.
   * @param {{url?: string, tabId?: number, statusCode?: number, error?: string, originUrl?: string,
   *   documentUrl?: string, proxyInfo?: ?ProxyInfo}} details - A response's, or a failed request's.
   */
  noteAnswer(details) {
    const token = details.proxyInfo?.proxyAuthorizationHeader;
    // A response status (including 407) can come from the origin; proxyInfo only identifies the route.
    if (!token || !RefusalErrors.includes(details.error || '') || !this.isOwnRequest(details)) return;
    const info = /** @type {ProxyInfo} */ (details.proxyInfo);
    const key = VpnProxyMirror.keyOf({type: String(info.type), host: String(info.host), port: Number(info.port)});
    // A request that left before the page's newer token arrived says nothing about the new one.
    if (this.proxies.get(key)?.proxyAuthorizationHeader !== token) return;
    this.refusedToken = token;
    this.proxies.delete(key);
    this.saveSoon();
    for (const [tab, tabKey] of this.tabs) if (tabKey === key) this.tabs.delete(tab);
    for (const {ways} of this.sources.values()) {
      for (const [frameId, way] of ways) if (way === key) ways.set(frameId, '');
    }
    for (const [hostKey, entry] of this.hosts) if (entry.key === key) this.hosts.delete(hostKey);
    this.updateListener();
  }

  /**
   * @param {string} url
   * @param {boolean} [incognito]
   * @param {number} [tabId]
   * @param {number} [frameId] The frame the relay will fetch from, when known.
   * @return {{proxied: boolean, vpn: boolean, copyable: boolean, permitted: boolean}} vpn: Firefox VPN carries the
   *     host's page, not only a proxy of the network settings (which FastStream's requests take by themselves). By the
   *     tab's own way too: a host is one entry for all tabs, and another tab's may be a PAC file's.
   */
  status(url, incognito, tabId, frameId) {
    const host = hostOf(url);
    const tabKey = this.guessFor(tabId, {frameId, host});
    if (host && tabKey && !this.hosts.has(VpnProxyMirror.hostKey(incognito, host))) {
      this.addHost(VpnProxyMirror.hostKey(incognito, host), tabKey, /** @type {number} */ (tabId));
    }
    const seen = this.proxyOf(host, incognito, tabId, frameId);
    return {
      proxied: !!seen,
      vpn: isFirefoxVpn(seen) || isFirefoxVpn(tabKey ? this.proxies.get(tabKey) : null),
      copyable: canCopy(seen),
      permitted: this.permitted,
    };
  }

  /**
   * Firefox VPN went on or off, or to another server, since the page got this link: its site may refuse it now.
   * @param {string} url
   * @param {PlayerTab} player - notePlayer's.
   * @return {boolean} Whether the link was made for another way than FastStream's requests for it go now.
   */
  hasMoved(url, player) {
    const home = this.sources.get(player.home);
    const made = home?.links.get(linkKey(url));
    if (!home || made === undefined) return false;
    const now = home.ways.get(player.frameId) ?? '';
    // Without the permission FastStream always goes direct.
    return this.permitted || !now ? made !== now : false;
  }

  /**
   * Firefox VPN's proxy carries a bearer token, which nothing outside Firefox (mpv) can use.
   * @param {string} url
   * @param {boolean} [incognito]
   * @param {number} [tabId]
   * @return {boolean}
   */
  throughBrowserVpn(url, incognito, tabId) {
    const host = hostOf(url);
    if (!host) return false;
    // The bounded host cache can forget a stream while its source frame still has a known route.
    // Only use a frame tied to this host here; a different stream's frame may have another route.
    const source = tabId === undefined ? undefined : this.sources.get(tabId);
    const frameId = source?.hosts.get(host);
    const sourceKey = frameId === undefined ? undefined : source?.ways.get(frameId);
    if (sourceKey !== undefined) return isFirefoxVpn(this.proxies.get(sourceKey));
    return (incognito === undefined ? [false, true] : [incognito]).some((incognito) => {
      const entry = this.hosts.get(VpnProxyMirror.hostKey(incognito, host));
      return isFirefoxVpn(entry ? this.proxies.get(entry.key) : null);
    });
  }

  /**
   * @param {{url: string, tabId?: number, parentFrameId?: number, incognito?: boolean, originUrl?: string,
   *   documentUrl?: string}} details
   * @return {Object|undefined}
   */
  proxyFor(details) {
    if (!this.isOwnRequest(details)) return undefined;
    const seen = this.proxyOf(hostOf(details.url), details.incognito, details.tabId, details.parentFrameId);
    if (!seen || !canCopy(seen)) return undefined;
    /** @type {SeenProxy} */
    const answer = {type: seen.type, host: seen.host, port: seen.port};
    if (seen.proxyAuthorizationHeader) answer.proxyAuthorizationHeader = seen.proxyAuthorizationHeader;
    if (seen.connectionIsolationKey) answer.connectionIsolationKey = seen.connectionIsolationKey;
    if (seen.failoverTimeout !== undefined) answer.failoverTimeout = seen.failoverTimeout;
    return answer;
  }

  saveSoon() {
    if (!this.store || this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      // Before restore() is done, the store knows more.
      if (this.newer) {
        this.saveSoon();
        return;
      }
      const state = this.state();
      const text = JSON.stringify(state);
      if (text === this.saved) return;
      this.saved = text;
      this.store?.save(state).catch((e) => {
        // Written with the next request, unless something newer was.
        if (this.saved === text) this.saved = '';
        console.warn('Could not keep what Firefox VPN carries', e);
      });
    }, SaveDelayMs);
  }

  /** The tabs' and frames' ways, and their proxies without the token: it stays in the background's memory. */
  state() {
    const tabs = [...this.tabs];
    const sources = [...this.sources].map(([tabId, {ways, hosts, newest, links}]) =>
      ({tabId, ways: [...ways], hosts: [...hosts], newest, links: [...links]}));
    const keys = new Set([...tabs, ...sources.flatMap(({ways}) => ways)].map(([, key]) => key).filter(Boolean));
    const proxies = [...keys].flatMap((key) => {
      const seen = this.proxies.get(key);
      return seen ? [{type: seen.type, host: seen.host, port: seen.port}] : [];
    });
    return {tabs, sources, proxies, vpnSeen: this.vpnSeen};
  }

  /**
   * Firefox unloads the idle event page, and a page asks for its stream once: its way is known from before, or a stream
   * bound to the VPN's address fails without the button, and goes through the page (and the VPN) without the permission.
   * @return {Promise<void>}
   */
  async restore() {
    const newer = this.newer;
    if (!this.store || !newer) return;
    try {
      const state = await this.store.load();
      this.vpnSeen ||= !!state?.vpnSeen;
      for (const {type, host, port} of state?.proxies || []) {
        const key = VpnProxyMirror.keyOf({type, host, port});
        if (!this.proxies.has(key)) this.proxies.set(key, {type, host, port, restored: true});
      }
      for (const [tabId, key] of state?.tabs || []) {
        if (!newer.pages.has(tabId) && !newer.tops.has(tabId)) this.tabs.set(tabId, key);
      }
      for (const {tabId, ways, hosts, newest, links} of state?.sources || []) {
        if (newer.pages.has(tabId)) continue;
        const loads = newer.ways.get(tabId);
        const streams = this.sources.get(tabId);
        const kept = ways.map((/** @type {[number, string]} */ [frameId, way]) => [frameId, loads?.get(frameId) ?? way]);
        this.sources.set(tabId, {
          ways: new Map([...kept, ...(streams?.ways || [])]),
          hosts: new Map([...hosts, ...(streams?.hosts || [])]),
          newest: streams?.newest ?? newest,
          links: new Map([...(streams?.links || []), ...(links || [])]),
        });
      }
    } catch (e) {
      console.warn('Could not read what Firefox VPN carried', e);
    } finally {
      this.newer = null;
    }
  }

  /**
   * @param {number} tabId - A player's.
   * @return {boolean} Whether one of the frames its requests may go the way of is on Firefox VPN.
   */
  followsVpn(tabId) {
    const tab = this.sources.get(tabId) || this.sources.get(this.players.get(tabId)?.home ?? -1);
    return !!tab && Array.from(tab.ways.values()).some((way) => this.copyable(way));
  }

  /** @param {boolean} permitted */
  setPermitted(permitted) {
    this.permitted = permitted;
    this.updateListener();
  }

  /** A request listened for waits for the background's answer: only remembered hosts' and the players' on the VPN are. */
  updateListener() {
    const api = this.permitted ? this.getProxyApi() : null;
    // A proxy FastStream cannot copy (MASQUE) would only hold its host's requests up.
    const urls = Array.from(new Set(Array.from(this.hosts)
        .filter(([, entry]) => this.copyable(entry.key))
        .map(([hostKey]) => `*://${hostKey.slice(2)}/*`)));
    const tabs = Array.from(this.players.keys()).filter((tabId) => this.followsVpn(tabId));
    const listening = api ? JSON.stringify([urls, tabs]) : '';
    if (listening === this.listening) return;
    for (const listener of this.listeners) {
      try {
        this.getProxyApi()?.onRequest.removeListener(listener);
      } catch (e) {
        // The permission went: so did the listener.
      }
    }
    this.listeners = [];
    this.listening = listening;
    if (!api) return;
    for (const tabId of tabs) {
      /** @param {Parameters<VpnProxyMirror['proxyFor']>[0]} details */
      const listener = (details) => this.proxyFor(details);
      api.onRequest.addListener(listener, {urls: ['<all_urls>'], tabId, types: PlayerRequestTypes});
      this.listeners.push(listener);
    }
    if (!urls.length) return;
    try {
      /**
       * @param {{url: string, tabId?: number, incognito?: boolean, originUrl?: string,
       *   documentUrl?: string}} details
       */
      const listener = (details) => this.proxyFor(details);
      api.onRequest.addListener(listener, {urls});
      this.listeners.push(listener);
    } catch (e) {
      // A pattern Firefox refuses throws for the whole filter: one listener per host then.
      console.warn('Could not listen for proxy requests to all hosts at once', e);
      for (const url of urls) {
        /**
         * @param {{url: string, tabId?: number, incognito?: boolean, originUrl?: string,
         *   documentUrl?: string}} details
         */
        const listener = (details) => this.proxyFor(details);
        try {
          api.onRequest.addListener(listener, {urls: [url]});
          this.listeners.push(listener);
        } catch (err) {
          console.warn('Could not listen for proxy requests to', url, err);
        }
      }
    }
  }
}
