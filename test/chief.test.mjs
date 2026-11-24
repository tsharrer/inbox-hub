import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';

import { baseSubject, findFollowUps, noiseSummary, normalizeVips, unsubscribeLink, vipMatch } from '../server/chief.mjs';
import { loadConfig, saveConfig } from '../server/config.mjs';
import { exportInboxes } from '../server/setup-core.mjs';
import { createTools } from '../server/tools.mjs';

const home = mkdtempSync(join(tmpdir(), 'inbox-hub-chief-'));
process.env.INBOX_HUB_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const NOW = new Date('2026-11-24T18:00:00Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400e3).toISOString();

describe('chief helpers', () => {
  test('subjects, VIPs and unsubscribe links', () => {
    assert.equal(baseSubject('RE: Fwd: re:  Quote for  deck'), 'quote for deck');
    assert.deepEqual(normalizeVips(['Ana <ANA@Client.com>', 'county.gov', '@bank.com', 'ana@client.com']), ['ana@client.com', '@county.gov', '@bank.com']);
    assert.throws(() => normalizeVips(['not a thing']), /not an email address or domain/);
    assert.equal(vipMatch('Permit Office <desk@county.gov>', ['@county.gov']), '@county.gov');
    assert.equal(vipMatch('x@evilcounty.gov.test', ['@county.gov']), null);
    assert.equal(unsubscribeLink('<mailto:u@list.test>, <https://list.test/u?x=1>'), 'https://list.test/u?x=1');
    assert.equal(unsubscribeLink('<http://insecure.test/u>'), null);
  });

  test('follow-ups: unanswered sends only, newest per conversation, own addresses ignored', () => {
    const sent = [
      { account: 'BM', id: 's1', to: 'Ana <ana@client.test>', subject: 'Quote', date: daysAgo(6) },
      { account: 'BM', id: 's2', to: 'bob@client.test', subject: 'Invoice 12', date: daysAgo(5) },
      { account: 'BM', id: 's3', to: 'bob@client.test', subject: 'Re: Invoice 12', date: daysAgo(4) },
      { account: 'BM', id: 's4', to: 'cy@client.test', subject: 'Too soon', date: daysAgo(1) },
      { account: 'BM', id: 's5', to: 'me@bm.test', subject: 'Daily report', date: daysAgo(5) },
      { account: 'BM', id: 's6', to: 'noreply@vendor.test', subject: 'Auto', date: daysAgo(5) },
    ];
    const inbox = [{ account: 'BM', from: 'ana@client.test', subject: 'Re: Quote', date: daysAgo(2) }];
    const waiting = findFollowUps({ sent, inbox, ownAddresses: ['me@bm.test'], waitDays: 3, now: NOW });
    assert.deepEqual(waiting.map((w) => w.message_id), ['s3']);
    assert.equal(waiting[0].days_waiting, 4);
  });

  test('noise groups bulk senders and leaves VIPs and people out', () => {
    const msgs = [
      { account: 'BM', from: 'Deals <deals@shop.test>', subject: 'Sale 1', date: daysAgo(3), unread: true, unsubscribe: 'https://shop.test/u' },
      { account: 'BM', from: 'Deals <deals@shop.test>', subject: 'Sale 2', date: daysAgo(1), unread: true },
      { account: 'BM', from: 'news@bank.com', subject: 'Statement', date: daysAgo(1), unsubscribe: 'https://bank.com/u' },
      { account: 'BM', from: 'news@bank.com', subject: 'Statement 2', date: daysAgo(2) },
      { account: 'BM', from: 'ana@client.test', subject: 'Hi', date: daysAgo(1) },
      { account: 'BM', from: 'ana@client.test', subject: 'Hi again', date: daysAgo(1) },
    ];
    const noise = noiseSummary(msgs, { vips: ['@bank.com'] });
    assert.equal(noise.length, 1);
    assert.equal(noise[0].address, 'deals@shop.test');
    assert.equal(noise[0].count, 2);
    assert.equal(noise[0].never_opened, true);
    assert.equal(noise[0].latest_subject, 'Sale 2');
    assert.equal(noise[0].unsubscribe, 'https://shop.test/u');
  });
});

// A Gmail mailbox that answers in:inbox and in:sent searches differently.
function fakeMailbox() {
  const mail = {
    i1: { labels: ['INBOX', 'UNREAD'], from: 'Ana <ana@client.test>', to: 'me@bm.test', subject: 'Re: Quote', date: daysAgo(0.2) },
    i2: { labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'], from: 'Deals <deals@shop.test>', to: 'me@bm.test', subject: 'Sale', date: daysAgo(0.3), unsub: '<https://shop.test/u>' },
    i3: { labels: ['INBOX'], from: 'Zed <zed@newlead.test>', to: 'me@bm.test', subject: 'Need a website', date: daysAgo(0.4) },
    i4: { labels: ['INBOX'], from: 'Permit Desk <desk@county.gov>', to: 'me@bm.test', subject: 'Permit approved', date: daysAgo(0.5) },
    i5: { labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'], from: 'Deals <deals@shop.test>', to: 'me@bm.test', subject: 'Sale 2', date: daysAgo(2) },
    s1: { labels: ['SENT'], from: 'me@bm.test', to: 'Ana <ana@client.test>', subject: 'Quote', date: daysAgo(6) },
    s2: { labels: ['SENT'], from: 'me@bm.test', to: 'bob@client.test', subject: 'Invoice 12', date: daysAgo(5) },
  };
  return async (url) => {
    const u = new URL(url);
    const ok = (body) => ({ ok: true, status: 200, json: async () => body });
    if (u.hostname === 'oauth2.googleapis.com') return ok({ access_token: 'at', expires_in: 3600 });
    const path = u.pathname.replace('/gmail/v1/users/me', '');
    if (path === '/messages') {
      const sent = /in:sent/.test(u.searchParams.get('q') ?? '');
      return ok({ messages: Object.keys(mail).filter((id) => id.startsWith(sent ? 's' : 'i')).map((id) => ({ id })) });
    }
    const id = path.split('/').pop();
    const m = mail[id];
    return ok({
      id, threadId: `t-${id}`, labelIds: m.labels, internalDate: String(Date.parse(m.date)), snippet: m.subject,
      payload: { headers: [
        { name: 'From', value: m.from }, { name: 'To', value: m.to }, { name: 'Subject', value: m.subject },
        ...(m.unsub ? [{ name: 'List-Unsubscribe', value: m.unsub }] : []),
      ] },
    });
  };
}

// Wraps a fake Gmail with the batch endpoint, counting HTTP requests.
function withBatch(inner) {
  const counts = { requests: 0, batches: 0 };
  const fetchImpl = async (url, options = {}) => {
    counts.requests += 1;
    if (String(url) !== 'https://gmail.googleapis.com/batch/gmail/v1') return inner(url, options);
    counts.batches += 1;
    const boundary = options.headers['content-type'].match(/boundary=(\S+)/)[1];
    const parts = String(options.body).split(`--${boundary}`).filter((p) => p.includes('GET '));
    const replies = await Promise.all(parts.map(async (part) => {
      const id = part.match(/Content-ID: <([^>]+)>/)[1];
      const path = part.match(/GET (\S+)/)[1];
      const r = await inner(`https://gmail.googleapis.com${path}`);
      return `--resp\r\nContent-Type: application/http\r\nContent-ID: <response-${id}>\r\n\r\nHTTP/1.1 ${r.status} OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(await r.json())}\r\n`;
    }));
    const text = `${replies.join('')}--resp--`;
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'multipart/mixed; boundary=resp' }), text: async () => text };
  };
  return { fetchImpl, counts };
}

