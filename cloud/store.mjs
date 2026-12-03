// Optional Cloudflare KV storage (binding INBOX_STORE), used when someone other than
// the inbox owner runs the server, for example a provider hosting it for a customer.
// The owner uploads their inboxes and picks their passphrase on /setup in their own
// browser, so the host never has to handle those values. Inbox sign-ins are stored
// encrypted (AES-GCM, key derived from SIGNING_KEY); the passphrase only as a PBKDF2 hash.
// Without the binding, everything comes from the INBOX_HUB_ACCOUNTS and
// OWNER_PASSPHRASE secrets (self-hosting).

import { b64u, fromB64u, sameSecret, webcrypto as crypto } from './oauth.mjs';

const enc = new TextEncoder();
const dec = new TextDecoder();
const PBKDF2_ITERATIONS = 100000; // the most Cloudflare Workers allow

async function aesKey(env) {
  const base = await crypto.subtle.importKey('raw', enc.encode(env.SIGNING_KEY), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('inbox-hub-store'), info: enc.encode('accounts-v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

async function hashPassphrase(passphrase, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS }, base, 256);
  return b64u(bits);
}

export function hasStore(env) {
  return Boolean(env.INBOX_STORE);
}

// The value pasted from the desktop setup page (or `inbox-hub export`): base64 or raw JSON.
export function parseAccountsValue(value) {
  const text = String(value ?? '').trim();
  if (!text) throw new Error('Paste the value from the desktop setup page.');
  let parsed;
  try {
    parsed = JSON.parse(text.startsWith('{') ? text : dec.decode(fromB64u(text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''))));
  } catch {
    throw new Error('That value is not complete. Copy it again from the desktop setup page.');
  }
  if (!Array.isArray(parsed.accounts) || !parsed.accounts.length) throw new Error('That value has no inboxes in it.');
  return parsed;
}

export async function saveAccounts(env, config) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), enc.encode(JSON.stringify(config)));
  await env.INBOX_STORE.put('accounts', JSON.stringify({ v: 1, iv: b64u(iv), data: b64u(data) }));
}

// Returns the accounts as the INBOX_HUB_ACCOUNTS string the tools read.
export async function loadAccounts(env) {
  if (hasStore(env)) {
    const stored = await env.INBOX_STORE.get('accounts');
    if (stored) {
      const { iv, data } = JSON.parse(stored);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64u(iv) }, await aesKey(env), fromB64u(data));
      return dec.decode(plain);
    }
  }
  return env.INBOX_HUB_ACCOUNTS ?? '';
}

export async function savePassphrase(env, passphrase) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  await env.INBOX_STORE.put('passphrase', JSON.stringify({ salt: b64u(salt), hash: await hashPassphrase(passphrase, salt) }));
}

export async function passphraseIsSet(env) {
  if (hasStore(env) && await env.INBOX_STORE.get('passphrase')) return true;
  return String(env.OWNER_PASSPHRASE ?? '').length >= 16;
}

export async function checkPassphrase(env, input) {
  if (hasStore(env)) {
    const stored = await env.INBOX_STORE.get('passphrase');
    if (stored) {
      const { salt, hash } = JSON.parse(stored);
      return sameSecret(await hashPassphrase(String(input ?? ''), fromB64u(salt)), hash);
    }
  }
  if (String(env.OWNER_PASSPHRASE ?? '').length < 16) return false;
  return sameSecret(input, env.OWNER_PASSPHRASE);
}

// First upload needs the one-time SETUP_CODE from the host; later updates need the passphrase.
export async function setupAllowed(env, { setupCode, passphrase }) {
  if (!hasStore(env)) return { ok: false, reason: 'This server is set up with secrets, so there is nothing to upload here.' };
  const hasPassphrase = Boolean(await env.INBOX_STORE.get('passphrase'));
  if (hasPassphrase) {
    return await checkPassphrase(env, passphrase) ? { ok: true, update: true } : { ok: false, reason: 'Type your current passphrase to update your inboxes.' };
  }
  if (env.TENANT) {
    // Rora Cloud for many subscribers: the one-time link from the seller's welcome page.
    const sub = await env.TENANT.checkSetupCode(setupCode);
    return sub ? { ok: true, update: false, sub } : { ok: false, reason: 'That setup link is not right or has expired. Open it again from your Rora Cloud welcome page.' };
  }
  if (!env.SETUP_CODE || String(env.SETUP_CODE).length < 16) return { ok: false, reason: 'This server has no setup code yet. Ask whoever hosts it.' };
  return await sameSecret(setupCode, env.SETUP_CODE) ? { ok: true, update: false } : { ok: false, reason: 'That setup code is not right.' };
}
