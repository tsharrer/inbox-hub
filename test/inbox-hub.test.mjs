import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { saveConfig, loadConfig } from '../server/config.mjs';
import { buildMessage, decodeHeaderValue, parseMessage } from '../server/mime.mjs';
import { toImapSearch } from '../server/query.mjs';
import { GmailProvider } from '../server/providers/gmail.mjs';
import { ImapClient, ImapProvider, isLoopback } from '../server/providers/imap.mjs';
import { OutlookProvider } from '../server/providers/outlook.mjs';
import { sendSmtp } from '../server/providers/smtp.mjs';
import { createTools } from '../server/tools.mjs';
import { connectImap } from '../server/setup-core.mjs';
import { startSetupServer } from '../server/setup-ui.mjs';
import { expandEvents, parseEvents } from '../server/ics.mjs';
import { caldavEndpoint, caldavEvents } from '../server/providers/caldav.mjs';

const home = mkdtempSync(join(tmpdir(), 'inbox-hub-test-'));
process.env.INBOX_HUB_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// ---------------------------------------------------------------- MIME / query

describe('mime', () => {
  test('builds and parses a UTF-8 message round trip', () => {
    const raw = buildMessage({
      from: 'Shop <owner@shop.test>', to: 'a@x.test, b@x.test', cc: 'c@x.test', bcc: 'hidden@x.test',
      subject: 'Café booking ✓', body: 'Hello\nSee you at 9.\n.\nBye', inReplyTo: '<orig@x>', references: '<orig@x>',
    });
    assert.doesNotMatch(raw, /hidden@x\.test/, 'Bcc is not written unless asked');
    const parsed = parseMessage(Buffer.from(raw));
    assert.equal(parsed.headers.subject, 'Café booking ✓');
    assert.equal(parsed.headers['in-reply-to'], '<orig@x>');
    assert.equal(parsed.text.replace(/\r\n/g, '\n'), 'Hello\nSee you at 9.\n.\nBye');
  });

  test('builds a multipart/alternative message when html is given', () => {
    const raw = buildMessage({ from: 'a@x.test', to: 'b@x.test', subject: 'Daily dashboard', html: '<h1>Today</h1><p>3 new &amp; 1 urgent</p>' });
    assert.match(raw, /^Content-Type: multipart\/alternative; boundary="ih-/m);
    const parsed = parseMessage(Buffer.from(raw));
    assert.match(parsed.html, /<h1>Today<\/h1>/);
    assert.match(parsed.text, /Today\s+3 new & 1 urgent/, 'plain-text fallback is generated');
  });

  test('strips header injection from subjects', () => {
    const raw = buildMessage({ from: 'a@x.test', to: 'b@x.test', subject: 'Hi\r\nBcc: evil@x.test', body: 'x' });
    assert.doesNotMatch(raw, /^Bcc:/m);
  });

  test('parses multipart with quoted-printable, html and an attachment', () => {
    const raw = [
      'From: =?ISO-8859-1?Q?Jos=E9?= <jose@x.test>',
      'Subject: =?UTF-8?B?UXVvdGUgcmVxdWVzdA==?=',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: multipart/alternative; boundary="b2"',
      '',
      '--b2',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      'Need a roof quote =E2=80=94 tomorrow?=',
      ' Thanks',
      '--b2',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<p>Need a roof quote</p>',
      '--b2--',
      '--b1',
      'Content-Type: application/pdf; name="photo.pdf"',
      'Content-Disposition: attachment; filename="photo.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0=',
      '--b1--',
      '',
    ].join('\r\n');
    const parsed = parseMessage(raw);
    assert.equal(parsed.headers.from, 'José <jose@x.test>');
    assert.equal(parsed.headers.subject, 'Quote request');
    assert.equal(parsed.text.trim(), 'Need a roof quote — tomorrow? Thanks');
    assert.match(parsed.html, /<p>Need a roof quote/);
    assert.deepEqual(parsed.attachments, [{ filename: 'photo.pdf', mime_type: 'application/pdf' }]);
  });

  test('decodes adjacent encoded words without the gap', () => {
    assert.equal(decodeHeaderValue('=?UTF-8?Q?Hello?= =?UTF-8?Q?_World?='), 'Hello World');
  });
});

describe('query', () => {
  test('translates the shared syntax to IMAP SEARCH', () => {
    const now = new Date('2026-11-24T12:00:00Z');
    const result = toImapSearch('from:ana subject:"roof leak" is:unread newer_than:2d -invoice has:attachment', now);
    assert.deepEqual(result.criteria, ['FROM "ana"', 'SUBJECT "roof leak"', 'UNSEEN', 'SINCE 22-Nov-2026', 'NOT TEXT "invoice"']);
    assert.equal(result.since.toISOString(), '2026-11-22T12:00:00.000Z');
    assert.deepEqual(result.unsupported, ['has:attachment']);
    assert.deepEqual(toImapSearch('').criteria, ['ALL']);
    assert.deepEqual(toImapSearch('subject:"a\r\nA9 DELETE INBOX"').criteria, ['SUBJECT "a A9 DELETE INBOX"'], 'no command injection');
  });

  test('translates the shared syntax for Microsoft Graph', () => {
    const now = new Date('2026-11-24T12:00:00Z');
    const { search, filters } = OutlookProvider.translate('from:bob roof is:unread newer_than:6h', now);
    assert.equal(search, 'from:bob roof');
    assert.equal(filters.unread, true);
    assert.equal(filters.since.toISOString(), '2026-11-24T06:00:00.000Z');
  });
});

// ---------------------------------------------------------------- Gmail

function fakeGmail({ failToken = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const u = new URL(url);
    if (u.hostname === 'oauth2.googleapis.com') {
      return failToken ? json(400, { error: 'invalid_grant' }) : json(200, { access_token: 'at', expires_in: 3600 });
    }
    const path = u.pathname.replace('/gmail/v1/users/me', '');
    if (path === '/messages' && (options.method ?? 'GET') === 'GET') return json(200, { messages: [{ id: 'm1' }, { id: 'm2' }] });
    if (path === '/messages/m1' || path === '/messages/m2') {
      const id = path.split('/').pop();
      const body = Buffer.from(`Body of ${id}`).toString('base64url');
      return json(200, {
        id, threadId: 't1', labelIds: id === 'm1' ? ['INBOX', 'UNREAD'] : ['INBOX'],
        internalDate: id === 'm1' ? '1795000000000' : '1794000000000', snippet: 'Hi &amp; hello',
        payload: {
          mimeType: 'multipart/mixed',
          headers: [
            { name: 'From', value: 'Ana <ana@x.test>' }, { name: 'To', value: 'me@shop.test' },
            { name: 'Subject', value: 'Quote' }, { name: 'Message-ID', value: `<${id}@x.test>` },
          ],
          parts: [{ mimeType: 'text/plain', body: { data: body } }, { mimeType: 'image/png', filename: 'a.png', body: { size: 10 } }],
        },
      });
    }
    if (path === '/threads/t1') return json(200, { messages: [{ id: 'm2' }, { id: 'm1' }] });
    if (path === '/drafts') return json(200, { id: 'd1', message: { id: 'm9', threadId: 't1' } });
    if (path === '/messages/send') return json(200, { id: 'm10', threadId: 't1' });
    return json(404, { error: { message: `unexpected ${path}` } });
  };
  return { fetchImpl, calls };
}

describe('gmail provider', () => {
  const account = { id: 'bm', label: 'Better Monday', email: 'me@shop.test', provider: 'gmail', refreshToken: 'rt' };
  const client = { clientId: 'cid', clientSecret: 'cs' };

  test('search, read and thread', async () => {
    const { fetchImpl, calls } = fakeGmail();
    const gmail = new GmailProvider(account, client, { fetchImpl });
    const results = await gmail.search({ query: 'is:unread', maxResults: 5 });
    assert.equal(results.length, 2);
    assert.equal(results[0].unread, true);
    assert.equal(results[0].snippet, 'Hi & hello');
    assert.match(calls[1].url, /q=is%3Aunread/);
    const message = await gmail.read({ id: 'm1' });
    assert.equal(message.body, 'Body of m1');
    assert.deepEqual(message.attachments, [{ filename: 'a.png', mime_type: 'image/png', size: 10 }]);
    const thread = await gmail.thread({ id: 'm1' });
    assert.deepEqual(thread.map((m) => m.id), ['m2', 'm1']);
    assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 1, 'access token is cached');
  });

  test('reply drafts keep the thread and quote headers', async () => {
    const { fetchImpl, calls } = fakeGmail();
    const gmail = new GmailProvider({ ...account, displayName: 'Better Monday' }, client, { fetchImpl });
    const draft = await gmail.draft({ replyToId: 'm1', body: 'Thanks Ana!' });
    assert.equal(draft.draft_id, 'd1');
    const sent = JSON.parse(calls.at(-1).options.body);
    assert.equal(sent.message.threadId, 't1');
    const raw = Buffer.from(sent.message.raw, 'base64url').toString('utf8');
    assert.match(raw, /^From: Better Monday <me@shop\.test>/m);
    assert.match(raw, /^To: Ana <ana@x\.test>/m);
    assert.match(raw, /^Subject: Re: Quote/m);
    assert.match(raw, /^In-Reply-To: <m1@x\.test>/m);
  });
});

