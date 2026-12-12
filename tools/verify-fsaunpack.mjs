// @ts-check
// Validates and unpacks an archive, then checks what fsaunpack/testserver.mjs serves.
// fsaunpack has its own npm lockfile: npm ci (install scripts off) installs it as it stands,
// and the paths served hold ':', '(', ')' and '*', which express reads as route syntax.
// Run with: pnpm run verify:fsaunpack   (npm ci needs network)

import assert from 'node:assert/strict';
import {execFileSync, execSync, spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as url from 'node:url';

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'fsaunpack');

execSync('npm ci --ignore-scripts --no-audit --no-fund', {cwd: dir, stdio: 'inherit'});
const expressVersion = JSON.parse(
    fs.readFileSync(path.join(dir, 'node_modules/express/package.json'), 'utf8')).version;

// An archive as FastStream writes it: length-prefixed JSON and raw response bytes.
const entries = [
  {url: 'https://cdn.example/v/master.m3u8?token=fixture', responseType: 'text', data: '#EXTM3U\n'},
  {url: 'https://cdn.example/seg(1)*:2.ts', responseType: 'arraybuffer', data: Buffer.from([0x47, 0x40, 0x11, 0x10])},
  // A second recording of the first URL: the first one is served.
  {url: 'https://cdn.example/v/master.m3u8?retry=1', responseType: 'text', data: 'the second recording\n'},
  {url: 'https://cdn.example/empty.txt', responseType: 'text', data: ''},
];

/**
 * @param {object} value
 * @param {number} [declaredSize]
 */
function headerBytes(value, declaredSize) {
  const json = Buffer.from(JSON.stringify(value));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(declaredSize ?? json.length);
  return Buffer.concat([size, json]);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fsaunpack-'));
const output = path.join(work, 'output');
const archivePath = path.join(work, 'recording.fsa');
const unpacker = path.join(dir, 'unpack.mjs');
try {
  const entryHeader = {url: entries[0].url, responseType: 'text', dataSize: 0};
  const singleEntry = headerBytes({number_of_entries: 1});
  const invalidOutput = path.join(work, 'invalid-output');
  const invalidArchives = [
    {bytes: Buffer.alloc(3), error: /Missing Archive header size/},
    {bytes: headerBytes({number_of_entries: 0}, 100), error: /Archive header exceeds/},
    {bytes: headerBytes({number_of_entries: 1}), error: /Invalid archive entry count/},
    {bytes: Buffer.concat([headerBytes({number_of_entries: '1'}), headerBytes(entryHeader)]), error: /Invalid archive entry count/},
    {bytes: Buffer.concat([singleEntry, headerBytes(entryHeader, 1000)]), error: /Entry 0 header exceeds/},
    ...[-1, '0', 1].map((dataSize) => ({
      bytes: Buffer.concat([singleEntry, headerBytes({...entryHeader, dataSize})]),
      error: /Invalid data size for entry 0/,
    })),
  ];
  for (const {bytes, error} of invalidArchives) {
    fs.writeFileSync(archivePath, bytes);
    const result = spawnSync(process.execPath, [unpacker, archivePath, invalidOutput], {encoding: 'utf8', timeout: 5000});
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.deepEqual(fs.existsSync(invalidOutput) ? fs.readdirSync(invalidOutput) : [], []);
  }

  fs.writeFileSync(archivePath, Buffer.concat([
    headerBytes({version: 1, number_of_entries: entries.length}),
    ...entries.flatMap(({data, ...entry}) => {
      const payload = Buffer.from(data);
      return [headerBytes({...entry, dataSize: payload.length}), payload];
    }),
  ]));
  execFileSync(process.execPath, [unpacker, archivePath, output], {timeout: 5000});
} catch (error) {
  fs.rmSync(work, {recursive: true, force: true});
  throw error;
}

/** @return {?string} A non-loopback IPv4 address of this machine, if any. */
function notLoopbackAddress() {
  const found = Object.values(os.networkInterfaces()).flat()
      .find((address) => address && (address.family === 'IPv4' || (/** @type {string|number} */ (address.family)) === 4) && !address.internal);
  return found ? found.address : null;
}

/**
 * Whether a TCP connection to the address and port is accepted within 3 s.
 * @param {string} host
 * @param {number} port
 * @return {Promise<boolean>}
 */
function reachable(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, host);
    /** @param {boolean} answer */
    const done = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(3000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const port = await new Promise((resolve, reject) => {
  const probe = net.createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const {port: free} = /** @type {import('node:net').AddressInfo} */ (probe.address());
    probe.close(() => resolve(free));
  });
});

