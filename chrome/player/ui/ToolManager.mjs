// @ts-check
import {Sortable} from '../modules/sortable.mjs';
import {EnvUtils} from '../utils/EnvUtils.mjs';
import {Utils} from '../utils/Utils.mjs';
import {DOMElements} from './DOMElements.mjs';
import {MediaKeys} from './MediaKeys.mjs';
import {PressTracker} from './PressTracker.mjs';

/** @typedef {import('../options/defaults/ToolSettings.mjs').ToolSetting} ToolSetting */

/**
 * Where the bar has no room for every tool at its size, these go to the "more" menu, the first of them first. Play, the
 * time, "more" and fullscreen always stay.
 */
const GIVES_WAY = [
  'autoplay',
  'playrate',
  'redownload',
  'windowedfs',
  'screenshot',
  'loop',
  'pip',
  'backward60',
  'forward60',
  'backward',
  'forward',
  'settings',
  'languages',
  'audioconfig',
  'previous',
  'next',
  'download',
  'quality',
  'mpv',
  'sources',
];

// These only where the message beside the time has gone already.
const GIVES_WAY_LAST = ['volume', 'subtitles'];

// What "1:10:10 / 2:02:00" takes, in the time's font size.
const TIME_WIDTH = 8;
// Kept for a message beside the time (.status_message), in px: the start of its text, "45%".
const MESSAGE_WIDTH = 50;

/**
 * @param {Array<{tool: string, width: number}>} shown - The tools shown in the bar, "more" with them.
 * @param {number} room - What the bar has for them and a message, in px.
 * @return {string[]} The tools which give way, none when all fit.
 */
export function toolsGivingWay(shown, room) {
  let needed = shown.reduce((sum, {width}) => sum + width, 0);
  /** @type {string[]} */
  const gone = [];
  const leave = (/** @type {string[]} */ tools, /** @type {number} */ least) => {
    for (const tool of tools) {
      const found = needed > least && shown.find((entry) => entry.tool === tool);
      if (!found) continue;
      needed -= found.width;
      gone.push(tool);
    }
  };
  leave(GIVES_WAY, room - MESSAGE_WIDTH);
  leave(GIVES_WAY_LAST, room);
  return gone;
}

export class ToolManager {
  /**
   * @param {import('../FastStreamClient.mjs').FastStreamClient} client
   * @param {import('./InterfaceController.mjs').InterfaceController} interfaceController
   */
  constructor(client, interfaceController) {
    this.interfaceController = interfaceController;
    this.client = client;
    this.mediaKeys = new MediaKeys(client);
    this.userIsReordering = false;
    this.specialReorderModeEnabled = false;
    /** @type {string[]} The tools in the "more" menu for want of room, by GIVES_WAY; their settings keep their place. */
    this.gaveWay = [];
  }

  setupUI() {
    this.updateToolVisibility();
    window.addEventListener('resize', () => {
      this.fitBar();
      // What was cut short may fit now, and the other way round.
      this.interfaceController.statusManager.updateStatusMessage();
    });
    // The quality, sound and language menus show and hide their own buttons.
    const shown = new MutationObserver(() => this.fitBar());
    for (const tool of Object.values(this.toolElements())) shown.observe(tool, {attributeFilter: ['class']});
    // Firefox's answer for EnvUtils.isAndroid (the MPV button), over the user agent's guess.
    EnvUtils.os().then(() => this.updateToolVisibility())
        .catch((e) => console.error('Reading the platform failed', e));
    DOMElements.playerContainer.addEventListener('click', (e) => {
      this.stopReorderUI();
      DOMElements.extraTools.classList.remove('visible');
    });

    const options = {
      // No reorder animation: everything in the player is instant.
      animation: 0,
      group: 'reorder',
      onStart: ()=>{
        this.userIsReordering = true;
        clearTimeout(this.reorderTimeout);
      },
      onEnd: (/** @type {Event} */ evt)=>{
        this.userIsReordering = false;
        this.checkToolsAndSave();
      },
      filter: '.menu_container, .rate_menu_container, .fluid_control_volume_container',
      preventOnFilter: false,
    };
    this.sortableRight = Sortable.create(DOMElements.rightToolsContainer, options);
    this.sortableLeft = Sortable.create(DOMElements.leftToolsContainer, options);
    this.sortableExtra = Sortable.create(DOMElements.extraTools, options);

    if (EnvUtils.isMobile()) {
      this.sortableRight.option('disabled', true);
      this.sortableLeft.option('disabled', true);
      this.sortableExtra.option('disabled', true);
    }

    const tools = /** @type {HTMLElement[]} */ (Array.from(DOMElements.leftToolsContainer.children).concat(Array.from(DOMElements.rightToolsContainer.children), Array.from(DOMElements.extraTools.children)));

    tools.forEach((el) => {
      // A tool held 800 ms starts the reordering. It ended only on a mouseup in the player:
      // with the window switched while a tool was held, the reordering began after the button
      // had been let go. The press ends however it ends now (PressTracker), and the release of
      // a long press opens no tool and leaves the reordering on: its click is kept from them,
      // where a flag set aside for 100 ms after the mouseup let the click through or not.
      el.addEventListener('mousedown', (e) => {
        // check if left mouse button was pressed
        if (e.button !== 0) return;

        if (this.specialReorderModeEnabled) return;

        clearTimeout(this.reorderTimeout);
        let longPress = false;
        this.reorderTimeout = setTimeout(() => {
          longPress = true;
          this.startReorderUI();
        }, 800);
        PressTracker.follow(e, {end: (release) => {
          clearTimeout(this.reorderTimeout);
          if (longPress) {
            PressTracker.swallowClick(release ?? e);
          }
        }});
      });

      el.addEventListener('click', (e) => {
        if (this.specialReorderModeEnabled) {
          this.stopReorderUI();
          e.stopPropagation();
        }
      }, true);

      el.addEventListener('focus', (e)=>{
        if (this.specialReorderModeEnabled) {
          e.stopPropagation();
        }
      }, true);
    });
  }

