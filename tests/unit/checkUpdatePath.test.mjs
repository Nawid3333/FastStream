import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';
import {describe, expect, it} from 'vitest';
import {checkUpdatesJson, checkXpi, download, geckoIdFromBuild, readZip, Unreachable} from '../../tools/check-update-path.mjs';

// Firefox's update check finds nothing, silently, when a link of the self-update path breaks;
// tools/check-update-path.mjs checks each.

const ID = 'thanatus@Nawid';
const REPO = 'Nawid3333/FastStream';

/**
 * A zip archive, deflated or stored, with sizes and offsets a reader can rely on (the CRC
 * is left 0; readZip does not check it).
 * @param {Object<string, string|Buffer>} entries - File name to contents.
 * @param {boolean} [deflate] - Compress the entries.
 * @return {Buffer}
 */
function zip(entries, deflate = true) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, contents] of Object.entries(entries)) {
    const raw = Buffer.from(contents);
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const manifest = (overrides = {}) => JSON.stringify({
  manifest_version: 3,
  version: '1.3.82.38',
  browser_specific_settings: {gecko: {id: ID, strict_min_version: '142.0'}},
  ...overrides,
});

const signed = (manifestJson = manifest()) => zip({
  'manifest.json': manifestJson,
  'META-INF/mozilla.rsa': 'pkcs7',
  'META-INF/cose.sig': 'cose',
});

const hashOf = (buffer) => 'sha256:' + crypto.createHash('sha256').update(buffer).digest('hex');

const entry = (xpi, overrides = {}) => ({
  version: '1.3.82.38',
  update_link: `https://github.com/${REPO}/releases/download/v1.3.82.38/abc-1.3.82.38.xpi`,
  update_hash: hashOf(xpi),
  applications: {gecko: {strict_min_version: '142.0'}},
  ...overrides,
});

const release = {id: ID, version: '1.3.82.38', repo: REPO, tag: 'v1.3.82.38'};

describe('check-update-path CLI', () => {
  const run = (body, artifact) => {
    const responses = {
      [`https://github.com/${REPO}/releases/latest/download/updates.json`]: Buffer.from(body).toString('base64'),
    };
    if (artifact) responses[entry(artifact).update_link] = artifact.toString('base64');
    const preload = `const responses = ${JSON.stringify(responses)};
      globalThis.fetch = async (url) => Object.hasOwn(responses, url) ?
        new Response(Buffer.from(responses[url], 'base64')) : new Response(null, {status: 404});`;
    const script = fileURLToPath(new URL('../../tools/check-update-path.mjs', import.meta.url));
    return spawnSync(process.execPath, [
      '--import',
      `data:text/javascript,${encodeURIComponent(preload)}`,
      script,
      REPO,
      release.tag,
    ], {encoding: 'utf8', timeout: 5000});
  };

  it.each([null, false, 0, ''])('rejects JSON %j without an update entry', (value) => {
    const result = run(JSON.stringify(value));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('updates.json has no updates for');
  });

  it('reports a JSON syntax error separately from missing metadata', () => {
    const result = run('{');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('updates.json is not JSON');
  });

  it('requires the artifact to pass its checks before reporting success', () => {
    const xpi = signed();
    const body = JSON.stringify({addons: {[ID]: {updates: [entry(xpi)]}}});
    const missing = run(body);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain('HTTP 404');
    const wrong = run(body, signed(manifest({version: '1.3.82.37'})));
    expect(wrong.status).toBe(1);
    expect(wrong.stdout).toContain('the xpi\'s hash is');
    const valid = run(body, xpi);
    expect(valid.status).toBe(0);
    expect(valid.stdout).toContain(`The update path of ${release.tag} holds`);
  });
});

describe('readZip', () => {
  it('lists the files and reads them back, deflated or stored', () => {
    for (const deflate of [true, false]) {
      const files = readZip(zip({'a.txt': 'hello', 'dir/b.json': '{"x":1}'}, deflate));
      expect([...files.keys()]).toEqual(['a.txt', 'dir/b.json']);
      expect(files.get('dir/b.json')().toString()).toBe('{"x":1}');
    }
  });

  it('says so when the file is not a zip', () => {
    expect(() => readZip(Buffer.from('<html>Not Found</html>'))).toThrow(/not a zip/);
  });
});

describe('checkUpdatesJson', () => {
  it('returns the canonical asset URL and preserves the encoded filename', () => {
    const xpi = signed();
    const assetPath = `/${REPO}/releases/download/${release.tag}/asset%20name.xpi`;
    const update = entry(xpi, {update_link: `https://GITHUB.COM:443${assetPath}`});
    const {problems, entry: found} = checkUpdatesJson({addons: {[ID]: {updates: [update]}}}, release);
    expect(problems).toEqual([]);
    expect(found.version).toBe('1.3.82.38');
    expect(found.update_link).toBe(`https://github.com${assetPath}`);
  });

  it.each([
    '',
    'nested/asset.xpi',
    'nested%2Fasset.xpi',
    'nested%5Casset.xpi',
    'asset%.xpi',
    'asset.xpi?download=1',
    'asset.xpi#fragment',
  ])('rejects a release URL with asset suffix %j', (suffix) => {
    const update = entry(signed(), {update_link: `https://github.com/${REPO}/releases/download/${release.tag}/${suffix}`});
    const {problems} = checkUpdatesJson({addons: {[ID]: {updates: [update]}}}, release);
    expect(problems[0]).toMatch(/is not a file of/);
  });

  it('reports an updates.json that offers another version or another add-on', () => {
    const xpi = signed();
    expect(checkUpdatesJson({addons: {[ID]: {updates: [entry(xpi, {version: '1.3.82.37'})]}}}, release).problems)
        .toEqual(['updates.json offers 1.3.82.37, not 1.3.82.38']);
    expect(checkUpdatesJson({addons: {'other@id': {updates: [entry(xpi)]}}}, release).problems[0])
        .toMatch(/no updates for thanatus@Nawid \(it lists: other@id\)/);
  });

  it('reports a link to another release and a hash that is not one', () => {
    const xpi = signed();
    const bad = entry(xpi, {
      update_link: `https://github.com/${REPO}/releases/download/v1.3.82.37/abc.xpi`,
      update_hash: 'md5:1234',
    });
    const {problems} = checkUpdatesJson({addons: {[ID]: {updates: [bad]}}}, release);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/is not a file of v1\.3\.82\.38/);
    expect(problems[1]).toMatch(/not a sha256 hash/);
  });
});

