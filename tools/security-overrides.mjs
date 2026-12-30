// @ts-check

// PLAN and VERIFY of security-overrides: due Dependabot alerts become pnpm-workspace.yaml override floors,
// and the new lockfiles are checked. Pure string/data logic: the workflow does gh, git and the install.

/** name -> set of distinct registry versions of one package in a lockfile.
 * @typedef {Map<string, Set<string>>} VersionMap */

/** A predicate over released x.y.z versions (the only operand form GitHub ranges use).
 * @typedef {(version: string) => boolean} RangePredicate */

/** One Dependabot alert, exactly as the repository alerts API returns it.
 * @typedef {{
 *   number: number,
 *   created_at?: string,
 *   state?: string,
 *   dependency: { manifest_path: string, package: { ecosystem?: string, name: string }, scope?: string },
 *   security_advisory: { ghsa_id: string, severity: string, summary: string },
 *   security_vulnerability: {
 *     package?: { ecosystem?: string, name: string },
 *     vulnerable_version_range: string,
 *     first_patched_version?: { identifier?: string } | null,
 *   },
 * }} Alert */

/** One override floor to add, raise or keep.
 * @typedef {{
 *   name: string,
 *   selector: string,
 *   floor: string,
 *   alerts: number[],
 *   action: 'add' | 'raise' | 'none',
 *   from?: string,
 * }} Floor */

/** A declined alert and why: it moves to the issue route and automation never retries it.
 * @typedef {{ alert: number, reason: string }} Decline */

/** @typedef {{ floors: Floor[], declined: Decline[] }} Plan */

/** @typedef {{ key: string, value: string, line: number, raw: string, valueStart: number }} WorkspaceEntry */

/** @typedef {{ start: number, end: number }} WorkspaceSection */

const XYZ_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const CARET_RE = /^\^\d+\.\d+\.\d+$/;
const NUMERIC_RE = /^\d+$/;
// An npm name, scoped or not, with an optional @major: all a generated key may be.
const SELECTOR_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*(?:@\d+)?$/;
const NAMED_PROTOCOL_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * @param {string} version
 * @returns {{ major: number, minor: number, patch: number, pre: string[] | null } | null}
 */
function splitVersion(version) {
  const m = SEMVER_RE.exec(version);
  if (!m) return null;
  // Pre kept as identifiers: prerelease precedence decides caret satisfaction.
  return {major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ? m[4].split('.') : null};
}

/** Bare x.y.z or throw: ranges and floors only speak releases.
 * @param {string} version
 * @returns {[number, number, number]} */
