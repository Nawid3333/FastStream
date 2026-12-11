// @ts-check
// Proves where chrome/player/modules/vtt.mjs came from.
// vtt.mjs cannot be generated: the bundle is dash.js's contrib/videojs-vtt.js/vtt.js,
// which neither dash.js nor videojs/vtt.js publishes to npm.
// So this verifies it: the upstream bundle plus the changes below must parse to the file's program.
// Run with: pnpm run verify:vtt   (needs network)

import fs from 'node:fs';
import path from 'node:path';
import * as url from 'node:url';

import {compare} from './ast-compare.mjs';

const __dirname = url.fileURLToPath(new URL('.', import.meta.url));
const root = path.resolve(__dirname, '..');
const vendored = path.join(root, 'chrome/player/modules/vtt.mjs');

// Pinned by tag for determinism; the file is the same from dash.js v4.7.4 to v5.2.1.
const UPSTREAM =
  'https://raw.githubusercontent.com/Dash-Industry-Forum/dash.js/v5.2.1/' +
  'contrib/videojs-vtt.js/vtt.js';

/**
 * The differences between dash.js's bundle and the file FastStream ships.
 * A change to vtt.mjs goes here in the same commit, or this check fails.
 */
const CHANGES = [
  {
    what: 'subtitle font size: 25% of container height -> 5%',
    from: 'var FONT_SIZE_PERCENT = 0.25;',
    to: 'var FONT_SIZE_PERCENT = 0.05;',
  },
  {
    what: 'drop dash.js\'s parentId parameter',
    from: 'var processCues = function(window, cues, overlay, parentId) {',
    to: 'var processCues = function(window, cues, overlay) {',
  },
  {
    what: 'drop dash.js\'s parentId assignment',
    from: '  if(parentId) {\n    paddedOverlay.id = parentId;\n  }\n',
    to: '',
  },
  {
    what: 'closing-tag token: replace every ">", not the first (CodeQL alert #8)',
    from: 'tagStack[tagStack.length - 1] === t.substr(2).replace(">", "")',
    to: 'tagStack[tagStack.length - 1] === t.substr(2).replace(/>/g, "")',
  },
  {
    what: 'cue text: U+2029 becomes a line break, not the five letters "u2029" (#295)',
    from: String.raw`.replace(/u2029/g, '\n');`,
    to: String.raw`.replace(/\u2029/g, '\n');`,
  },
  {
    what: 'cue tags: only TAG_NAME\'s own names; <constructor> found Object, which threw (#291)',
    from: 'var tagName = TAG_NAME[type];',
    to: 'var tagName = Object.prototype.hasOwnProperty.call(TAG_NAME, type) ? TAG_NAME[type] : null;',
  },
  {
    what: 'cue tags: a lookahead that accepts the same tags in linear time, not quadratic (#294)',
    from: String.raw`var m = t.match(/^<(`,
    to: String.raw`var m = t.match(/^(?=<[^.\s/0-9>]+(?:[.\s/0-9][^>\\]*)?\\?>?$)<(`,
  },
  {
    what: 'cue classes: not set on the element, where the player\'s own CSS matched them (#292)',
    from: 'node.className = classes.join(\' \');',
    to: '',
  },
  {
    what: 'cue text: character references decoded by DOMParser, not an innerHTML write (addons-linter), ' +
      'all of a cue\'s texts in one parse, not one each (2026-11-17)',
    from: '  function unescape(s) {\n    TEXTAREA_ELEMENT.innerHTML = s;\n    s = TEXTAREA_ELEMENT.textContent;\n' +
      '    TEXTAREA_ELEMENT.textContent = "";\n    return s;\n  }',
    to: String.raw`function unescapeAll(nodes) {
      if (!nodes.length) { return; }
      var html = nodes.map(function (node) {
        return "<textarea>\n" + node.data.replace(/\0/g, "").replace(/</g, "&lt;") + "</textarea>";
      }).join("");
      var areas = new DOMParser().parseFromString(html, "text/html").querySelectorAll("textarea");
      for (var i = 0; i < nodes.length; i++) { nodes[i].data = areas[i].textContent; }
    }`,
  },
  {
    what: 'cue text: the texts to decode collected (2026-11-17)',
    from: '      t,\n      tagStack = [];',
    to: '      t,\n      tagStack = [],\n      toDecode = [];',
  },
  {
    what: 'cue text: a text node made of the text as it is, decoded with the others at the end (2026-11-17)',
    from: '    current.appendChild(window.document.createTextNode(unescape(t)));\n  }\n\n  return rootDiv;',
    to: String.raw`    var text = window.document.createTextNode(t);
    if (/[&\r\0]/.test(t)) { toDecode.push(text); }
    current.appendChild(text);
  }

  unescapeAll(toDecode);
  return rootDiv;`,
  },
  {
    what: 'the textarea the innerHTML write used, unused since (2026-11-17)',
    from: 'var TEXTAREA_ELEMENT = document.createElement && document.createElement("textarea");\n',
    to: '',
  },
  {
    what: 'cue region: found in a Map, not by a scan of every region (2026-11-17)',
    from: '        for (var i = regionList.length - 1; i >= 0; i--) {\n          if (regionList[i].id === v) {\n' +
      '            settings.set(k, regionList[i].region);\n            break;\n          }\n        }',
    to: '        if (regionList.has(v)) { settings.set(k, regionList.get(v)); }',
  },
  {
    what: 'regions kept in a Map by id, the last one of an id kept, as the scan found it (2026-11-17)',
    from: '      self.regionList.push({\n        id: settings.get("id"),\n        region: region\n      });',
    to: '      self.regionList.set(settings.get("id"), region);',
  },
  {
    what: 'the regions\' Map (2026-11-17)',
    from: '  this.regionList = [];',
    to: '  this.regionList = new Map();',
  },
  {
    what: 'keep track of a CR at the end of a chunk',
    from: String.raw`  this.buffer = "";`,
    to: String.raw`  this.buffer = "";
  this.skipLF = false;`,
  },
  {
    what: 'scan new text for CR, LF, and CRLF without rescanning a pending line',
    from: String.raw`Parser.prototype.parse = function (data) {
  var self = this;

  // If there is no data then we won't decode it, but will just try to parse
  // whatever is in buffer already. This may occur in circumstances, for
  // example when flush() is called.
  if (data) {
    // Try to decode the data that we received.
    self.buffer += self.decoder.decode(data, {stream: true});
  }

  function collectNextLine() {
    var buffer = self.buffer;
    var pos = 0;
    while (pos < buffer.length && buffer[pos] !== '\r' && buffer[pos] !== '\n') {
      ++pos;
    }
    var line = buffer.substr(0, pos);
    // Advance the buffer early in case we fail below.
    if (buffer[pos] === '\r') {
      ++pos;
    }
    if (buffer[pos] === '\n') {
      ++pos;
    }
    self.buffer = buffer.substr(pos);
    return line;
  }`,
    to: String.raw`Parser.prototype.parse = function (data) {
    if (data) {
        parseLines(this, this.decoder.decode(data, { stream: true }));
    }
    return this;
};

function parseLines(self, chunk) {
    // Scan only new text. The buffer holds the prefix of an unfinished line.
    var pos = 0;
    if (chunk.length && self.skipLF) {
        if (chunk[0] === '\n') {
            ++pos;
        }
        self.skipLF = false;
    }

    function collectNextLine() {
        var start = pos;
        while (pos < chunk.length && chunk[pos] !== '\r' && chunk[pos] !== '\n') {
            ++pos;
        }
        if (pos === chunk.length) {
            if (pos > start) {
                self.buffer += chunk.slice(start);
            }
            return null;
        }

        var line = self.buffer + chunk.slice(start, pos);
        self.buffer = "";
        if (chunk[pos++] === '\r') {
            if (chunk[pos] === '\n') {
                ++pos;
            } else if (pos === chunk.length) {
                // A following chunk may start with the LF of this CRLF.
                self.skipLF = true;
            }
        }
        return line;
    }`,
  },
  {
    what: 'collect the signature with the same scanner as the body',
    from: String.raw`      // We can't start parsing until we have the first line.
      if (!/\r\n|\n/.test(self.buffer)) {
        return this;
      }

      line = collectNextLine();`,
    to: String.raw`      line = collectNextLine();
      if (line === null) {
          return;
      }`,
  },
  {
    what: 'reuse a cue timing line even at the end of a chunk',
    from: String.raw`    while (self.buffer) {
      // We can't parse a line until we have the full line.
      if (!/\r\n|\n/.test(self.buffer)) {
        return this;
      }

      if (!alreadyCollectedLine) {
        line = collectNextLine();
      } else {
        alreadyCollectedLine = false;
      }`,
    to: String.raw`    while (true) {
        if (alreadyCollectedLine) {
            alreadyCollectedLine = false;
        } else {
            line = collectNextLine();
            if (line === null) {
                break;
            }
        }`,
  },
  {
    what: 'keep the public return value on parse',
    from: String.raw`  return this;
};

Parser.prototype.flush`,
    to: String.raw`}

Parser.prototype.flush`,
  },
  {
    what: 'scan decoder output and synthetic cue terminators at flush',
    from: String.raw`    // Finish decoding the stream.
    self.buffer += self.decoder.decode();
    // Synthesize the end of the current cue or region.
    if (self.cue || self.state === "HEADER") {
      self.buffer += "\n\n";
      self.parse();
    }`,
    to: String.raw`    // Finish decoding the stream.
    parseLines(self, self.decoder.decode());
    // Synthesize the end of the current cue or region.
    if (self.cue || self.state === "HEADER") {
        // Synthetic newlines cannot be the LF of an input CRLF.
        self.skipLF = false;
        parseLines(self, "\n\n");
    }`,
  },
];

