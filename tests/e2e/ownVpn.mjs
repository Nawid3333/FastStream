// Firefox's own VPN code without an account: a test sign-in hands out tokens, and Firefox's server list names the
// test's own server, which is also the sites and their video hosts (network.dns.localDomains sends their names to it).

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

import {browser} from '@wdio/globals';

import {inChrome} from './classic-helpers.mjs';
import {selfSignedCert} from './bench/selfSignedCert.mjs';
import {EXTENSION_ID, XPI} from './wdio.extension.conf.mjs';

/**
 * The http server that is also the VPN's proxy, and the https one its tunnels reach.
 */
export class VpnTestServer {
  /**
   * @param {Object} how
   * @param {number} how.port
   * @param {number} how.tlsPort
   * @param {string[]} how.tlsNames - The hosts the throwaway certificate names.
   * @param {(req: http.IncomingMessage, res: http.ServerResponse, at: {via: 'vpn'|'direct', url: URL}) => void} how.serve
   */
  constructor({port, tlsPort, tlsNames, serve}) {
    this.port = port;
    this.tlsPort = tlsPort;
    /** The VPN refuses every request, as with a token that ended. */
    this.refuseVpn = false;
    /** @type {Array<Object>} */
    this.log = [];
    /** The local ports of the tunnels' connections to the https server. */
    this.tunnels = new Set();
    /** The proxy's connections: Node's closeAllConnections leaves out those a CONNECT took over. */
    this.connects = new Set();
    const answer = (req, res) => this.answer(req, res, serve);
    this.http = http.createServer(answer);
    this.http.on('connect', (req, socket, head) => this.connect(req, socket, head));
    this.tls = https.createServer(selfSignedCert({ips: ['127.0.0.1'], dnsNames: tlsNames}), answer);
  }

  answer(req, res, serve) {
    const tunnelled = req.socket.throughVpn || this.tunnels.has(req.socket.remotePort);
    // A plain http request to a proxy names its whole address.
    const proxied = !req.socket.encrypted && /^http:\/\//.test(req.url);
    const url = new URL(req.url, `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`);
    const via = tunnelled || proxied ? 'vpn' : 'direct';
    if (proxied && this.refuseVpn) {
      this.log.push({via, host: url.hostname, path: url.pathname, status: 407});
      res.writeHead(407, {'Proxy-Authenticate': 'Bearer'});
      res.end();
      return;
    }
    serve(req, res, {via, url});
  }

