// @ts-check
// Validates and unpacks an archive, then checks what fsaunpack/testserver.mjs serves.
// The paths served hold ':', '(', ')' and '*', which express reads as route syntax.
// Run with: pnpm run verify:fsaunpack

import {spawn, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import * as url from 'node:url';

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'fsaunpack');

// Until 2026-12-31 fsaunpack had packages of its own; testserver.mjs would take these.
if (fs.existsSync(path.join(dir, 'node_modules'))) {
  console.error('fsaunpack/node_modules is left from before: delete it. The packages are those of package.json now.');
  process.exit(1);
}
const expressVersion = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/express/package.json'), 'utf8')).version;

// An archive as FastStream writes it: length-prefixed JSON and raw response bytes.
const entries = [
  {url: 'https://cdn.example/v/master.m3u8', responseType: 'text', data: '#EXTM3U\n'},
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
/** @type {string[]} */
const failures = [];

/**
 * @param {Buffer[]} parts
 * @return {import('node:child_process').SpawnSyncReturns<string>}
 */
function unpack(...parts) {
  fs.rmSync(output, {recursive: true, force: true});
  fs.writeFileSync(archivePath, Buffer.concat(parts));
  return unpackFile(path.basename(archivePath));
}

/**
 * @param {string} file
 * @return {import('node:child_process').SpawnSyncReturns<string>}
 */
function unpackFile(file) {
  return spawnSync(process.execPath, [path.join(dir, 'unpack.mjs'), file], {cwd: work, encoding: 'utf8', timeout: 5000});
}

const one = headerBytes({number_of_entries: 1});
const entryHeader = {url: entries[0].url, responseType: 'text', dataSize: 0};
/** @type {Array<[string, RegExp, Buffer[]]>} */
const damaged = [
  ['no header size', /header exceeds/, [Buffer.alloc(3)]],
  ['a header longer than the file', /header exceeds/, [headerBytes({number_of_entries: 0}, 100)]],
  ['fewer entries than the header says', /header exceeds/, [one]],
  // -84 leads back to the entry's own header, which would be written again for every entry announced.
  ...[-84, '0', 1].map((dataSize) => /** @type {[string, RegExp, Buffer[]]} */ (
    [`dataSize ${JSON.stringify(dataSize)}`, /Entry 0: invalid data size/, [one, headerBytes({...entryHeader, dataSize})]])),
];
for (const [what, error, parts] of damaged) {
  const {status, stderr} = unpack(...parts);
  if (status !== 1 || !error.test(stderr)) failures.push(`an archive with ${what}: exit ${status}, ${stderr}`);
}

for (const file of [path.join('..', 'recording.fsa'), path.join(dir, 'unpack.mjs'), '']) {
  const {status, stderr} = unpackFile(file);
  if (status !== 1 || !/Name an archive in the folder/.test(stderr)) failures.push(`an archive elsewhere (${file}): exit ${status}, ${stderr}`);
}

const unpacked = unpack(headerBytes({version: 1, number_of_entries: entries.length}), ...entries.flatMap(({data, ...entry}) => {
  const payload = Buffer.from(data);
  return [headerBytes({...entry, dataSize: payload.length}), payload];
}));
if (unpacked.status !== 0) failures.push(`unpack.mjs: exit ${unpacked.status}, ${unpacked.stderr}`);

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

try {
  await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the server did not start within 20 s')), 20000);
    server.once('exit', (code) => reject(new Error(`the server exited with code ${code}`)));
    const check = () => /Listening on port/.test(log) ? (clearTimeout(timer), resolve()) : setTimeout(check, 100);
    check();
  }));

  /**
   * @param {string} pathname
   * @param {string} [host] - The Host header, when not the address asked. fetch does not let it be set.
   * @return {Promise<{status: number|undefined, headers: import('node:http').IncomingHttpHeaders, body: Buffer}>}
   */
  const get = (pathname, host = `127.0.0.1:${port}`) => new Promise((resolve, reject) => {
    http.get({host: '127.0.0.1', port, path: pathname, headers: {host}}, (response) => {
      /** @type {Buffer[]} */
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)}));
    }).on('error', reject);
  });
  /**
   * @param {string} pathname
   * @param {number} status
   * @param {string|Buffer} [body] - Left out when only the status is checked.
   */
  const expect = async (pathname, status, body) => {
    const got = await get(pathname);
    if (got.status !== status) failures.push(`${pathname}: HTTP ${got.status}, expected ${status}`);
    if (body === undefined) return;
    if (!got.body.equals(Buffer.from(body))) failures.push(`${pathname}: served ${JSON.stringify(got.body.toString())}`);
    // Only the named page may read a recording, not every site open in the browser.
    const cors = got.headers['access-control-allow-origin'];
    if (cors !== playbackOrigin) failures.push(`${pathname}: Access-Control-Allow-Origin is ${cors}, expected ${playbackOrigin}`);
  };
  await expect('/v/master.m3u8', 200, entries[0].data);
  await expect('/seg(1)*:2.ts', 200, entries[1].data);
  await expect('/empty.txt', 200, entries[3].data);
  await expect('/not-recorded.ts', 404);

  const rebound = await get('/v/master.m3u8', `rebound.example:${port}`);
  if (rebound.status !== 403) failures.push(`a request for another host name: HTTP ${rebound.status}, expected 403`);

  // Every request goes through the rate limiter (CodeQL's js/missing-rate-limiting).
  const limited = await get('/v/master.m3u8');
  if (!limited.headers['ratelimit-policy']) failures.push('/v/master.m3u8: no RateLimit-Policy header, so no rate limiter');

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
  console.error(`fsaunpack, express ${expressVersion}:\n  ${failures.join('\n  ')}\nserver output:\n${log}`);
  process.exit(1);
}
console.log(`fsaunpack, express ${expressVersion}: the test server serves a recorded archive.`);