// Appended so the bundle, which assigns to a global, can be imported.
const EXPORT_LINE = '\nexport const WebVTT = window.WebVTT;\n';

const res = await fetch(UPSTREAM);
if (!res.ok) {
  console.error(`could not fetch ${UPSTREAM}: ${res.status}`);
  process.exit(1);
}
let upstream = await res.text();

for (const c of CHANGES) {
  if (!upstream.includes(c.from)) {
    console.error(
        `upstream no longer contains the text this change edits:\n` +
        `  ${c.what}\n  looked for: ${JSON.stringify(c.from.slice(0, 60))}\n` +
        `The vendored file and upstream have diverged - re-derive the ` +
        `provenance before trusting docs/vendored-libraries.md.`,
    );
    process.exit(1);
  }
  upstream = upstream.replace(c.from, c.to);
  console.log(`  applied: ${c.what}`);
}
upstream += EXPORT_LINE;

const result = compare(fs.readFileSync(vendored, 'utf8'), upstream);
if (result.equal) {
  console.log(
      '\nvtt.mjs is dash.js contrib/videojs-vtt.js/vtt.js (v5.2.1) plus the ' +
      'changes above.\nVerified: the two parse to the same program.',
  );
} else {
  console.error(
      `\nvtt.mjs does NOT match. First difference at character ${result.at} ` +
      `of the normalised AST:\n  vendored: ...${result.aCtx}\n` +
      `  upstream: ...${result.bCtx}`,
  );
  process.exit(1);
}
