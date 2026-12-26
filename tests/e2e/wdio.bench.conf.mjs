// A/B benchmark of two web builds of the player, in the e2e Firefox (tests/e2e/bench/).
//   node tools/bench-ab.mjs --a <git ref> [--b <git ref>] [--rounds N]
// Each build gets its own server; both run in one browser in ABBA order. BENCH_RATE_MBIT /
// BENCH_TTFB_MS slow the line.
// Writes logs/bench/ab-<time>.json and .md; fails only when a scenario cannot run, never on a
// number.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import path from 'node:path';
import * as url from 'node:url';

import {config as base} from './wdio.conf.mjs';
import {ensureFixtures} from './buildFixtures.mjs';
import {listenOrStop} from './listen-or-stop.mjs';
import {loopedPlaylist} from './loopedPlaylist.mjs';
import {ensureMp4Fixture} from './mp4Fixture.mjs';
import {byteRange, decodePath, resolveInside} from './serveFile.mjs';
import {BENCH_MEDIA_HOSTS, BENCH_PORTS, bench} from './bench/settings.mjs';
import {selfSignedCert} from './bench/selfSignedCert.mjs';

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));
const fixturesDir = path.join(__dirname, 'fixtures');

for (const [name, dir] of Object.entries(bench.dirs)) {
  if (!dir || !fs.existsSync(path.join(dir, 'player', 'index.html'))) {
    throw new Error(`BENCH_${name}_DIR must name a web build (a built/web folder); got ${dir}. Run tools/bench-ab.mjs.`);
  }
}
const {rateMbit, ttfbMs, jitterMs, jitterFactor, connMbit, dropPct, hangPct, mutePct, maxConn, http2: overHttp2} = bench.line;
// The longest a silent answer (BENCH_HANG_PCT, BENCH_MUTE_PCT) keeps its connection open, if the client does not give up first.
const HANG_MS = 5 * 60 * 1000;
// BENCH_TRACE=1: the media requests' trace (benchServer), in logs/bench.
const traceFile = process.env.BENCH_TRACE === '1' ?
  path.join(__dirname, '..', '..', 'logs', 'bench', `trace-${new Date().toISOString().replaceAll(':', '-')}.jsonl`) : null;
if (traceFile) fs.mkdirSync(path.dirname(traceFile), {recursive: true});
/** @type {Map<string, number>} How many media requests each address and port had. */
const traceCounts = new Map();

/**
 * A DASH manifest as long as a scenario needs: the dash-template fixture's Period after Period.
 * @param {number} seconds - Rounded up to whole Periods.
 * @param {string} run - Already URL-encoded.
 * @return {string}
 */
function loopedManifest(seconds, run) {
  const fixture = fs.readFileSync(path.join(fixturesDir, 'dash-template', 'manifest.mpd'), 'utf8');
  const period = fixture.slice(fixture.indexOf('<Period'), fixture.indexOf('</Period>') + '</Period>'.length);
  // What it changes must be there as written: a changed fixture would otherwise give a wrong
  // manifest without a word.
  for (const text of [
    '<Period id="0" start="PT0.0S">',
    'mediaPresentationDuration="PT9.0S"',
    'initialization="init-stream',
    'media="chunk-stream',
    '.m4s"',
  ]) {
    if (!period.includes(text) && !fixture.includes(text)) throw new Error(`looped.mpd: the dash-template fixture has no ${text}`);
  }
  const count = Math.ceil(seconds / 9);
  const periods = [];
  for (let p = 0; p < count; p++) {
    periods.push(period.replace('<Period id="0" start="PT0.0S">', `<Period id="${p}" start="PT${p * 9}.0S" duration="PT9.0S">`)
        .replaceAll('initialization="init-stream', 'initialization="dash-template/init-stream')
        .replaceAll('media="chunk-stream', 'media="dash-template/chunk-stream')
        .replaceAll('.m4s"', `.m4s?run=${run}&amp;p=${p}"`));
  }
  const head = fixture.slice(0, fixture.indexOf('<Period'))
      .replace('mediaPresentationDuration="PT9.0S"', `mediaPresentationDuration="PT${count * 9}.0S"`);
  return `${head}${periods.join('\n')}\n</MPD>\n`;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.m4a': 'audio/mp4',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.mpd': 'application/dash+xml',
  '.vtt': 'text/vtt',
  '.webm': 'video/webm',
};

