import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {expect, it} from 'vitest';

const script = path.resolve(import.meta.dirname, '../../tools/find-base.mjs');

it('ranks the candidates it can read and skips one that unpacks to more than any library', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'find-base-'));
  const source = 'const label = "café";';
  fs.writeFileSync(path.join(dir, 'vendored.mjs'), source);
  const bomb = zlib.gzipSync(source + ' '.repeat(9 * 1024 * 1024));
  const server = http.createServer((req, res) => {
    if (req.url === '/bomb.js') res.writeHead(200, {'content-encoding': 'gzip'}).end(bomb);
    else res.end(`// a comment\n${source}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const child = spawn(process.execPath, [script, path.join(dir, 'vendored.mjs'), `${base}/bomb.js`, `${base}/same.js`]);
    let out = '';
    child.stdout.on('data', (d) => out += d);
    child.stderr.on('data', (d) => out += d);
    const status = await new Promise((resolve) => child.on('close', resolve));
    expect(status, out).toBe(0);
    expect(out).toMatch(/bomb\.js\s+unreadable: larger than/);
    expect(out).toMatch(/same\.js\s+ast.*<-- EXACT/);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, {recursive: true, force: true});
  }
}, 30000);