// ---------------------------------------------------------------- Outlook

describe('outlook provider', () => {
  test('rotates refresh tokens, searches and drafts replies', async () => {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      calls.push({ url: String(url), options });
      if (String(url).includes('login.microsoftonline.com')) return json(200, { access_token: 'at', refresh_token: 'rt2', expires_in: 3600 });
      const u = new URL(url);
      if (u.pathname.endsWith('/mailFolders/inbox/messages')) {
        return json(200, { value: [{ id: 'o1', conversationId: 'c1', subject: 'Leak', receivedDateTime: '2026-11-24T10:00:00Z', isRead: false, bodyPreview: 'Water  everywhere', from: { emailAddress: { name: 'Bo', address: 'bo@x.test' } }, toRecipients: [] }] });
      }
      if (u.pathname.endsWith('/messages/o1/createReply')) return json(201, { id: 'd1', conversationId: 'c1', subject: 'RE: Leak', toRecipients: [{ emailAddress: { address: 'bo@x.test' } }] });
      return json(404, { error: { message: 'unexpected' } });
    };
    const account = { id: 'pp', label: 'Party Porch', provider: 'outlook', email: 'pp@x.test', refreshToken: 'rt1' };
    let saved = null;
    const outlook = new OutlookProvider(account, { clientId: 'cid' }, { fetchImpl, onTokens: (a) => { saved = a.refreshToken; } });
    const results = await outlook.search({ query: 'is:unread', maxResults: 5 });
    assert.equal(saved, 'rt2');
    assert.equal(results[0].from, 'Bo <bo@x.test>');
    assert.equal(results[0].snippet, 'Water everywhere');
    assert.match(decodeURIComponent(calls[1].url.replace(/\+/g, " ")), /\$filter=isRead eq false/);
    const draft = await outlook.draft({ replyToId: 'o1', body: 'On our way' });
    assert.equal(draft.draft_id, 'd1');
    assert.equal(JSON.parse(calls.at(-1).options.body).comment, 'On our way');
  });
});

