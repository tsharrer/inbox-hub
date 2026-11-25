import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'inbox-hub-updates-'));
process.env.INBOX_HUB_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const { saveConfig, loadConfig } = await import('../server/config.mjs');
const { checkForUpdate, createUpdateNotifier, maskLicenseKey, normalizeLicenseKey } = await import('../server/updates.mjs');
const { fetchCloudUpdate, installDesktopUpdate, setLicense, updateStatus } = await import('../server/update-install.mjs');
const { createTools } = await import('../server/tools.mjs');
const { readZip, writeZip } = await import('../server/zip.mjs');
const { selfHostEntries, UNBRANDED_BRANDING } = await import('../scripts/package-selfhost.mjs');
const { UPDATES } = await import('../server/branding.mjs');
const { VERSION } = await import('../server/version.mjs');

const KEY = 'IHUB-ABCD-EFGH-JKMN-PQRS-TVWX';
let endpointCount = 0;
const freshUpdates = () => ({ endpoint: `https://updates.example.test/${endpointCount += 1}`, name: 'Seller', contact: 'help@example.test' });

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init, body: init.body ? JSON.parse(init.body) : null });
    const route = routes(String(url), init);
    if (route instanceof Response) return route;
    return Response.json(route.body ?? {}, { status: route.status ?? 200 });
  };
  return { calls, fetchImpl };
}

const available = (extra = {}) => ({
  product: 'inbox-hub', latest: '9.0.0', update_available: true, changes: [{ version: '9.0.0', notes: ['Faster briefings.'] }], ...extra,
});

describe('license keys', () => {
  test('accept dashes, spaces, lower case and a missing IHUB prefix', () => {
    assert.equal(normalizeLicenseKey(' ihub-abcd-efgh-jkmn-pqrs-tvwx '), KEY);
    assert.equal(normalizeLicenseKey('ABCDEFGHJKMNPQRSTVWX'), KEY);
    assert.equal(normalizeLicenseKey(''), '');
    assert.throws(() => normalizeLicenseKey('sk_live_123'), /license key/);
    assert.equal(maskLicenseKey(KEY), 'IHUB-…-TVWX');
  });
});

describe('update checks', () => {
  test('a copy with no update address (white-label) never touches the network', async () => {
    const { calls, fetchImpl } = mockFetch(() => ({ body: available() }));
    const result = await checkForUpdate({ licenseKey: KEY, updates: null, fetchImpl });
    assert.equal(result.enabled, false);
    const notice = await createUpdateNotifier({ updates: null, fetchImpl })(KEY);
    assert.equal(notice, null);
    assert.equal(calls.length, 0);
  });

  test('without a license key nothing is sent', async () => {
    const { calls, fetchImpl } = mockFetch(() => ({ body: available() }));
    assert.equal((await checkForUpdate({ licenseKey: '', updates: freshUpdates(), fetchImpl })).needs_license, true);
    assert.equal(calls.length, 0);
  });

  test('sends only the key, version and install type, and reports the new version', async () => {
    const updates = freshUpdates();
    const { calls, fetchImpl } = mockFetch(() => ({ body: available() }));
    const result = await checkForUpdate({ licenseKey: KEY, install: 'cloud', updates, fetchImpl });
    assert.equal(calls[0].url, updates.endpoint);
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(Object.keys(calls[0].body).sort(), ['include_download', 'install', 'license_key', 'version']);
    assert.equal(calls[0].body.install, 'cloud');
    assert.equal(result.update_available, true);
    assert.equal(result.current, VERSION);
  });

  test('a rejected key and a server outage come back as plain messages, not exceptions', async () => {
    let { fetchImpl } = mockFetch(() => ({ status: 403, body: { error: 'license_invalid', message: 'Nope.' } }));
    assert.equal((await checkForUpdate({ licenseKey: KEY, updates: freshUpdates(), fetchImpl })).license_invalid, true);
    fetchImpl = async () => { throw new Error('offline'); };
    assert.match((await checkForUpdate({ licenseKey: KEY, updates: freshUpdates(), fetchImpl })).error, /offline/);
  });

  test('list_inboxes mentions an available update, checking at most once per 12 hours', async () => {
    saveConfig({ oauthClients: {}, accounts: [], license: KEY });
    const { calls, fetchImpl } = mockFetch(() => ({ body: available() }));
    const tools = createTools({ fetchImpl, env: {}, updates: freshUpdates() });
    const list = tools.find((t) => t.name === 'list_inboxes');
    const first = await list.handler({});
    assert.equal(first.update.latest, '9.0.0');
    assert.deepEqual(first.update.whats_new, ['Faster briefings.']);
    await list.handler({});
    assert.equal(calls.length, 1);
  });

  test('a server hosted for someone never nags them; no update means no notice', async () => {
    saveConfig({ oauthClients: {}, accounts: [], license: KEY });
    const { calls, fetchImpl } = mockFetch(() => ({ body: { latest: VERSION, update_available: false } }));
    const hosted = createTools({ fetchImpl, env: {}, install: 'hosted', updates: freshUpdates() }).find((t) => t.name === 'list_inboxes');
    assert.equal((await hosted.handler({})).update, undefined);
    assert.equal(calls.length, 0);
    const desktop = createTools({ fetchImpl, env: {}, updates: freshUpdates() }).find((t) => t.name === 'list_inboxes');
    assert.equal((await desktop.handler({})).update, undefined);
  });
});

