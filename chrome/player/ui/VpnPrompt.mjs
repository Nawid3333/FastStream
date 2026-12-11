// @ts-check
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {Localize} from '../modules/Localize.mjs';
import {PageFetch} from '../network/PageFetch.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {WebUtils} from '../utils/WebUtils.mjs';
import {DOMElements} from './DOMElements.mjs';

/** How often a failing video asks how its source came. */
const FailureCheckMs = 5000;

/**
 * Firefox VPN carries a page's requests but not FastStream's (background VpnProxyMirror.mjs). The
 * optional "proxy" permission is the user's switch: on, FastStream follows the page's way through
 * the VPN; off, FastStream does not use the VPN at all, so a refused file is not asked through a
 * page the VPN carries either (the gate set on PageFetch), whose requests would go through it. A
 * site that ties its stream to the VPN's address then refuses FastStream, and once the video
 * fails, its source having come through the VPN, this button offers the permission. A player
 * in a page has no permissions API (chrome.permissions is undefined there, Firefox 157), so
 * the button opens FastStream's permissions page at its proxy row, where the user allows it;
 * the background then tells the players (VPN_ALLOWED), and this one loads its source again.
 * When the VPN later refuses FastStream's requests (paused at its data limit) and the video
 * fails, the same button offers to load the page again: only a new page gets a new link.
 */
export class VpnPrompt {
  /**
   * @param {import('../FastStreamClient.mjs').FastStreamClient} client - The FastStreamClient.
   */
  constructor(client) {
    this.client = client;
    PageFetch.setGate((url, frameId) => this.mayLoadThroughPage(url, frameId));
    this.source = null;
    // Counts setSource calls: the same source set again (onAllowed) drops a check still waiting.
    this.generation = 0;
    this.stopped = false;
    this.lastCheck = 0;
    /** @type {?ReturnType<typeof setTimeout>} */
    this.checkTimer = null;
    const button = DOMElements.vpnButton;
    if (!button) return;
    this.label('player_vpn_allow');
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.stopped) this.reloadPage();
      else this.allow();
    });
    WebUtils.setupTabIndex(button);
  }

  /** @param {string} name - The message: its tooltip is name + '_tooltip'. */
  label(name) {
    const button = DOMElements.vpnButton;
    if (!button) return;
    button.textContent = Localize.getMessage(name);
    button.title = Localize.getMessage(name + '_tooltip');
    button.ariaLabel = button.title;
  }

  /**
   * A new source: nothing to offer unless it fails.
   * @param {Object} source - The source just set.
   */
  setSource(source) {
    this.hide();
    this.source = source;
    this.generation++;
    this.stopped = false;
    this.lastCheck = 0;
    if (this.checkTimer !== null) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    this.label('player_vpn_allow');
    // Asked at once all the same: the answer puts the source's host among those that follow the VPN.
    this.status(source);
  }

  /**
   * The video failed to load, wholly or in parts: did Firefox VPN stop carrying FastStream's requests,
   * or did the source come through it, which FastStream may follow only with the permission?
   * One asked too soon after the last is asked when the wait is over: a load that fails at once fails once.
   * @return {Promise<void>}
   */
  async checkFailure() {
    const source = this.source;
    if (this.stopped || !source || this.checkTimer !== null) return;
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
    if (this.generation !== generation || this.stopped || !status) return;
    if (status.stopped) {
      this.stopped = true;
      this.label('player_vpn_stopped');
      this.show();
    } else if (status.proxied && (status.copyable || status.vpn) && !status.permitted) {
      // Firefox VPN's proxy even when it cannot be copied (MASQUE): the permission also opens the page to a refused file.
      this.show();
    }
  }

  /**
   * @param {Object} source
   * @param {number} [pageFrameId]
   * @return {Promise<?ReturnType<import('../../background/VpnProxyMirror.mjs').VpnProxyMirror['status']>>}
   */
  async status(source, pageFrameId) {
    if (!EnvUtils.isExtension() || !/** @type {{url: string}} */ (source)?.url) return null;
    try {
      return await chrome.runtime.sendMessage({
        type: MessageTypes.VPN_STATUS,
        url: /** @type {{url: string}} */ (source).url,
        ...(pageFrameId === undefined ? {} : {pageFrameId}),
      });
    } catch (e) {
      return null;
    }
  }

  /**
   * Without the permission, only use a page frame observed outside Firefox VPN.
   * @param {string} url
   * @param {number} [pageFrameId]
   * @return {Promise<boolean>}
   */
  async mayLoadThroughPage(url, pageFrameId) {
    const status = await this.status({url}, pageFrameId);
    return status?.permitted === true || status?.pageRoute === 'non-vpn';
  }

  reloadPage() {
    chrome.runtime.sendMessage({type: MessageTypes.VPN_RELOAD_PAGE}).catch((e) => {
      console.warn('Could not load the page again', e);
    });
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
    if (this.stopped || !this.isShown() || !source || client.source !== source) return;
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