  canHideControls() {
    return !this.specialReorderModeEnabled && !this.userIsReordering;
  }

  updateToolVisibility() {
    DOMElements.playinfo.style.display = this.client.player ? 'none' : '';

    if ((this.client.player && document.pictureInPictureEnabled) || this.interfaceController.shouldDoDocumentPip()) {
      DOMElements.pip.classList.remove('hidden');
    } else {
      DOMElements.pip.classList.add('hidden');
    }

    if (this.client.player) {
      DOMElements.screenshot.classList.remove('hidden');
      DOMElements.loopButton.classList.remove('hidden');
      DOMElements.skipForwardButton.classList.remove('hidden');
      DOMElements.skipBackwardButton.classList.remove('hidden');
      DOMElements.skipForward60Button.classList.remove('hidden');
      DOMElements.skipBackward60Button.classList.remove('hidden');
    } else {
      DOMElements.screenshot.classList.add('hidden');
      DOMElements.loopButton.classList.add('hidden');
      DOMElements.skipForwardButton.classList.add('hidden');
      DOMElements.skipBackwardButton.classList.add('hidden');
      DOMElements.skipForward60Button.classList.add('hidden');
      DOMElements.skipBackward60Button.classList.add('hidden');
    }

    // FastStreamClient.downloadAgain: a stream from the network, not a file or an archive.
    if (this.client.player && /^https?:/i.test(this.client.source?.url || '') && !this.client.source?.loadedFromArchive) {
      DOMElements.redownload.classList.remove('hidden');
    } else {
      DOMElements.redownload.classList.add('hidden');
    }

    if (this.client.player && !this.client.player.canSave().cantSave) {
      DOMElements.download.classList.remove('hidden');
    } else {
      DOMElements.download.classList.add('hidden');
    }

    // MPV button: only meaningful when the extension can talk to the native
    // host (extension context, MPV mode enabled) and a source is playing.
    if (this.client.player && this.client.source && EnvUtils.isExtension() && this.client.options.mpvMode &&
        !EnvUtils.isAndroid()) {
      DOMElements.mpv.classList.remove('hidden');
    } else {
      DOMElements.mpv.classList.add('hidden');
    }

    if (this.client.player && window.self !== window.top) {
      DOMElements.windowedFullscreen.classList.remove('hidden');
    } else {
      DOMElements.windowedFullscreen.classList.add('hidden');
    }

    if (this.client.hasPreviousVideo()) {
      DOMElements.previousVideo.classList.remove('hidden');
    } else {
      DOMElements.previousVideo.classList.add('hidden');
    }

    // The next button only with a next video; the autoplay switch always.
    DOMElements.nextVideo.classList.toggle('hidden', !this.client.hasNextVideo());
    // The keyboard's next- and previous-track keys go where those buttons go.
    this.mediaKeys.update();

    // The audio-track list's button: only where there is a track to choose.
    DOMElements.audioTracksBtn.classList.toggle('hidden', !this.interfaceController.audioQualityChanger?.hasChoice);

    this.placeTools();
  }

