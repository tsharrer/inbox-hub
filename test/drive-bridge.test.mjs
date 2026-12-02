import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { after, describe, test } from 'node:test';

import { loadConfig, saveConfig } from '../server/config.mjs';
import { checkBridge } from '../server/providers/drive.mjs';
import { setDriveBridge } from '../server/setup-core.mjs';
import { createTools } from '../server/tools.mjs';

const home = mkdtempSync(join(tmpdir(), 'inbox-hub-bridge-'));
process.env.INBOX_HUB_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const BRIDGE_URL = 'https://script.google.com/macros/s/AKfycbxTEST123/exec';
const KEY = `ihdb_${'a'.repeat(64)}`;

// Runs drive-bridge/DriveBridge.gs in a sandbox with fake Apps Script services.
function loadBridgeScript({ drive }) {
  const props = new Map();
  const fetched = [];
  const logs = [];
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
    ScriptApp: { getOAuthToken: () => 'owner-token' },
    DriveApp: { getRootFolder: () => ({}) },
    SpreadsheetApp: { getUi: () => { throw new Error('not in a sheet'); } },
    Logger: { log: (t) => logs.push(t) },
    Utilities: {
      getUuid: () => '12345678-1234-1234-1234-123456789abc',
      newBlob: (text) => ({ getBytes: () => Array.from(Buffer.from(text, 'utf8')) }),
    },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text) => ({ setMimeType: () => ({ text }) }) },
    UrlFetchApp: {
      fetch: (url, options) => {
        fetched.push({ url, options });
        const reply = drive(url, options);
        return { getResponseCode: () => reply.status, getHeaders: () => ({ 'Content-Type': reply.type ?? 'application/json' }), getContentText: () => reply.body };
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../drive-bridge/DriveBridge.gs', import.meta.url), 'utf8'), sandbox);
  const post = (payload) => JSON.parse(sandbox.doPost({ postData: { contents: JSON.stringify(payload) } }).text);
  return { sandbox, post, fetched, logs, props };
}

// A Drive API good enough for the tools, answered by the bridge script.
function fakeDriveApi(url, options) {
  const u = new URL(url);
  if (u.pathname === '/drive/v3/about') return { status: 200, body: JSON.stringify({ user: { emailAddress: 'hello@bm.test' } }) };
  if (u.pathname === '/drive/v3/files' && options.method === 'get') return { status: 200, body: JSON.stringify({ files: [{ id: 'doc1', name: 'Pricing', mimeType: 'application/vnd.google-apps.document' }] }) };
  if (u.pathname === '/upload/drive/v3/files') {
    const text = Buffer.from(options.payload).toString('utf8');
    const meta = JSON.parse(text.split('\r\n\r\n')[1].split('\r\n')[0]);
    return { status: 200, body: JSON.stringify({ id: 'new1', ...meta, echo: text.includes('Café ✓') }) };
  }
  if (u.pathname.endsWith('/export')) return { status: 200, type: 'text/markdown', body: '# Pricing' };
  if (u.pathname === '/drive/v3/files/doc1') return { status: 200, body: JSON.stringify({ id: 'doc1', name: 'Pricing', mimeType: 'application/vnd.google-apps.document' }) };
  return { status: 404, body: JSON.stringify({ error: { message: 'File not found' } }) };
}

// Plays the Apps Script web app: Inbox Hub POSTs to the /exec URL and gets JSON back.
function fetchThroughBridge(bridge, calls = []) {
  return async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url) !== BRIDGE_URL) throw new Error(`unexpected fetch ${url}`);
    const text = bridge.sandbox.doPost({ postData: { contents: options.body } }).text;
    return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) };
  };
}

