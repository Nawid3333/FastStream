// @ts-check
import {Utils} from '../utils/Utils.mjs';
import {FSBlob} from './FSBlob.mjs';

/* ! streamsaver. MIT License. Jimmy Wärting <https://jimmy.warting.se/opensource> */
export const streamSaver = {
  createWriteStream,
};

// Ensures two saves started in the same millisecond never share an OPFS
// identifier - Math.random() alone left a real (if small) chance of two
// concurrent saves colliding on one file and corrupting both.
let saveCounter = 0;

/**
 * Where a save's chunks go: one OPFS file, or blobs in the blob store.
 * @typedef {{write: (chunk: Uint8Array) => Promise<void>, close: () => Promise<void>,
 *   abort: () => Promise<void>}} SaveSink
 */

/**
 * @param {string} filename
 * @param {{writableStrategy?: QueuingStrategy<Uint8Array>}} opts
 * @param {number} [size] - Not used.
 * @return {WritableStream<Uint8Array>}
 */
function createWriteStreamBlob(filename, opts, size) {
  // Firefox extension pages have no ServiceWorker (navigator.serviceWorker
  // is undefined on moz-extension://), so the "streaming" transport is
  // unavailable there and this fallback IS the real path for every streamed
  // save (accelerated MP4, DIRECT webm, archive dumps). It used to
  // accumulate every chunk as an in-RAM Blob plus an OPFS copy, then
  // assemble a second full copy with new Blob(chunks) - a several-GB spike
  // for a several-hundred-MB video, which froze the tab and looked like the
  // save never happened. Instead: write chunks progressively into ONE OPFS
  // file (disk-backed, flat memory), then hand the download a disk-backed
  // File. The MP4 converters (HLS2MP4, MP4Merger) do the same through SaveFile.mjs.

  // Which of the two sinks below this uses can only be decided once the blob
  // store's backend has finished setting up. Reading blobManager.opfsManager
  // synchronously here used to pick OPFS in a Firefox private window - where
  // getDirectory() is present and throws - and every write() then rejected
  // instead of falling back, so saving was dead in private windows rather
  // than merely slower.
  // The blob store itself is made then too: a save that failed before its first
  // write (a direct download's bad status code) left one, with its OPFS worker
  // and heartbeat, running until the tab closed.
  /** @type {Promise<SaveSink>|null} */
  let sinkPromise = null;
  const getSink = () => {
    if (!sinkPromise) {
      const blobManager = new FSBlob();
      sinkPromise = blobManager.ready().then((ready) =>
        ready && blobManager.opfsManager ?
          createOPFSSink(filename, blobManager) :
          createMemorySink(filename, blobManager));
    }
    return sinkPromise;
  };

  return new WritableStream({
    async write(chunk) {
      await (await getSink()).write(chunk);
    },
    async close() {
      await (await getSink()).close();
    },
    async abort() {
      // Nothing was written, so there is nothing to undo.
      if (sinkPromise) {
        await (await sinkPromise).abort();
      }
    },
  }, opts.writableStrategy);
}

/**
 * Revokes a save's URL and closes its blob store once its download is over. Firefox reads
 * the file from the store's OPFS session as it downloads it, and a closed session is
 * deleted by the next prune (any player or save starting, 10 s after its last heartbeat):
 * closed on a fixed two-minute timer, a longer download (a big video to a slow disk) lost
 * its file midway, with no message. Never sooner than those two minutes, which is all a
 * download without an id to follow (a link click) has. Once Firefox said the download is
 * over, the file on disk goes with the store; it stayed until another player started.
 * @param {FSBlob} blobManager
 * @param {string} url - The blob: URL being downloaded.
 * @param {*} download - What Utils.downloadURL resolved with.
 * @return {Promise<void>} Not awaited: the save is done before its download is.
 */
async function closeWhenDownloaded(blobManager, url, download) {
  const [over] = await Promise.all([
    Utils.revokeWhenDownloaded(url, download),
    Utils.asyncTimeout(120000),
  ]);
  blobManager.close(over);
}

/**
 * Progressive, disk-backed sink: every chunk is appended to one OPFS file and
 * the finished file goes to the download as a File, so RAM stays flat no
 * matter the video size.
 * @param {string} filename
 * @param {FSBlob} blobManager one whose OPFS backend is live
 * @return {SaveSink}
 */
