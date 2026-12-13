// The real Firefox VPN (firefox-vpn-live.yml): the classic suite's add-on and harness, in a
// profile signed in to the test account: a copy of its signedInUser.json, which the workflow
// puts at SIGNIN_FILE (vpnSignIn.mjs). The profile is a folder given by path, not a zip in the
// capabilities: a failed session request is printed with its arguments.
//
// Run with: pnpm run test:vpn (docs/notes/workflows.md, "Firefox VPN live check")
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {recordRetriedSpecs} from './retriedSpecs.mjs';
import {SIGNIN_FILE} from './vpnSignIn.mjs';
import {config as classic} from './wdio.classic.conf.mjs';

if (!fs.existsSync(SIGNIN_FILE)) {
  throw new Error(`No sign-in at ${SIGNIN_FILE}: the signedInUser.json of a profile signed in to the test account`);
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'faststream-vpn-'));
fs.copyFileSync(SIGNIN_FILE, path.join(profile, 'signedInUser.json'));
const removeProfile = () => fs.rmSync(profile, {recursive: true, force: true});
process.on('exit', removeProfile);

const specsDir = path.join(import.meta.dirname, 'vpn-specs');
const caps = structuredClone(classic.capabilities);
const firefox = caps[0]['moz:firefoxOptions'];
firefox.args = [...firefox.args, '-profile', profile];
firefox.prefs['browser.ipProtection.enabled'] = true;
// Firefox's own value: an automated Firefox has a dummy there, and the copied tokens last one day.
firefox.prefs['identity.fxaccounts.auth.uri'] = 'https://api.accounts.firefox.com/v1';
// The name the account lists this sign-in under, rather than the runner's.
firefox.prefs['identity.fxaccounts.account.device.name'] = 'FastStream CI';

export const config = {
  ...classic,
  capabilities: caps,
  specs: fs.readdirSync(specsDir).filter((name) => name.endsWith('.e2e.mjs')).map((name) => path.join(specsDir, name)),
  onWorkerEnd: recordRetriedSpecs(classic.outputDir, 'vpn'),
  onComplete: async function(...args) {
    try {
      await classic.onComplete?.(...args);
    } finally {
      removeProfile();
    }
  },
};
