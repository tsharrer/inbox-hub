import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { saveConfig, loadConfig } from '../server/config.mjs';
import { GMAIL_SCOPES } from '../server/providers/gmail.mjs';
import { quote } from '../server/providers/drive.mjs';
import { fileId } from '../server/drive-tools.mjs';
import { upsertAccount } from '../server/setup-core.mjs';
import { createTools } from '../server/tools.mjs';

const home = mkdtempSync(join(tmpdir(), 'inbox-hub-drive-'));
process.env.INBOX_HUB_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

function res(status, body, { text } = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => text ?? JSON.stringify(body) };
}

// A tiny Google Drive: token endpoint plus the handful of Drive v3 calls Inbox Hub makes.
function fakeDrive({ scopeError = false, apiDisabled = false } = {}) {
  const calls = [];
  const files = {
    doc1: { id: 'doc1', name: 'Pricing', mimeType: 'application/vnd.google-apps.document', parents: ['root1'], modifiedTime: '2026-11-30T10:00:00Z', webViewLink: 'https://docs.google.com/document/d/doc1/edit' },
    sheet1: { id: 'sheet1', name: 'Budget', mimeType: 'application/vnd.google-apps.spreadsheet', parents: ['root1'], modifiedTime: '2026-11-29T10:00:00Z' },
    pdf1: { id: 'pdf1', name: 'Contract.pdf', mimeType: 'application/pdf', parents: ['root1'] },
    deck1: { id: 'deck1', name: 'Sales deck.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', parents: ['root1'] },
    note1: { id: 'note1', name: 'notes.md', mimeType: 'text/markdown', parents: ['root1'] },
    folder1: { id: 'folder1', name: 'Better Monday', mimeType: 'application/vnd.google-apps.folder', parents: ['root1'] },
  };
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    const method = options.method ?? 'GET';
    calls.push({ url: u, method, options });
    if (u.hostname === 'oauth2.googleapis.com') return res(200, { access_token: 'at', expires_in: 3600 });
    if (apiDisabled) return res(403, { error: { message: 'Google Drive API has not been used in project 1 before or it is disabled.', status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } });
    if (scopeError) return res(403, { error: { message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED', details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }] } });
    if (!u.pathname.endsWith('/export')) assert.equal(u.searchParams.get('supportsAllDrives'), 'true', `${method} ${u.pathname} must support shared drives`);
    const path = u.pathname;
    if (path === '/upload/drive/v3/files' && method === 'POST') {
      const body = String(options.body);
      const meta = JSON.parse(body.split('\r\n\r\n')[1].split('\r\n')[0]);
      const created = { id: 'new1', webViewLink: 'https://drive.google.com/new1', ...meta };
      files.new1 = created;
      return res(200, created);
    }
    if (path === '/drive/v3/drives') return res(200, { drives: [{ id: 'sd1', name: 'Better Monday Team' }] });
    if (path === '/drive/v3/files' && method === 'GET') {
      const q = u.searchParams.get('q');
      const list = Object.values(files).filter((f) => (!/in parents/.test(q) || q.includes(`'${f.parents?.[0]}' in parents`)));
      return res(200, { files: list });
    }
    if (path === '/drive/v3/files' && method === 'POST') {
      const created = { id: 'folder2', ...JSON.parse(options.body) };
      return res(200, created);
    }
    let m = path.match(/^\/drive\/v3\/files\/([^/]+)\/export$/);
    if (m) {
      const mime = u.searchParams.get('mimeType');
      return res(200, null, { text: mime === 'text/csv' ? 'a,b\n1,2' : '# Pricing\n\nStarter $1,500' });
    }
    m = path.match(/^\/drive\/v3\/files\/([^/]+)\/copy$/);
    if (m) return res(200, { ...files[m[1]], id: 'copy1', ...JSON.parse(options.body) });
    m = path.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (m) {
      const f = files[m[1]];
      if (!f) return res(404, { error: { message: 'File not found' } });
      if (method === 'PATCH') {
        const parents = [...(f.parents ?? []).filter((p) => !(u.searchParams.get('removeParents') ?? '').split(',').includes(p)), ...(u.searchParams.get('addParents') ? [u.searchParams.get('addParents')] : [])];
        Object.assign(f, JSON.parse(options.body || '{}'), { parents });
        return res(200, f);
      }
      if (u.searchParams.get('alt') === 'media') return res(200, null, { text: 'plain notes' });
      return res(200, f);
    }
    return res(404, { error: { message: `unexpected ${method} ${path}` } });
  };
  return { fetchImpl, calls, files };
}

function setup() {
  saveConfig({
    oauthClients: { google: { clientId: 'cid', clientSecret: 'cs' } },
    accounts: [
      { id: 'bm', label: 'Better Monday', email: 'hello@bm.test', provider: 'gmail', refreshToken: 'rt' },
      { id: 'pp', label: 'Party Porch', email: 'pp@gmail.test', provider: 'imap', password: 'x', imap: { host: 'imap.gmail.com' }, smtp: { host: 'smtp.gmail.com' } },
    ],
  });
}

const tool = (tools, name) => tools.find((t) => t.name === name);

describe('google drive', () => {
  test('sign in with Google asks for Drive', () => {
    assert.ok(GMAIL_SCOPES.includes('https://www.googleapis.com/auth/drive'));
  });

  test('list_inboxes says which accounts have Drive', async () => {
    setup();
    const { inboxes } = await tool(createTools({ fetchImpl: fakeDrive().fetchImpl, updates: null }), 'list_inboxes').handler({});
    assert.deepEqual(inboxes.map((i) => [i.label, i.drive]), [['Better Monday', true], ['Party Porch', false]]);
  });

  test('search covers shared drives, skips app-password inboxes and labels results', async () => {
    setup();
    const drive = fakeDrive();
    const result = await tool(createTools({ fetchImpl: drive.fetchImpl }), 'drive_search').handler({ name: "Owner's pricing" });
    assert.deepEqual(result.searched, ['Better Monday']);
    assert.ok(result.files.every((f) => f.account === 'Better Monday'));
    assert.equal(result.errors, undefined);
    const list = drive.calls.find((c) => c.url.pathname === '/drive/v3/files');
    assert.equal(list.url.searchParams.get('includeItemsFromAllDrives'), 'true');
    assert.equal(list.url.searchParams.get('corpora'), 'allDrives');
    assert.match(list.url.searchParams.get('q'), /name contains 'Owner\\'s pricing' and trashed = false/);

    const named = await tool(createTools({ fetchImpl: drive.fetchImpl }), 'drive_search').handler({ account: 'Party Porch', name: 'x' });
    assert.match(named.errors[0].error, /app password.*Sign in with Google/);

    await tool(createTools({ fetchImpl: drive.fetchImpl }), 'drive_search').handler({ text: 'deposit' });
    const fullText = drive.calls.filter((c) => c.url.pathname === '/drive/v3/files').pop();
    assert.equal(fullText.url.searchParams.get('orderBy'), null, 'Drive refuses to sort full-text searches');
  });

  test('reads Docs as Markdown, Sheets as CSV, text as is, and folders as listings', async () => {
    setup();
    const tools = createTools({ fetchImpl: fakeDrive().fetchImpl });
    const read = tool(tools, 'drive_read_file');
    const doc = await read.handler({ file_id: 'https://docs.google.com/document/d/doc1/edit' });
    assert.equal(doc.account, 'Better Monday');
    assert.equal(doc.exported_as, 'text/markdown');
    assert.match(doc.text, /^# Pricing/);
    assert.equal((await read.handler({ file_id: 'sheet1' })).text, 'a,b\n1,2');
    assert.equal((await read.handler({ file_id: 'note1' })).text, 'plain notes');
    assert.match((await read.handler({ file_id: 'pdf1' })).note, /can't be shown as text/);
    const folder = await read.handler({ file_id: 'https://drive.google.com/drive/folders/folder1?usp=sharing' });
    assert.ok(Array.isArray(folder.items));
    assert.equal((await read.handler({ file_id: 'doc1', max_chars: 5 })).truncated, true);
  });

  test('creates Docs from Markdown, Sheets from CSV, folders and plain files', async () => {
    setup();
    const drive = fakeDrive();
    const create = tool(createTools({ fetchImpl: drive.fetchImpl }), 'drive_create_file');
    const doc = await create.handler({ name: 'Pricing index', content: '# Prices\n\n| a | b |', folder_id: 'sd1' });
    assert.equal(doc.status, 'created');
    assert.equal(doc.file.type, 'document');
    assert.deepEqual(doc.file.parents, ['sd1']);
    const upload = drive.calls.find((c) => c.url.pathname === '/upload/drive/v3/files');
    assert.match(upload.options.headers['content-type'], /^multipart\/related; boundary=/);
    assert.match(String(upload.options.body), /Content-Type: text\/markdown; charset=UTF-8\r\n\r\n# Prices/);

    const sheet = await create.handler({ name: 'Budget', kind: 'spreadsheet', content: 'a,b\n1,2' });
    assert.equal(sheet.file.type, 'spreadsheet');
    const file = await create.handler({ name: 'notes.json', kind: 'file', content: '{}' });
    assert.equal(file.file.mime_type, 'application/json');
    const folder = await create.handler({ name: 'Clients', kind: 'folder', folder_id: 'folder1' });
    assert.equal(folder.file.type, 'folder');
    await assert.rejects(create.handler({ name: 'x', kind: 'zip' }), /kind must be/);
  });

  test('copies and moves (out of the old folder) with optional rename', async () => {
    setup();
    const drive = fakeDrive();
    const tools = createTools({ fetchImpl: drive.fetchImpl });
    const copy = await tool(tools, 'drive_copy_file').handler({ file_id: 'doc1', name: 'Pricing 2027', folder_id: 'folder1' });
    assert.equal(copy.file.name, 'Pricing 2027');
    assert.deepEqual(copy.file.parents, ['folder1']);

    const moved = await tool(tools, 'drive_move_file').handler({ file_id: 'doc1', folder_id: 'folder1', name: 'Pricing (old)' });
    assert.equal(moved.status, 'moved');
    assert.deepEqual(moved.file.parents, ['folder1']);
    assert.equal(moved.file.name, 'Pricing (old)');
    const patch = drive.calls.find((c) => c.method === 'PATCH');
    assert.equal(patch.url.searchParams.get('removeParents'), 'root1');
    await assert.rejects(tool(tools, 'drive_move_file').handler({ file_id: 'doc1' }), /folder_id/);
    const converted = await tool(tools, 'drive_copy_file').handler({ file_id: 'deck1', name: 'Sales deck', convert: true });
    assert.equal(converted.status, 'converted');
    assert.equal(converted.file.type, 'presentation');
    await assert.rejects(tool(tools, 'drive_copy_file').handler({ file_id: 'pdf1', convert: true }), /can't be converted/);
  });

  test('explains missing Drive permission, a disabled API and app-password accounts', async () => {
    setup();
    const scope = createTools({ fetchImpl: fakeDrive({ scopeError: true }).fetchImpl });
    await assert.rejects(tool(scope, 'drive_read_file').handler({ file_id: 'doc1' }), /Drive access wasn't granted for "Better Monday".*Sign in with Google/);
    const off = createTools({ fetchImpl: fakeDrive({ apiDisabled: true }).fetchImpl });
    await assert.rejects(tool(off, 'drive_shared_drives').handler({}), /drive\.googleapis\.com/);
    const tools = createTools({ fetchImpl: fakeDrive().fetchImpl });
    await assert.rejects(tool(tools, 'drive_read_file').handler({ account: 'Party Porch', file_id: 'doc1' }), /app password/);
    await assert.rejects(tool(tools, 'drive_read_file').handler({ file_id: 'missing1' }), /not found/);
    assert.deepEqual((await tool(tools, 'drive_shared_drives').handler({})).shared_drives, [{ id: 'sd1', name: 'Better Monday Team' }]);
  });

  test('asks which Drive when several Google accounts are connected', async () => {
    const config = loadConfig();
    config.accounts.push({ id: 'cf', label: 'CueFlow', email: 'cf@gmail.test', provider: 'gmail', refreshToken: 'rt2' });
    saveConfig(config);
    await assert.rejects(tool(createTools({ fetchImpl: fakeDrive().fetchImpl }), 'drive_create_file').handler({ name: 'x' }), /Say which account's Drive.*Better Monday, CueFlow/);
  });

  test('switching an app-password inbox to Google sign-in drops the old password, keeps its rules', () => {
    const config = { accounts: [{ id: 'bm', label: 'Better Monday', provider: 'imap', email: 'hello@bm.test', password: 'secret', imap: { host: 'imap.gmail.com' }, allowSend: true, sendOnlyTo: ['a@x.test'] }] };
    const { status, account } = upsertAccount(config, { label: 'Better Monday', provider: 'gmail', email: 'hello@bm.test', refreshToken: 'rt' });
    assert.equal(status, 'updated');
    assert.deepEqual(account, { id: 'bm', label: 'Better Monday', allowSend: true, sendOnlyTo: ['a@x.test'], provider: 'gmail', email: 'hello@bm.test', refreshToken: 'rt' });
  });

  test('ids come out of Drive and Docs links; queries are escaped', () => {
    assert.equal(fileId('https://docs.google.com/spreadsheets/d/1AbC_def-GHIjkl/edit#gid=0'), '1AbC_def-GHIjkl');
    assert.equal(fileId('https://drive.google.com/open?id=1AbC_def-GHIjkl'), '1AbC_def-GHIjkl');
    assert.equal(fileId(' plainId '), 'plainId');
    assert.equal(quote("a'b\\c"), "'a\\'b\\\\c'");
  });
});
