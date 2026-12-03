# Rora Cloud (optional)

Rora runs on your computer by default. It's free and private, and your sign-ins never leave your machine. The catch is that it only works in the Claude desktop app, while that computer is on.

Rora Cloud is the same tool running on a small server, so Claude can use your inboxes **on the web, in the desktop app and on your phone** (ChatGPT and Perplexity can use it too), with your computer off. You add it to Claude once, as a custom connector, and sign in with a passphrase only you know.

There are two ways to run it:

| | Self-host | Hosted for you |
| --- | --- | --- |
| Who runs the server | You, on your own free Cloudflare account | Whoever sold or set up Rora for you, on their Cloudflare account |
| Where your sign-ins live | Encrypted Cloudflare secrets in **your** account | Encrypted in **their** account. They don't see them in normal use, but whoever runs a server can technically read what's on it. |
| Cost | Free (Cloudflare Workers free plan) | Whatever they charge |
| Effort | About 15 minutes with Claude Code in a terminal | Paste one value into a web page |

## Self-host on your own Cloudflare account

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up), Node 18+ from <https://nodejs.org>, and this folder: your copy of the Rora repo, or the downloaded source. Any computer works for this one-time setup: Mac (Terminal), Windows (PowerShell or Command Prompt) or Linux. The commands below are the same on all of them.

1. On the desktop setup page, under **Where Rora runs**, pick **Self-host** and click **Create and copy**. Keep it on your clipboard and paste it only in step 4.
2. In a terminal, from the repo folder: `npx wrangler login` (approve in the browser).
3. Deploy: `npx wrangler deploy --config cloud/wrangler.jsonc`. It prints your address, like `https://inbox-hub.<you>.workers.dev`.
4. Set three secrets. Each command asks you to paste a value:
   - `npx wrangler secret put INBOX_HUB_ACCOUNTS --config cloud/wrangler.jsonc`: paste the value from step 1.
   - `npx wrangler secret put OWNER_PASSPHRASE --config cloud/wrangler.jsonc`: a passphrase of 16+ characters. Save it in your password manager.
   - `npx wrangler secret put SIGNING_KEY --config cloud/wrangler.jsonc`: 48+ random characters, for example the output of `node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"` (works the same in Mac Terminal, Windows PowerShell or Command Prompt, and Linux).
5. In Claude, open [Settings → Connectors](https://claude.ai/settings/connectors), click **Add custom connector**, name it **Rora**, paste `https://inbox-hub.<you>.workers.dev/mcp`, click **Connect**, and type your passphrase. Do this once in a web browser (on a phone, open that link in Safari or Chrome). The connector then shows up in Claude on the web, the desktop app on Mac and Windows, and the Claude app on iPhone, iPad and Android: if it isn't on in a chat, turn it on from that chat's tools menu.

6. Optional: add the same address to ChatGPT or Perplexity. Steps are in [CHATGPT-AND-PERPLEXITY.md](../CHATGPT-AND-PERPLEXITY.md). Each app signs in with your passphrase once.

To update to a new version later, run `node bin/inbox-hub.mjs update --cloud` from this folder (with your license key saved: `node bin/inbox-hub.mjs license IHUB-...`). It downloads the new version into a new folder, keeps your `cloud/wrangler.jsonc`, and redeploys after you say yes. Your secrets stay in Cloudflare. To have Claude tell you about new versions, also set `npx wrangler secret put INBOX_HUB_LICENSE --config cloud/wrangler.jsonc` (or include the key in your desktop copy before **Create and copy**).

To change inboxes later, change them on the desktop setup page, copy again, and repeat the `INBOX_HUB_ACCOUNTS` command.

## Hosting for a customer (providers)

Run one Worker per customer so nobody shares a server. The customer uploads their own inboxes and picks their own passphrase on the server's `/setup` page, so you never handle those values.

1. Copy `cloud/wrangler.jsonc` and change `name` to something like `inbox-hub-<customer>`.
2. `npx wrangler kv namespace create INBOX_STORE`, then uncomment `kv_namespaces` and paste the id.
3. `npx wrangler deploy --config <that file>`
4. Secrets: `SIGNING_KEY` (48+ random characters) and `SETUP_CODE` (a long random code, e.g. `node -e "console.log(require('crypto').randomBytes(16).toString('hex'))"`). Don't set `INBOX_HUB_ACCOUNTS` or `OWNER_PASSPHRASE`.
5. Send the customer the address `https://<name>.<you>.workers.dev/setup` and the setup code, through different channels if you can. On that page they paste their inboxes, choose a passphrase, and get their connector address. The setup code stops working once they've finished. After that, only their passphrase can update their inboxes.

Inbox sign-ins are stored encrypted (AES-GCM, with a key derived from `SIGNING_KEY`). The passphrase is stored only as a salted PBKDF2 hash. Be honest with customers: the host holds both the encrypted data and the key.

## Hosting many subscribers on one Worker

This is how the seller hosts Rora Cloud as a paid plan. It is the same app with a multi-tenant switch, turned on when the Worker has both `RORA_CLOUD_SECRET` and the `INBOX_STORE` KV binding. Config: `cloud/wrangler.hosted.jsonc`.

- Each subscriber has a private address `https://<host>/t/<id>/mcp`. The seller's welcome page gives them that address and a one-time setup link (`/t/<id>/setup?code=...`), both signed with `RORA_CLOUD_SECRET`, which the website and this Worker share. On the setup page they paste their inboxes from the desktop app and choose their own passphrase; the link stops working after that.
- Isolation: KV keys are prefixed `t:<id>:`, and each subscriber gets a signing key derived from `SIGNING_KEY` and their id. It signs their sign-in tokens and encrypts their inboxes, so one subscriber's passphrase, tokens or data never open another's.
- Billing: setup saves the Stripe subscription id. At most twice a day the Worker asks the website (`RORA_CLOUD_STATUS_URL`) whether it's paid. After a lapse plus 7 days' grace the tools answer with a renewal message instead of results; saved inboxes are kept. If the website can't be reached, the last known answer stands.
- Honesty with buyers: the host holds the encrypted sign-ins and the key. App passwords (not Google sign-in) keep this out of Google's OAuth review.

One-time deploy (owner, from this repo): `npx wrangler kv namespace create RORA_CLOUD_STORE`, paste the id into `cloud/wrangler.hosted.jsonc`, `npx wrangler deploy --config cloud/wrangler.hosted.jsonc`, then set the two secrets. Put the Worker's address in the seller website's `RORA_CLOUD_URL` and the same `RORA_CLOUD_SECRET` there.

## How it works

- `/mcp`: the same Rora tools as the desktop, minus the setup page, over MCP Streamable HTTP.
- Sign-in: a small OAuth 2.1 server (`/register`, `/authorize`, `/token`) for the one owner. Only the callback addresses of Claude (claude.ai, claude.com), ChatGPT (chatgpt.com) and Perplexity (perplexity.ai) and local loopback addresses can register, PKCE is required, access tokens last 1 hour, and refresh tokens last 90 days. Changing `SIGNING_KEY` signs every device out.
- Sending follows the same per-inbox rules as the desktop: off unless allowed, `confirm: true`, and **Only send to**.
- Tested by `test/cloud.test.mjs`, with no network needed.
