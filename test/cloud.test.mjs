import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import { createApp } from '../cloud/app.mjs';
import { allowedRedirect, sign, verify } from '../cloud/oauth.mjs';
import { createConnect } from '../cloud/sockets.mjs';

const b64u = (buf) => buf.toString('base64url');

// A tiny IMAP server: greets, rejects one password, accepts the other, and answers
// SELECT / UID SEARCH with an empty mailbox.
function startImap() {
  const seen = [];
  const server = net.createServer((socket) => {
    socket.write('* OK mock ready\r\n');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        seen.push(line);
        const [tag, cmd] = line.split(' ');
        const upper = String(cmd).toUpperCase();
        if (upper === 'LOGIN') socket.write(line.includes('"good"') ? `${tag} OK logged in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`);
        else if (upper === 'LIST') socket.write(`* LIST (\\HasNoChildren) "/" "INBOX"\r\n${tag} OK\r\n`);
        else if (upper === 'SELECT' || upper === 'EXAMINE') socket.write(`* 0 EXISTS\r\n${tag} OK [READ-ONLY] done\r\n`);
        else if (upper === 'UID') socket.write(`* SEARCH\r\n${tag} OK\r\n`);
        else if (upper === 'LOGOUT') { socket.write(`* BYE\r\n${tag} OK\r\n`); socket.end(); }
        else socket.write(`${tag} OK\r\n`);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen })));
}

// Stand-in for cloudflare:sockets built from Node streams, to exercise the adapter.
function fakeCloudflareConnect({ hostname, port }) {
  const socket = net.connect({ host: hostname === 'mock.test' ? '127.0.0.1' : hostname, port });
  const { readable, writable } = Duplex.toWeb(socket);
  return { readable, writable, close: () => socket.destroy(), startTls: () => { throw new Error('no TLS in tests'); } };
}