describe('gmail batch', () => {
  test('search fetches many messages in one batched request', async () => {
    const { GmailProvider } = await import('../server/providers/gmail.mjs');
    const { fetchImpl, counts } = withBatch(fakeMailbox());
    const gmail = new GmailProvider({ id: 'g', label: 'G', refreshToken: 'rt' }, { clientId: 'cid' }, { fetchImpl });
    const found = await gmail.search({ query: 'in:inbox', maxResults: 10 });
    assert.equal(found.length, 5);
    assert.equal(counts.batches, 1);
    assert.equal(counts.requests, 3, 'token + list + one batch');
    assert.equal(found.find((m) => m.subject === 'Sale').unsubscribe, 'https://shop.test/u');
  });
});

describe('chief tools', () => {
  saveConfig({
    oauthClients: { google: { clientId: 'cid', clientSecret: 'cs' } },
    accounts: [{ id: 'bm', label: 'Better Monday', email: 'me@bm.test', provider: 'gmail', refreshToken: 'rt' }],
  });
  const tools = createTools({ fetchImpl: fakeMailbox(), now: () => NOW, openSetup: false });
  const tool = (name) => tools.find((t) => t.name === name);

  test('VIPs and house rules are saved, listed and exported', async () => {
    await tool('set_vips').handler({ vips: ['@county.gov'] });
    await tool('set_house_rules').handler({ rules: ['Permit emails are urgent', '  '] });
    const listed = await tool('list_inboxes').handler({});
    assert.deepEqual(listed.vips, ['@county.gov']);
    assert.deepEqual(listed.house_rules, ['Permit emails are urgent']);
    const exported = JSON.parse(Buffer.from(exportInboxes().value, 'base64').toString());
    assert.deepEqual(exported.vips, ['@county.gov']);
    assert.deepEqual(exported.rules, ['Permit emails are urgent']);
    await assert.rejects(async () => tool('set_house_rules').handler({ rules: ['x'.repeat(301)] }), /under 300 characters/);
    assert.deepEqual(loadConfig().rules, ['Permit emails are urgent']);
    await tool('save_snippet').handler({ name: 'Pricing', text: 'Sites start at $500.' });
    await tool('save_snippet').handler({ name: 'Directions', text: 'Park out back.' });
    await tool('save_snippet').handler({ name: 'pricing', text: 'Sites start at $600.' });
    await tool('save_snippet').handler({ name: 'Directions', text: '' });
    assert.deepEqual((await tool('list_inboxes').handler({})).snippets, [{ name: 'pricing', text: 'Sites start at $600.' }]);
    assert.equal(JSON.parse(Buffer.from(exportInboxes().value, 'base64').toString()).snippets.length, 1);
  });

  test('triage marks VIPs, new senders, bulk mail and carries the rules', async () => {
    const result = await tool('triage_email').handler({ hours: 24 });
    const by = Object.fromEntries(result.messages.map((m) => [m.subject, m]));
    assert.equal(result.count, 4, 'the 2-day-old promo is outside the window');
    assert.equal(by['Permit approved'].vip, true);
    assert.equal(by['Need a website'].new_sender, true);
    assert.equal(by['Re: Quote'].new_sender, undefined, 'Ana was emailed before');
    assert.equal(by.Sale.bulk, true);
    assert.equal(by.Sale.unsubscribe, 'https://shop.test/u');
    assert.deepEqual(result.house_rules, ['Permit emails are urgent']);
    assert.deepEqual(result.counts, { vip: 1, new_sender: 1, bulk: 1, calendar: 0 });
  });

  test('follow_ups lists the invoice nobody answered', async () => {
    const result = await tool('follow_ups').handler({});
    assert.deepEqual(result.waiting.map((w) => w.subject), ['Invoice 12']);
    assert.equal(result.waiting[0].account, 'Better Monday');
    assert.equal(result.waiting[0].days_waiting, 5);
  });

  test('noise_report ranks the promo sender', async () => {
    const result = await tool('noise_report').handler({});
    assert.equal(result.senders[0].address, 'deals@shop.test');
    assert.equal(result.senders[0].count, 2);
    assert.equal(result.senders[0].never_opened, true);
  });
});

