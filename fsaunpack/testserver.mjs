// express
import express from 'express';
import {rateLimit} from 'express-rate-limit';
import {randomBytes} from 'node:crypto';
import fs from 'fs';

const fileDir = './output';
const port = Number(process.env.PORT) || 3000;
const replayPrefix = `/${randomBytes(32).toString('hex')}`;
const playbackOrigin = process.env.REPLAY_ORIGIN;
if (playbackOrigin) {
  const origin = URL.parse(playbackOrigin);
  if (!origin?.host || !['http:', 'https:', 'moz-extension:', 'chrome-extension:'].includes(origin.protocol) ||
      playbackOrigin !== `${origin.protocol}//${origin.host}`) {
    throw new Error('REPLAY_ORIGIN must be one exact playback origin, with no trailing slash');
  }
}

const app = express();

const header = JSON.parse(fs.readFileSync(`${fileDir}/header.json`));
const numberOfEntries = header.number_of_entries;

// One lookup for every recorded path, not one route each: express reads a route's path
// as a pattern, where ':' starts a parameter, and express 5 rejects '(', ')' and '*'
// outright. A recorded URL can hold any of them.
const files = new Map();

console.log(`Serving ${numberOfEntries} entries`);
for (let i = 0; i < numberOfEntries; i++) {
  const entryHeader = JSON.parse(fs.readFileSync(`${fileDir}/${i}.json`));
  const dataLocation = entryHeader.responseType !== 'arraybuffer' ? `${i}.txt` : `${i}.bin`;

  const entryURL = entryHeader.url;
  const entryURLPath = new URL(entryURL).pathname;
  console.log(entryURLPath);

  // The first entry for a path wins, as the first route registered for it did.
  if (!files.has(entryURLPath)) files.set(entryURLPath, dataLocation);
}

// Every request reads a file. 1,000 a second is far more than a player replaying the
// archive asks for, and stops a page that loops on the server from tying up the disk
// (CodeQL's js/missing-rate-limiting).
app.use(rateLimit({windowMs: 1000, limit: 1000, standardHeaders: 'draft-8', legacyHeaders: false}));

// GET (and HEAD, which express answers for a GET route)
app.use((req, res) => {
  if (!req.path.startsWith(`${replayPrefix}/`)) return res.sendStatus(404);
  const origin = req.get('Origin');
  if (origin !== undefined && origin !== playbackOrigin) return res.sendStatus(403);

  const dataLocation = req.method === 'GET' || req.method === 'HEAD' ?
    files.get(req.path.slice(replayPrefix.length)) : undefined;
  if (!dataLocation) return res.sendStatus(404);

  res.vary('Origin');
  if (origin !== undefined) res.set('Access-Control-Allow-Origin', playbackOrigin);
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.sendFile(dataLocation, {
    root: fileDir,
  });
});


// This machine only: the archive is a recording of a stream, and its manifests can hold
// the CDN's tokens. On all interfaces, anyone on the same network could fetch it.
app.listen(port, '127.0.0.1', () => {
  console.log(`Listening on port ${port} of 127.0.0.1`);
  // Append recorded paths without their leading slash. Keep this URL private.
  // For cross-origin playback, set REPLAY_ORIGIN to the player's exact origin.
  console.log(`Private replay base URL: http://127.0.0.1:${port}${replayPrefix}/`);
});
