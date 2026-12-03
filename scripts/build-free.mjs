#!/usr/bin/env node
// Builds dist/free/: the public, email-only plugin for Claude's plugin directory. Push that folder
// (and only that folder) to the public repo. Paid code never goes in it: Drive, Docs, Sheets,
// Slides, Forms and calendars are replaced by the small stubs in scripts/free-edition/, the cloud
// server and the Drive bridge are left out, and the build fails if any paid file sneaks in.
//
//   node scripts/build-free.mjs [--out <folder>]

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const stubs = join(root, 'scripts', 'free-edition');

// The listing name is permanent once published. Change it here before the first submission.
export const FREE_NAME = 'rora-by-better-monday';
export const FREE_DISPLAY_NAME = 'Rora by Better Monday (Free)';

// No bin/ (the CLI): the free plugin is set up from the setup page only.
const COPY = ['LICENSE', '.mcp.json', 'server', 'commands', 'skills', '.claude-plugin/icon.png'];
const REPLACE = {
  'server/edition.mjs': 'edition.mjs',
  'server/drive-tools.mjs': 'drive-tools.mjs',
  'server/providers/drive.mjs': 'drive.mjs',
  'server/providers/caldav.mjs': 'caldav.mjs',
  'server/providers/calendars.mjs': 'calendars.mjs',
  'server/calendar-tools.mjs': 'calendar-tools.mjs',
  'server/env-credentials.mjs': 'env-credentials.mjs',
  'README.md': 'README.md',
  'LICENSE': 'LICENSE',
};
// Full-version code that must never appear in the free build.
const PAID_ONLY = ['server/ics.mjs'];
const PAID_MARKERS = [
  /slides_edit|sheets_edit|forms_edit|docs_edit|calendar_edit|name: 'calendar_events'/,
  /googleapis\.com\/drive|auth\/drive|calendar\/v3|auth\/calendar|calendarView|Calendars\.Read/,
  /BEGIN:VCALENDAR|calendar-query|expandEvents/,
  /process\.env\.INBOX_HUB_(ACCOUNTS|GOOGLE|MICROSOFT)|bettermondayservices\.com\/api/,
];

function walk(path) {
  if (statSync(path).isDirectory()) return readdirSync(path).sort().flatMap((name) => walk(join(path, name)));
  return [path];
}

export function buildFree(out = join(root, 'dist', 'free')) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const name of COPY) cpSync(join(root, name), join(out, name), { recursive: true });
  for (const name of PAID_ONLY) rmSync(join(out, name), { force: true });
  for (const [target, stub] of Object.entries(REPLACE)) writeFileSync(join(out, target), readFileSync(join(stubs, stub)));
  // The free edition never contacts Better Monday: no update or license checks.
  const branding = join(out, 'server', 'branding.mjs');
  const brandingText = readFileSync(branding, 'utf8').replace(/export const UPDATES = \{[\s\S]*?\n\};/, 'export const UPDATES = null;');
  if (!/export const UPDATES = null;/.test(brandingText)) throw new Error('could not turn off update checks in the free build');
  writeFileSync(branding, brandingText);
  // Setup page text about calendars and Drive is marked <!--full-->...<!--/full--> and cut out here.
  const page = join(out, 'server', 'setup-page.html');
  writeFileSync(page, readFileSync(page, 'utf8').replace(/<!--full-->[\s\S]*?<!--\/full-->/g, ''));

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const description = 'Everything in your orbit. Every email inbox in Claude at once: Gmail, Outlook/Microsoft 365, iCloud, Yahoo and any IMAP. Search, triage, follow-ups and drafts in your voice, labeled by inbox. Sign-ins stay on your computer.';
  writeFileSync(join(out, 'package.json'), `${JSON.stringify({
    name: FREE_NAME, version: pkg.version, description, type: 'module', license: pkg.license, private: true,
    author: pkg.author, engines: pkg.engines,
  }, null, 2)}\n`);
  const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  writeFileSync(join(out, '.claude-plugin', 'plugin.json'), `${JSON.stringify({
    ...plugin, network: undefined, name: FREE_NAME, displayName: FREE_DISPLAY_NAME, description, license: 'SEE LICENSE IN LICENSE',
    keywords: ['email', 'gmail', 'outlook', 'imap', 'inbox', 'triage'],
  }, null, 2)}\n`);
  writeFileSync(join(out, '.claude-plugin', 'marketplace.json'), `${JSON.stringify({
    name: FREE_NAME, owner: plugin.author,
    plugins: [{ name: FREE_NAME, source: './', description: 'Every email inbox in Claude at once.' }],
  }, null, 2)}\n`);
  const mcp = JSON.parse(readFileSync(join(root, '.mcp.json'), 'utf8'));
  writeFileSync(join(out, '.mcp.json'), `${JSON.stringify({ mcpServers: { [FREE_NAME]: Object.values(mcp.mcpServers)[0] } }, null, 2)}\n`);

  // Guard: nothing from the paid version made it in.
  const leaks = walk(out).filter((path) => /\.(mjs|js|json|md|html)$/.test(path)).flatMap((path) => {
    const text = readFileSync(path, 'utf8');
    const rel = relative(out, path).split('\\').join('/');
    if (rel === 'server/chief.mjs') return []; // instructions text names tools; no paid code
    return PAID_MARKERS.filter((re) => re.test(text)).map((re) => `${rel} matches ${re}`);
  });
  if (leaks.length) throw new Error(`Paid code found in the free build:\n${leaks.join('\n')}`);
  for (const name of ['cloud', 'drive-bridge', 'server/ics.mjs', 'bin']) {
    if (existsSync(join(out, name))) throw new Error(`${name} must not be in the free build`);
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const at = process.argv.indexOf('--out');
  const out = buildFree(at > 0 ? process.argv[at + 1] : undefined);
  process.stdout.write(`Free edition built in ${out}\n`);
}