// ---------------------------------------------------------------- IMAP + SMTP (local mock servers)

function startImapMock() {
  const state = {
    commands: [],
    appended: [],
    messages: [
      { uid: 7, flags: ['\\Seen'], date: '23-Nov-2026 09:00:00 +0000', raw: 'From: Old <old@x.test>\r\nTo: me@zoho.test\r\nSubject: Older\r\nMessage-ID: <old@x>\r\n\r\nOld body\r\n' },
      { uid: 9, flags: [], date: '24-Nov-2026 08:30:00 -0600', raw: 'From: Kim <kim@x.test>\r\nTo: me@zoho.test\r\nSubject: =?UTF-8?Q?Caf=C3=A9_order?=\r\nMessage-ID: <kim@x>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nCan you deliver 40 chairs?\r\n' },
    ],
  };
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let pendingAppend = null;
    socket.write('* OK mock ready\r\n');
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (pendingAppend) {
          if (buffer.length < pendingAppend.size + 2) return;
          state.appended.push({ folder: pendingAppend.folder, raw: buffer.subarray(0, pendingAppend.size).toString('utf8') });
          buffer = buffer.subarray(pendingAppend.size + 2);
          socket.write(`${pendingAppend.tag} OK APPEND done\r\n`);
          pendingAppend = null;
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end === -1) return;
        const line = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 2);
        const [tag, command, ...rest] = line.split(' ');
        const args = rest.join(' ');
        state.commands.push(`${command} ${args}`);
        const upper = command.toUpperCase();
        if (upper === 'LOGIN') {
          socket.write(args === '"me@zoho.test" "app \\"pw\\""' ? `${tag} OK logged in\r\n` : `${tag} NO bad login\r\n`);
        } else if (upper === 'EXAMINE') {
          socket.write(`* 2 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
        } else if (upper === 'LIST') {
          socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n* LIST (\\HasNoChildren \\Drafts) "/" "Drafts"\r\n* LIST (\\Sent) "/" {10}\r\nSent Items\r\n');
          socket.write(`${tag} OK done\r\n`);
        } else if (upper === 'UID' && /^SEARCH/i.test(args)) {
          socket.write(`* SEARCH ${state.messages.map((m) => m.uid).join(' ')}\r\n${tag} OK done\r\n`);
        } else if (upper === 'UID' && /^FETCH/i.test(args)) {
          const uids = args.split(' ')[1].split(',').map(Number);
          for (const uid of uids) {
            const m = state.messages.find((x) => x.uid === uid);
            if (!m) continue;
            const seq = state.messages.indexOf(m) + 1;
            const extra = /RFC822\.SIZE/.test(args) ? ` RFC822.SIZE ${m.size ?? Buffer.byteLength(m.raw)} BODYSTRUCTURE (${m.structure ?? 'NIL'})` : '';
            const head = `* ${seq} FETCH (UID ${uid} FLAGS (${m.flags.join(' ')}) INTERNALDATE "${m.date}"${extra}`;
            if (/BODY\.PEEK\[\]/.test(args)) {
              const bytes = Buffer.from(m.raw);
              socket.write(Buffer.concat([Buffer.from(`${head} BODY[] {${bytes.length}}\r\n`), bytes, Buffer.from(')\r\n')]));
            } else {
              const split = m.raw.indexOf('\r\n\r\n');
              const header = Buffer.from(`${m.raw.slice(0, split)}\r\n\r\n`);
              const text = Buffer.from(m.raw.slice(split + 4));
              socket.write(Buffer.concat([
                Buffer.from(`${head} BODY[HEADER.FIELDS (FROM TO SUBJECT DATE CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] {${header.length}}\r\n`), header,
                Buffer.from(` BODY[TEXT]<0> {${text.length}}\r\n`), text, Buffer.from(')\r\n'),
              ]));
            }
          }
          socket.write(`${tag} OK fetched\r\n`);
        } else if (upper === 'APPEND') {
          const size = Number(args.match(/\{(\d+)\}$/)[1]);
          pendingAppend = { tag, size, folder: args.match(/^"([^"]+)"/)[1] };
          socket.write('+ go ahead\r\n');
        } else if (upper === 'LOGOUT') {
          socket.write(`* BYE\r\n${tag} OK bye\r\n`);
          socket.end();
        } else {
          socket.write(`${tag} BAD unknown\r\n`);
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

function startSmtpMock() {
  const state = { lines: [], data: '' };
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    socket.write('220 mock\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') { inData = false; socket.write('250 queued\r\n'); } else state.data += `${line}\n`;
          continue;
        }
        state.lines.push(line);
        if (line.startsWith('EHLO')) socket.write('250-mock\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (line.startsWith('AUTH PLAIN')) socket.write('235 ok\r\n');
        else if (line.startsWith('MAIL') || line.startsWith('RCPT')) socket.write('250 ok\r\n');
        else if (line === 'DATA') { inData = true; socket.write('354 go\r\n'); } else if (line === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, state, port: server.address().port })));
}

describe('imap provider', () => {
  let imap;
  let smtp;
  before(async () => { imap = await startImapMock(); smtp = await startSmtpMock(); });
  after(() => { imap.server.close(); smtp.server.close(); });

  const account = () => ({
    id: 'cf', label: 'CueFlow', provider: 'imap', email: 'me@zoho.test', password: 'app "pw"', displayName: 'CueFlow',
    imap: { host: 'imap.mock', port: 993 }, smtp: { host: 'smtp.mock', port: 465 },
  });
  const connect = () => (opts) => net.connect({ host: '127.0.0.1', port: opts.port === 465 ? smtp.port : imap.port });

  test('searches newest first with literals and flags', async () => {
    const provider = new ImapProvider(account(), { connect: connect() });
    try {
      const results = await provider.search({ query: 'from:kim', maxResults: 5 });
      assert.equal(results.length, 2);
      assert.equal(results[0].id, 'INBOX/9');
      assert.equal(results[0].subject, 'Café order');
      assert.equal(results[0].unread, true);
      assert.equal(results[0].date, '2026-11-24T14:30:00.000Z');
      assert.equal(results[0].snippet, 'Can you deliver 40 chairs?');
      assert.equal(results[1].unread, false);
      assert.ok(imap.state.commands.includes('UID SEARCH FROM "kim"'));
    } finally { await provider.close(); }
  });

  test('reads a message and saves a reply draft to the Drafts folder', async () => {
    const provider = new ImapProvider(account(), { connect: connect() });
    try {
      const message = await provider.read({ id: 'INBOX/9' });
      assert.equal(message.body.trim(), 'Can you deliver 40 chairs?');
      const draft = await provider.draft({ replyToId: 'INBOX/9', body: 'Yes, Friday works.' });
      assert.equal(draft.folder, 'Drafts');
      const saved = imap.state.appended.at(-1);
      assert.equal(saved.folder, 'Drafts');
      assert.match(saved.raw, /^To: Kim <kim@x\.test>/m);
      assert.match(saved.raw, /^In-Reply-To: <kim@x>/m);
      assert.match(saved.raw, /^Subject: =\?UTF-8\?B\?/m);
    } finally { await provider.close(); }
  });

  test('sends over SMTP and files a copy in Sent (literal folder name)', async () => {
    const provider = new ImapProvider(account(), { connect: connect() });
    try {
      const result = await provider.send({ to: 'kim@x.test', bcc: 'log@x.test', subject: 'Chairs', body: 'Confirmed.\n.leading dot' });
      assert.equal(result.saved_to, 'Sent Items');
      assert.ok(smtp.state.lines.includes('RCPT TO:<kim@x.test>'));
      assert.ok(smtp.state.lines.includes('RCPT TO:<log@x.test>'));
      assert.doesNotMatch(smtp.state.data, /log@x\.test/, 'Bcc header is not transmitted');
      assert.match(smtp.state.data, /^Subject: Chairs/m);
    } finally { await provider.close(); }
  });

  test('chief tools find the Sent folder by its special-use flag', async () => {
    const previous = loadConfig();
    saveConfig({ oauthClients: {}, accounts: [account()] });
    try {
      const tools = createTools({ connect: connect(), now: () => new Date('2026-11-30T12:00:00Z'), openSetup: false });
      const result = await tools.find((t) => t.name === 'follow_ups').handler({ days: 30 });
      assert.equal(result.errors, undefined);
      assert.ok(imap.state.commands.some((c) => c === 'EXAMINE "Sent Items"'), 'searched the special-use Sent folder');
      assert.ok(result.checked.sent >= 1);
    } finally { saveConfig(previous); }
  });

  test('large messages are read partially and still list attachment names', async () => {
    const provider = new ImapProvider(account(), { connect: connect() });
    const m = imap.state.messages[0];
    m.size = 15_000_000;
    m.structure = '("TEXT" "PLAIN" NIL NIL NIL "7BIT" 8 1)("APPLICATION" "PDF" ("NAME" "Signed contract.pdf") NIL NIL "BASE64" 14999000) "MIXED"';
    try {
      const read = await provider.read({ id: 'INBOX/7' });
      assert.ok(imap.state.commands.some((c) => /BODY\.PEEK\[\]<0\.400000>/.test(c)), 'asks for the first 400 KB only');
      assert.deepEqual(read.attachments.map((a) => a.filename), ['Signed contract.pdf']);
      assert.match(read.note, /Large message \(14648 KB\)/);
      assert.match(read.body, /Old body/);
    } finally { delete m.size; delete m.structure; await provider.close(); }
  });

  test('wrong password fails clearly', async () => {
    const provider = new ImapProvider({ ...account(), password: 'nope' }, { connect: connect() });
    await assert.rejects(provider.search({}), /LOGIN failed/);
    await provider.close();
  });

  test('smtp refuses plaintext auth without STARTTLS', async () => {
    await assert.rejects(sendSmtp({
      host: '127.0.0.1', port: smtp.port, secure: false, user: 'u', password: 'p', from: 'a@x.test', recipients: ['b@x.test'], raw: 'x',
    }), /STARTTLS/);
  });
});

// ---------------------------------------------------------------- tools + safety

describe('tools', () => {
  test('search merges inboxes, labels results and isolates a broken inbox', async () => {
    saveConfig({
      oauthClients: { google: { clientId: 'cid', clientSecret: 'cs' } },
      accounts: [
        { id: 'bm', label: 'Better Monday', email: 'hello@bm.test', provider: 'gmail', refreshToken: 'good' },
        { id: 'pp', label: 'Party Porch', email: 'pp@gmail.test', provider: 'gmail', refreshToken: 'bad' },
      ],
    });
    const good = fakeGmail().fetchImpl;
    const bad = fakeGmail({ failToken: true }).fetchImpl;
    const fetchImpl = async (url, options) => {
      const body = String(options?.body ?? '');
      return body.includes('refresh_token=bad') ? bad(url, options) : good(url, options);
    };
    const tools = createTools({ fetchImpl });
    const search = tools.find((t) => t.name === 'search_email');
    const result = await search.handler({ query: 'quote' });
    assert.deepEqual(result.searched, ['Better Monday', 'Party Porch']);
    assert.equal(result.count, 2);
    assert.ok(result.messages.every((m) => m.account === 'Better Monday'));
    assert.match(result.errors[0].error, /reconnect with: inbox-hub add-gmail --label "Party Porch"/);

    const recent = tools.find((t) => t.name === 'recent_email');
    const briefing = await recent.handler({ hours: 12, account: 'Better Monday' });
    assert.deepEqual(briefing.by_inbox, { 'Better Monday': 2 });
  });

  test('sending is off by default and needs explicit confirmation', async () => {
    const config = loadConfig();
    const tools = createTools({ fetchImpl: fakeGmail().fetchImpl, env: {} });
    const send = tools.find((t) => t.name === 'send_email');
    await assert.rejects(send.handler({ account: 'Better Monday', to: 'a@x.test', subject: 's', body: 'b', confirm: true }), /Sending is turned off/);
    config.accounts[0].allowSend = true;
    saveConfig(config);
    await assert.rejects(send.handler({ account: 'Better Monday', to: 'a@x.test', subject: 's', body: 'b' }), /confirm: true/);
    const sent = await send.handler({ account: 'hello@bm.test', to: 'a@x.test', subject: 's', html_body: '<b>hi</b>', confirm: true });
    assert.equal(sent.status, 'sent');
    const limited = loadConfig();
    limited.accounts[0].sendOnlyTo = ['owner@bm.test'];
    saveConfig(limited);
    await assert.rejects(send.handler({ account: 'Better Monday', to: 'owner@bm.test', cc: 'x@evil.test', subject: 's', body: 'b', confirm: true }), /Not allowed: x@evil\.test/);
    await assert.rejects(send.handler({ account: 'Better Monday', reply_to_message_id: 'm1', body: 'b', confirm: true }), /give the recipient explicitly/);
    assert.equal((await send.handler({ account: 'Better Monday', to: 'Owner <OWNER@bm.test>', subject: 's', body: 'b', confirm: true })).status, 'sent');
    const blocked = createTools({ fetchImpl: fakeGmail().fetchImpl, env: { INBOX_HUB_DISABLE_SEND: '1' } }).find((t) => t.name === 'send_email');
    await assert.rejects(blocked.handler({ account: 'Better Monday', to: 'a@x.test', subject: 's', body: 'b', confirm: true }), /disabled on this computer/);
  });

  test('reads accounts from INBOX_HUB_ACCOUNTS when no config file exists', () => {
    const previous = process.env.INBOX_HUB_HOME;
    process.env.INBOX_HUB_HOME = join(home, 'empty');
    process.env.INBOX_HUB_ACCOUNTS = Buffer.from(JSON.stringify({ accounts: [{ id: 'x', label: 'Cloud', provider: 'gmail' }] })).toString('base64');
    try {
      assert.equal(loadConfig().accounts[0].label, 'Cloud');
    } finally {
      process.env.INBOX_HUB_HOME = previous;
      delete process.env.INBOX_HUB_ACCOUNTS;
    }
  });

  test('unknown inbox names list the connected ones', async () => {
    const read = createTools().find((t) => t.name === 'read_email');
    await assert.rejects(read.handler({ account: 'Nope', message_id: 'x' }), /Connected inboxes: "Better Monday", "Party Porch"/);
  });
});

// ---------------------------------------------------------------- MCP over stdio

describe('mcp server', () => {
  test('initializes, lists tools and answers list_inboxes', async () => {
    const entry = fileURLToPath(new URL('../server/index.mjs', import.meta.url));
    const child = spawn(process.execPath, [entry], { env: { ...process.env, INBOX_HUB_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
    const responses = new Map();
    let buffer = '';
    const waiters = new Map();
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const message = JSON.parse(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        responses.set(message.id, message);
        waiters.get(message.id)?.(message);
      }
    });
    const call = (id, method, params) => new Promise((resolve) => {
      waiters.set(id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    try {
      const init = await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      assert.equal(init.result.serverInfo.name, 'rora');
      assert.equal(init.result.protocolVersion, '2025-06-18');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      const list = await call(2, 'tools/list', {});
      assert.deepEqual(list.result.tools.map((t) => t.name),
        ['open_inbox_setup', 'list_inboxes', 'search_email', 'recent_email', 'read_email', 'read_thread', 'calendar_events', 'triage_email', 'follow_ups', 'noise_report', 'set_vips', 'set_house_rules', 'save_snippet', 'draft_email', 'send_email', 'drive_search', 'drive_shared_drives', 'drive_read_file', 'drive_create_file', 'drive_copy_file', 'drive_move_file', 'slides_read', 'slides_edit', 'docs_edit', 'sheets_read', 'sheets_edit', 'forms_read', 'forms_edit', 'calendar_edit']);
      const inboxes = await call(3, 'tools/call', { name: 'list_inboxes', arguments: {} });
      const payload = JSON.parse(inboxes.result.content[0].text);
      assert.equal(payload.inboxes.length, 2);
      assert.ok(!inboxes.result.content[0].text.includes('good'), 'tokens never leave the server');
      const unknown = await call(4, 'nope', {});
      assert.equal(unknown.error.code, -32601);
    } finally {
      child.kill();
    }
  });
});

// ---------------------------------------------------------------- setup page

describe('setup page', () => {
  let imap;
  let setup;
  before(async () => {
    imap = await startImapMock();
    saveConfig({ oauthClients: {}, accounts: [] });
    const connect = () => net.connect({ host: '127.0.0.1', port: imap.port });
    setup = await startSetupServer({ open: false, core: { connectImap: (args) => connectImap({ ...args, connect }) } });
  });
  after(async () => { await setup.close(); imap.server.close(); });

  const base = () => new URL(setup.url).origin;
  const post = (path, body, headers = {}) => fetch(`${base()}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-inbox-hub-token': setup.token, ...headers },
    body: JSON.stringify(body),
  });

  test('serves the page only with the one-time token', async () => {
    const page = await fetch(setup.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>Rora setup<\/title>/);
    assert.equal((await fetch(`${base()}/`)).status, 403);
    assert.equal((await fetch(`${base()}/api/status`)).status, 403, 'API needs the token header');
  });

  test('rejects other host names (DNS rebinding) and non-JSON posts', async () => {
    const { port } = new URL(setup.url);
    const status = await new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: Number(port) }, () => {
        socket.write(`GET /api/status HTTP/1.1\r\nHost: evil.example:${port}\r\nx-inbox-hub-token: ${setup.token}\r\nConnection: close\r\n\r\n`);
      });
      let text = '';
      socket.on('data', (c) => { text += c; });
      socket.on('end', () => resolve(Number(text.split(' ')[1])));
    });
    assert.equal(status, 403);
    const form = await fetch(`${base()}/api/remove`, { method: 'POST', headers: { 'x-inbox-hub-token': setup.token, 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 415);
  });

  test('connects an app-password inbox, toggles sending, renames and removes it', async () => {
    const bad = await post('/api/imap', { label: 'CueFlow', email: 'me@zoho.test', password: 'wrong', preset: 'zoho' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /app password/);

    const ok = await post('/api/imap', { label: 'CueFlow', email: 'me@zoho.test', password: ' app "pw" ', preset: 'zoho' });
    const added = await ok.json();
    assert.equal(ok.status, 200, JSON.stringify(added));
    assert.equal(added.inbox.label, 'CueFlow');
    assert.equal(loadConfig().accounts[0].imap.host, 'imap.zoho.com');

    const status = await (await fetch(`${base()}/api/status`, { headers: { 'x-inbox-hub-token': setup.token } })).json();
    assert.deepEqual(status.inboxes.map((i) => [i.label, i.can_send]), [['CueFlow', false]]);
    assert.equal(JSON.stringify(status).includes('pw'), false, 'passwords never come back to the page');
    assert.equal(status.hosted_by, null, 'Better Monday offers no hosting or setup service');

    assert.equal((await (await post('/api/send', { label: 'CueFlow', allow: true })).json()).can_send, true);
    assert.deepEqual((await (await post('/api/send', { label: 'CueFlow', allow: true, onlyTo: 'me@zoho.test, boss@x.test' })).json()).send_only_to, ['me@zoho.test', 'boss@x.test']);
    assert.equal((await post('/api/send', { label: 'CueFlow', allow: true, onlyTo: 'not-an-email' })).status, 400);
    assert.equal((await (await post('/api/send', { label: 'CueFlow', allow: true, onlyTo: '' })).json()).send_only_to, undefined);

    // Daily report: recipient, sending inbox, chat copy; locks the inbox to that address.
    assert.equal((await post('/api/report', { sendTo: 'nope', from: 'CueFlow' })).status, 400);
    const report = await (await post('/api/report', { sendTo: 'owner@x.test', from: 'CueFlow', showInChat: true, lock: true })).json();
    assert.deepEqual(report.daily_report, { send_to: 'owner@x.test', from_inbox: 'CueFlow', show_in_chat: true });
    assert.deepEqual(report.inbox.send_only_to, ['owner@x.test']);
    assert.equal(report.inbox.can_send, true);
    const listed = await createTools().find((t) => t.name === 'list_inboxes').handler({});
    assert.equal(listed.daily_report.send_to, 'owner@x.test');
    const exported = await (await post('/api/export', {})).json();
    const decoded = JSON.parse(Buffer.from(exported.value, 'base64').toString('utf8'));
    assert.equal(decoded.accounts[0].email, 'me@zoho.test');
    assert.equal(decoded.dailyReport.sendTo, 'owner@x.test');
    assert.equal((await (await post('/api/report', { sendTo: '' })).json()).daily_report, null);

    assert.equal((await (await post('/api/rename', { label: 'CueFlow', newLabel: 'CueFlow Support' })).json()).label, 'CueFlow Support');
    await post('/api/remove', { label: 'CueFlow Support' });
    assert.equal(loadConfig().accounts.length, 0);
  });

  test('saves app settings and validates them', async () => {
    assert.equal((await post('/api/microsoft/client', { clientId: 'nope' })).status, 400);
    assert.equal((await post('/api/microsoft/client', { clientId: '1a2b3c4d-0000-0000-0000-000000000000' })).status, 200);
    assert.equal((await post('/api/google/client', { json: JSON.stringify({ installed: { client_id: 'abc.apps.googleusercontent.com', client_secret: 's' } }) })).status, 200);
    const status = await (await fetch(`${base()}/api/status`, { headers: { 'x-inbox-hub-token': setup.token } })).json();
    assert.equal(status.google_ready, true);
    assert.equal(status.microsoft_ready, true);
  });
});