describe('inbox cloud', () => {
  let imap;
  let app;
  let env;
  const origin = 'https://inbox.example.test';
  const call = (path, init = {}) => app.fetch(new Request(`${origin}${path}`, init), env);

  before(async () => {
    imap = await startImap();
    const account = (id, label, password) => ({
      id, label, provider: 'imap', email: `${id}@mock.test`, password,
      imap: { host: 'mock.test', port: imap.port, secure: true }, smtp: { host: 'mock.test', port: 465 },
    });
    env = {
      SIGNING_KEY: randomBytes(36).toString('base64'),
      OWNER_PASSPHRASE: 'correct horse battery staple',
      INBOX_HUB_ACCOUNTS: Buffer.from(JSON.stringify({
        version: 1, oauthClients: {},
        accounts: [account('good', 'Good Shop', 'good'), account('bad', 'Bad Shop', 'wrong')],
        dailyReport: { sendTo: 'owner@x.test', fromInbox: 'good', showInChat: true },
      })).toString('base64'),
    };
    app = createApp({ connect: createConnect(fakeCloudflareConnect) });
  });
  after(() => imap.server.close());

  test('only Claude, ChatGPT and Perplexity callback addresses can register', () => {
    assert.equal(allowedRedirect('https://claude.ai/api/mcp/auth_callback'), true);
    assert.equal(allowedRedirect('https://claude.com/api/mcp/auth_callback'), true);
    assert.equal(allowedRedirect('https://chatgpt.com/connector_platform_oauth_redirect'), true);
    assert.equal(allowedRedirect('https://chatgpt.com/connector/oauth/abc123'), true);
    assert.equal(allowedRedirect('https://www.perplexity.ai/rest/connections/oauth_callback'), true);
    assert.equal(allowedRedirect('https://enterprise.perplexity.ai/rest/connections/oauth_callback'), true);
    assert.equal(allowedRedirect('http://localhost:53123/callback'), true);
    assert.equal(allowedRedirect('https://evil.test/cb'), false);
    assert.equal(allowedRedirect('https://claude.ai.evil.test/cb'), false);
    assert.equal(allowedRedirect('https://chatgpt.com.evil.test/cb'), false);
    assert.equal(allowedRedirect('https://evilperplexity.ai/cb'), false);
    assert.equal(allowedRedirect('http://chatgpt.com/connector_platform_oauth_redirect'), false);
    assert.equal(allowedRedirect('https://user:pw@chatgpt.com/connector_platform_oauth_redirect'), false);
  });

  for (const [app, redirect] of [['ChatGPT', 'https://chatgpt.com/connector_platform_oauth_redirect'], ['Perplexity', 'https://www.perplexity.ai/rest/connections/oauth_callback']]) {
    test(`${app} can sign in and list the tools`, async () => {
      const reg = await call('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [redirect] }) });
      assert.equal(reg.status, 201);
      const { client_id: clientId, client_name: name, token_endpoint_auth_method: method } = await reg.json();
      assert.equal(name, app);
      assert.equal(method, 'none');
      const verifier = b64u(randomBytes(32));
      const params = { response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 's', code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: `${origin}/mcp` };
      const page = await call(`/authorize?${new URLSearchParams(params)}`);
      assert.match(await page.text(), new RegExp(`${app} wants`));
      assert.match(page.headers.get('content-security-policy'), new RegExp(`form-action 'self' ${new URL(redirect).origin.replace(/\./g, '\\.')};`));
      const ok = await call('/authorize', { method: 'POST', body: new URLSearchParams({ ...params, passphrase: env.OWNER_PASSPHRASE }), redirect: 'manual' });
      const back = new URL(ok.headers.get('location'));
      assert.equal(back.origin + back.pathname, redirect);
      const tok = await (await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code'), client_id: clientId, redirect_uri: redirect, code_verifier: verifier }) })).json();
      const list = await (await call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}`, accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
      const names = list.result.tools.map((t) => t.name);
      assert.ok(names.includes('search_email') && names.includes('draft_email'));
      // ChatGPT asks before any tool not marked read-only, so every read tool must say so.
      for (const t of list.result.tools) {
        if (['list_inboxes', 'search_email', 'recent_email', 'read_email', 'read_thread', 'calendar_events', 'triage_email', 'follow_ups', 'noise_report', 'drive_search', 'drive_read_file', 'drive_shared_drives'].includes(t.name)) assert.equal(t.annotations?.readOnlyHint, true, t.name);
      }
    });
  }

  test('signed tokens reject tampering, wrong type and expiry', async () => {
    const t = await sign(env.SIGNING_KEY, { typ: 'access', exp: 2e9 });
    assert.ok(await verify(env.SIGNING_KEY, t, 'access'));
    assert.equal(await verify(env.SIGNING_KEY, t, 'refresh'), null);
    assert.equal(await verify('another-signing-key-that-is-long-enough!!', t, 'access'), null);
    assert.equal(await verify(env.SIGNING_KEY, `${t.split('.')[0]}x.${t.split('.')[1]}`, 'access'), null);
    assert.equal(await verify(env.SIGNING_KEY, await sign(env.SIGNING_KEY, { typ: 'access', exp: 1 }), 'access'), null);
  });

  test('MCP refuses requests without a token and points to the sign-in', async () => {
    const res = await call('/mcp', { method: 'POST', body: '{}' });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate'), /oauth-protected-resource/);
    const meta = await (await call('/.well-known/oauth-authorization-server')).json();
    assert.equal(meta.token_endpoint, `${origin}/token`);
  });

  test('full sign-in, then Claude reads every inbox and sees the daily report', async () => {
    const reg = await call('/register', { method: 'POST', body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) });
    assert.equal(reg.status, 201);
    const { client_id: clientId } = await reg.json();
    assert.equal((await call('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://evil.test/cb'] }) })).status, 400);

    const verifier = b64u(randomBytes(32));
    const challenge = b64u(createHash('sha256').update(verifier).digest());
    const params = { response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256' };
    const page = await call(`/authorize?${new URLSearchParams(params)}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Owner passphrase/);
    // The browser must be allowed to follow the form's redirect back to Claude.
    assert.match(page.headers.get('content-security-policy'), /form-action 'self' https:\/\/claude\.ai;/);

    const wrong = await call('/authorize', { method: 'POST', body: new URLSearchParams({ ...params, passphrase: 'nope' }) });
    assert.equal(wrong.status, 401);
    const evil = await call('/authorize', { method: 'POST', body: new URLSearchParams({ ...params, redirect_uri: 'https://evil.test/cb', passphrase: env.OWNER_PASSPHRASE }) });
    assert.equal(evil.status, 400);

    const ok = await call('/authorize', { method: 'POST', body: new URLSearchParams({ ...params, passphrase: env.OWNER_PASSPHRASE }), redirect: 'manual' });
    assert.equal(ok.status, 302);
    const back = new URL(ok.headers.get('location'));
    assert.equal(back.searchParams.get('state'), 'xyz');
    const code = back.searchParams.get('code');

    const badPkce = await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: params.redirect_uri, code_verifier: 'wrong' }) });
    assert.equal(badPkce.status, 400);
    const tok = await (await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: params.redirect_uri, code_verifier: verifier }) })).json();
    assert.ok(tok.access_token && tok.refresh_token);

    const refreshed = await (await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: clientId }) })).json();
    assert.ok(refreshed.access_token);

    const mcp = (message) => call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${refreshed.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify(message) });
    const init = await (await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    assert.equal(init.result.serverInfo.name, 'inbox-hub-cloud');
    assert.equal((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);

    const list = await (await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes('recent_email') && names.includes('calendar_events'));
    assert.ok(!names.includes('open_inbox_setup') && !names.includes('set_vips') && !names.includes('set_house_rules'));
    assert.ok(names.includes('follow_ups') && names.includes('triage_email') && names.includes('noise_report'));
    assert.ok(names.includes('drive_search') && names.includes('drive_create_file') && names.includes('drive_move_file'));

    const inboxes = JSON.parse((await (await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_inboxes', arguments: {} } })).json()).result.content[0].text);
    assert.deepEqual(inboxes.inboxes.map((i) => i.label), ['Good Shop', 'Bad Shop']);
    assert.equal(inboxes.daily_report.send_to, 'owner@x.test');
    assert.equal(JSON.stringify(inboxes).includes('wrong'), false, 'no passwords in results');
    assert.equal(inboxes.config_file, undefined);

    // Real IMAP conversation through the Cloudflare socket adapter.
    const recent = JSON.parse((await (await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'recent_email', arguments: { hours: 24 } } })).json()).result.content[0].text);
    assert.deepEqual(recent.errors.map((e) => e.inbox ?? e.label ?? e.account), ['Bad Shop']);
    assert.ok(imap.seen.some((l) => /UID SEARCH/i.test(l)), 'searched the good inbox');
  });
});

