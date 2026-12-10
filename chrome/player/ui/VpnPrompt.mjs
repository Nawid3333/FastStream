// @ts-check
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {Localize} from '../modules/Localize.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {WebUtils} from '../utils/WebUtils.mjs';
import {DOMElements} from './DOMElements.mjs';

/** How often a failing video asks whether Firefox VPN stopped. */
const StoppedCheckMs = 5000;

/**
 * Firefox VPN carries a page's requests but not FastStream's, and a site that ties its
 * stream to the VPN's address refuses FastStream's player (background VpnProxyMirror.mjs).
 * FastStream can follow the page's way with the optional "proxy" permission: when a source
 * came through the VPN and the permission is missing, this button shows. A player in a
 * page has no permissions API (chrome.permissions is undefined there, Firefox 157), so the
 * button opens FastStream's permissions page at its proxy row, where the user allows it;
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
    this.source = null;
    this.stopped = false;
    this.lastStoppedCheck = 0;
    /** @type {?ReturnType<typeof setTimeout>} */
    this.stoppedTimer = null;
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
   * Asks the background whether this source came through Firefox VPN, and shows the
   * button when FastStream may not follow yet.
   * @param {Object} source - The source just set.
   * @return {Promise<void>}
   */
  async check(source) {
    this.hide();
    this.source = source;
    this.stopped = false;
    this.lastStoppedCheck = 0;
    if (this.stoppedTimer !== null) clearTimeout(this.stoppedTimer);
    this.stoppedTimer = null;
    this.label('player_vpn_allow');
    const status = await this.status(source);
    if (this.source !== source) return;
    if (status?.proxied && status.copyable && !status.permitted) {
      this.show();
    }
  }

  /**
   * The video failed to load, wholly or in parts: did Firefox VPN stop carrying FastStream's requests?
   * One asked too soon after the last is asked when the wait is over: a load that fails at once fails once.
   * @return {Promise<void>}
   */
  async checkStopped() {
    const source = this.source;
    if (this.stopped || !source || this.stoppedTimer !== null) return;
    const wait = this.lastStoppedCheck + StoppedCheckMs - Date.now();
    if (wait > 0) {
      this.stoppedTimer = setTimeout(() => {
        this.stoppedTimer = null;
        this.checkStopped();
      }, wait);
      return;
    }
    this.lastStoppedCheck = Date.now();
    const status = await this.status(source);
    if (this.source !== source || this.stopped || !status?.stopped) return;
    this.stopped = true;
    this.label('player_vpn_stopped');
    this.show();
  }

  /**
   * @param {Object} source
   * @return {Promise<?{proxied: boolean, copyable: boolean, permitted: boolean, stopped: boolean}>}
   */
  async status(source) {
    if (!EnvUtils.isExtension() || !/** @type {{url: string}} */ (source)?.url) return null;
    try {
      return await chrome.runtime.sendMessage({type: MessageTypes.VPN_STATUS, url: /** @type {{url: string}} */ (source).url});
    } catch (e) {
      return null;
    }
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
