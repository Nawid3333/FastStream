// @ts-check
import {Localize} from '../modules/Localize.mjs';
import {ACCOUNT_KEY, askConsent, downloadsLeft, readAccount, releaseUnusedConsent, signIn, signOut} from '../utils/OpenSubtitlesAccount.mjs';

// How long the downloads left are shown before the page, seen again, asks again.
const RECHECK_MS = 60000;

/**
 * @typedef {Object} SignInElements
 * @property {HTMLElement} box - The whole row: hidden where there is no extension storage.
 * @property {HTMLFormElement} form - Username, password, "Sign in".
 * @property {HTMLInputElement} username
 * @property {HTMLInputElement} password
 * @property {HTMLInputElement} remember - "Stay signed in": the password is kept, off by default.
 * @property {HTMLButtonElement} signInButton
 * @property {HTMLElement} signedIn - Shown instead of the form while signed in.
 * @property {HTMLElement} status - Who is signed in, and the downloads left today.
 * @property {HTMLButtonElement} signOutButton
 * @property {HTMLElement} result - What the last sign-in, or the last check, came to.
 * @property {HTMLElement} elsewhere - Where the page cannot ask for the consent: says to sign in
 *     and out on the settings page, with its button.
 * @property {HTMLButtonElement} openPageButton - Opens the settings page.
 */

/**
 * The OpenSubtitles account row of the settings (docs/notes/player.md, "OpenSubtitles sign-in").
 * The password leaves the field when it is sent. The settings framed in a player in a page cannot
 * ask Firefox for the consent: there the row shows the account and opens the settings page.
 */
export class OpenSubtitlesSignIn {
  /**
   * @param {SignInElements} els
   * @param {{available: boolean, canAsk: boolean, openSettings: () => void, version: string,
   *     onChanged?: {addListener: Function}}} env - available is false in the web build; canAsk
   *     false where there is no permissions API; onChanged is storage's, to follow a sign-in or an
   *     expiry in another page.
   */
  constructor(els, env) {
    this.els = els;
    this.version = env.version;
    this.busy = false;
    this.checkedAt = -Infinity;
    /** @type {?string} The token of the account shown. */
    this.shownToken = null;
    this.canAsk = env.canAsk;
    els.box.hidden = !env.available;
    if (!env.available) return;
    els.elsewhere.hidden = env.canAsk;
    els.signOutButton.hidden = !env.canAsk;
    els.openPageButton.addEventListener('click', () => env.openSettings());
    els.form.addEventListener('submit', (e) => {
      e.preventDefault();
      const name = els.username.value.trim();
      const secret = els.password.value;
      if (this.busy || !name || !secret) return;
      // Asked in the user's action itself, before any await (askConsent).
      const consent = askConsent();
      this.submit(name, secret, els.remember.checked, consent).catch((err) => console.error('OpenSubtitles sign-in failed', err));
    });
    els.signOutButton.addEventListener('click', () => {
      this.signOut().catch((err) => console.error('OpenSubtitles sign-out failed', err));
    });
    // A sign-in from another page, or one the player found expired. This page's own sign-in
    // is shown already, with its downloads left.
    env.onChanged?.addListener((/** @type {Object<string, *>} */ changes, /** @type {string} */ area) => {
      if (area === 'local' && Object.hasOwn(changes, ACCOUNT_KEY)) {
        readAccount().then((account) => {
          if ((account?.token ?? null) === this.shownToken) return;
          this.checkedAt = -Infinity;
          this.show(account);
        }).catch((err) => console.error(err));
      }
    });
    this.refresh().catch((err) => console.error(err));
  }