// ---------------------------------------------------------------- calendars

const ICS = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'UID:one',
  'SUMMARY:Roof inspection\\, Oak St',
  'DTSTART;TZID=America/Chicago:20261125T090000',
  'DTEND;TZID=America/Chicago:20261125T100000',
  'LOCATION:12 Oak St',
  'ATTENDEE;CN=Ana;PARTSTAT=ACCEPTED:mailto:ana@x.test',
  'BEGIN:VALARM',
  'TRIGGER:-PT15M',
  'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:allday',
  'SUMMARY:Thanksgiving',
  'DTSTART;VALUE=DATE:20261126',
  'DTEND;VALUE=DATE:20261127',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:weekly',
  'SUMMARY:Team standup',
  'DTSTART:20261102T150000Z',
  'DURATION:PT30M',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE',
  'EXDATE:20261125T150000Z',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:weekly',
  'RECURRENCE-ID:20261130T150000Z',
  'SUMMARY:Team standup (moved)',
  'DTSTART:20261130T170000Z',
  'DTEND:20261130T173000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

describe('calendar', () => {
  test('parses time zones, all-day events, escapes and attendees', () => {
    const events = parseEvents(ICS);
    const roof = events.find((e) => e.uid === 'one');
    assert.equal(roof.title, 'Roof inspection, Oak St');
    assert.equal(roof.start.toISOString(), '2026-11-25T15:00:00.000Z', 'CST is UTC-6');
    assert.deepEqual(roof.attendees, [{ email: 'ana@x.test', name: 'Ana', status: 'accepted' }]);
    const holiday = events.find((e) => e.uid === 'allday');
    assert.equal(holiday.all_day, true);
    assert.equal(holiday.start.toISOString(), '2026-11-26T00:00:00.000Z');
  });

  test('expands weekly recurrences with exceptions and moved instances', () => {
    const from = new Date('2026-11-23T00:00:00Z');
    const to = new Date('2026-12-01T00:00:00Z');
    const standups = expandEvents(parseEvents(ICS), from, to).filter((e) => e.uid === 'weekly').map((e) => [e.title, e.start.toISOString()]);
    assert.deepEqual(standups, [
      ['Team standup', '2026-11-23T15:00:00.000Z'],
      ['Team standup (moved)', '2026-11-30T17:00:00.000Z'],
    ]);
  });

  test('knows where calendars live for each provider', () => {
    assert.equal(caldavEndpoint({ email: 'a@gmail.com', imap: { host: 'imap.gmail.com' } }).url, 'https://www.google.com/calendar/dav/a%40gmail.com/events/');
    assert.equal(caldavEndpoint({ email: 'a@icloud.com', imap: { host: 'imap.mail.me.com' } }).url, 'https://caldav.icloud.com/');
    assert.equal(caldavEndpoint({ email: 'a@shop.test', imap: { host: 'mail.shop.test' } }).url, 'https://shop.test/.well-known/caldav');
  });

  test('discovers calendars over CalDAV and reads events', async () => {
    const calls = [];
    const multistatus = (inner) => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${inner}</D:multistatus>`;
    const fetchImpl = async (url, options) => {
      calls.push({ url, method: options.method, depth: options.headers.depth, auth: options.headers.authorization });
      const text = (body) => ({ ok: false, status: 207, url, text: async () => body });
      if (options.method === 'PROPFIND' && url === 'https://caldav.icloud.com/') {
        return text(multistatus('<D:response><D:href>/</D:href><D:propstat><D:prop><D:current-user-principal><D:href>/123/principal/</D:href></D:current-user-principal></D:prop></D:propstat></D:response>'));
      }
      if (options.method === 'PROPFIND' && url.endsWith('/123/principal/')) {
        return text(multistatus('<D:response><D:href>/123/principal/</D:href><D:propstat><D:prop><C:calendar-home-set><D:href>https://p01-caldav.icloud.com/123/calendars/</D:href></C:calendar-home-set></D:prop></D:propstat></D:response>'));
      }
      if (options.method === 'PROPFIND' && url.endsWith('/calendars/')) {
        return text(multistatus([
          '<D:response><D:href>/123/calendars/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat></D:response>',
          '<D:response><D:href>/123/calendars/work/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Work &amp; Jobs</D:displayname><C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set></D:prop></D:propstat></D:response>',
          '<D:response><D:href>/123/calendars/tasks/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Reminders</D:displayname><C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:propstat></D:response>',
        ].join('')));
      }
      if (options.method === 'REPORT') {
        const escaped = ICS.replace(/&/g, '&amp;').replace(/</g, '&lt;');
        return text(multistatus(`<D:response><D:href>/123/calendars/work/1.ics</D:href><D:propstat><D:prop><C:calendar-data>${escaped}</C:calendar-data></D:prop></D:propstat></D:response>`));
      }
      return { ok: false, status: 404, url, text: async () => '' };
    };
    const account = { email: 'me@icloud.test', imap: { host: 'imap.mail.me.com' } };
    // Like Cloudflare Workers: fetch throws when called as a method of another object.
    const strictFetch = function (...args) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return fetchImpl(...args);
    };
    const events = await caldavEvents(account, 'app-pw', { from: new Date('2026-11-24T00:00:00Z'), to: new Date('2026-11-27T00:00:00Z'), fetchImpl: strictFetch });
    assert.deepEqual(events.map((e) => [e.calendar, e.title]).sort(), [['Work & Jobs', 'Roof inspection, Oak St'], ['Work & Jobs', 'Thanksgiving']]);
    assert.equal(calls.filter((c) => c.method === 'REPORT').length, 1, 'the reminders list is skipped');
    assert.equal(calls[0].auth, `Basic ${Buffer.from('me@icloud.test:app-pw').toString('base64')}`);
  });

  test('calendar_events merges accounts and isolates failures', async () => {
    saveConfig({ oauthClients: {}, accounts: [
      { id: 'pp', label: 'Party Porch', provider: 'imap', email: 'pp@gmail.com', password: 'x', imap: { host: 'imap.gmail.com' }, smtp: { host: 'smtp.gmail.com' } },
      { id: 'bm', label: 'Better Monday', provider: 'imap', email: 'hello@bm.test', password: 'bad', imap: { host: 'imap.gmail.com' }, smtp: { host: 'smtp.gmail.com' } },
    ] });
    const fetchImpl = async (url, options) => {
      if (options.headers.authorization.includes(Buffer.from('hello@bm.test:bad').toString('base64'))) return { ok: false, status: 401, url, text: async () => '' };
      const body = `<multistatus xmlns="DAV:"><response><href>/x.ics</href><propstat><prop><calendar-data xmlns="urn:ietf:params:xml:ns:caldav">${ICS.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</calendar-data></prop></propstat></response></multistatus>`;
      return { ok: false, status: 207, url, text: async () => body };
    };
    const tool = createTools({ fetchImpl, now: () => new Date('2026-11-25T00:00:00Z') }).find((t) => t.name === 'calendar_events');
    const result = await tool.handler({ days: 2 });
    assert.deepEqual(result.events.map((e) => [e.account, e.title]), [['Party Porch', 'Roof inspection, Oak St'], ['Party Porch', 'Thanksgiving']]);
    assert.deepEqual(result.by_account, { 'Party Porch': 2, 'Better Monday': 0 });
    assert.match(result.errors[0].error, /rejected the app password/);
    assert.match(result.events[1].when, /Nov 26 \(all day\)/);
  });
});

test('IMAP never sends a password unencrypted to another computer', async () => {
  let dialed = false;
  const connect = () => { dialed = true; throw new Error('should not dial'); };
  for (const opts of [{ secure: false, port: 993 }, { secure: true, port: 143 }]) {
    const client = new ImapClient({ host: 'imap.example.com', user: 'u', password: 'p', connect, ...opts });
    await assert.rejects(client.open(), /without encryption/);
  }
  assert.equal(dialed, false);
  assert.ok(isLoopback('127.0.0.1') && isLoopback('localhost') && isLoopback('[::1]'));
  assert.ok(!isLoopback('imap.example.com') && !isLoopback('127.0.0.1.evil.test'));
});