describe('inbox cloud, hosted for a customer (KV + /setup)', () => {
  const origin = 'https://inbox-hub-customer.example.test';
  const kv = new Map();
  const env = {
    SIGNING_KEY: randomBytes(36).toString('base64'),
    SETUP_CODE: 'setup-code-0123456789abcdef',
    INBOX_STORE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } },
  };
  const app = createApp();
  const call = (path, init = {}) => app.fetch(new Request(`${origin}${path}`, init), env);
  const value = Buffer.from(JSON.stringify({
    version: 1, oauthClients: {},
    accounts: [{ id: 'shop', label: 'Shop', provider: 'imap', email: 'me@shop.test', password: 'super-secret-app-pw', imap: { host: 'mock.test', port: 1 } }],
  })).toString('base64');

  test('version constant matches package.json', async () => {
    const { VERSION } = await import('../server/version.mjs');
    const { readFileSync } = await import('node:fs');
    assert.equal(VERSION, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
  });

  test('customer uploads inboxes with the setup code, picks a passphrase, and signs Claude in', async () => {
    assert.match(await (await call('/setup')).text(), /Setup code/);
    const post = (fields) => call('/setup', { method: 'POST', body: new URLSearchParams(fields) });
    assert.equal((await post({ setup_code: 'wrong', new_passphrase: 'a'.repeat(20), new_passphrase2: 'a'.repeat(20), accounts: value })).status, 401);
    assert.equal((await post({ setup_code: env.SETUP_CODE, new_passphrase: 'short', new_passphrase2: 'short', accounts: value })).status, 400);
    assert.equal((await post({ setup_code: env.SETUP_CODE, new_passphrase: 'a'.repeat(20), new_passphrase2: 'a'.repeat(20), accounts: 'garbage' })).status, 400);
    const ok = await post({ setup_code: env.SETUP_CODE, new_passphrase: 'blue-river-candle-orbit', new_passphrase2: 'blue-river-candle-orbit', accounts: value });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Saved 1 inbox: Shop/);

    // Stored encrypted; the passphrase only as a hash.
    assert.equal(kv.get('accounts').includes('super-secret-app-pw'), false);
    assert.equal(kv.get('passphrase').includes('blue-river'), false);

    // The setup code no longer works; updates need the passphrase.
    assert.equal((await post({ setup_code: env.SETUP_CODE, new_passphrase: 'b'.repeat(20), new_passphrase2: 'b'.repeat(20), accounts: value })).status, 401);
    assert.match(await (await call('/setup')).text(), /Your passphrase/);
    assert.equal((await post({ passphrase: 'blue-river-candle-orbit', accounts: value })).status, 200);

    // Claude signs in with the customer's passphrase and sees their inbox.
    const { client_id: clientId } = await (await call('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json();
    const verifier = b64u(randomBytes(32));
    const params = { response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' };
    assert.equal((await call('/authorize', { method: 'POST', body: new URLSearchParams({ ...params, passphrase: 'wrong-passphrase-here' }) })).status, 401);
    const auth = await call('/authorize', { method: 'POST', body: new URLSearchParams({ ...params, passphrase: 'blue-river-candle-orbit' }), redirect: 'manual' });
    const code = new URL(auth.headers.get('location')).searchParams.get('code');
    const tok = await (await call('/token', { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: params.redirect_uri, code_verifier: verifier }) })).json();
    const res = await (await call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_inboxes', arguments: {} } }) })).json();
    assert.deepEqual(JSON.parse(res.result.content[0].text).inboxes.map((i) => i.label), ['Shop']);
  });

  test('a self-hosted server has no setup page', async () => {
    const res = await app.fetch(new Request(`${origin}/setup`), { SIGNING_KEY: env.SIGNING_KEY });
    assert.equal(res.status, 404);
  });
});