describe('installing updates', () => {
  const installer = Buffer.from('PK fake installer bytes');
  const sha = createHash('sha256').update(installer).digest('hex');

  test('the license key is saved, checked and shown masked', async () => {
    saveConfig({ oauthClients: {}, accounts: [] });
    const { fetchImpl } = mockFetch(() => ({ body: { latest: VERSION, update_available: false } }));
    const result = await setLicense('ihub abcd efgh jkmn pqrs tvwx', { fetchImpl });
    assert.equal(loadConfig().license, KEY);
    assert.equal(result.license, 'IHUB-…-TVWX');
    assert.equal(updateStatus().enabled, Boolean(UPDATES));
    await setLicense('', { fetchImpl });
    assert.equal(loadConfig().license, undefined);
  });

  test('desktop: downloads the new installer, checks it, and opens it for Claude to install', async () => {
    saveConfig({ oauthClients: {}, accounts: [], license: KEY });
    const folder = join(home, 'Downloads');
    const { fetchImpl } = mockFetch((url) => (url.includes('/download/')
      ? new Response(installer)
      : { body: available({ download: { url: 'https://site.test/download/inbox-hub/inbox-hub.mcpb?token=x', sha256: sha } }) }));
    const opened = [];
    const result = await installDesktopUpdate({ fetchImpl, folder, open: (path) => opened.push(path) });
    assert.equal(result.saved_to, join(folder, 'inbox-hub-9.0.0.mcpb'));
    assert.deepEqual(readFileSync(result.saved_to), installer);
    assert.deepEqual(opened, [result.saved_to]);
  });

  test('desktop: a damaged download is refused and nothing is opened', async () => {
    saveConfig({ oauthClients: {}, accounts: [], license: KEY });
    const { fetchImpl } = mockFetch((url) => (url.includes('/download/')
      ? new Response(Buffer.from('tampered'))
      : { body: available({ download: { url: 'https://site.test/download/inbox-hub/inbox-hub.mcpb?token=x', sha256: sha } }) }));
    const opened = [];
    await assert.rejects(installDesktopUpdate({ fetchImpl, folder: join(home, 'bad'), open: (p) => opened.push(p) }), /checksum/);
    assert.equal(opened.length, 0);
  });

  test('cloud: unpacks the new version into a new folder and keeps your Cloudflare settings', async () => {
    saveConfig({ oauthClients: {}, accounts: [], license: KEY });
    const zip = writeZip(selfHostEntries());
    const zipSha = createHash('sha256').update(zip).digest('hex');
    const { calls, fetchImpl } = mockFetch((url) => (url.includes('/download/')
      ? new Response(zip)
      : { body: available({ download: { url: 'https://site.test/download/inbox-hub/inbox-hub-selfhost.zip?token=x', sha256: zipSha } }) }));
    const previous = join(home, 'old-copy');
    mkdirSync(join(previous, 'cloud'), { recursive: true });
    writeFileSync(join(previous, 'cloud', 'wrangler.jsonc'), '{ "name": "inbox-hub-mine" }');
    const into = join(home, 'new-copy');
    const result = await fetchCloudUpdate({ fetchImpl, into, previous });
    assert.equal(calls[0].body.install, 'cloud');
    assert.equal(result.folder, into);
    assert.ok(existsSync(join(into, 'cloud', 'worker.mjs')));
    assert.ok(existsSync(join(into, 'server', 'tools.mjs')));
    assert.ok(existsSync(join(into, 'bin', 'inbox-hub.mjs')));
    assert.equal(readFileSync(join(into, 'cloud', 'wrangler.jsonc'), 'utf8'), '{ "name": "inbox-hub-mine" }');
    assert.ok(existsSync(join(into, 'cloud', 'wrangler.new-default.jsonc')));
    await assert.rejects(fetchCloudUpdate({ fetchImpl, into, previous }), /already has a copy/);
  });
});

describe('self-host package', () => {
  test('zip round trip, and paths that could escape the folder are refused', () => {
    const files = readZip(writeZip([{ name: 'a/b.txt', data: Buffer.from('hello') }]));
    assert.deepEqual(files.map((f) => [f.name, f.data.toString()]), [['a/b.txt', 'hello']]);
    assert.throws(() => readZip(writeZip([{ name: '../evil.txt', data: Buffer.from('x') }])), /Unsafe path/);
  });

  test('the unbranded copy has no hosting offer and no update address, and refuses to build while files name the seller', async () => {
    const mod = await import(`data:text/javascript,${encodeURIComponent(UNBRANDED_BRANDING)}`);
    assert.equal(mod.HOSTED_BY, null);
    assert.equal(mod.UPDATES, null);
    assert.doesNotMatch(UNBRANDED_BRANDING, /better\s*monday|bettermonday|https?:/i);
    assert.throws(() => selfHostEntries({ unbranded: true }), /LICENSE/);
  });
});
