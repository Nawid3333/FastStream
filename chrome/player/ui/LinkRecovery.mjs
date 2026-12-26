// @ts-check
// A site refuses the link of a video that plays: many tie it to the address that asked for the page. Firefox VPN going
// on or off changes that address. FastStream's requests follow the page's new way at once (the background's
// VpnProxyMirror.mjs) and most videos play on; for the others the page is asked for a new link (FreshLink), and where
// only its scripts make one, the page loads again and the video goes on where it was. Another VPN, or a link that ran
// out, gives no sign but the refusals: the player then says so, and a click loads the page again.
import {MessageTypes} from '../enums/MessageTypes.mjs';
import {Localize} from '../modules/Localize.mjs';
import {StatusTypes} from './StatusManager.mjs';

/** Once files came since, a failure this long after a switch is not its doing. */
const SwitchMattersMs = 120000;
/** A request made this soon after may still go the way before: that it came tells nothing about the new one. */
const SwitchSettlesMs = 1000;
/** Firefox holds a page's requests while its VPN starts, or asks: so many checks without its answer are waited out. */
const UnsureChecks = 3;
/** The messages stand in the control bar, which hides while a video plays: it is up for this long with a new one. */
const BarMs = 10000;

export class LinkRecovery {
  /** @param {import('../FastStreamClient.mjs').FastStreamClient} client */
  constructor(client) {
    this.client = client;
    /** @type {?string} */
    this.identifier = null;
    /** Where the video was while it last played. @type {?{time: number, duration: number, playing: boolean}} */
    this.place = null;
    /** What is asked for from then on goes the new way: the VPN was switched since the page got the link; 0: it was not, or long ago. */
    this.switchedAt = 0;
    /** The link it was switched under. A new one may fail too: the page loads again then. */
    this.switchedLink = '';
    /** When the server refused the link and the page had no new one; 0: it did not. */
    this.lostAt = 0;
    this.unsure = 0;
    this.busy = false;
    this.told = false;
  }

  /** @param {{identifier?: string}} source - Set, or set again with the page's new link. */
  setSource(source) {
    this.lostAt = 0;
    this.told = false;
    if (source.identifier === this.identifier) return;
    this.identifier = source.identifier ?? null;
    this.place = null;
    this.switchedAt = 0;
    this.switchedLink = '';
    this.unsure = 0;
  }

  /** A player built with a new link is at 0 until it shows something: the place before counts, unless the user sought to 0. */
  look() {
    const {client} = this;
    if (client.player && (client.currentTime > 0 || client.pastSeeks.length > 0)) {
      this.place = {time: client.currentTime, duration: client.duration, playing: this.plays()};
    }
  }

  /** @return {boolean} */
  plays() {
    return !!this.client.state.playing || !this.client.paused;
  }

  /** Once a second. */
  tick() {
    const {client} = this;
    this.look();
    if (this.switchedAt && performance.now() - this.switchedAt > SwitchMattersMs && client.downloadManager.cameSince(this.switchedAt)) {
      this.switchedAt = 0;
    }
    if ((this.told || this.lostAt) && client.downloadManager.failingHostWorkedSince(this.lostAt || this.switchedAt)) {
      if (this.told) client.interfaceController.setStatusMessage(StatusTypes.ERROR, null, 'error');
      this.told = false;
      // One refused part of many, or over: the next refusal starts anew.
      this.lostAt = 0;
    }
    // Nothing else to see: the bar stays up with what to do about it.
    if (this.told && client.state.buffering) client.interfaceController.showControlBarTemporarily(BarMs);
  }

  /** @param {{moved: boolean}} status - The background's answer (VPN_STATUS). */
  note({moved}) {
    const link = this.client.source?.url;
    if (!link) return;
    if (moved && link !== this.switchedLink) {
      this.switchedAt = performance.now() + SwitchSettlesMs;
      this.switchedLink = link;
      this.unsure = 0;
    } else if (!moved && link === this.switchedLink) {
      // Switched back: the link works again, and what failed meanwhile is asked for again.
      this.switchedAt = 0;
      this.switchedLink = '';
      this.lostAt = 0;
      this.client.resetFailed();
    }
  }

  /**
   * The server refused the link, and the page gave no new one.
   * @return {boolean} Whether it is the first time for this link.
   */
  lost() {
    if (this.lostAt) return false;
    this.lostAt = performance.now();
    return true;
  }

