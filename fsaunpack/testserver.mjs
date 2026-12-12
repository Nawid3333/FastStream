// express
import express from 'express';
import {rateLimit} from 'express-rate-limit';
import fs from 'fs';

const fileDir = './output';
const port = Number(process.env.PORT) || 3000;
// The origin of a web page that may read the recordings (the web build's, say). FastStream
// in Firefox needs no entry here: its host permission reads them without CORS.
const replayOrigin = process.env.REPLAY_ORIGIN;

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

// A site that points its own name at 127.0.0.1 would be same-origin and need no CORS.
app.use((req, res, next) => {
  if (req.hostname === '127.0.0.1' || req.hostname === 'localhost') return next();
  res.sendStatus(403);
});

// GET (and HEAD, which express answers for a GET route)
app.use((req, res, next) => {
  const dataLocation = req.method === 'GET' || req.method === 'HEAD' ? files.get(req.path) : undefined;
  if (!dataLocation) return next();
  if (replayOrigin) res.header('Access-Control-Allow-Origin', replayOrigin);
  res.sendFile(dataLocation, {
    root: fileDir,
  });
});


// This machine only: the archive is a recording of a stream, and its manifests can hold
// the CDN's tokens. On all interfaces, anyone on the same network could fetch it.
app.listen(port, '127.0.0.1', () => {
  console.log(`Listening on port ${port} of 127.0.0.1`);
});