/**
 * A line: a byte goes out no sooner than the line's rate allows after the bytes before it.
 * @param {number} mbit - Megabits a second; 0 for no limit.
 * @param {number} [jitter] - Every so many ms the rate switches between full and `factor` of it (0: steady).
 * @param {number} [factor]
 * @return {(bytes: number, since?: number) => number}
 */
function paceLine(mbit, jitter = 0, factor = 1) {
  let freeAt = 0;
  const bytesPerMs = mbit * 1e6 / 8 / 1000;
  const slow = Math.max(factor, 0.01);
  return (bytes, since = 0) => {
    const now = performance.now();
    if (!mbit) return now;
    const start = Math.max(now, freeAt);
    const rate = jitter && Math.floor((start - since) / jitter) % 2 === 1 ? bytesPerMs * slow : bytesPerMs;
    freeAt = start + bytes / rate;
    return freeAt;
  };
}

/** @type {Map<string, number>} How often each media request was asked for, per run (cutAt). */
const asked = new Map();

/**
 * Where an answer stops part-way: cut (BENCH_DROP_PCT), or silent with its connection left open
 * (BENCH_HANG_PCT), from before its headers on (BENCH_MUTE_PCT). The same requests for both builds, first ask only,
 * by the range's end; one draw for all, so each gets its share exactly and no answer is two of them.
 * @param {string} rel
 * @param {URLSearchParams} params
 * @param {{start: number, end: number}} range
 * @return {{at: number, hang: boolean, mute?: boolean}}
 */
function cutAt(rel, params, range) {
  const none = {at: Infinity, hang: false};
  if ((!dropPct && !hangPct && !mutePct) || /\.(m3u8|mpd)$/.test(rel)) return none;
  const run = params.get('run') || '';
  const rest = new URLSearchParams(params);
  rest.delete('run');
  const key = `${rel}?${rest}|${range.end}`;
  const count = (asked.get(`${run}|${key}`) || 0) + 1;
  asked.set(`${run}|${key}`, count);
  const hash = crypto.createHash('sha1').update(key).digest();
  if (count > 1) return none;
  const draw = hash.readUInt16BE(0) % 1000;
  const cut = draw < dropPct * 10;
  const hang = !cut && draw < (dropPct + hangPct) * 10;
  if (!cut && !hang && draw < (dropPct + hangPct + mutePct) * 10) return {...none, mute: true};
  if (!cut && !hang) return none;
  // Somewhere from a tenth to nine tenths in.
  return {at: range.start + Math.floor((range.end - range.start + 1) * (0.1 + (hash.readUInt16BE(2) % 800) / 1000)), hang};
}

/**
 * Sends a file, or part of it, in 64 KiB pieces at the line's rate.
 * @param {http.ServerResponse} res
 * @param {string} file
 * @param {{start: number, end: number}} range
 * @param {(bytes: number) => number} line
 * @param {number} ttfb - How long the first byte is held back, in ms.
 * @param {{cut?: number, hang?: boolean, capMbit?: number}} [media] - hang: from the cut on the answer is silent
 *   and its connection stays open, until the client gives up (or HANG_MS pass).
 */
function sendPaced(res, file, {start, end}, line, ttfb, {cut = Infinity, hang = false, capMbit = 0} = {}) {
  const fd = fs.openSync(file, 'r');
  let at = start;
  // The cap per connection: this answer's own line beside the shared one.
  const own = paceLine(capMbit);
  // An HTTP/2 answer has no `destroyed` of its own: its stream has.
  const gone = () => !!(res.destroyed || res.stream?.destroyed);
  const next = () => {
    if (!gone() && at >= cut && at <= end) {
      // Cut at the chosen byte's piece, after what came before it has gone out.
      fs.closeSync(fd);
      if (hang) {
        const ending = setTimeout(() => res.destroy(), HANG_MS);
        res.once('close', () => clearTimeout(ending));
        return;
      }
      res.destroy();
      return;
    }
    if (gone() || at > end) {
      fs.closeSync(fd);
      if (!gone()) res.end();
      return;
    }
    const piece = Buffer.alloc(Math.min(65536, end - at + 1, cut - at));
    fs.readSync(fd, piece, 0, piece.length, at);
    at += piece.length;
    setTimeout(() => {
      if (gone()) {
        fs.closeSync(fd);
        return;
      }
      if (at >= cut) {
        // The last piece before the cut: cut once it has been handed to the connection.
        res.write(piece, () => next());
      } else {
        res.write(piece) ? next() : res.once('drain', next);
      }
    }, Math.max(line(piece.length), own(piece.length)) - performance.now());
  };
  setTimeout(next, ttfb);
}

