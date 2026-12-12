import {browser, expect} from '@wdio/globals';

import {openExtensionPage} from '../extension-page.mjs';

async function pickXml(name, contents) {
  await browser.execute((name, contents) => {
    const chooser = document.querySelector('input[type="file"][accept*=".vtt"]');
    const files = new DataTransfer();
    files.items.add(new File([contents], name, {type: 'text/xml'}));
    chooser.files = files.files;
    chooser.dispatchEvent(new Event('change'));
  }, name, '<?xml version="1.0"?><transcript>' + contents + '</transcript>');
}

describe('Importing legacy timed-text XML', function() {
  it('refuses nested cue elements and still reads inline markup in ordinary cues', async function() {
    await openExtensionPage('/player/index.html');
    await browser.waitUntil(() => browser.execute(() => !!window.fastStream?.optionsApplied));
    await browser.execute(async () => {
      const {AlertPolyfill} = await import('/player/utils/AlertPolyfill.mjs');
      window.__subtitleImports = [];
      AlertPolyfill.toast = async (icon) => {
        window.__subtitleImports.push(icon);
      };
    });

    await pickXml('nested.xml', '<text start="1" dur="1"><span><text>Nested element</text></span></text>');
    await browser.waitUntil(() => browser.execute(() => window.__subtitleImports.length === 1));
    expect(await browser.execute(() => window.__subtitleImports)).toEqual(['error']);

    await pickXml('ordinary.xml', '<text start="1" dur="1">Hello <b>there</b></text>' +
      '<text start="2" dur="1">Goodbye</text>');
    await browser.waitUntil(() => browser.execute(() => window.__subtitleImports.length === 2));
    expect(await browser.execute(() => window.__subtitleImports)).toEqual(['error', 'success']);
    expect(await browser.execute(() => window.fastStream.interfaceController.subtitlesManager.tracks
        .map((track) => track.cues.map((cue) => cue.text)))).toEqual([['Hello there', 'Goodbye']]);
  });
});
