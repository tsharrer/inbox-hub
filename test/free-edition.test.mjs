// The public free edition: email tools only, no paid code inside, and the upgrade path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FREE_TOOLS, editionInfo, toolsForEdition } from '../server/plan.mjs';
import { createTools } from '../server/tools.mjs';
import { buildFree } from '../scripts/build-free.mjs';

const PAID = ['calendar_events', 'calendar_edit', 'drive_search', 'drive_read_file', 'drive_create_file', 'drive_copy_file', 'drive_move_file', 'drive_shared_drives', 'docs_edit', 'sheets_read', 'sheets_edit', 'slides_read', 'slides_edit', 'forms_read', 'forms_edit'];

test('full edition keeps every tool; free edition is email only', () => {
  const full = createTools({ env: {}, openSetup: false, updates: null });
  const names = new Set(full.map((t) => t.name));
  for (const name of FREE_TOOLS) assert.ok(names.has(name), `${name} is in FREE_TOOLS but not a tool`);
  for (const name of PAID) assert.ok(names.has(name), `${name} missing from the full edition`);
  const free = createTools({ env: {}, openSetup: false, updates: null, edition: 'free' }).map((t) => t.name);
  assert.deepEqual(free.sort(), [...FREE_TOOLS].sort());
  assert.equal(toolsForEdition(full, 'full').length, full.length);
  assert.equal(editionInfo('full'), null);
  assert.match(editionInfo('free').upgrade_url, /^https:\/\//);
});

test('no tool description advertises the upgrade (directory rule)', () => {
  for (const t of createTools({ env: {}, openSetup: false, updates: null })) {
    assert.ok(!/upgrade|\$79|buy |full version/i.test(t.description), `${t.name} description promotes`);
  }
});

const walk = (p) => (statSync(p).isDirectory() ? readdirSync(p).flatMap((n) => walk(join(p, n))) : [p]);

test('free build: no paid code, and the server it ships lists only email tools', () => {
  const out = buildFree(mkdtempSync(join(tmpdir(), 'ih-free-')));
  for (const gone of ['cloud', 'drive-bridge', 'server/ics.mjs', 'test', 'scripts', 'bin']) assert.ok(!existsSync(join(out, gone)), `${gone} leaked`);
  assert.match(readFileSync(join(out, 'server/edition.mjs'), 'utf8'), /'free'/);
  assert.doesNotMatch(readFileSync(join(out, 'server/providers/drive.mjs'), 'utf8'), /googleapis/);
  for (const file of walk(out).filter((f) => /\.(mjs|html)$/.test(f))) {
    assert.doesNotMatch(readFileSync(file, 'utf8'), /calendar\/v3|calendarView|auth\/calendar|auth\/drive|Calendars\.Read|VCALENDAR/, `calendar or Drive code in ${file}`);
  }
  assert.ok(!existsSync(join(out, 'server/ics.mjs')));
  for (const file of walk(out)) assert.doesNotMatch(readFileSync(file, 'utf8'), /IHUB_LICENSE_SECRET|sk_live_|ihdb_[A-Za-z0-9]{10}/, file);
  const plugin = JSON.parse(readFileSync(join(out, '.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(plugin.name, 'rora-by-better-monday');
  assert.match(readFileSync(join(out, 'server/branding.mjs'), 'utf8'), /export const UPDATES = null;/, 'the free edition never phones home');
  assert.equal(JSON.parse(readFileSync(join(out, 'package.json'), 'utf8')).bin, undefined);

  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_inboxes', arguments: {} } },
  ].map((m) => JSON.stringify(m)).join('\n');
  const run = spawnSync(process.execPath, [join(out, 'server/index.mjs')], {
    input, encoding: 'utf8', timeout: 15000, env: { ...process.env, INBOX_HUB_HOME: mkdtempSync(join(tmpdir(), 'ih-home-')) },
  });
  const replies = Object.fromEntries(run.stdout.trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.deepEqual(replies[2].result.tools.map((t) => t.name).sort(), [...FREE_TOOLS].sort());
  assert.doesNotMatch(replies[1].result.instructions, /calendar_events merges/);
  assert.equal(JSON.parse(replies[3].result.content[0].text).plan.edition, 'free');

  // Once the full version is installed, the free plugin lists nothing, so tools aren't doubled.
  const home = mkdtempSync(join(tmpdir(), 'ih-both-'));
  writeFileSync(join(home, 'full-version.json'), '{}');
  const both = spawnSync(process.execPath, [join(out, 'server/index.mjs')], { input, encoding: 'utf8', timeout: 15000, env: { ...process.env, INBOX_HUB_HOME: home } });
  const listed = both.stdout.trim().split('\n').map((l) => JSON.parse(l)).find((m) => m.id === 2);
  assert.deepEqual(listed.result.tools, []);
});

test('free edition: a valid license key means the full version is ready to install', async () => {
  const { setLicense, checkNow } = await import('../server/update-install.mjs');
  process.env.INBOX_HUB_HOME = mkdtempSync(join(tmpdir(), 'ih-lic-'));
  const fetchImpl = async () => new Response(JSON.stringify({ latest: '0.15.0', update_available: false }), { status: 200 });
  const saved = await setLicense('IHUB-AAAA-BBBB-CCCC-DDDD-EEEE', { fetchImpl, edition: 'free' });
  assert.equal(saved.edition, 'free');
  assert.equal(saved.check.upgrade_ready, true);
  assert.equal(saved.check.update_available, true);
  const full = await checkNow({ fetchImpl, edition: 'full' });
  assert.equal(full.update_available, false);
  const bad = await setLicense('IHUB-AAAA-BBBB-CCCC-DDDD-EEEE', { fetchImpl: async () => new Response('{"message":"nope"}', { status: 403 }), edition: 'free' });
  assert.ok(!bad.check.upgrade_ready);
  delete process.env.INBOX_HUB_HOME;
});
