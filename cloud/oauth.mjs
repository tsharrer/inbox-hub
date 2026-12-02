// Minimal OAuth 2.1 for one owner, so Claude, ChatGPT or Perplexity (web, desktop, phone)
// can connect as a custom connector. Stateless: every client id, code and token is an HMAC-signed blob,
// so the Worker needs no database. Rotating SIGNING_KEY signs everyone out.

// Web Crypto: global in browsers, Workers and Node 19+; from node:crypto on Node 18.
const crypto = globalThis.crypto?.subtle ? globalThis.crypto : (await import('node:crypto')).webcrypto;
const enc = new TextEncoder();
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64u = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export const ACCESS_SECONDS = 60 * 60;
export const REFRESH_SECONDS = 60 * 60 * 24 * 90;
export const CODE_SECONDS = 5 * 60;

async function hmacKey(secret) {
  if (!secret || String(secret).length < 32) throw new Error('SIGNING_KEY secret is missing or shorter than 32 characters.');
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export async function sign(secret, payload) {
  const body = b64u(enc.encode(JSON.stringify(payload)));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body));
  return `${body}.${b64u(mac)}`;
}

// Returns the payload when the signature, type and expiry check out; otherwise null.
export async function verify(secret, token, type, nowSeconds = Math.floor(Date.now() / 1000)) {
  const [body, mac, extra] = String(token ?? '').split('.');
  if (!body || !mac || extra !== undefined) return null;
  let ok = false;
  try { ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64u(mac), enc.encode(body)); } catch { return null; }
  if (!ok) return null;
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(fromB64u(body))); } catch { return null; }
  if (payload.typ !== type) return null;
  if (payload.exp !== undefined && payload.exp < nowSeconds) return null;
  return payload;
}

export { b64u, fromB64u, crypto as webcrypto };

export async function sha256b64u(text) {
  return b64u(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

// Constant-time comparison of two strings via their hashes.
export async function sameSecret(a, b) {
  const [x, y] = await Promise.all([sha256b64u(String(a ?? '')), sha256b64u(String(b ?? ''))]);
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0 && x.length === y.length;
}

// The AI apps' connector callbacks (Claude, ChatGPT, Perplexity), plus loopback addresses
// for Claude Code or another app on a computer. Hosts are matched exactly, never by suffix
// alone, so look-alike domains such as claude.ai.evil.test can't register.
const CALLBACK_HOSTS = new Set([
  'claude.ai', 'claude.com', // Claude: /api/mcp/auth_callback
  'chatgpt.com', 'chat.openai.com', // ChatGPT: /connector_platform_oauth_redirect
  'perplexity.ai', 'www.perplexity.ai', 'enterprise.perplexity.ai', // Perplexity: /rest/connections/oauth_callback
]);

export function allowedRedirect(uri) {
  let url;
  try { url = new URL(uri); } catch { return false; }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:' && CALLBACK_HOSTS.has(url.hostname)) return true;
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) return true;
  return false;
}

// A readable name for the sign-in page when the app didn't send one.
export function appNameFor(uri) {
  let host = '';
  try { host = new URL(uri).hostname; } catch { return 'Your AI app'; }
  if (host === 'claude.ai' || host === 'claude.com') return 'Claude';
  if (host === 'chatgpt.com' || host === 'chat.openai.com') return 'ChatGPT';
  if (host.endsWith('perplexity.ai')) return 'Perplexity';
  if (host === 'localhost' || host === '127.0.0.1') return 'An app on your computer';
  return 'Your AI app';
}