function createOPFSSink(filename, blobManager) {
  const opfs = /** @type {NonNullable<typeof blobManager.opfsManager>} */ (blobManager.opfsManager);
  const identifier = 'save-' + Date.now() + '-' + (saveCounter++);
  const opfsWriterReady = opfs.saveBegin(identifier);

  return {
    async write(chunk) {
      await opfsWriterReady;
      // Copy into a fresh, transferable ArrayBuffer: chunks may be views
      // (byteOffset/byteLength != whole buffer), and saveAppend transfers
      // the underlying buffer.
      const copy = chunk.buffer.slice(
          chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
      await opfs.saveAppend(identifier, new Uint8Array(copy));
    },
    async close() {
      /** @type {string|null} */
      let url = null;
      let download;
      try {
        await opfsWriterReady;
        await opfs.saveEnd(identifier);
        const file = await opfs.getSavedFile(identifier);
        url = URL.createObjectURL(file);
        download = await Utils.downloadURL(url, filename);
      } catch (e) {
        // Nothing will read the file: it goes now, with its session, as on
        // abort(). The worker and its heartbeat ran until the tab closed.
        if (url) {
          URL.revokeObjectURL(url);
        }
        await opfs.saveAbort(identifier).catch(() => {});
        blobManager.close(/* removeFiles */ true);
        throw e;
      }
      // chrome.downloads resolves before Firefox has read the blob URL: kept until the
      // download is over (revokeWhenDownloaded), and the OPFS file behind it too.
      closeWhenDownloaded(blobManager, url, download);
    },
    async abort() {
      await opfsWriterReady.catch(() => {});
      await opfs.saveAbort(identifier).catch(() => {});
      blobManager.close(/* removeFiles */ true);
    },
  };
}

const MEMORY_SINK_PENDING = 8;
// The fallback can read every stored chunk back into RAM at close(), so the
// budget covers the entire save, even if every offload succeeds.
const MEMORY_SINK_BUDGET = 64 * 1024 * 1024;
const MEMORY_SINK_MIN_CHUNK_COST = 4096;

/**
 * Memory-fallback sink, for environments without OPFS (a Firefox private
 * window, and the web build where service workers may or may not exist).
 * Keeps small saves working even when no storage backend is available.
 * @param {string} filename
 * @param {FSBlob} blobManager
 * @return {SaveSink}
 */
function createMemorySink(filename, blobManager) {
  /** @type {string[]} The blob store's identifiers of the chunks, in order. */
  const blobs = [];
  // Chunks the blob store is still moving to disk. write() used to return at
  // once, so a fast producer (a direct download read as fast as the network
  // gives it) had the whole file in RAM as Blobs before the Cache backend took
  // them; it now waits once MEMORY_SINK_PENDING are on their way.
  /** @type {Promise<unknown>[]} */
  const pending = [];
  let budgetUsed = 0;
  const discard = async () => {
    blobs.length = 0;
    pending.length = 0;
    await blobManager.clear().catch(() => {});
    blobManager.close();
  };
  return {
    async write(chunk) {
      if (!chunk.byteLength) return;
      // Charge small chunks for their separate Blob, identifier and store entries.
      const cost = Math.max(chunk.byteLength, MEMORY_SINK_MIN_CHUNK_COST);
      if (budgetUsed + cost > MEMORY_SINK_BUDGET) {
        // A rejected write errors the stream without calling the sink's abort().
        await discard();
        throw new Error('Save exceeds the memory limit without OPFS');
      }
      budgetUsed += cost;
      const identifier = blobManager.createBlob(chunk);
      blobs.push(identifier);
      pending.push(blobManager.whenStored(identifier));
      if (pending.length >= MEMORY_SINK_PENDING) {
        await pending.shift();
      }
    },
    async close() {
      /** @type {string|null} */
      let url = null;
      let download;
      try {
        const chunks = /** @type {Array<Blob|File>} */ (await Promise.all(blobs.map((blob) => blobManager.getBlob(blob))));
        // A chunk the store no longer has (the Cache API let it go) fails the save, as in
        // SaveFile: in the file it was the word "undefined", behind a "Save complete".
        if (chunks.some((chunk) => !chunk)) {
          throw new Error('A piece of the saved file is gone');
        }
        const blob = new Blob(chunks, {type: 'application/octet-stream'});
        url = URL.createObjectURL(blob);
        download = await Utils.downloadURL(url, filename);
      } catch (e) {
        // Nothing will read the file, as in the OPFS sink: the URL kept the whole video in
        // memory, and the store its worker, until the tab closed.
        if (url) {
          URL.revokeObjectURL(url);
        }
        await discard();
        throw e;
      }
      closeWhenDownloaded(blobManager, url, download);
    },
    abort: discard,
  };
}

/**
 * Creates a WritableStream that saves its input to disk.
 *
 * This used to branch on a MessageChannel/ServiceWorker "streaming"
 * transport, borrowed from streamsaver.js. That transport requires a
 * ServiceWorker in the same page, which no current build target has -
 * Firefox extension pages don't expose one (navigator.serviceWorker is
 * undefined on moz-extension://) and neither does a plain web page (no
 * `chrome.extension` for EnvUtils.isExtension() to find). It had already
 * been dead code since 9ef061b1 moved every streamed save onto the OPFS
 * blob fallback below; removed rather than fixed the ReferenceErrors
 * (`fn`/`sw` were never declared) it had picked up along the way, since
 * nothing could reach them to notice.
 *
 * @param  {string} filename filename that should be used
 * @param  {{writableStrategy?: QueuingStrategy<Uint8Array>}} [options] The stream's
 *     queuing strategy; no caller passes one.
 * @param  {number} [size]     deprecated
 * @return {WritableStream<Uint8Array>}
 */
function createWriteStream(filename, options, size) {
  return createWriteStreamBlob(filename, options || {}, size);
}