describe('checkXpi', () => {
  const expected = (xpi) => ({id: ID, version: '1.3.82.38', hash: hashOf(xpi), minVersion: '142.0'});

  it('passes a signed xpi of the release, with the add-on id and the hash updates.json names', () => {
    const xpi = signed();
    expect(checkXpi(xpi, expected(xpi))).toEqual([]);
  });

  it('reports a hash of another file, which Firefox refuses to install', () => {
    const xpi = signed();
    const problems = checkXpi(xpi, {...expected(xpi), hash: 'sha256:' + '0'.repeat(64)});
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Firefox refuses it/);
  });

  it('reports an xpi Mozilla did not sign', () => {
    const xpi = zip({'manifest.json': manifest()});
    const problems = checkXpi(xpi, expected(xpi));
    expect(problems).toEqual([
      expect.stringMatching(/no META-INF\/mozilla\.rsa/),
      expect.stringMatching(/no META-INF\/cose\.sig/),
    ]);
  });

  it('reports another version, another add-on id, and a different minimum Firefox', () => {
    const xpi = signed(manifest({
      version: '1.3.82.37',
      browser_specific_settings: {gecko: {id: 'other@id', strict_min_version: '150.0'}},
    }));
    const problems = checkXpi(xpi, expected(xpi));
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/version 1\.3\.82\.37, not 1\.3\.82\.38/);
    expect(problems[1]).toMatch(/add-on id is other@id/);
    expect(problems[2]).toMatch(/Firefox 142\.0 or newer, the xpi 150\.0/);
  });

  it('reports a download that is not an xpi at all', () => {
    const page = Buffer.from('<html>Not Found</html>');
    expect(checkXpi(page, expected(page))).toEqual([expect.stringMatching(/not a readable zip/)]);
  });
});

describe('geckoIdFromBuild', () => {
  it('reads the id build.mjs gives both Firefox builds', () => {
    const source = fs.readFileSync(new URL('../../build.mjs', import.meta.url), 'utf8');
    expect(geckoIdFromBuild(source)).toBe(ID);
  });

  it('refuses builds that disagree on the id', () => {
    expect(() => geckoIdFromBuild('gecko: {id: \'a@b\'} gecko: {id: \'c@d\'}')).toThrow(/one gecko id/);
  });
});

// A 5xx or rate limit is asked again and then ends as unreachable (exit 2), which the failsafe does
// not report.
describe('download', () => {
  // A fetch that gives these answers in turn (an Error is thrown), and counts the calls.
  const answers = (...list) => {
    const get = async () => {
      get.calls++;
      const next = list.shift();
      if (next instanceof Error) throw next;
      return new Response(next.body ?? null, {status: next.status});
    };
    get.calls = 0;
    return get;
  };
  const sleep = async () => {};

  it('asks again after a server error, and takes the file when it comes', async () => {
    const get = answers({status: 502}, {status: 503}, {status: 200, body: 'xpi'});
    const got = await download('https://github.com/x', {get, sleep});
    expect(got.status).toBe(200);
    expect(got.body.toString()).toBe('xpi');
    expect(get.calls).toBe(3);
  });

  it.each([[500], [502], [503], [429]])('counts %i three times over as unreachable, not as a broken link', async (status) => {
    const get = answers({status}, {status}, {status});
    await expect(download('https://github.com/x', {get, sleep})).rejects.toThrow(Unreachable);
    expect(get.calls).toBe(3);
  });

  it('counts a network failure three times over as unreachable', async () => {
    const failed = () => new TypeError('fetch failed');
    const get = answers(failed(), failed(), failed());
    await expect(download('https://github.com/x', {get, sleep})).rejects.toThrow(Unreachable);
  });

  it('returns an answer that says the file is not there at once', async () => {
    const get = answers({status: 404});
    expect(await download('https://github.com/x', {get, sleep})).toEqual({status: 404});
    expect(get.calls).toBe(1);
  });
});