function parseXyz(version) {
  const m = XYZ_RE.exec(version);
  if (!m) throw new Error(`not an x.y.z version: '${version}'`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** @param {[number, number, number]} a @param {[number, number, number]} b @returns {number} */
function cmpTriples(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Semver precedence: numeric triple first, then prerelease identifiers; a release outranks its own prerelease.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function cmpVersions(a, b) {
  const pa = splitVersion(a);
  const pb = splitVersion(b);
  if (!pa || !pb) throw new Error(`cannot compare versions '${a}' and '${b}'`);
  const c = cmpTriples([pa.major, pa.minor, pa.patch], [pb.major, pb.minor, pb.patch]);
  if (c !== 0) return c;
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = NUMERIC_RE.test(x);
    const ny = NUMERIC_RE.test(y);
    if (nx && ny) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (nx !== ny) {
      return nx ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/**
 * npm caret semantics for a concrete `^floorBase`; an unparseable version never satisfies (fail closed).
 * @param {string} version
 * @param {string} floorBase - bare 'x.y.z', the '^' already stripped
 * @returns {boolean}
 */
function satisfiesCaret(version, floorBase) {
  const v = splitVersion(version);
  const f = splitVersion(floorBase);
  if (!v || !f) return false;
  if (cmpVersions(version, floorBase) < 0) return false;
  if (f.major > 0) return v.major === f.major;
  if (f.minor > 0) return v.major === 0 && v.minor === f.minor;
  return v.major === 0 && v.minor === 0 && v.patch === f.patch;
}

/**
 * Strips one matching pair of single or double quotes (YAML allows both).
 * @param {string} s
 * @returns {string}
 */
function unquote(s) {
  if (s.length >= 2 && (s[0] === `'` || s[0] === '"') && s.endsWith(s[0])) return s.slice(1, -1);
  return s;
}

/**
 * The block from a column-0 `name:` line to the next line starting with a non-space, non-# character.
 * @param {string[]} lines
 * @param {string} name
 * @returns {WorkspaceSection | null}
 */
function findSection(lines, name) {
  const headerRe = new RegExp(`^${name}:\\s*$`);
  const start = lines.findIndex((l) => headerRe.test(l));
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !/^[^\s#]/.test(lines[end])) end++;
  return {start, end};
}

/**
 * Entries of a flat block: exactly-2-space `key: value` lines. Any other shape throws with its line number:
 * a skipped entry could hide an override that governs the next run's decision.
 * @param {string[]} lines
 * @param {WorkspaceSection} section
 * @returns {WorkspaceEntry[]}
 */
function parseEntries(lines, section) {
  /** @type {WorkspaceEntry[]} */
  const out = [];
  for (let i = section.start + 1; i < section.end; i++) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    const indent = line.length - line.trimStart().length;
    if (indent !== 2) throw new Error(`pnpm-workspace.yaml line ${i + 1}: entry is not indented exactly 2 spaces`);
    const idx = line.search(/:\s|:$/);
    if (idx === -1) throw new Error(`pnpm-workspace.yaml line ${i + 1}: cannot read entry '${line.trim()}'`);
    const valueStart = idx + (line[idx + 1] === ' ' ? 2 : 1);
    const key = unquote(line.slice(2, idx));
    if (out.some((entry) => entry.key === key)) {
      throw new Error(`pnpm-workspace.yaml line ${i + 1}: '${key}' is there twice; which one pnpm takes is not ours to guess`);
    }
    out.push({
      key,
      value: unquote(line.slice(valueStart).replace(/\s+$/, '')),
      line: i,
      raw: line,
      valueStart,
    });
  }
  return out;
}

/**
 * Generated keys are plain-safe YAML but for a leading `@`: scoped ones get the single quotes pnpm writes.
 * @param {string} selector
 * @returns {string}
 */
function keyToText(selector) {
  return selector.startsWith('@') ? `'${selector}'` : selector;
}

/** @param {VersionMap} map @param {string} name @param {string} version */
function addVersion(map, name, version) {
  let set = map.get(name);
  if (!set) map.set(name, (set = new Set()));
  set.add(version);
}

/**
 * pnpm 12 writes a bookkeeping YAML document before the main one: the last document with `packages:` wins.
 * @param {string} lockText
 * @returns {string[]}
 */
function selectLockDocument(lockText) {
  /** @type {string[][]} */
  const docs = [[]];
  for (const line of lockText.split('\n')) {
    if (/^---\s*$/.test(line)) docs.push([]);
    else docs[docs.length - 1].push(line);
  }
  const main = docs.filter((d) => d.some((l) => /^packages:\s*$/.test(l))).pop();
  if (!main) throw new Error('pnpm-lock.yaml: no document carries a `packages:` section');
  return main;
}

/**
 * Raw keys of one lockfile section: 2-space `key:` lines until the next column-0 key.
 * An unreadable entry line throws: a dropped key would hide a vulnerable version.
 * @param {string[]} docLines
 * @param {string} header
 * @returns {string[]}
 */
function lockSectionKeys(docLines, header) {
  const headerRe = new RegExp(`^${header}:\\s*$`);
  const start = docLines.findIndex((l) => headerRe.test(l));
  if (start === -1) return [];
  /** @type {string[]} */
  const keys = [];
  for (let i = start + 1; i < docLines.length; i++) {
    const line = docLines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue;
    if (/^[^\s#]/.test(line)) break;
    if (!/^ {2}\S/.test(line)) continue;
    const idx = line.search(/:\s|:$/);
    if (idx === -1) throw new Error(`pnpm-lock.yaml line ${i + 1}: cannot read ${header} entry '${line.trim()}'`);
    keys.push(line.slice(2, idx));
  }
  return keys;
}

/**
 * 'undici@7.30.1' / ''@babel/code-frame@7.29.7'' / 'pkg@1.0.0(peer@2)' -> {name, version}.
 * Alias, tarball and git keys return null: no alert range-matches them and no caret floor forces them.
 * @param {string} rawKey
 * @returns {{ name: string, version: string } | null}
 */
function packageKeyToNameVersion(rawKey) {
  const key = unquote(rawKey);
  const paren = key.indexOf('('); // snapshot peer suffix: name@version(peers...)
  const bare = paren === -1 ? key : key.slice(0, paren);
  const at = bare.lastIndexOf('@');
  if (at <= 0) return null;
  const name = bare.slice(0, at);
  const version = bare.slice(at + 1);
  if (!name || !version) return null;
  if (name.includes(':') || NAMED_PROTOCOL_RE.test(version)) return null;
  return {name, version};
}

/**
 * Every key under `packages:` and `snapshots:` of the main document, name -> versions, quoting and peers stripped.
 * @param {string} lockText
 * @returns {VersionMap}
 */
export function lockVersions(lockText) {
  const doc = selectLockDocument(lockText);
  /** @type {VersionMap} */
  const map = new Map();
  for (const header of ['packages', 'snapshots']) {
    for (const rawKey of lockSectionKeys(doc, header)) {
      const nv = packageKeyToNameVersion(rawKey);
      if (nv) addVersion(map, nv.name, nv.version);
    }
  }
  return map;
}

/**
 * Parses a GitHub advisory `vulnerable_version_range` ("< 1.2.3", ">= 7.18.0, < 7.30.1") into an AND of
 * numeric comparators over released x.y.z versions. Anything else throws: exotic ranges are declined at routing.
 * @param {string} range
 * @returns {RangePredicate}
 */
export function parseRange(range) {
  if (typeof range !== 'string' || range.trim() === '') {
    throw new Error(`unsupported vulnerable_version_range: ${JSON.stringify(range)}`);
  }
  /** @type {{ op: string, version: [number, number, number] }[]} */
  const comparators = range.split(',').map((part) => {
    const m = /^\s*(<=|>=|<|>|=)\s*(\d+\.\d+\.\d+)\s*$/.exec(part);
    if (!m) throw new Error(`unsupported vulnerable_version_range: ${JSON.stringify(range)} (part '${part.trim()}')`);
    return {op: m[1], version: parseXyz(m[2])};
  });
  return (version) => {
    const t = parseXyz(version); // throws for prereleases etc; scanners filter to releases first
    return comparators.every(({op, version: v}) => {
      const c = cmpTriples(t, v);
      if (op === '<') return c < 0;
      if (op === '<=') return c <= 0;
      if (op === '>') return c > 0;
      if (op === '>=') return c >= 0;
      return c === 0;
    });
  };
}

/**
 * Turns due, routed alerts into override floors for the pnpm route; any other manifest is declined with a reason.
 * @param {Alert[]} alerts
 * @param {VersionMap} versions
 * @param {string} workspaceText
 * @param {string} today - 'YYYY-MM-DD'; unused here (applyFloors stamps it).
 * @returns {Plan}
 */
export function planFloors(alerts, versions, workspaceText, today) {
  const lines = workspaceText.split('\n');
  const overrides = findSection(lines, 'overrides');
  if (!overrides) throw new Error('pnpm-workspace.yaml: no column-0 `overrides:` block');
  const entries = parseEntries(lines, overrides);
  /** @type {Set<string>} */
  const patchedNames = new Set();
  const patchedSection = findSection(lines, 'patchedDependencies'); // keys like 'hls.js@1.7.3'
  if (patchedSection) {
    for (const entry of parseEntries(lines, patchedSection)) {
      const nv = packageKeyToNameVersion(entry.key);
      if (nv) patchedNames.add(nv.name);
    }
  }

  /** @type {Decline[]} */
  const declined = [];
  /** @type {Map<string, { name: string, major: number, items: { alert: number, patched: string }[] }>} */
  const groups = new Map();

  for (const alert of alerts) {
    const number = alert.number;
    if (alert.dependency.manifest_path !== 'pnpm-lock.yaml') {
      declined.push({alert: number, reason: `unsupported manifest_path: ${alert.dependency.manifest_path}`});
      continue;
    }
    const patchedId = alert.security_vulnerability.first_patched_version?.identifier;
    if (!patchedId) {
      declined.push({alert: number, reason: 'no first patched version'});
      continue;
    }
    if (!XYZ_RE.test(patchedId)) {
      declined.push({alert: number, reason: 'patched version is not x.y.z'});
      continue;
    }
    const rangeText = alert.security_vulnerability.vulnerable_version_range;
    /** @type {RangePredicate} */
    let inRange;
    try {
      inRange = parseRange(rangeText);
    } catch {
      declined.push({alert: number, reason: `unsupported vulnerable_version_range: ${rangeText}`});
      continue;
    }
    const name = alert.dependency.package.name;
    // Released x.y.z only: GitHub ranges cannot match prereleases either.
    const vulnerable = [...(versions.get(name) ?? [])].filter((v) => XYZ_RE.test(v) && inRange(v));
    if (vulnerable.length === 0) {
      // Covers both "no vulnerable version" and "a floor already applied (GitHub lag)".
      // A prerelease copy is not checked against the range, so it is named, not called fixed.
      const unchecked = [...(versions.get(name) ?? [])].filter((v) => !XYZ_RE.test(v));
      declined.push({alert: number, reason: unchecked.length ?
        `no plain release in the lockfile is in '${rangeText}'; not checked: ${unchecked.join(', ')} (no plain release)` :
        'stale: no vulnerable version in the lockfile'});
      continue;
    }
    for (const v of vulnerable) {
      const major = parseXyz(v)[0];
      const key = `${name}@${major}`;
      let group = groups.get(key);
      if (!group) groups.set(key, (group = {name, major, items: []}));
      // One alert once per major, however many vulnerable copies of that major the tree holds.
      if (!group.items.some((item) => item.alert === number)) group.items.push({alert: number, patched: patchedId});
    }
  }

  /** @type {Floor[]} */
  const floors = [];

  for (const group of groups.values()) {
    const {name, major} = group;
    const ok = group.items.filter((item) => parseXyz(item.patched)[0] === major);
    for (const item of group.items) {
      const fixed = parseXyz(item.patched)[0];
      if (fixed !== major) {
        declined.push({alert: item.alert, reason: `the fix is a new major (${major} -> ${fixed}): a person decides`});
      }
    }
    if (ok.length === 0) continue;
    if (patchedNames.has(name)) {
      for (const item of ok) {
        declined.push({alert: item.alert, reason: `package '${name}' is keyed in patchedDependencies: human decision`});
      }
      continue;
    }

    /** @type {Set<number>} */
    const treeMajors = new Set();
    for (const v of versions.get(name) ?? []) {
      const t = splitVersion(v);
      if (t) treeMajors.add(t.major);
    }
    const multiMajor = treeMajors.size >= 2;
    const plainSelector = multiMajor ? `${name}@${major}` : name;

    // Relevant entries: selectorless by name, `name@m` by name and major, and a `name@n` whose value sends
    // major n's requests here (`encoding-sniffer@0: ^1.0.2`), raised in place. Other majors are separate floors;
    // path keys and '-' removals stay human; a selector or value we cannot model declines the group.
    /** @type {WorkspaceEntry | null} */
    let selectorless = null;
    /** @type {WorkspaceEntry | null} */
    let selected = null;
    /** @type {WorkspaceEntry[]} */
    const redirects = [];
    /** @type {string | null} */
    let unmodelable = null;
    /** @type {WorkspaceEntry | null} */
    let unraisable = null;
    for (const entry of entries) {
      if (entry.key === name) {
        selectorless = entry;
      } else if (entry.key.startsWith(`${name}@`)) {
        const tail = entry.key.slice(name.length + 1);
        if (tail === String(major)) {
          selected = entry;
        } else if (!NUMERIC_RE.test(tail)) {
          unmodelable = entry.key;
        } else {
          // Another major's key reaches this one when its value names this major: a caret is
          // raised in place; an exact version, or a value that names no version, is a person's.
          const target = CARET_RE.test(entry.value) ? entry.value.slice(1) : entry.value;
          if (!XYZ_RE.test(target)) {
            unraisable = entry;
          } else if (parseXyz(target)[0] === major) {
            if (CARET_RE.test(entry.value)) redirects.push(entry);
            else unraisable = entry;
          }
        }
      } else if (entry.key.endsWith(`>${name}`) || entry.key.includes(`>${name}@`)) {
        // A parent-scoped key ('web-ext>pkg') wins over a plain one in pnpm: ours would do nothing.
        unmodelable = entry.key;
      }
    }
    if (unmodelable) {
      for (const item of ok) declined.push({alert: item.alert, reason: `existing override '${unmodelable}' has a selector we cannot model`});
      continue;
    }
    if (selectorless && (multiMajor || selected)) {
      const reason = multiMajor ?
        `override '${name}' is selectorless but the tree holds majors ${[...treeMajors].sort((a, b) => a - b).join(', ')}` :
        `existing overrides hold both '${name}' and '${name}@${major}'`;
      for (const item of ok) declined.push({alert: item.alert, reason});
      continue;
    }
    if (unraisable) {
      for (const item of ok) {
        declined.push({alert: item.alert, reason: `existing override '${unraisable.key}: ${unraisable.value}' may reach major ${major} in a form we cannot raise`});
      }
      continue;
    }
    const reaching = [...redirects, ...[selectorless, selected].filter((entry) => entry !== null)];
    const unplain = reaching.find((entry) => !CARET_RE.test(entry.value));
    if (unplain) {
      // Alias values ('npm:...'), '-' removals and tilted specs stay human territory.
      for (const item of ok) {
        declined.push({alert: item.alert, reason: `existing override '${unplain.key}' is not a plain ^x.y.z: '${unplain.value}'`});
      }
      continue;
    }

    const maxPatched = ok.map((item) => item.patched).reduce((m, p) => (cmpVersions(p, m) > 0 ? p : m));
    const floor = `^${maxPatched}`;
    const alertNumbers = ok.map((item) => item.alert);
    if (reaching.length === 0) {
      floors.push({name, selector: plainSelector, floor, alerts: alertNumbers, action: 'add'});
      continue;
    }

    const short = reaching.filter((entry) => cmpTriples(parseXyz(entry.value.slice(1)), parseXyz(maxPatched)) < 0);
    if (short.length === 0) {
      // main asks for this fix already, and the lockfile still holds a vulnerable version:
      // the override does not take as written, and another floor would not either.
      const keys = reaching.map((entry) => `'${entry.key}: ${entry.value}'`).join(' and ');
      for (const item of ok) {
        declined.push({alert: item.alert, reason: `the override ${keys} on main asks for the fix already, yet the lockfile holds a vulnerable ${name}: it does not apply as written`});
      }
      continue;
    }
    const elsewhere = short.find((entry) => parseXyz(entry.value.slice(1))[0] !== major);
    if (elsewhere) {
      for (const item of ok) {
        declined.push({alert: item.alert, reason: `existing override '${elsewhere.key}' forces major ${parseXyz(elsewhere.value.slice(1))[0]} but the fix lands in ${major}`});
      }
      continue;
    }
    // Several keys can send requests here ('minimatch@10: ^11.0.8' beside 'minimatch@11: ^11.0.8'): with all of
    // them at the fix, it does not matter which one pnpm applies.
    for (const entry of short) {
      floors.push({name, selector: entry.key, floor, alerts: alertNumbers, action: 'raise', from: entry.value});
    }
  }

  const seen = new Set();
  const once = declined.filter((d) => !seen.has(`${d.alert} ${d.reason}`) && seen.add(`${d.alert} ${d.reason}`));
  return {floors, declined: once};
}

/**
 * Word-wraps to comment lines of at most `width` columns, each prefixed '  # '; a too-wide token is cut,
 * so nothing widens the block beyond 100 columns.
 * @param {string} text
 * @param {number} width
 * @returns {string[]}
 */
function wrapComment(text, width) {
  const max = width - '  # '.length;
  /** @type {string[]} */
  const out = [];
  let line = '';
  for (let word of text.split(' ')) {
    while (word.length > max) {
      if (line !== '') {
        out.push(line);
        line = '';
      }
      out.push(word.slice(0, max));
      word = word.slice(max);
    }
    if (line === '') line = word;
    else if (line.length + 1 + word.length <= max) line += ` ${word}`;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line !== '') out.push(line);
  return out.map((l) => `  # ${l}`);
}

/**
 * The mechanical comment for one alert: only the traceable facts; people add the why on the PR.
 * @param {Alert} alert
 * @param {string} name
 * @param {string} today
 * @returns {string[]}
 */
function alertCommentLines(alert, name, today) {
  const severity = alert.security_advisory.severity;
  const range = alert.security_vulnerability.vulnerable_version_range;
  const summary = String(alert.security_advisory.summary ?? '').replace(/\s+/g, ' ').trim();
  return wrapComment(
      `Dependabot #${alert.number} (${today}, ${severity}): ${name} ${range}: ${summary}. Floor added by security-alerts.yml.`,
      100,
  );
}

/**
 * Applies the floors to pnpm-workspace.yaml by line surgery: a raise rewrites the value and stamps a dated line
 * above it; an add appends comment blocks and the entry at the end of the overrides block. Every other byte stays.
 * @param {string} workspaceText
 * @param {Floor[]} floors
 * @param {Map<number, Alert> | Record<number, Alert>} alertsByNumber
 * @param {string} today - 'YYYY-MM-DD', stamped into the generated comment lines
 * @returns {string}
 */
export function applyFloors(workspaceText, floors, alertsByNumber, today) {
  if (typeof today !== 'string' || today === '') {
    throw new TypeError('applyFloors: `today` is stamped into comments and must be a non-empty string');
  }
  const lines = workspaceText.split('\n');
  const section = findSection(lines, 'overrides');
  if (!section) throw new Error('pnpm-workspace.yaml: no column-0 `overrides:` block');
  const entries = parseEntries(lines, section);
  /** @param {number} n @returns {Alert | undefined} */
  const getAlert = (n) => (alertsByNumber instanceof Map ? alertsByNumber.get(n) : alertsByNumber[n]);

  /** @type {{ line: number, valueStart: number, value: string, comment: string }[]} */
  const raises = [];
  /** @type {string[]} */
  const added = [];

  for (const floor of floors) {
    if (floor.action === 'none') continue;
    if (!CARET_RE.test(floor.floor) || !SELECTOR_RE.test(floor.selector) || !String(floor.selector).startsWith(floor.name)) {
      throw new Error(`applyFloors: not a floor to write: ${JSON.stringify(floor)}`);
    }
    if (floor.action === 'raise') {
      const entry = entries.find((e) => e.key === floor.selector);
      if (!entry) throw new Error(`applyFloors: no existing override line for '${floor.selector}' to raise`);
      raises.push({
        line: entry.line,
        valueStart: entry.valueStart,
        value: floor.floor,
        comment: `  # ${today}: raised to ${floor.floor} (Dependabot ${floor.alerts.map((n) => `#${n}`).join(', ')})${entry.raw.endsWith('\r') ? '\r' : ''}`,
      });
      continue;
    }
    if (entries.some((e) => e.key === floor.selector)) {
      throw new Error(`applyFloors: override '${floor.selector}' already exists; a duplicate key would corrupt the file`);
    }
    for (const n of floor.alerts) {
      const alert = getAlert(n);
      if (!alert) throw new Error(`applyFloors: alertsByNumber is missing alert #${n}`);
      for (const line of alertCommentLines(alert, floor.name, today)) added.push(line);
    }
    added.push(`  ${keyToText(floor.selector)}: ${floor.floor}`);
  }

  // Raises bottom-up so the line indices of the remaining ones stay valid.
  raises.sort((a, b) => b.line - a.line);
  for (const r of raises) {
    const old = lines[r.line];
    const end = old.endsWith('\r') ? '\r' : '';
    const quote = /^['"]/.test(old.slice(r.valueStart)) ? old[r.valueStart] : '';
    lines[r.line] = `${old.slice(0, r.valueStart)}${quote}${r.value}${quote}${end}`;
    lines.splice(r.line, 0, r.comment);
  }
  if (added.length > 0) {
    // Re-find the terminator: the inserts from raises above shifted it downwards.
    const end = findSection(lines, 'overrides')?.end;
    if (end === undefined) throw new Error('pnpm-workspace.yaml: no column-0 `overrides:` block');
    lines.splice(end, 0, ...added);
  }
  return lines.join('\n');
}

/**
 * What must hold before the run may push, one message per problem: (a) no in-tree version of an alerted
 * package in its range; (b) every floor met by the in-tree versions its selector covers ('name@m': major m,
 * 'name': all); (c) no other package's version set changed between the old and new lockfiles.
 * @param {Alert[]} alerts
 * @param {VersionMap} oldVersions
 * @param {VersionMap} newVersions
 * @param {Floor[]} floors
 * @returns {string[]}
 */
export function verifyLock(alerts, oldVersions, newVersions, floors) {
  /** @type {string[]} */
  const problems = [];

  for (const alert of alerts) {
    const name = alert.dependency.package.name;
    const rangeText = alert.security_vulnerability.vulnerable_version_range;
    /** @type {RangePredicate} */
    let inRange;
    try {
      inRange = parseRange(rangeText);
    } catch {
      problems.push(`alert #${alert.number}: cannot parse vulnerable_version_range '${rangeText}'`);
      continue;
    }
    for (const v of newVersions.get(name) ?? []) {
      if (!XYZ_RE.test(v)) {
        problems.push(`alert #${alert.number}: ${name}@${v} is not a plain release, and cannot be checked against '${rangeText}'`);
      } else if (inRange(v)) {
        problems.push(`alert #${alert.number}: ${name}@${v} is still inside '${rangeText}'`);
      }
    }
  }

  for (const floor of floors) {
    const floorBase = floor.floor.slice(1);
    if (!XYZ_RE.test(floorBase)) throw new Error(`verifyLock: unsupported floor value '${floor.floor}'`);
    // A `name@n` floor governs the major its value names: n itself, or for a key that sends
    // major n's requests to another major, that one.
    /** @type {number | null} */
    let majorFilter = null;
    if (floor.selector !== floor.name) {
      if (!floor.selector.startsWith(`${floor.name}@`)) {
        throw new Error(`verifyLock: unsupported selector '${floor.selector}'`);
      }
      const tail = floor.selector.slice(floor.name.length + 1);
      if (!NUMERIC_RE.test(tail)) throw new Error(`verifyLock: unsupported selector '${floor.selector}'`);
      majorFilter = parseXyz(floorBase)[0];
    }
    for (const v of newVersions.get(floor.name) ?? []) {
      const t = splitVersion(v);
      if (majorFilter !== null && (!t || t.major !== majorFilter)) continue;
      if (!satisfiesCaret(v, floorBase)) {
        problems.push(`floor '${floor.selector}: ${floor.floor}' is not met by ${floor.name}@${v}`);
      }
    }
  }

  // Churn outside the floors usually means a stale lockfile on main, not our edit. Only the
  // majors a floor covers may change (a selectorless floor covers them all).
  /** @type {Map<string, Set<number>|'all'>} */
  const covered = new Map();
  for (const floor of floors) {
    if (floor.selector === floor.name) {
      covered.set(floor.name, 'all');
    } else if (covered.get(floor.name) !== 'all') {
      const majors = /** @type {Set<number>} */ (covered.get(floor.name) || new Set());
      // Its own major and the one its value names: the same for an ordinary floor.
      majors.add(Number(floor.selector.slice(floor.name.length + 1)));
      majors.add(parseXyz(floor.floor.slice(1))[0]);
      covered.set(floor.name, majors);
    }
  }
  /** @param {string} name @param {string} v */
  const exempt = (name, v) => {
    const c = covered.get(name);
    if (c === 'all') return true;
    const t = splitVersion(v);
    return Boolean(c && t && c.has(t.major));
  };
  // Any order will do, as long as it is the same both times: no version is left out for its shape.
  /** @param {string} name @param {VersionMap} map */
  const listed = (name, map) => [...(map.get(name) ?? [])].filter((v) => !exempt(name, v)).sort().join(', ') || '(none)';
  const names = [...new Set([...oldVersions.keys(), ...newVersions.keys()])].sort();
  for (const name of names) {
    const before = listed(name, oldVersions);
    const after = listed(name, newVersions);
    if (before !== after) {
      problems.push(`the lockfile changed more than the floors: ${name} ${before} -> ${after}`);
    }
  }
  return problems;
}

/**
 * An alert as security-alerts.yml's fetch_alerts flattens it.
 * @typedef {{number: number, created_at?: string, package: string, manifest: string, severity?: string,
 *     summary?: string, range: string, patched?: string|null}} FlatAlert
 */

/**
 * A FlatAlert back in the REST shape the functions above read.
 * @param {FlatAlert} flat
 * @return {Alert}
 */
export function fromFlat(flat) {
  return {
    number: flat.number,
    dependency: {manifest_path: flat.manifest, package: {name: flat.package}},
    security_advisory: {ghsa_id: '', severity: flat.severity || '', summary: flat.summary || ''},
    security_vulnerability: {
      vulnerable_version_range: flat.range,
      first_patched_version: flat.patched ? {identifier: flat.patched} : null,
    },
  };
}

/**
 * The check job's plan: the floors, the alerts the pull request takes (handled), the declines, and the edited
 * pnpm-workspace.yaml when a floor changes it. versions: the floored packages in the lockfile now, verify's "before".
 * @param {{alerts: FlatAlert[], lockText: string, workspaceText: string, today: string, baseSha: string}} input
 * @return {{plan: {lockfile: string, base_sha: string, handled: number[], floors: Floor[], declined: Decline[], alerts: FlatAlert[], versions: Object<string, string[]>}, routing: {handled: number[], declined: Decline[]}, workspace: string|null}}
 */
export function planBundle({alerts, lockText, workspaceText, today, baseSha}) {
  const versions = lockVersions(lockText);
  const rest = alerts.map(fromFlat);
  const {floors, declined} = planFloors(rest, versions, workspaceText, today);
  const handled = [...new Set(floors.flatMap((floor) => floor.alerts))].sort((a, b) => a - b);
  /** @type {Object<string, string[]>} */
  const before = {};
  for (const floor of floors) before[floor.name] = [...(versions.get(floor.name) ?? [])];
  const workspace = floors.length ? applyFloors(workspaceText, floors, new Map(rest.map((alert) => [alert.number, alert])), today) : null;
  return {
    plan: {lockfile: 'pnpm-lock.yaml', base_sha: baseSha, handled, floors, declined, alerts, versions: before},
    routing: {handled, declined},
    workspace,
  };
}

/**
 * The install job's check of pnpm's new lockfile: the handled alerts are fixed, the floors hold, nothing else moved.
 * @param {{handled: number[], floors: Floor[], alerts: FlatAlert[], versions: Object<string, string[]>}} plan
 * @param {string} lockText - The new pnpm-lock.yaml.
 * @return {{ok: boolean, problems: string[]}}
 */
export function verifyBundle(plan, lockText) {
  const before = new Map(Object.entries(plan.versions || {}).map(([name, list]) => [name, new Set(list)]));
  const after = lockVersions(lockText);
  // The floored packages only: the rest of the lockfile is compared as a whole below.
  const scoped = new Map([...after].filter(([name]) => before.has(name)));
  const taken = plan.alerts.filter((alert) => plan.handled.includes(alert.number)).map(fromFlat);
  const problems = verifyLock(taken, before, scoped, plan.floors);
  return {ok: problems.length === 0, problems};
}

/**
 * What each package of a lockfile depends on, from `snapshots:`, both as name@version(peers): one version is there
 * once per set of peers. A line that is no plain dependency is left out: a move it would explain is then refused.
 * @param {string} lockText
 * @return {Map<string, Set<string>>}
 */
export function lockDependencies(lockText) {
  const doc = selectLockDocument(lockText);
  /** @type {Map<string, Set<string>>} */
  const edges = new Map();
  /** @type {Set<string>|null} */
  let own = null;
  let listing = false;
  for (const line of doc.slice(doc.findIndex((l) => /^snapshots:\s*$/.test(l)) + 1)) {
    if (/^\S/.test(line)) break;
    if (/^ {2}\S/.test(line)) {
      const id = unquote(line.trim().replace(/:(\s.*)?$/, ''));
      own = packageKeyToNameVersion(id) && new Set();
      if (own) edges.set(id, own);
      listing = false;
    } else if (/^ {4}\S/.test(line)) {
      listing = /^ {4}(dependencies|optionalDependencies):\s*$/.test(line);
    } else if (own && listing) {
      const m = /^ {6}(\S+):\s+(\S+)\s*$/.exec(line);
      if (!m) continue;
      const value = unquote(m[2]);
      // An alias names its package: 'name@version', or a bare version of the key's.
      const id = [value, `${unquote(m[1])}@${value}`].find(packageKeyToNameVersion);
      if (id) own.add(id);
    }
  }
  return edges;
}

/**
 * What moved between two lockfiles besides the floored packages. along: with a floored package's change, as something
 * its old or new release depends on; stray: for no reason a floor gives.
 * @typedef {{name: string, from: string[], to: string[]}} Move
 * @param {string} beforeText
 * @param {string} afterText
 * @param {string[]} floored
 * @return {{along: Move[], stray: Move[]}}
 */
export function otherMoves(beforeText, afterText, floored) {
  const sides = [beforeText, afterText].map((text) => ({versions: lockVersions(text), edges: lockDependencies(text)}));
  /** @param {number} side @param {string} name @return {string[]} The versions only this side has. */
  const only = (side, name) => [...(sides[side].versions.get(name) ?? [])].filter((v) => !sides[1 - side].versions.get(name)?.has(v)).sort();
  const plain = (/** @type {string} */ id) => id.split('(')[0];
  const reached = sides.map(({edges}, side) => {
    const moved = new Set(floored.flatMap((name) => only(side, name).map((v) => `${name}@${v}`)));
    const queue = [...edges.keys()].filter((id) => moved.has(plain(id)));
    const seen = new Set(queue);
    for (const id of queue) {
      for (const next of edges.get(id) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return new Set([...seen].map(plain));
  });

  /** @type {{along: Move[], stray: Move[]}} */
  const moves = {along: [], stray: []};
  for (const name of new Set(sides.flatMap(({versions}) => [...versions.keys()]).sort())) {
    if (floored.includes(name)) continue;
    const [from, to] = [only(0, name), only(1, name)];
    if (!from.length && !to.length) continue;
    const explained = from.every((v) => reached[0].has(`${name}@${v}`)) && to.every((v) => reached[1].has(`${name}@${v}`));
    moves[explained ? 'along' : 'stray'].push({name, from, to});
  }
  return moves;
}

//   node tools/security-overrides.mjs plan <alerts.json> <out-dir>
//     in a checkout of main: reads pnpm-lock.yaml and pnpm-workspace.yaml, writes plan.json,
//     routing.json and (when a floor changes it) pnpm-workspace.yaml into <out-dir>.
//   node tools/security-overrides.mjs verify <dir>
//     reads <dir>/plan.json, <dir>/pnpm-lock.yaml (pnpm's new one) and <dir>/before.lock.yaml
//     (main's); prints the problems and exits 1 when there are any. Writes <dir>/moved.json: what the
//     floored packages' new releases brought along.
/**
 * `plan <alerts.json> <out-dir>`, in a checkout of main.
 * @param {string} alertsFile
 * @param {string} out
 */
async function runPlan(alertsFile, out) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {execFileSync} = await import('node:child_process');
  const {plan, routing, workspace} = planBundle({
    alerts: JSON.parse(fs.readFileSync(alertsFile, 'utf8')),
    lockText: fs.readFileSync('pnpm-lock.yaml', 'utf8'),
    workspaceText: fs.readFileSync('pnpm-workspace.yaml', 'utf8'),
    today: new Date().toISOString().slice(0, 10),
    baseSha: execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(),
  });
  fs.mkdirSync(out, {recursive: true});
  fs.writeFileSync(path.join(out, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  fs.writeFileSync(path.join(out, 'routing.json'), `${JSON.stringify(routing, null, 2)}\n`);
  if (workspace !== null) fs.writeFileSync(path.join(out, 'pnpm-workspace.yaml'), workspace);
  console.log(`plan: ${plan.floors.length} floor(s) for ${routing.handled.length} alert(s), ${routing.declined.length} declined`);
}

/** @param {Move} move */
const moveText = ({name, from, to}) => `${name} ${from.join(' ') || '(none)'} -> ${to.join(' ') || '(none)'}`;

/**
 * `verify <dir>`: plan.json, pnpm's new pnpm-lock.yaml and main's before.lock.yaml in <dir>.
 * @param {string} dir
 */
async function runVerify(dir) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const plan = JSON.parse(fs.readFileSync(path.join(dir, 'plan.json'), 'utf8'));
  const lockText = fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8');
  const {problems} = verifyBundle(plan, lockText);
  const floored = plan.floors.map((/** @type {Floor} */ floor) => floor.name);
  const {along, stray} = otherMoves(fs.readFileSync(path.join(dir, 'before.lock.yaml'), 'utf8'), lockText, floored);
  if (stray.length) {
    problems.push(`the lockfile changed more than the floored packages and what they depend on: ${stray.map(moveText).join(', ')} (run \`pnpm install\` on main first, perhaps)`);
  }
  fs.writeFileSync(path.join(dir, 'moved.json'), `${JSON.stringify(along, null, 2)}\n`);
  for (const problem of problems) console.error(`- ${problem}`);
  if (problems.length) {
    process.exitCode = 1;
  } else {
    const more = along.length ? ` and what they depend on moved: ${along.map(moveText).join(', ')}` : ' moved';
    console.log(`verify: the ${plan.handled.length} alert(s) taken are fixed, and only the floored packages${more}`);
  }
}

/** The commands, by name, with the number of arguments each takes. */
/** @type {Map<string, {count: number, run: (args: string[]) => Promise<void>}>} */
const COMMANDS = new Map([
  ['plan', {count: 2, run: (args) => runPlan(args[0], args[1])}],
  ['verify', {count: 1, run: (args) => runVerify(args[0])}],
]);

async function main() {
  const [name, ...args] = process.argv.slice(2);
  const command = COMMANDS.get(name || '');
  if (!command || args.length !== command.count) {
    console.error('usage: node tools/security-overrides.mjs plan <alerts.json> <out-dir> | verify <dir>');
    process.exitCode = 2;
    return;
  }
  await command.run(args);
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  await main();
}
