import fs from 'fs';
import path from 'path';

// Run in the archive's folder: node <here>/unpack.mjs recording.fsa. testserver.mjs, run in the same folder, serves it.
const outputDir = 'output';
const folder = process.cwd().replace(/[\\/]$/, '') + path.sep;
const inputFile = path.resolve(process.argv[2] ?? '');
if (!inputFile.startsWith(folder)) {
  throw new Error('Name an archive in the folder this runs in');
}

fs.mkdirSync(outputDir, {recursive: true});

console.log(`Unpacking ${inputFile} to ${outputDir}...`);

// read input file
const inputBuffer = fs.readFileSync(inputFile);

let index = 0;

/**
 * Reads the length-prefixed JSON at the index and moves past it.
 * @param {string} label - Names it in an error.
 * @return {any}
 */
function readHeader(label) {
  const start = index + 4;
  const end = start <= inputBuffer.length ? start + inputBuffer.readUInt32BE(index) : Infinity;
  if (end > inputBuffer.length) throw new Error(`${label}: header exceeds the archive`);
  index = end;
  return JSON.parse(inputBuffer.subarray(start, end).toString());
}

// read header
const header = readHeader('Archive');

// write header to file
fs.writeFileSync(`${outputDir}/header.json`, JSON.stringify(header, null, 2));

console.log(`Header: ${index - 4} bytes, ${header.number_of_entries} entries`);

// read entries
for (let i = 0; i < header.number_of_entries; i++) {
  const entryHeader = readHeader(`Entry ${i}`);
  const dataSize = entryHeader.dataSize;
  // A negative size would lead back to an entry already read.
  if (!Number.isSafeInteger(dataSize) || dataSize < 0 || dataSize > inputBuffer.length - index) {
    throw new Error(`Entry ${i}: invalid data size ${dataSize}`);
  }
  const data = inputBuffer.subarray(index, index + dataSize);
  index += dataSize;

  fs.writeFileSync(`${outputDir}/${i}.json`, JSON.stringify(entryHeader, null, 2));
  if (entryHeader.responseType !== 'arraybuffer') {
    // write data to file
    fs.writeFileSync(`${outputDir}/${i}.txt`, data.toString());
  } else {
    // write data to file
    fs.writeFileSync(`${outputDir}/${i}.bin`, data);
  }

  let urlTrun = entryHeader.url;
  if (urlTrun.length > 30) {
    urlTrun = urlTrun.substring(0, 30) + '...';
  }

  console.log(`Entry ${i}: Size: ${dataSize}, URL: ${urlTrun}`);
}

// read entries

/*

  static async parseFSA(largeBuffer, progressCallback, downloadManager) {
    const entries = [];

    const headerSize = await largeBuffer.uint32();
    const header = JSON.parse(new TextDecoder().decode(await largeBuffer.read(headerSize)));

    for (let i = 0; i < header.number_of_entries; i++) {
      const entryHeaderSize = await largeBuffer.uint32();
      const entryHeader = JSON.parse(new TextDecoder().decode(await largeBuffer.read(entryHeaderSize)));
      const dataSize = entryHeader.dataSize;

      const entry = new DownloadEntry({
        url: entryHeader.url,
        rangeStart: entryHeader.rangeStart,
        rangeEnd: entryHeader.rangeEnd,
        responseType: entryHeader.responseType,
        storeRaw: entryHeader.storeRaw,
      });

      entry.stats = entryHeader.stats;
      entry.status = DownloadStatus.DOWNLOAD_COMPLETE;
      entry.responseURL = entryHeader.responseURL;
      entry.responseHeaders = entryHeader.responseHeaders;

      if (entry.storeRaw) {
        entry.data = await largeBuffer.read(dataSize);
        if (entry.responseType !== 'arraybuffer') {
          entry.data = new TextDecoder().decode(entry.data);
        }
      } else {
        const mimeType = entry.responseType === 'arraybuffer' ? 'application/octet-stream' : 'text/plain';
        entry.data = new Blob(await largeBuffer.getParts(dataSize), {
          type: mimeType,
        });
      }

      entry.dataSize = Utils.getDataByteSize(entry.data);

      if (downloadManager) {
        downloadManager.archiveEntryData(entry);
      }

      entries.push(entry);
      if (progressCallback) {
        progressCallback(i / header.number_of_entries);
      }
    }

    return {
      source: header.source,
      currentLevel: header.currentLevel,
      currentAudioLevel: header.currentAudioLevel,
      entries,
    };
  }
  */