  /** @return {Record<string, HTMLElement>} Each tool's element, by its name in the settings. */
  toolElements() {
    return /** @type {Record<string, HTMLElement>} */ (/** @type {unknown} */ ({
      playpause: DOMElements.playPauseButton,
      volume: DOMElements.volumeBlock,
      duration: DOMElements.duration,
      next: DOMElements.nextVideo,
      autoplay: DOMElements.autoplaySwitch,
      previous: DOMElements.previousVideo,
      pip: DOMElements.pip,
      screenshot: DOMElements.screenshot,
      redownload: DOMElements.redownload,
      download: DOMElements.download,
      mpv: DOMElements.mpv,
      playrate: DOMElements.playbackRate,
      fullscreen: DOMElements.fullscreen,
      windowedfs: DOMElements.windowedFullscreen,
      subtitles: DOMElements.subtitles,
      audioconfig: DOMElements.audioTracksBtn,
      sources: DOMElements.linkButton,
      settings: DOMElements.settingsButton,
      quality: DOMElements.videoSource,
      languages: DOMElements.languageButton,
      loop: DOMElements.loopButton,
      more: DOMElements.moreButton,
      forward: DOMElements.skipForwardButton,
      backward: DOMElements.skipBackwardButton,
      forward60: DOMElements.skipForward60Button,
      backward60: DOMElements.skipBackward60Button,
    }));
  }

  /**
   * @param {string} tool
   * @return {string} 'left', 'right' or 'extra'.
   */
  locationOf(tool) {
    const setting = this.client.options.toolSettings[tool];
    // Legacy: `enabled`.
    return ['left', 'right', 'extra'].includes(setting.location) ? setting.location : (setting.enabled ? 'right' : 'extra');
  }

  /** @return {string[]} The tools which have to give way in the bar as wide as it is now. */
  measureGivingWay() {
    const bar = DOMElements.rightToolsContainer.parentElement;
    if (!bar?.clientWidth || typeof getComputedStyle !== 'function') return [];
    // From the bar's own size, 30 px and --bar-growth: a hidden tool has none (.fluid_button, .fluid_autoplay_switch).
    const growth = bar.clientHeight - 30;
    const button = 32 + growth * 1.2;
    const gap = parseFloat(getComputedStyle(DOMElements.rightToolsContainer).columnGap) || 0;
    const time = parseFloat(getComputedStyle(DOMElements.duration).fontSize) * TIME_WIDTH;
    const widths = /** @type {Record<string, number>} */ ({duration: time, autoplay: 44 + growth * 1.6});
    const shown = Object.entries(this.toolElements())
        .filter(([tool, element]) => tool === 'more' || (this.locationOf(tool) !== 'extra' && !element.classList.contains('hidden')))
        .map(([tool]) => ({tool, width: (widths[tool] ?? button) + gap}));
    return toolsGivingWay(shown, bar.clientWidth);
  }

  /** The bar at another width, or with other tools: those which have no room, or have some again. */
  fitBar() {
    if (this.specialReorderModeEnabled || this.userIsReordering) return;
    if (this.measureGivingWay().join() !== this.gaveWay.join()) this.placeTools();
  }

  /** Puts each tool where the settings have it, or in the "more" menu where the bar has no room for it. */
  placeTools() {
    if (this.specialReorderModeEnabled) {
      return;
    }

    const toolSettings = this.client.options.toolSettings;
    const toolElements = this.toolElements();
    this.gaveWay = this.measureGivingWay();
    /** @type {Array<[HTMLElement, ToolSetting]>} */
    const leftToolPairs = [];
    /** @type {Array<[HTMLElement, ToolSetting]>} */
    const rightToolPairs = [];
    /** @type {Array<[HTMLElement, ToolSetting]>} */
    const extraToolPairs = [];
    /** @type {Array<[HTMLElement, ToolSetting]>} */
    const gaveWayPairs = [];

    for (const [tool, element] of Object.entries(toolElements)) {
      element.dataset.tool = tool;
      const location = this.locationOf(tool);
      if (this.gaveWay.includes(tool)) {
        gaveWayPairs.push([element, toolSettings[tool]]);
      } else if (location === 'left') {
        leftToolPairs.push([element, toolSettings[tool]]);
      } else if (location === 'right') {
        rightToolPairs.push([element, toolSettings[tool]]);
      } else {
        extraToolPairs.push([element, toolSettings[tool]]);
      }
      element.remove();
    }

    leftToolPairs.sort((a, b) => a[1].priority - b[1].priority);
    for (const [element] of leftToolPairs) {
      DOMElements.leftToolsContainer.appendChild(element);
    }

    rightToolPairs.sort((a, b) => a[1].priority - b[1].priority);
    for (const [element] of rightToolPairs) {
      DOMElements.rightToolsContainer.appendChild(element);
    }

    extraToolPairs.sort((a, b) => a[1].priority - b[1].priority);
    gaveWayPairs.sort((a, b) => a[1].priority - b[1].priority);
    // At the right end: their menus open to the left.
    for (const [element] of [...extraToolPairs, ...gaveWayPairs]) {
      DOMElements.extraTools.appendChild(element);
    }

    this.checkMoreTool();
  }