const playbackOrigin = 'https://player.example';
const server = spawn(process.execPath, [path.join(dir, 'testserver.mjs')], {
  cwd: work,
  env: {...process.env, PORT: String(port), REPLAY_ORIGIN: playbackOrigin},
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (chunk) => log += chunk);
server.stderr.on('data', (chunk) => log += chunk);

const failures = [];
try {
  await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the server did not start within 20 s')), 20000);
    server.once('exit', (code) => reject(new Error(`the server exited with code ${code}`)));
    const check = () => /^Private replay base URL: .+\r?$/m.test(log) ? (clearTimeout(timer), resolve()) : setTimeout(check, 100);
    check();
  }));

  const host = `http://127.0.0.1:${port}`;
  const base = log.match(/^Private replay base URL: (\S+)\r?$/m)?.[1];
  if (!base || new URL(base).origin !== host || !/^\/[a-f0-9]{64}\/$/.test(new URL(base).pathname)) {
    throw new Error('Missing or invalid private replay base URL');
  }

  /**
   * @param {string} pathname - Resolved against the replay base by default.
   * @param {RequestInit} [options]
   * @param {string} [requestBase]
   */
  const get = async (pathname, options, requestBase = base) => {
    const response = await fetch(new URL(pathname, requestBase), options);
    return {
      status: response.status,
      cors: response.headers.get('access-control-allow-origin'),
      vary: response.headers.get('vary'),
      cacheControl: response.headers.get('cache-control'),
      rateLimit: response.headers.get('ratelimit-policy'),
      body: Buffer.from(await response.arrayBuffer()),
    };
  };
  /**
   * @param {string} pathname
   * @param {number} status
   * @param {{body?: string|Buffer, cors?: string|null, request?: RequestInit, base?: string}} [options]
   */
  const expect = async (pathname, status, {body, cors = null, request, base: requestBase} = {}) => {
    const got = await get(pathname, request, requestBase);
    if (got.status !== status) failures.push(`${pathname}: HTTP ${got.status}, expected ${status}`);
    if (body !== undefined && !got.body.equals(Buffer.from(body))) failures.push(`${pathname}: unexpected body`);
    if (got.cors !== cors) failures.push(`${pathname}: Access-Control-Allow-Origin is ${got.cors}, expected ${cors}`);
    return got;
  };
  const trusted = {headers: {Origin: playbackOrigin}};
  const untrusted = {headers: {Origin: 'https://player.example.invalid'}};
  const manifest = 'v/master.m3u8';
  await expect(manifest, 404, {body: 'Not Found', base: host, request: trusted});
  await expect(manifest, 404, {body: 'Not Found', base: `${host}/${'0'.repeat(64)}/`});
  await expect(manifest, 403, {body: 'Forbidden', request: untrusted});
  await expect(manifest, 403, {body: 'Forbidden', request: {headers: {Origin: 'null'}}});
  await expect(manifest, 200, {body: entries[0].data});
  const served = await expect(`${manifest}?retry=1`, 200, {body: entries[0].data, cors: playbackOrigin, request: trusted});
  if (served.vary !== 'Origin' || served.cacheControl !== 'no-store') {
    failures.push('expected Vary: Origin and Cache-Control: no-store');
  }
  const segment = '../seg(1)*:2.ts';
  const manifestUrl = new URL(manifest, base).href;
  await expect(segment, 200, {body: entries[1].data, base: manifestUrl});
  await expect(segment, 206, {
    body: Buffer.from(entries[1].data).subarray(0, 2),
    request: {headers: {Origin: playbackOrigin, Range: 'bytes=0-1'}},
    cors: playbackOrigin,
    base: manifestUrl,
  });
  await expect(manifest, 200, {body: '', request: {method: 'HEAD'}});
  await expect(manifest, 404, {body: '', base: host, request: {method: 'HEAD'}});
  await expect('not-recorded.ts', 404);
  await expect('empty.txt', 200, {body: entries[3].data});

  // Every request goes through the rate limiter (CodeQL's js/missing-rate-limiting).
  if (!served.rateLimit) failures.push('no RateLimit-Policy header, so no rate limiter');

  // Only this machine reaches it: an archive's manifests can hold a CDN's tokens.
  const outside = notLoopbackAddress();
  if (outside && await reachable(outside, port)) {
    failures.push(`the server answers on ${outside}, not only on 127.0.0.1`);
  }
} catch (e) {
  failures.push(/** @type {Error} */ (e).message);
} finally {
  // Windows keeps a running process's files; remove them once it is gone.
  const exited = server.exitCode !== null || server.signalCode !== null ? Promise.resolve() : new Promise((resolve) => server.once('exit', resolve));
  server.kill();
  await exited;
  fs.rmSync(work, {recursive: true, force: true});
}

if (failures.length) {
  const details = `${failures.join('\n  ')}\nserver output:\n${log}`.replace(/\/[a-f0-9]{64}\//g, '/[redacted]/');
  console.error(`fsaunpack, express ${expressVersion}:\n  ${details}`);
  process.exit(1);
}
console.log(`fsaunpack, express ${expressVersion}: the test server serves a recorded archive.`);
