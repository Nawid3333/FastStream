// @ts-check
import {PlayerModes} from '../enums/PlayerModes.mjs';

export class PlayerLoader {
  /**
   * @param {string} mode
   * @param {import('../FastStreamClient.mjs').FastStreamClient} client
   * @param {{isPreview?: boolean, isAudioOnly?: boolean}} options
   * @return {Promise<import('../FastStreamClient.mjs').Player>}
   */
  async createPlayer(mode, client, options) {
    const {default: Player} = await this.load(mode);
    return new Player(client, options);
  }

  /**
   * A mode's player module, loaded once: a second call gets the first's. Literal specifiers, so static readers
   * (addons-linter) see every file; lazy, as dash.js and hls.js are big.
   * @param {string} mode
   * @return {Promise<{default: new (client: import('../FastStreamClient.mjs').FastStreamClient,
   *   options: {isPreview?: boolean, isAudioOnly?: boolean}) => import('../FastStreamClient.mjs').Player}>}
   */
  async load(mode) {
    switch (mode) {
      case PlayerModes.DIRECT:
        return import('./DirectVideoPlayer.mjs');
      case PlayerModes.ACCELERATED_MP4:
        return import('./mp4/MP4Player.mjs');
      case PlayerModes.ACCELERATED_HLS:
        return import('./hls/HLSPlayer.mjs');
      case PlayerModes.ACCELERATED_DASH:
        return import('./dash/DashPlayer.mjs');
      case PlayerModes.ACCELERATED_VM:
        return import('./vm/VMPlayer.mjs');
      default:
        throw new Error(`Unknown player mode: ${mode}`);
    }
  }
}