  /**
   * Whether the source fails for the switch: nothing came since from the host that fails, or a stray file did and the
   * video stands still all the same.
   * @return {boolean}
   */
  failsForSwitch() {
    return this.switchedAt > 0 && (!this.client.downloadManager.failingHostWorkedSince(this.switchedAt) || this.standsStill());
  }

  /** @return {boolean} The link is refused, nothing came since, and nothing is left to play. */
  standsStill() {
    const {client} = this;
    return !!this.lostAt && !!this.place && !client.downloadManager.failingHostWorkedSince(this.lostAt) &&
      (client.state.buffering || client.interfaceController.failed);
  }

  /**
   * The source fails since the switch: plays on with a new link, or loads the page again.
   * @param {boolean} sure - The page told its way just now.
   * @return {Promise<boolean>} Whether to look again later.
   */
  async afterSwitch(sure) {
    const {client} = this;
    const source = client.source;
    if (this.busy || client.linkRenewals.asking || !source) return false;
    if (this.lostAt && this.rests()) return true;
    // A page loading while Firefox holds its requests shows nothing until it lets them go.
    if (!sure) {
      this.unsure++;
      if (this.unsure < UnsureChecks) return true;
      this.tell('player_error_vpn_reload');
      return false;
    }
    const request = client.sourceRequests;
    this.busy = true;
    try {
      if (!this.lostAt && await client.renewSourceLink('Firefox VPN was switched')) return false;
      // Another video meanwhile, or on its way in.
      if (client.source !== source || client.sourceRequests !== request) return false;
      this.lost();
      // Paused, perhaps while the page was asked.
      if (this.rests()) return true;
      return await this.reloadPage(true);
    } finally {
      this.busy = false;
    }
  }

  /**
   * A paused video's page is not loaded again under the user, who may be writing there: it waits for the play button.
   * @return {boolean}
   */
  rests() {
    this.look();
    return !!this.place && !this.place.playing && !this.plays();
  }

  /** The video played and fails now, with no switch known: said once nothing is left to play, not for one refused part. */
  tellIfDead() {
    if (this.standsStill()) this.tell('player_error_link_refused');
  }

  /** @param {string} key - The message: a click on it loads the page again. */
  tell(key) {
    if (this.told) return;
    this.told = true;
    this.client.interfaceController.hideFailedParts();
    // A player in a tab of its own: its page is another tab's.
    if (window.top === window) this.say('player_error_link_reopen', 'error');
    else this.say(key, 'error', () => this.reloadPage(false));
  }

  /**
   * @param {string} key
   * @param {string} type
   * @param {?(() => void)} [onClick]
   */
  say(key, type, onClick = null) {
    const {interfaceController} = this.client;
    interfaceController.setStatusMessage(StatusTypes.ERROR, Localize.getMessage(key), type, 0, onClick);
    interfaceController.showControlBarTemporarily(BarMs);
  }

  /**
   * Loads the page again, the video going on where it was.
   * @param {boolean} byItself - Not the user's click: not while a save runs, nor right after the last time.
   * @return {Promise<boolean>} Whether to ask for it again later: too soon after the last time, or another player is there.
   */
  async reloadPage(byItself) {
    const {interfaceController} = this.client;
    const asks = window.top !== window && !(byItself && interfaceController.saveManager.makingDownload);
    let reloads = false;
    if (asks) {
      try {
        reloads = await chrome.runtime.sendMessage({type: MessageTypes.RELOAD_PAGE, byItself, continuationOptions: this.continuation()}) === true;
      } catch (e) {
        console.warn('Could not load the page again', e);
      }
    }
    if (reloads) {
      this.say('player_reloading_page', 'warning');
      return false;
    }
    // Said once, not with every try.
    if (!byItself) this.told = false;
    this.tell('player_error_vpn_reload');
    return byItself && asks;
  }

  /** @return {import('../../background/background.mjs').Continuation} */
  continuation() {
    this.look();
    const {client, place} = this;
    const continuation = {autoPlay: place ? place.playing : this.plays(), fullscreenState: client.getFullscreenState()};
    // Nothing shown yet: the time it was to start at.
    const time = place?.time ?? client.startTime;
    if (time < 1 || client.isLive() || !client.source) return continuation;
    // No length known: the next player goes by the address alone (ReloadedVideo.mjs).
    return {...continuation, resume: {url: client.source.url, time, duration: (place?.duration ?? client.duration) || NaN}};
  }
}
