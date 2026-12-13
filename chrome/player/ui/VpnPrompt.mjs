// @ts-check
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {PageFetch} from '../network/PageFetch.mjs';
import {Localize} from '../modules/Localize.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {WebUtils} from '../utils/WebUtils.mjs';
import {DOMElements} from './DOMElements.mjs';
import {LinkRecovery} from './LinkRecovery.mjs';
import {StatusTypes} from './StatusManager.mjs';

/** How often a failing video asks how its source came. */
const FailureCheckMs = 5000;
/** How often a player asks the way its page goes: the VPN may go on or off, the permission may go. */
const WayCheckMs = 5000;

/**
 * Firefox VPN carries a page's requests but not FastStream's (background VpnProxyMirror.mjs). The
 * optional "proxy" permission is the user's switch: on, FastStream follows the page's way through
 * the VPN; off, FastStream does not use the VPN at all, so a refused file is not asked through a
 * page the VPN carries either (enforced by the background relay), whose requests would go through it. A
 * site that ties its stream to the VPN's address then refuses FastStream, and once the video
 * fails, its source having come through the VPN, this button offers the permission. A player
 * in a page has no permissions API (chrome.permissions is undefined there, Firefox 157), so
 * the button opens FastStream's permissions page at its proxy row, where the user allows it;
 * the background then tells the players (VPN_ALLOWED), and this one loads its source again.
 * A VPN switched under the video is LinkRecovery.mjs's.
 */
