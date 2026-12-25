import {describe, expect, it, vi} from 'vitest';

vi.mock('../../chrome/player/modules/sortable.mjs', () => ({Sortable: {}}));
vi.mock('../../chrome/player/ui/DOMElements.mjs', () => ({DOMElements: {}}));
vi.mock('../../chrome/player/ui/MediaKeys.mjs', () => ({MediaKeys: class {}}));

const {toolsGivingWay, ToolManager} = await import('../../chrome/player/ui/ToolManager.mjs');
const {DOMElements} = await import('../../chrome/player/ui/DOMElements.mjs');
const {Utils} = await import('../../chrome/player/utils/Utils.mjs');

const shown = (...tools) => tools.map((tool) => ({tool, width: 30}));

describe('the tools in a bar too narrow for them all', () => {
  it('all stay where there is room', () => {
    expect(toolsGivingWay(shown('playpause', 'autoplay', 'sources', 'more'), 120)).toEqual([]);
  });

  it('give way one after the other, the least needed first, until the rest fits', () => {
    const tools = shown('playpause', 'autoplay', 'sources', 'subtitles', 'settings', 'playrate', 'more');
    expect(toolsGivingWay(tools, 209)).toEqual(['autoplay']);
    expect(toolsGivingWay(tools, 125)).toEqual(['autoplay', 'playrate', 'settings']);
  });

  it('never take play, the volume, the time, the subtitles, "more" and fullscreen along', () => {
    expect(toolsGivingWay(shown('playpause', 'volume', 'duration', 'subtitles', 'more', 'fullscreen'), 10)).toEqual([]);
  });

  it('keep their place in the saved order while they are away', () => {
    const element = (tool) => ({dataset: {tool}, classList: {contains: () => false, add() {}, remove() {}}});
    const box = (...tools) => ({children: tools.map(element), classList: {remove() {}}});
    // The bar has "sources, quality, playrate, settings"; playrate gave way, and the user swapped the other two.
    Object.assign(DOMElements, {
      leftToolsContainer: box('playpause'),
      rightToolsContainer: box('settings', 'sources', 'quality'),
      extraTools: box('pip', 'playrate'),
      moreButton: element('more'),
    });
    const toolSettings = {
      playpause: {location: 'left', priority: 100},
      sources: {location: 'right', priority: 100},
      quality: {location: 'right', priority: 200},
      playrate: {location: 'right', priority: 300},
      settings: {location: 'right', priority: 400},
      pip: {location: 'extra', priority: 100},
    };
    const save = vi.spyOn(Utils, 'setConfig').mockImplementation(() => {});
    const manager = new ToolManager({options: {toolSettings}}, {});
    manager.gaveWay = ['playrate'];
    manager.fitBar = () => {};
    manager.checkToolsAndSave();
    const order = (location) => Object.entries(toolSettings).filter(([, s]) => s.location === location)
        .sort((a, b) => a[1].priority - b[1].priority).map(([tool]) => tool);
    expect(order('right')).toEqual(['settings', 'sources', 'quality', 'playrate']);
    expect(order('extra')).toEqual(['pip']);
    expect(save).toHaveBeenCalledOnce();
  });
});
