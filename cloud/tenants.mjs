// Rora Cloud hosted for many subscribers on one Worker (shared infrastructure).
// Switched on when both RORA_CLOUD_SECRET and the INBOX_STORE KV binding exist.
//
// Each buyer gets a private address https://<host>/t/<tenant id>/mcp. The tenant id and a
// one-time setup link come from the seller's website after a Rora Cloud subscription is
// paid; both are HMAC-signed with RORA_CLOUD_SECRET, which the website and this Worker share.
// Nothing is created ahead of time: a tenant exists once its buyer finishes /setup.
//
// Isolation: every tenant's KV keys are prefixed "t:<id>:", and its SIGNING_KEY is derived
// from the Worker's SIGNING_KEY and the tenant id. That key signs the tenant's OAuth tokens
// and encrypts its stored inboxes, so one tenant's tokens or data never open another's.
//
// Billing: the buyer's Stripe subscription id is saved at setup. Twice a day at most, the
// Worker asks the website (RORA_CLOUD_STATUS_URL) whether it is still paid. A lapsed plan
// pauses the tools (a clear message instead of results) after a 7-day grace period. If the
// website can't be reached, the last known answer stands, so an outage never locks buyers out.

import { b64u, sign, verify, webcrypto as crypto } from './oauth.mjs';

const enc = new TextEncoder();
const TENANT_ID = '[A-Za-z0-9_-]{16,64}';
const STATUS_TTL_MS = 12 * 60 * 60 * 1000;
const GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const SETUP_TYPE = 'rora-cloud-setup';
export const STATUS_TYPE = 'rora-cloud-status';

export function isMultiTenant(env) {
  return Boolean(env.RORA_CLOUD_SECRET && env.INBOX_STORE);
}

// Maps a request path to { tid, path } inside that tenant, or null.
// Handles /t/<id>/... and the RFC 8414 / RFC 9728 forms that put the path after .well-known.
export function tenantRoute(pathname) {
  let m = pathname.match(new RegExp(`^/\\.well-known/(oauth-protected-resource|oauth-authorization-server)/t/(${TENANT_ID})(/mcp)?/?$`));
  if (m) return { tid: m[2], path: `/.well-known/${m[1]}` };
  m = pathname.match(new RegExp(`^/t/(${TENANT_ID})(/.*)?$`));
  if (m) return { tid: m[1], path: m[2] || '/' };
  return null;
}

async function tenantKey(secret, tid) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(`rora-cloud-tenant:${tid}`)));
}

function prefixed(store, tid) {
  return {
    get: (k) => store.get(`t:${tid}:${k}`),
    put: (k, v) => store.put(`t:${tid}:${k}`, v),
  };
}

function judge(record, nowMs, renew) {
  if (!record) return { active: true };
  if (record.active) return { active: true };
  const paidUntil = Number(record.paid_until) * 1000;
  if (Number.isFinite(paidUntil) && paidUntil + GRACE_MS > nowMs) return { active: true };
  return { active: false, message: `Your Rora Cloud plan isn't active, so Rora is paused. ${renew} Your inboxes are still saved.` };
}

// The env the single-owner app sees for one tenant.
export async function tenantEnv(env, tid, { fetchImpl = globalThis.fetch, now = () => new Date() } = {}) {
  const store = prefixed(env.INBOX_STORE, tid);
  const renew = env.RORA_CLOUD_RENEW_TEXT || 'Renew your plan with whoever hosts it.';
  return {
    ...env,
    INBOX_HUB_ACCOUNTS: undefined,
    OWNER_PASSPHRASE: undefined,
    SETUP_CODE: undefined,
    INBOX_HUB_LICENSE: undefined,
    SIGNING_KEY: await tenantKey(env.SIGNING_KEY, tid),
    INBOX_STORE: store,
    TENANT: {
      tid,
      // The one-time link from the website's welcome page. Returns the subscription id, or null.
      async checkSetupCode(code) {
        const payload = await verify(env.RORA_CLOUD_SECRET, code, SETUP_TYPE, Math.floor(now().getTime() / 1000));
        return payload && payload.tid === tid && typeof payload.sub === 'string' ? payload.sub : null;
      },
      async status() {
        const sub = await store.get('sub');
        if (!sub || !env.RORA_CLOUD_STATUS_URL) return { active: true };
        const nowMs = now().getTime();
        const cached = JSON.parse((await store.get('status')) || 'null');
        if (cached && nowMs - cached.checked < STATUS_TTL_MS) return judge(cached, nowMs, renew);
        try {
          const token = await sign(env.RORA_CLOUD_SECRET, { typ: STATUS_TYPE, sub, exp: Math.floor(nowMs / 1000) + 300 });
          const res = await fetchImpl(env.RORA_CLOUD_STATUS_URL, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }),
          });
          if (res.ok) {
            const body = await res.json();
            const fresh = { checked: nowMs, active: body.active === true, paid_until: Number(body.paid_until) || 0 };
            await store.put('status', JSON.stringify(fresh));
            return judge(fresh, nowMs, renew);
          }
        } catch {
          // Website unreachable: fall through to the last known answer.
        }
        return judge(cached, nowMs, renew);
      },
    },
  };
}