export class VpnPrompt {
  /**
   * @param {import('../FastStreamClient.mjs').FastStreamClient} client - The FastStreamClient.
   */
  constructor(client) {
    this.client = client;
    this.recovery = new LinkRecovery(client);
    this.source = null;
    // Counts setSource calls: the same source set again (onAllowed) drops a check still waiting.
    this.generation = 0;
    this.refused = false;
    this.throughVpn = false;
    this.lastWayCheck = 0;
    this.lastCheck = 0;
    /** @type {?ReturnType<typeof setTimeout>} */
    this.checkTimer = null;
    const button = DOMElements.vpnButton;
    if (!button) return;
    button.textContent = Localize.getMessage('player_vpn_allow');
    button.title = Localize.getMessage('player_vpn_allow_tooltip');
    button.ariaLabel = button.title;
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      this.allow();
    });
    WebUtils.setupTabIndex(button);
  }

  /**
   * A new source: nothing to offer unless it fails.
   * @param {Object} source - The source just set.
   */
  setSource(source) {
    this.hide();
    this.source = source;
    this.recovery.setSource(source);
    this.generation++;
    this.refused = false;
    this.throughVpn = false;
    this.lastCheck = 0;
    this.stopTimer();
    // Asked at once all the same: the answer puts the source's host among those that follow the VPN.
    this.checkWay();
  }

  stopTimer() {
    if (this.checkTimer !== null) clearTimeout(this.checkTimer);
    this.checkTimer = null;
  }

  /** @return {Promise<void>} */
  async checkWay() {
    const generation = this.generation;
    const source = /** @type {?{url?: string}} */ (this.source);
    this.lastWayCheck = Date.now();
    const status = await this.status(source);
    if (this.generation !== generation || !status) return;
    this.recovery.note(status);
    // The VPN switched after the video had failed: its page has a working link for it now.
    if (this.recovery.switchedAt && this.client.interfaceController?.failed) this.checkFailure();
    // A proxy that cannot be copied (MASQUE) carries only what is loaded through the page.
    this.throughVpn = !!(status.vpn && status.permitted && (status.copyable || PageFetch.routes(source?.url || '')));
  }

  /** Once a second. */
  tick() {
    this.recovery.tick();
    if (this.source && Date.now() - this.lastWayCheck >= WayCheckMs && this.wayMatters()) this.checkWay();
  }

  /** @return {boolean} Not for a video that rests, paused and loaded: nothing of it goes any way. */
  wayMatters() {
    const {client} = this;
    return client.state.playing || !client.paused || client.downloadManager.runningCount() > 0 || this.isShown() ||
      this.recovery.switchedAt > 0;
  }

  /**
   * Whether the source's downloads go through Firefox VPN, for the download line.
   * @return {boolean}
   */
  downloadsThroughVpn() {
    return this.throughVpn;
  }

  /** The server refused the source's link, and the page gave no new one. */
  linkLost() {
    if (this.recovery.lost()) {
      // No wait after the failed parts' own checks: nothing more comes with this link.
      this.lastCheck = 0;
      this.stopTimer();
    }
    this.checkFailure();
  }

  /** A load error is shown, and nothing says yet that it is a failed request's. */
  loadFailed() {
    this.refused = false;
    // Its message took the place of any before.
    this.recovery.told = false;
    this.checkFailure();
  }

  /** The load error shown is a failed request's: where the permission is offered, the error names it. */
  explainFailure() {
    this.refused = true;
    if (this.isShown()) this.showPermissionError();
  }

  showPermissionError() {
    this.client.interfaceController.setStatusMessage(StatusTypes.ERROR, Localize.getMessage('player_error_vpn'), 'error', 0, () => this.allow());
  }

  /**
   * The video failed to load, wholly or in parts: was Firefox VPN switched under it, or did the source come
   * through it, which FastStream may follow only with the permission?
   * One asked too soon after the last is asked when the wait is over: a load that fails at once fails once.
   * @return {Promise<void>}
   */
  async checkFailure() {
    const source = this.source;
    if (!source || this.checkTimer !== null) return;
    const wait = this.lastCheck + FailureCheckMs - Date.now();
    if (wait > 0) {
      this.checkTimer = setTimeout(() => {
        this.checkTimer = null;
        this.checkFailure();
      }, wait);
      return;
    }
    this.lastCheck = Date.now();
    const generation = this.generation;
    const status = await this.status(source);
    if (this.generation !== generation || !status) return;
    this.recovery.note(status);
    if (this.recovery.failsForSwitch()) {
      this.hide();
      // Nothing else asks again for a video that failed whole.
      if (await this.recovery.afterSwitch(status.sure) && this.generation === generation) this.checkFailure();
    } else if (status.proxied && (status.copyable || status.vpn) && !status.permitted) {
      // Firefox VPN's proxy even when it cannot be copied (MASQUE): the permission also opens the page to a refused file.
      this.show();
      if (this.refused) this.showPermissionError();
    } else {
      this.recovery.tellIfDead();
    }
  }

  /**
   * @param {?Object} source
   * @return {Promise<?{proxied: boolean, vpn: boolean, copyable: boolean, permitted: boolean, moved: boolean, sure: boolean}>}
   */
  async status(source) {
    if (!EnvUtils.isExtension() || !/** @type {{url: string}} */ (source)?.url) return null;
    try {
      return await chrome.runtime.sendMessage({type: MessageTypes.VPN_STATUS, url: /** @type {{url: string}} */ (source).url});
    } catch (e) {
      return null;
    }
  }

  /**
   * Opens the permissions page at its proxy row.
   */
  allow() {
    chrome.runtime.sendMessage({type: MessageTypes.VPN_OPEN_PERMISSION}).catch((e) => {
      console.warn('Could not open the permissions page', e);
    });
  }

  /**
   * The permission was given: a source this button was shown for loads again.
   */
  onAllowed() {
    const source = this.source;
    const client = this.client;
    if (!this.isShown() || !source || client.source !== source) return;
    this.hide();
    client.setSource(source, client.fallbacks?.sources || []).catch((e) => console.error(e));
  }

  isShown() {
    return !!DOMElements.vpnButton && DOMElements.vpnButton.style.display !== 'none';
  }

  show() {
    if (DOMElements.vpnButton) DOMElements.vpnButton.style.display = '';
  }

  hide() {
    if (DOMElements.vpnButton) DOMElements.vpnButton.style.display = 'none';
  }
}