describe('drive bridge script (Apps Script)', () => {
  test('makes a key and refuses requests without it', () => {
    const bridge = loadBridgeScript({ drive: fakeDriveApi });
    assert.equal(bridge.post({ key: 'x' }).error, 'no_key');
    const key = bridge.sandbox.createInboxHubKey();
    assert.match(key, /^ihdb_[a-f0-9]{64}$/);
    assert.match(bridge.logs[0], /ihdb_/);
    assert.equal(bridge.post({ key: 'wrong', method: 'GET', url: 'https://www.googleapis.com/drive/v3/drives' }).error, 'bad_key');
    const ok = bridge.post({ key, method: 'GET', url: 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)' });
    assert.equal(ok.status, 200);
    assert.equal(bridge.fetched[0].options.headers.Authorization, 'Bearer owner-token');
    assert.equal(JSON.parse(bridge.sandbox.doGet().text).app, 'inbox-hub-drive-bridge');
  });

  test('only reaches the Drive API, never deletes, trashes or shares', () => {
    const bridge = loadBridgeScript({ drive: fakeDriveApi });
    const key = bridge.sandbox.createInboxHubKey();
    const refused = [
      { method: 'GET', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages' },
      { method: 'GET', url: 'https://evil.test/drive/v3/files' },
      { method: 'DELETE', url: 'https://www.googleapis.com/drive/v3/files/doc1' },
      { method: 'POST', url: 'https://www.googleapis.com/drive/v3/files/doc1/permissions' },
      { method: 'PATCH', url: 'https://www.googleapis.com/drive/v3/files/doc1', body: '{"trashed": true}' },
      { method: 'POST', url: 'https://www.googleapis.com/drive/v3/files/trash' },
    ];
    for (const r of refused) assert.equal(bridge.post({ key, ...r }).error, 'not_allowed', `${r.method} ${r.url}`);
    assert.equal(bridge.fetched.length, 0);
  });
});

describe('drive through a bridge', () => {
  function setup(extra = {}) {
    saveConfig({ accounts: [{ id: 'bm', label: 'Better Monday', email: 'hello@bm.test', provider: 'imap', password: 'x', imap: { host: 'imap.gmail.com' }, smtp: { host: 'smtp.gmail.com' }, ...extra }] });
  }

  test('checks the URL and key format', () => {
    assert.throws(() => checkBridge({ url: 'https://example.com/exec', key: KEY }), /Drive bridge address/);
    assert.throws(() => checkBridge({ url: BRIDGE_URL, key: 'abc' }), /createInboxHubKey/);
    assert.deepEqual(checkBridge({ url: ` ${BRIDGE_URL} `, key: ` ${KEY} ` }), { url: BRIDGE_URL, key: KEY });
    assert.ok(checkBridge({ url: 'https://script.google.com/a/macros/bm.test/s/AKfyc_1-2/exec', key: KEY }));
  });

  test('setup saves a working bridge on an app-password inbox, and can remove it', async () => {
    setup();
    const bridge = loadBridgeScript({ drive: fakeDriveApi });
    const key = bridge.sandbox.createInboxHubKey();
    await assert.rejects(setDriveBridge('Better Monday', { url: BRIDGE_URL, key: `ihdb_${'b'.repeat(64)}` }, { fetchImpl: fetchThroughBridge(bridge) }), /refused the key/);
    assert.equal(loadConfig().accounts[0].driveBridge, undefined, 'nothing saved when the check fails');
    const result = await setDriveBridge('Better Monday', { url: BRIDGE_URL, key }, { fetchImpl: fetchThroughBridge(bridge) });
    assert.match(result.status, /Google Drive connected \(hello@bm\.test\)/);
    assert.equal(result.inbox.drive, true);
    assert.equal(result.inbox.drive_via, 'bridge');
    assert.equal(loadConfig().accounts[0].driveBridge.key, key);
    const removed = await setDriveBridge('Better Monday', { url: '' });
    assert.equal(removed.inbox.drive, false);
  });

  test('tools search, read and create through the bridge with UTF-8 intact', async () => {
    const bridge = loadBridgeScript({ drive: fakeDriveApi });
    const key = bridge.sandbox.createInboxHubKey();
    setup({ driveBridge: { url: BRIDGE_URL, key } });
    const calls = [];
    const tools = createTools({ fetchImpl: fetchThroughBridge(bridge, calls) });
    const find = await tools.find((t) => t.name === 'drive_search').handler({ name: 'Pricing' });
    assert.deepEqual(find.searched, ['Better Monday']);
    assert.equal(find.files[0].name, 'Pricing');
    const read = await tools.find((t) => t.name === 'drive_read_file').handler({ file_id: 'doc1' });
    assert.equal(read.text, '# Pricing');
    const made = await tools.find((t) => t.name === 'drive_create_file').handler({ name: 'Menu', content: '# Café ✓' });
    assert.equal(made.file.id, 'new1');
    assert.ok(calls.every((c) => c.url === BRIDGE_URL && !JSON.stringify(c.options.headers ?? {}).includes('authorization')), 'only the bridge is called, with no Google token');
    const upload = bridge.fetched.find((f) => f.url.includes('/upload/'));
    assert.match(upload.options.contentType, /^multipart\/related; boundary=/);
    assert.match(Buffer.from(upload.options.payload).toString('utf8'), /# Café ✓/);
    const { inboxes } = await tools.find((t) => t.name === 'list_inboxes').handler({});
    assert.equal(inboxes[0].drive_via, 'bridge');
  });

  test('a broken deployment explains what to check', async () => {
    const bridge = loadBridgeScript({ drive: fakeDriveApi });
    setup({ driveBridge: { url: BRIDGE_URL, key: bridge.sandbox.createInboxHubKey() } });
    const html = async () => ({ ok: true, status: 200, text: async () => '<html>Sign in</html>' });
    const tools = createTools({ fetchImpl: html });
    await assert.rejects(tools.find((t) => t.name === 'drive_shared_drives').handler({}), /Who has access Anyone/);
  });
});