  /**
   * @param {?import('../utils/OpenSubtitlesAccount.mjs').OpenSubtitlesAccount} account
   * @param {?{remaining: number, allowed: number, resetAt?: number|null}} [left]
   */
  show(account, left = null) {
    const {form, signedIn, status} = this.els;
    this.shownToken = account?.token ?? null;
    // A password typed here and not sent before another page signed in goes too.
    if (account) this.els.password.value = '';
    form.hidden = !!account || !this.canAsk;
    signedIn.hidden = !account;
    if (!account) {
      status.textContent = '';
      return;
    }
    const parts = [Localize.getMessage('options_opensubtitles_signedin', [account.username])];
    if (account.password) parts.push(Localize.getMessage('options_opensubtitles_staying'));
    if (left) parts.push(Localize.getMessage('options_opensubtitles_left', [String(left.remaining), String(left.allowed)]));
    if (left?.resetAt) {
      // 23:59:59 UTC is shown as the minute after it.
      const at = new Date(Math.ceil(left.resetAt / 60000) * 60000);
      parts.push(Localize.getMessage('options_opensubtitles_newat', [at.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})]));
    }
    status.textContent = parts.join(' ');
  }

  /** Shows the account kept now, without asking OpenSubtitles. */
  async refresh() {
    const account = await readAccount();
    // A sign-in that ended in a player framed in a page left the consent on in about:addons.
    if (!account && this.canAsk) await releaseUnusedConsent();
    this.show(account);
  }

  /** The page is seen: asks OpenSubtitles for the downloads left, at most once a minute. */
  async pageSeen() {
    if (this.els.box.hidden || this.busy || performance.now() - this.checkedAt < RECHECK_MS) return;
    const account = await readAccount();
    if (!account) return;
    this.checkedAt = performance.now();
    const left = await downloadsLeft(account, this.version);
    // Shown signed out by now too when storage's change came first.
    const stillShown = this.shownToken === account.token;
    if (left && 'expired' in left) {
      if (stillShown || this.shownToken === null) {
        this.show(null);
        this.els.result.textContent = Localize.getMessage('options_opensubtitles_expired');
      }
      return;
    }
    // Signed out, or another account signed in, meanwhile: that one is shown already. Signed in
    // again ("Stay signed in"): storage's change may have shown it first.
    if (left && (stillShown || this.shownToken === left.account.token)) this.show(left.account, left);
  }

  /**
   * @param {string} name
   * @param {string} secret - The password.
   * @param {boolean} keep - "Stay signed in".
   * @param {Promise<boolean>} consent - The user's answer to sending them to OpenSubtitles.
   */
  async submit(name, secret, keep, consent) {
    const {username, password, remember, signInButton, result} = this.els;
    this.busy = true;
    signInButton.disabled = true;
    // Sent once: not left in the page.
    password.value = '';
    result.textContent = Localize.getMessage('options_opensubtitles_signingin');
    try {
      /** @type {Awaited<ReturnType<typeof signIn>>} */
      let answer;
      try {
        answer = (await consent) ? await signIn(name, secret, this.version, keep) : {error: 'consent'};
      } catch (e) {
        // Storage refused, say: not left at "Signing in...".
        console.error('OpenSubtitles sign-in failed', e);
        answer = {error: 'down'};
      }
      if ('error' in answer) {
        const why = Localize.getMessage(answer.error === 'down' ? 'player_opensubtitles_error_down' :
          'options_opensubtitles_' + answer.error);
        // OpenSubtitles' own words: a refusal of a right password says why there.
        const said = 'reason' in answer ? answer.reason : null;
        result.textContent = said ? `${why} (${said})` : why;
        password.focus();
        return;
      }
      result.textContent = '';
      username.value = '';
      remember.checked = false;
      this.checkedAt = -Infinity;
      this.show(answer.account);
    } finally {
      this.busy = false;
      signInButton.disabled = false;
    }
    await this.pageSeen();
  }

  async signOut() {
    if (this.busy) return;
    this.busy = true;
    this.els.signOutButton.disabled = true;
    try {
      await signOut(this.version);
      this.els.result.textContent = '';
      // Another page may have signed in meanwhile.
      this.show(await readAccount());
    } finally {
      this.busy = false;
      this.els.signOutButton.disabled = false;
    }
  }
}
