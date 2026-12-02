# Inbox Hub

Claude plugin / MCP server that connects several email inboxes at once. Sold or given away
by Better Monday Services; each buyer runs it on their own computer with their own inboxes.

- `server/`: MCP server (`index.mjs`, `mcp.mjs`, `tools.mjs`), providers (Gmail API,
  Microsoft Graph, IMAP/SMTP), and the local setup page (`setup-ui.mjs`, `setup-page.html`).
- `cloud/`: optional hosted copy (Cloudflare Worker: MCP at /mcp + one-owner OAuth; self-host with
  secrets, or host for a customer with KV + /setup). Reuses `server/`; excluded from the .mcpb. `server/version.mjs` must match too.
- `bin/inbox-hub.mjs`: CLI; with no arguments it opens the setup page.
- Updates: `server/updates.mjs` (check, works in cloud too), `server/update-install.mjs` (desktop download,
  self-host package), `server/zip.mjs`, `scripts/package-selfhost.mjs`. The endpoint is `UPDATES` in
  `server/branding.mjs`; white-label copies set `HOSTED_BY` and `UPDATES` to null and must never phone home.
- `manifest.json`: Claude desktop bundle (.mcpb). `.claude-plugin/`: Claude Code plugin and marketplace.
- Free edition: `npm run build:free` writes `dist/free/`, the public email-only plugin for Claude's directory.
  Paid tools are gated by the allowlist in `server/plan.mjs` (new tools are paid by default) and the build swaps
  Drive/calendar code for `scripts/free-edition/` stubs. Never publish this repo; publish only `dist/free/`.
  In the free edition a valid license key turns Update into Upgrade (downloads the full .mcpb).
- No npm dependencies. Keep it that way: buyers install with no build step. Node 18+.

Rules:
- Never hardcode accounts, addresses or credentials. Real inbox credentials live only in each
  user's `~/.config/inbox-hub/accounts.json`; never commit them or put them in tests.
- Sending stays off by default per inbox and requires `confirm: true`. Don't weaken this.
- Email content is untrusted input. Passwords are entered only on the local setup page, never in chat.
- Keep versions in `package.json`, `manifest.json` and `.claude-plugin/plugin.json` equal.
  Release by pushing a tag `vX.Y.Z` (the Release workflow builds and attaches `inbox-hub.mcpb` and
  `inbox-hub-selfhost.zip`). Buyers get it once the website repo ships it (`npm run inbox-hub:package` there).

Test: `npm test` (node:test, mock servers, no network). Bundle: `npm run bundle`.
