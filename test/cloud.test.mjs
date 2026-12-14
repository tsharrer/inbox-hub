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

  test('passphrase guesses are rate limited when the AUTH_LIMITER binding exists', async () => {
    const reg = await (await call('/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }) })).json();
    const params = { response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: 'abc', code_challenge_method: 'S256' };
    const keys = [];
    const limiter = (success) => ({ limit: async ({ key }) => { keys.push(key); return { success }; } });
    const post = (limit) => app.fetch(new Request(`${origin}/authorize`, { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9' }, body: new URLSearchParams({ ...params, passphrase: env.OWNER_PASSPHRASE }) }), { ...env, AUTH_LIMITER: limit });
    const blocked = await post(limiter(false));
    assert.equal(blocked.status, 429);
    assert.match(await blocked.text(), /Too many tries/);
    assert.equal(keys[0], 'auth:203.0.113.9');
    assert.equal((await post(limiter(true))).status, 302);
    // A broken limiter never locks the owner out.
    assert.equal((await post({ limit: async () => { throw new Error('down'); } })).status, 302);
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
    assert.equal(init.result.serverInfo.name, 'rora');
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