  checkMoreTool() {
    if (Array.from(DOMElements.extraTools.children).some((el) => {
      return !el.classList.contains('hidden');
    })) {
      DOMElements.moreButton.classList.remove('hidden');
    } else {
      DOMElements.moreButton.classList.add('hidden');
      DOMElements.extraTools.classList.remove('visible');
    }

    if (this.gaveWay.length || (DOMElements.leftToolsContainer.children.length === 0 && DOMElements.rightToolsContainer.children.length === 0)) {
      this.moveMoreTool(DOMElements.extraTools, DOMElements.rightToolsContainer);
    } else if (DOMElements.extraTools.children.length === 0) {
      this.moveMoreTool(DOMElements.rightToolsContainer, DOMElements.extraTools);
      this.moveMoreTool(DOMElements.leftToolsContainer, DOMElements.extraTools);
    }
  }

  /**
   * Moves the "more" tool from one tool bar to another.
   * @param {HTMLElement} source - The tool bar it may be in.
   * @param {HTMLElement} dest - The tool bar it goes to.
   */
  moveMoreTool(source, dest) {
    const more = Array.from(source.children).find((el) => /** @type {HTMLElement} */ (el).dataset.tool === 'more');
    if (more) {
      more.remove();
      dest.appendChild(more);
    }
  }

  checkToolsAndSave() {
    this.checkMoreTool();

    const toolSettings = this.client.options.toolSettings;
    const toolsIn = (/** @type {HTMLElement} */ container) => Array.from(container.children)
        .map((el) => /** @type {string} */ (/** @type {HTMLElement} */ (el).dataset.tool));
    const extra = toolsIn(DOMElements.extraTools);
    // Only there for want of room: each keeps its place in the bar, after the tool it stood behind.
    const away = this.gaveWay.filter((tool) => extra.includes(tool))
        .sort((a, b) => toolSettings[a].priority - toolSettings[b].priority);
    const inBar = (/** @type {HTMLElement} */ container, /** @type {string} */ location) => {
      const tools = toolsIn(container);
      for (const tool of away.filter((tool) => this.locationOf(tool) === location)) {
        const before = tools.findLastIndex((other) => this.locationOf(other) === location &&
          toolSettings[other].priority < toolSettings[tool].priority);
        tools.splice(before + 1, 0, tool);
      }
      return tools;
    };
    const places = {
      left: inBar(DOMElements.leftToolsContainer, 'left'),
      right: inBar(DOMElements.rightToolsContainer, 'right'),
      extra: extra.filter((tool) => !away.includes(tool)),
    };
    for (const [location, tools] of Object.entries(places)) {
      tools.forEach((tool, i) => {
        toolSettings[tool].priority = (i + 1) * 100;
        toolSettings[tool].location = location;
      });
    }

    Utils.setConfig('toolSettings', JSON.stringify(toolSettings));
    // A tool dragged out of "more" may still have no room.
    this.placeTools();
  }

  startReorderUI() {
    if (this.specialReorderModeEnabled) return;
    this.interfaceController.closeAllMenus();
    this.specialReorderModeEnabled = true;
    DOMElements.rightToolsContainer.classList.add('reordering');
    DOMElements.leftToolsContainer.classList.add('reordering');
    DOMElements.extraTools.classList.add('reordering');

    if (EnvUtils.isMobile()) {
      this.sortableRight.option('disabled', false);
      this.sortableLeft.option('disabled', false);
      this.sortableExtra.option('disabled', false);
    }
  }

  stopReorderUI() {
    if (!this.specialReorderModeEnabled) return;
    this.specialReorderModeEnabled = false;
    DOMElements.rightToolsContainer.classList.remove('reordering');
    DOMElements.leftToolsContainer.classList.remove('reordering');
    DOMElements.extraTools.classList.remove('reordering');

    if (EnvUtils.isMobile()) {
      this.sortableRight.option('disabled', true);
      this.sortableLeft.option('disabled', true);
      this.sortableExtra.option('disabled', true);
    }
    this.placeTools();
  }
}