describe('Rora Cloud hosted by Better Monday (many buyers on one Worker)', () => {
  const origin = 'https://cloud.rora.example.test';
  const kv = new Map();
  const secret = randomBytes(36).toString('base64');
  const statusCalls = [];
  let paid = { active: true, paid_until: 2000000000 };
  let clock = new Date('2026-12-03T12:00:00Z');
  const env = {
    SIGNING_KEY: randomBytes(36).toString('base64'),
    RORA_CLOUD_SECRET: secret,
    RORA_CLOUD_STATUS_URL: 'https://site.example.test/api/rora-cloud/status',
    INBOX_STORE: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { kv.set(k, v); } },
  };
  const fetchImpl = async (url, init) => {
    statusCalls.push(JSON.parse(init.body));
    return Response.json(paid);
  };
  const app = createApp({ fetchImpl, now: () => clock });
  const call = (path, init = {}) => app.fetch(new Request(`${origin}${path}`, init), env);
  const tidA = 'tenantAAAAAAAAAAAAAAAA';
  const tidB = 'tenantBBBBBBBBBBBBBBBB';
  const setupLink = (tid, sub) => sign(secret, { typ: 'rora-cloud-setup', tid, sub, exp: Math.floor(clock.getTime() / 1000) + 3600 });
  const value = (label, pw) => Buffer.from(JSON.stringify({ version: 1, oauthClients: {}, accounts: [{ id: label.toLowerCase(), label, provider: 'imap', email: `me@${label}.test`, password: pw, imap: { host: 'mock.test', port: 1 } }] })).toString('base64');

  async function connect(tid, passphrase) {
    const { client_id: clientId } = await (await call(`/t/${tid}/register`, { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json();
    const verifier = b64u(randomBytes(32));
    const params = { response_type: 'code', client_id: clientId, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: b64u(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' };
    const auth = await call(`/t/${tid}/authorize`, { method: 'POST', body: new URLSearchParams({ ...params, passphrase }), redirect: 'manual' });
    if (auth.status !== 302) return { status: auth.status };
    const code = new URL(auth.headers.get('location')).searchParams.get('code');
    const tok = await (await call(`/t/${tid}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: params.redirect_uri, code_verifier: verifier }) })).json();
    return { token: tok.access_token };
  }
  const listInboxes = async (tid, token) => (await call(`/t/${tid}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_inboxes', arguments: {} } }) })).json();

  test('discovery works at the per-buyer address', async () => {
    const res = await (await call(`/.well-known/oauth-protected-resource/t/${tidA}/mcp`)).json();
    assert.equal(res.resource, `${origin}/t/${tidA}/mcp`);
    assert.deepEqual(res.authorization_servers, [`${origin}/t/${tidA}`]);
    const as = await (await call(`/.well-known/oauth-authorization-server/t/${tidA}`)).json();
    assert.equal(as.token_endpoint, `${origin}/t/${tidA}/token`);
    const unauth = await call(`/t/${tidA}/mcp`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get('www-authenticate'), new RegExp(`/t/${tidA}/\\.well-known/oauth-protected-resource`));
    assert.equal((await call(`/t/${tidA}/.well-known/oauth-protected-resource`)).status, 200);
    assert.equal((await call('/mcp', { method: 'POST' })).status, 404);
  });

  test('each buyer sets up with their own link, and buyers stay apart', async () => {
    const post = (tid, fields) => call(`/t/${tid}/setup`, { method: 'POST', body: new URLSearchParams(fields) });
    const linkA = await setupLink(tidA, 'sub_A');
    assert.match(await (await call(`/t/${tidA}/setup?code=${encodeURIComponent(linkA)}`)).text(), /type="hidden" name="setup_code"/);
    // B's link doesn't open A's setup, and a forged link fails.
    assert.equal((await post(tidA, { setup_code: await setupLink(tidB, 'sub_B'), new_passphrase: 'a'.repeat(20), new_passphrase2: 'a'.repeat(20), accounts: value('Alpha', 'alpha-pw') })).status, 401);
    assert.equal((await post(tidA, { setup_code: await sign(randomBytes(36).toString('base64'), { typ: 'rora-cloud-setup', tid: tidA, sub: 'sub_A' }), new_passphrase: 'a'.repeat(20), new_passphrase2: 'a'.repeat(20), accounts: value('Alpha', 'alpha-pw') })).status, 401);
    assert.equal((await post(tidA, { setup_code: linkA, new_passphrase: 'alpha-passphrase-long', new_passphrase2: 'alpha-passphrase-long', accounts: value('Alpha', 'alpha-pw') })).status, 200);
    assert.equal((await post(tidB, { setup_code: await setupLink(tidB, 'sub_B'), new_passphrase: 'bravo-passphrase-long', new_passphrase2: 'bravo-passphrase-long', accounts: value('Bravo', 'bravo-pw') })).status, 200);
    // The link only works once.
    assert.equal((await post(tidA, { setup_code: linkA, new_passphrase: 'c'.repeat(20), new_passphrase2: 'c'.repeat(20), accounts: value('Evil', 'x') })).status, 401);

    // Stored per tenant, encrypted, with the subscription id.
    assert.equal(kv.get(`t:${tidA}:sub`), 'sub_A');
    assert.equal(kv.get(`t:${tidA}:accounts`).includes('alpha-pw'), false);

    const a = await connect(tidA, 'alpha-passphrase-long');
    assert.deepEqual(JSON.parse((await listInboxes(tidA, a.token)).result.content[0].text).inboxes.map((i) => i.label), ['Alpha']);
    // A's passphrase doesn't open B, and A's token doesn't work at B's address.
    assert.equal((await connect(tidB, 'alpha-passphrase-long')).status, 401);
    assert.equal((await call(`/t/${tidB}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${a.token}` }, body: '{}' })).status, 401);
    const b = await connect(tidB, 'bravo-passphrase-long');
    assert.deepEqual(JSON.parse((await listInboxes(tidB, b.token)).result.content[0].text).inboxes.map((i) => i.label), ['Bravo']);
  });

  test('a lapsed plan pauses the tools after the grace period, and renewing turns them back on', async () => {
    const a = await connect(tidA, 'alpha-passphrase-long');
    const nowS = Math.floor(clock.getTime() / 1000);
    paid = { active: false, paid_until: nowS - 3 * 86400 };
    kv.delete(`t:${tidA}:status`);
    assert.equal((await listInboxes(tidA, a.token)).result.isError, undefined, 'still inside the 7-day grace');
    assert.equal(statusCalls.at(-1).token.split('.').length, 2);

    paid = { active: false, paid_until: nowS - 10 * 86400 };
    kv.delete(`t:${tidA}:status`);
    const paused = (await listInboxes(tidA, a.token)).result;
    assert.equal(paused.isError, true);
    assert.match(paused.content[0].text, /isn.t active, so Rora is paused/);

    // Cached for 12 hours, then checked again.
    const before = statusCalls.length;
    await listInboxes(tidA, a.token);
    assert.equal(statusCalls.length, before);
    paid = { active: true, paid_until: nowS + 365 * 86400 };
    clock = new Date(clock.getTime() + 13 * 60 * 60 * 1000);
    assert.equal((await listInboxes(tidA, a.token)).result.isError, undefined);
  });

  test('if the website is unreachable, the last known answer stands', async () => {
    const down = createApp({ fetchImpl: async () => { throw new Error('offline'); }, now: () => new Date(clock.getTime() + 48 * 60 * 60 * 1000) });
    kv.delete(`t:${tidB}:status`);
    const b = await connect(tidB, 'bravo-passphrase-long');
    const res = await (await down.fetch(new Request(`${origin}/t/${tidB}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${b.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_inboxes', arguments: {} } }) }), env)).json();
    assert.equal(res.result.isError, undefined);
  });
});
