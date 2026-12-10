// Where firefox-vpn-live.yml puts the test account's sign-in for wdio.vpn.conf.mjs: a fixed
// place in the temp folder, not one a variable names (CodeQL's js/path-injection).
import os from 'node:os';
import path from 'node:path';

export const SIGNIN_DIR = path.join(os.tmpdir(), 'faststream-vpn-account');
export const SIGNIN_FILE = path.join(SIGNIN_DIR, 'signedInUser.json');