/**
 * What a build's servers answer: the build's files and the fixtures, with Range.
 * @param {string} buildDir
 * @return {(req: any, res: any) => void} For node:http and node:http2's compatibility API alike.
 */
function benchHandler(buildDir) {
  const line = paceLine(rateMbit, jitterMs, jitterFactor);
  /** @type {Set<string>} The runs this server has seen. */
  const runsSeen = new Set();
  let answering = 0;
  // When the run going on started (paceLine's pattern starts with it).
  let lineSince = performance.now();
  return (req, res) => {
    // BENCH_TRACE=1: each media request's start and end, only what the server knows itself (no
    // request data in files).
    if (!protocolSaid && req.url.startsWith('/fixtures/')) {
      protocolSaid = true;
      console.log(`Media over HTTP/${req.httpVersion}`);
    }
    if (traceFile && req.url.startsWith('/fixtures/')) {
      const socket = req.socket;
      const where = `${socket.localAddress}:${socket.localPort}`;
      // wdio loads this file in each of its processes; the servers run in one of them.
      if (traceCounts.size === 0) console.log(`Trace: ${traceFile}`);
      const count = (traceCounts.get(where) || 0) + 1;
      traceCounts.set(where, count);
      const entry = {where, kind: req.url.includes('.m3u8') ? 'playlist' : 'segment', count};
      fs.appendFileSync(traceFile, JSON.stringify({at: Date.now(), event: 'start', ...entry}) + '\n');
      res.on('close', () => fs.appendFileSync(traceFile,
          JSON.stringify({at: Date.now(), event: res.writableFinished ? 'end' : 'cut', ...entry}) + '\n'));
    }
    const rel = decodePath(req.url.split('?')[0].split('#')[0]);
    if (rel === null) {
      res.writeHead(400);
      return res.end();
    }
    // A video as long as a scenario needs, at a film's bitrate: the hls-ts segments over and over,
    // the run's name in each.
    if (rel === '/fixtures/looped.m3u8') {
      const query = new URL(req.url, 'http://localhost').searchParams;
      const seconds = Math.min(Math.max(Number(query.get('seconds')) || 90, 9), 3600);
      const run = encodeURIComponent(query.get('run') || '');
      res.writeHead(200, {'Content-Type': MIME['.m3u8'], 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'});
      return res.end(loopedPlaylist(seconds, '/fixtures/hls-ts/', {unique: true}).replaceAll('?i=', `?run=${run}&i=`));
    }
    // The same for DASH: the dash-template fixture's 9 s Period after Period (loopedManifest).
    if (rel === '/fixtures/looped.mpd') {
      const query = new URL(req.url, 'http://localhost').searchParams;
      const seconds = Math.min(Math.max(Number(query.get('seconds')) || 90, 9), 3600);
      const run = encodeURIComponent(query.get('run') || '');
      res.writeHead(200, {'Content-Type': MIME['.mpd'], 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'});
      return res.end(loopedManifest(seconds, run));
    }
    const fromFixtures = rel.startsWith('/fixtures/');
    const abs = resolveInside(fromFixtures ? fixturesDir : buildDir, fromFixtures ? rel.slice('/fixtures'.length) : rel);
    if (abs === null || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404);
      return res.end();
    }
    const size = fs.statSync(abs).size;
    const headers = {
      'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    const range = byteRange(req.headers.range, size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, {'Content-Range': `bytes */${size}`});
      return res.end();
    }
    // Only the media goes over the slow line: the player's own files come at once, as from the
    // extension's package.
    // A run starts its line's pattern (paceLine): the first request a server sees with a run's
    // name (its manifest or file; a playlist's segments carry none, and come from the run going on).
    const run = new URL(req.url, 'http://localhost').searchParams.get('run');
    if (fromFixtures && run && !runsSeen.has(run)) {
      runsSeen.add(run);
      lineSince = performance.now();
    }
    const since = lineSince;
    const pace = fromFixtures ? (/** @type {number} */ bytes) => line(bytes, since) : () => performance.now();
    const span = range || {start: 0, end: size - 1};
    if (fromFixtures && maxConn) {
      if (answering >= maxConn) {
        res.writeHead(503, {'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store'});
        return res.end();
      }
      answering++;
      res.once('close', () => answering--);
    }
    const stop = fromFixtures ? cutAt(rel, new URL(req.url, 'http://localhost').searchParams, span) : null;
    if (stop?.mute) {
      const ending = setTimeout(() => res.destroy(), HANG_MS);
      return res.once('close', () => clearTimeout(ending));
    }
    const media = stop ? {cut: stop.at, hang: stop.hang, capMbit: connMbit} : {};
    if (range) {
      res.writeHead(206, {...headers, 'Content-Range': `bytes ${range.start}-${range.end}/${size}`, 'Content-Length': range.end - range.start + 1});
      return sendPaced(res, abs, range, pace, fromFixtures ? ttfbMs : 0, media);
    }
    res.writeHead(200, {...headers, 'Content-Length': size});
    sendPaced(res, abs, span, pace, fromFixtures ? ttfbMs : 0, media);
  };
}

let protocolSaid = false;
/** @type {Array<http.Server|http2.Http2SecureServer>} */
const servers = [];
/** @type {Set<http2.ServerHttp2Session>} Open HTTP/2 sessions, ended with the run. */
const sessions = new Set();
/** @type {Set<import('node:tls').TLSSocket>} Its connections, HTTP/1.1 ones too (no session for those), ended with the run. */
const sockets = new Set();
/** @type {?{key: string, cert: string}} */
let tls = null;

/**
 * A server for a handler: HTTP/1.1, or with BENCH_HTTP2 HTTP/2 over TLS (HTTP/1.1 to a client
 * that asks for it), with a certificate made for this run.
 * @param {(req: any, res: any) => void} handler
 * @return {http.Server|http2.Http2SecureServer}
 */
function makeServer(handler) {
  if (!overHttp2) return http.createServer(handler);
  tls ??= selfSignedCert({ips: ['127.0.0.1', ...BENCH_MEDIA_HOSTS], dnsNames: ['localhost']});
  const server = http2.createSecureServer({...tls, allowHTTP1: true}, handler);
  server.on('session', (session) => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
  });
  server.on('secureConnection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return server;
}

export const config = {
  ...base,
  specs: [path.join(__dirname, 'bench', '*.bench.mjs')],
  // A number is no flake: never run again.
  specFileRetries: 0,
  onWorkerEnd: undefined,
  baseUrl: bench.origins.A,
  // The HTTP/2 servers' certificate is made for the run and signed by nobody.
  capabilities: base.capabilities.map((capability) => (overHttp2 ? {...capability, acceptInsecureCerts: true} : capability)),
  mochaOpts: {...base.mochaOpts, timeout: 60 * 60 * 1000},
  onPrepare: async function() {
    await ensureMp4Fixture();
    await ensureFixtures();
    fs.mkdirSync(bench.out, {recursive: true});
    for (const name of /** @type {const} */ (['A', 'B'])) {
      const handler = benchHandler(bench.dirs[name]);
      const server = makeServer(handler);
      servers.push(server);
      await new Promise((resolve) => listenOrStop(server, BENCH_PORTS[name], resolve));
      // The same server under other hosts' names, on the same line (the tabs scenario: a
      // video host of its own for each tab, as tabs on different sites have).
      for (const host of BENCH_MEDIA_HOSTS) {
        const other = makeServer(handler);
        servers.push(other);
        await new Promise((resolve) => {
          other.on('error', (error) => {
            console.error(`
The test server on ${host}:${BENCH_PORTS[name]} failed: ${error.message}
`);
            process.exit(1);
          });
          other.listen(BENCH_PORTS[name], host, () => resolve(undefined));
        });
      }
    }
  },
  beforeTest: undefined,
  afterTest: undefined,
  onComplete: function() {
    for (const session of sessions) session.destroy();
    for (const socket of sockets) socket.destroy();
    return Promise.all(servers.map((server) => new Promise((resolve) => {
      if ('closeAllConnections' in server) server.closeAllConnections();
      server.close(resolve);
    })));
  },
};
