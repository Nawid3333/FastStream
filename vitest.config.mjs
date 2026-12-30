import path from 'node:path';
import {defineConfig} from 'vitest/config';

// Libraries tools/sync-vendor.mjs copies out of node_modules unchanged (patched by pnpm at
// install). A test of code that imports one (the save's MP4 writers) gets the npm build itself.
// `pnpm test` also makes the copies first: in one local checkout this redirect was not
// called (2026-11-09), and the unit tests there ran on copies from before a dependency
// update (31 failures in hls2mp4 until a build).
const root = import.meta.dirname;
const VENDORED = new Map([
  ['chrome/player/modules/tldts.mjs', 'node_modules/tldts/dist/index.esm.min.js'],
  ['chrome/player/modules/hls.mjs', 'node_modules/hls.js/dist/hls.mjs'],
  ['chrome/player/modules/mp4box/mp4box.all.mjs', 'node_modules/mp4box/dist/mp4box.all.mjs'],
  // Line endings aside (normaliseText).
  ['chrome/player/modules/remux/mediabunny.mjs', 'node_modules/mediabunny/dist/bundles/mediabunny.mjs'],
  ['chrome/player/modules/dash.mjs', 'node_modules/dashjs/dist/modern/esm/dash.all.debug.js'],
  // The options page's search (utils/SearchUtils.mjs).
  ['chrome/player/modules/fuse.mjs', 'node_modules/fuse.js/dist/fuse.mjs'],
].map(([copy, build]) => [path.resolve(root, copy), path.resolve(root, build)]));

export default defineConfig({
  plugins: [{
    name: 'vendored-libraries',
    resolveId(source, importer) {
      if (!importer || !source.startsWith('.')) {
        return null;
      }
      return VENDORED.get(path.resolve(path.dirname(importer), source)) ?? null;
    },
  }],
  test: {
    // These suites cover pure logic only, so no DOM is needed. Anything that
    // touches window/navigator at module scope (FSBlob, most of player/ui)
    // belongs in the WebdriverIO end-to-end suite instead.
    environment: 'node',
    include: ['tests/unit/**/*.test.mjs'],
    globalSetup: ['tests/unit/helpers/warmPowerShell.mjs'],
    // For what hangs, not for what is slow: 5 s, the default, ended a test that takes 0.5 s while the machine was busy.
    testTimeout: 30000,
    hookTimeout: 30000,
    reporters: ['default'],
    coverage: {
      // No repo-wide threshold: most of chrome/player and chrome/background
      // is DOM/browser-API-dependent and deliberately covered by the e2e
      // suites instead (see the comment above), so a blanket percentage
      // here would just be noise. This is for `pnpm run test:coverage` as
      // a local, on-demand look at how thoroughly the pure-logic modules
      // this suite actually imports are exercised.
      provider: 'v8',
      reporter: ['text', 'html'],
    },
  },
});