  connect(req, socket, head) {
    this.connects.add(socket);
    socket.on('close', () => this.connects.delete(socket));
    const [host, port] = req.url.split(':');
    this.log.push({via: 'tunnel', host, path: '', status: this.refuseVpn ? 401 : 200});
    if (this.refuseVpn) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    if (Number(port) === this.tlsPort) {
      const upstream = net.connect(this.tlsPort, '127.0.0.1', () => {
        // Kept: a closed socket has no port, and a direct connection may get this one next.
        const {localPort} = upstream;
        this.tunnels.add(localPort);
        upstream.on('close', () => this.tunnels.delete(localPort));
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head?.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      const close = () => {
        upstream.destroy();
        socket.destroy();
      };
      upstream.on('error', close);
      socket.on('error', close);
      return;
    }
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.throughVpn = true;
    if (head?.length) socket.unshift(head);
    this.http.emit('connection', socket);
  }

  async listen() {
    for (const [listening, port] of [[this.http, this.port], [this.tls, this.tlsPort]]) {
      await new Promise((resolve, reject) => {
        listening.on('error', reject);
        listening.listen(port, '127.0.0.1', resolve);
      });
    }
  }

  async close() {
    for (const socket of this.connects) socket.destroy();
    for (const closing of [this.http, this.tls]) {
      closing.closeAllConnections();
      await new Promise((resolve) => closing.close(resolve));
    }
  }

  /** Firefox's list of VPN servers, naming this one. */
  serverList() {
    return JSON.stringify([{name: 'Test', code: 'REC', cities: [{name: 'Local', code: 'local', servers: [
      {hostname: '127.0.0.1', port: this.port, protocols: [{name: 'connect', host: '127.0.0.1', port: this.port, scheme: 'http'}]},
    ]}]}]);
  }
}

/**
 * A new session with the VPN's settings, read at startup only, and the add-on installed.
 * @param {VpnTestServer} server
 * @param {string[]} hosts - The names that reach the server.
 */
export async function startVpnSession(server, hosts) {
  const caps = structuredClone(browser.requestedCapabilities);
  const options = caps['moz:firefoxOptions'] || caps.alwaysMatch?.['moz:firefoxOptions'];
  Object.assign(options.prefs, {
    'browser.ipProtection.enabled': true,
    'browser.ipProtection.override.serverlist': server.serverList(),
    'network.dns.localDomains': hosts.join(','),
  });
  // The test answers Firefox's "VPN paused" dialog, as a user does: WebDriver's default
  // dismisses it, which is its "Close all tabs".
  caps.unhandledPromptBehavior = 'ignore';
  caps.acceptInsecureCerts = true;
  await browser.reloadSession(caps);
  await browser.installAddOn(fs.readFileSync(XPI).toString('base64'), true);
}

/**
 * @param {'start'|'resume'|'pause'|'stop'} action - start: the first time, with the test sign-in; resume: on again,
 *     whatever it was; pause: at the data limit; stop: the user's switch off.
 * @return {Promise<string>} The VPN's state.
 */
export const fakeVpn = (action) => inChrome((action, done) => {
  (async () => {
    const ipp = (p) => ChromeUtils.importESModule(`moz-src:///toolkit/components/ipprotection/${p}.sys.mjs`);
    const {IPProtectionService} = ipp('IPProtectionService');
    const {IPPProxyManager} = ipp('IPPProxyManager');
    if (action === 'start') {
      const {IPPAuthProvider, AUTH_ERRORS} = ipp('IPPAuthProvider');
      const {ProxyPass, ProxyUsage} = ipp('GuardianTypes');
      const {IPProtectionActivator} = ipp('IPProtectionActivator');
      for (let i = 0; i < 200 && IPProtectionService.state === 'uninitialized'; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const now = () => Math.floor(Date.now() / 1000);
      // Firefox reads a token's times, not its signature.
      const token = () => [
        'e30',
        btoa(JSON.stringify({
          sub: 't',
          aud: 'https://vpn.example/',
          iss: 't',
          iat: now(),
          nbf: now(),
          exp: now() + 3600,
        })),
        'sig',
      ].join('.');
      const reset = Temporal.Now.instant().add({hours: 24}).toString();
      const usage = (left) => new ProxyUsage('53687091200', String(left), reset);
      class TestSignIn extends IPPAuthProvider {
        exhausted = false;
        get isReady() {
          return true;
        }
        async aboutToStart() {
          return null;
        }
        async enroll() {
          return {isEnrolledAndEntitled: true, error: null};
        }
        async fetchProxyUsage() {
          return usage(this.exhausted ? 0 : 1e9);
        }
        async fetchProxyPass() {
          return this.exhausted ?
            {status: 429, error: AUTH_ERRORS.QUOTA_EXCEEDED, usage: usage(0)} :
            {status: 200, pass: new ProxyPass(token(), Temporal.Now.instant()), usage: usage(1e9)};
        }
      }
      IPProtectionActivator.setAuthProvider(new TestSignIn());
      IPProtectionService.updateState();
      await IPPProxyManager.start(true);
    } else if (action === 'resume') {
      IPProtectionService.authProvider.exhausted = false;
      if (IPPProxyManager.state !== 'active') {
        // Firefox leaves "paused" once the usage it reads has data left.
        await IPPProxyManager.refreshUsage();
        await IPPProxyManager.stop(false);
        await IPPProxyManager.start(true);
      }
    } else if (action === 'stop') {
      await IPPProxyManager.stop(true);
    } else if (action === 'pause') {
      // As at the data limit: the next token is refused (Firefox asks for one as a token ages).
      IPProtectionService.authProvider.exhausted = true;
      await IPPProxyManager.rotateProxyPass();
    }
    return IPPProxyManager.state;
  })().then(done, (e) => done(`failed: ${e}`));
}, action);

/** The user's "proxy" permission, given without its prompt. */
export const grantProxy = () => inChrome((id, done) => {
  (async () => {
    const {ExtensionPermissions} = ChromeUtils.importESModule('resource://gre/modules/ExtensionPermissions.sys.mjs');
    await ExtensionPermissions.add(id, {permissions: ['proxy'], origins: []}, WebExtensionPolicy.getByID(id).extension);
  })().then(() => done(true), (e) => done(String(e)));
}, EXTENSION_ID);
