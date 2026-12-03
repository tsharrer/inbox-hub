#!/usr/bin/env node
// Builds dist/inbox-hub-selfhost.zip: the files someone needs to run Rora Cloud on their own
// Cloudflare account (and the CLI, for `inbox-hub update --cloud`).
//
//   node scripts/package-selfhost.mjs                 branded copy (checks for updates with a license key)
//   node scripts/package-selfhost.mjs --white-label   unbranded copy: no hosting offer, no update checks,
//                                                     and the build fails if any file still names the seller.

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeZip } from '../server/zip.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const whiteLabel = process.argv.includes('--white-label');
const INCLUDE = ['LICENSE', 'README.md', 'CHATGPT-AND-PERPLEXITY.md', 'package.json', 'bin', 'server', 'cloud', 'drive-bridge'];
const SELLER = /better\s*monday|bettermonday/i;

export const UNBRANDED_BRANDING = `// No hosting provider and no update checks for this copy: the setup page offers this computer
// and self-host, and Rora only ever contacts the user's own email and calendar providers.
export const HOSTED_BY = null;
export const UPDATES = null;
export const DRIVE_BRIDGE_TEMPLATE = null;
export const MICROSOFT_CLIENT_ID = null;
`;

// Only the seller deploys this one; buyers self-host with cloud/wrangler.jsonc.
const SELLER_ONLY = new Set(['cloud/wrangler.hosted.jsonc']);

function walk(path) {
  if (SELLER_ONLY.has(relative(root, path).split('\\').join('/'))) return [];
  if (statSync(path).isDirectory()) return readdirSync(path).sort().flatMap((name) => walk(join(path, name)));
  return [path];
}

export function selfHostEntries({ unbranded = false } = {}) {
  const prefix = unbranded ? 'inbox-hub/' : 'inbox-hub-selfhost/';
  const entries = INCLUDE.flatMap((name) => walk(join(root, name))).map((path) => {
    const name = relative(root, path).split('\\').join('/');
    let data = readFileSync(path);
    if (unbranded && name === 'server/branding.mjs') data = Buffer.from(UNBRANDED_BRANDING);
    return { name: prefix + name, data };
  });
  if (unbranded) {
    const named = entries.filter((e) => SELLER.test(e.data.toString('utf8'))).map((e) => e.name);
    if (named.length) {
      throw new Error(`These files still name the seller; make an unbranded version of each first:\n  ${named.join('\n  ')}`);
    }
  }
  return entries;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const out = join(root, 'dist', whiteLabel ? 'inbox-hub-selfhost-unbranded.zip' : 'inbox-hub-selfhost.zip');
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(out, writeZip(selfHostEntries({ unbranded: whiteLabel })));
    process.stdout.write(`${out}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