describe('time zone', () => {
  test('calendar times use the asked zone, then the saved one, then the server setting', async () => {
    const { setTimeZone } = await import('../server/preferences.mjs');
    const { pickTimeZone } = await import('../server/chief.mjs');
    assert.equal(pickTimeZone('Not/AZone', undefined, 'America/Chicago'), 'America/Chicago');
    assert.throws(() => setTimeZone('Mars/Base'), /not a time zone/);
    setTimeZone('America/Chicago');
    assert.equal(loadConfig().timeZone, 'America/Chicago');
    assert.equal(JSON.parse(Buffer.from(exportInboxes().value, 'base64').toString()).timeZone, 'America/Chicago');
    const calendarFetch = async (url) => {
      const ok = (body) => ({ ok: true, status: 200, json: async () => body });
      if (new URL(url).hostname === 'oauth2.googleapis.com') return ok({ access_token: 'at', expires_in: 3600 });
      return ok({ items: [{ id: 'e1', summary: 'Walkthrough', start: { dateTime: '2026-11-25T15:00:00Z' }, end: { dateTime: '2026-11-25T16:00:00Z' } }] });
    };
    const tools = createTools({ fetchImpl: calendarFetch, now: () => NOW, env: { INBOX_HUB_TIME_ZONE: 'UTC' }, openSetup: false });
    const cal = tools.find((t) => t.name === 'calendar_events');
    const saved = await cal.handler({});
    assert.equal(saved.time_zone, 'America/Chicago');
    assert.match(saved.events[0].when, /9:00/);
    const asked = await cal.handler({ time_zone: 'America/New_York' });
    assert.match(asked.events[0].when, /10:00/);
    await assert.rejects(async () => cal.handler({ time_zone: 'Nope/Nope' }), /not a time zone/);
    setTimeZone('');
    assert.equal(loadConfig().timeZone, undefined);
  });
});
