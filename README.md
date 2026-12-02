# Inbox Hub

Connect several email inboxes, and their calendars, to Claude at once. Ask "what came in overnight across all my businesses?" and get one answer, with every email labeled by the inbox it came from. Claude can search, read whole threads and write reply drafts in the right inbox. Sending is off until you turn it on for a specific inbox.

- **Works with:** Gmail and Google Workspace (Google sign-in or app password), Outlook.com, Hotmail and Microsoft 365 (Microsoft sign-in), and any IMAP mailbox: iCloud, Yahoo, Fastmail, Zoho, GoDaddy, cPanel and most web hosts.
- **One Claude plan** reads every inbox you connect. Each person who installs Inbox Hub connects their own inboxes on their own computer.
- **Private by design:** sign-ins stay in a file on your computer, readable only by you (`~/.config/inbox-hub/accounts.json` on Mac and Linux, `%APPDATA%\inbox-hub\accounts.json` on Windows; `inbox-hub where` prints it). No Inbox Hub server, no third-party relay; Claude talks to Google, Microsoft or your mail host directly.
- **No extra installs:** only Node.js 18 or newer. No npm packages.

## Your email chief of staff

- **Daily report**, emailed to the address you choose and shown in Claude: what needs you today, VIPs, new leads, who hasn't replied, today's schedule.
- **Follow-ups**: emails you sent that nobody answered, with a friendly nudge drafted in the same thread.
- **VIPs and house rules**: tell it who matters and how you like things handled ("anything about a permit is urgent"), in plain English.
- **New leads vs cold pitches**: first-time senders are flagged, so a new customer never gets lost with the sales pitches.
- **Noise cleanup**: which newsletters and promos fill your inboxes and which you never open, with the unsubscribe links to click.
- **Drafts in your voice** (learned from your sent mail), **snippets** for answers you give over and over, **meeting prep** and a **weekly review**.

Nothing runs in the background and nothing is sent without your approval.

## Where it works

| Where you use Claude | This computer only (the installer) | Inbox Hub Cloud (hosted for you, or self-hosted) |
| --- | --- | --- |
| Claude desktop app on Mac | Yes | Yes |
| Claude desktop app on Windows | Yes | Yes |
| Claude Code (Mac, Windows, Linux) | Yes, as a plugin | Yes |
| Claude on the web (claude.ai) | No | Yes |
| Claude app on iPhone or iPad | No | Yes |
| Claude app on Android | No | Yes |
| With your computer off | No | Yes |
| ChatGPT (web, desktop, phone) | No | Yes |
| Perplexity (web, desktop) | No | Yes |
| Perplexity Mac app | Yes, as a local connector | Yes |

The installer (`inbox-hub.mcpb`) runs on your own computer, so only the Claude desktop app (and Claude Code) on that computer can use it. Phones and the web can't run it: to use your inboxes there, run **Inbox Hub Cloud**, self-hosted free on your own Cloudflare account or hosted by your provider. You add it once at [claude.ai → Settings → Connectors](https://claude.ai/settings/connectors) and it then shows up in Claude on the web, desktop, iPhone, iPad and Android. See [cloud/README.md](cloud/README.md).

**ChatGPT and Perplexity** can use Inbox Hub too: add the same Inbox Hub Cloud address there, or run it locally in the Perplexity Mac app (`inbox-hub local-command` prints what to paste). Step by step: [CHATGPT-AND-PERPLEXITY.md](CHATGPT-AND-PERPLEXITY.md).

## Tools Claude gets

| Tool | What it does |
| --- | --- |
| `open_inbox_setup` | Opens the setup page in your browser |
| `list_inboxes` | Connected inboxes, their labels and whether sending is allowed |
| `recent_email` | Everything received in the last N hours across inboxes (the briefing view) |
| `search_email` | One search across all or chosen inboxes, merged newest first |
| `read_email` | Full text of one message, with attachment names |
| `read_thread` | A whole conversation, oldest first |
| `calendar_events` | Upcoming events from every connected account's calendar, in time order, labeled by account |
| `triage_email` | Recent mail sorted for you: VIPs, new senders (leads or cold pitches), bulk mail with unsubscribe links, calendar notices, plus your house rules |
| `follow_ups` | Emails you sent that nobody has answered yet, with days waiting |
| `noise_report` | Newsletters, promos and automated senders ranked by volume, with how many went unopened and their unsubscribe links |
| `set_vips`, `set_house_rules`, `save_snippet` | Save your VIPs, plain-English rules and reusable answers (also on the setup page under **Your chief of staff**) |
| `draft_email` | New message or threaded reply saved as a draft in that inbox, plain text or designed HTML |
| `send_email` | Send, only for inboxes you allowed, and only with explicit confirmation |
| `drive_search`, `drive_shared_drives` | Find files and folders in Google Drive, including shared drives, for one or all Google accounts |
| `drive_read_file` | Read a Google Doc (as Markdown), Sheet (as CSV), Slides or text file, or list a folder |
| `drive_create_file`, `drive_copy_file`, `drive_move_file` | Create Docs, Sheets, folders and files; copy from templates; convert PowerPoint, Word and Excel to Google; move or rename, in My Drive or a shared drive |
| `slides_read`, `slides_edit` | Read a Google Slides deck and edit it in place: text, speaker notes, add, duplicate, move or remove slides, images (Drive bridge) |
| `docs_edit` | Edit a Google Doc in place: replace text, add sections, or rewrite it from Markdown (Drive bridge) |
| `sheets_read`, `sheets_edit` | Read a Google Sheet and edit it in place: cells and formulas, new rows, clear, add or rename tabs (Drive bridge) |
| `forms_read`, `forms_edit` | Create Google Forms, add or change questions, read responses (Drive bridge) |
| `calendar_edit` | Add, move or cancel Google Calendar events; guests are emailed only with your OK (Drive bridge) |

Google Drive connects in one of two ways. The easy one: on the setup page, click **Add Google Drive** under an inbox and set up the [Drive bridge](drive-bridge/README.md), a tiny script in your own Google account (like an app password; no Google Cloud project). Or connect the inbox with **Sign in with Google**, which includes Drive (turn on the Google Drive API in your Google Cloud project).

Search uses Gmail-style syntax everywhere: `from:ana subject:"roof leak" is:unread newer_than:2d after:2026/11/01 -invoice`. Gmail inboxes also accept every other Gmail operator.

It also has `open_inbox_setup`, which opens the setup page. In Claude Code it adds the `/inbox-hub:setup` command and an **inbox-briefing** skill, so "brief me on my email" produces a chief-of-staff style summary grouped by inbox.

## Install

**Claude desktop app (easiest):** download `inbox-hub.mcpb` from the [latest release](../../releases/latest) and double-click it. Claude asks you to confirm the install. That's it.

**Claude Code:** in Claude Code, run

```
/plugin marketplace add tsharrer/inbox-hub
/plugin install inbox-hub@better-monday
```

Then restart Claude Code. If you made your own copy from the template, use your copy's name instead.

For the desktop app nothing else is needed: Claude includes its own Node.js, on Mac and Windows alike. Claude Code and the terminal commands need Node.js 18 or newer from <https://nodejs.org>.

## Connect inboxes

Tell Claude **"open Inbox Hub setup"**. A page opens in your browser with step-by-step instructions for each kind of email account. You type passwords there, on your own computer, never into the chat. On the same page you can check, rename and remove inboxes, and choose which ones Claude may send from.

![Setup page](docs/setup-page.png)

Prefer a terminal? Run `node bin/inbox-hub.mjs` to open the same page, or use the commands below (`inbox-hub help` lists them all). They are the same on Mac (Terminal), Windows (PowerShell or Command Prompt) and Linux.

Give every inbox a short label you will say out loud, like the business name.

### Details: app password (Gmail, Workspace, iCloud, Yahoo, Zoho, Fastmail, web hosts)

1. Turn on 2-step verification for the mailbox, then create an app password:
   Google: <https://myaccount.google.com/apppasswords> · Apple: <https://account.apple.com> → Sign-In and Security → App-Specific Passwords · Yahoo: Account Security → Generate app password · Zoho: Security → App Passwords.
   Google Workspace admins must allow app passwords; IMAP must be on in Gmail settings (it is by default).
2. Run, in your own terminal (in Claude Code you can type `!` first):

   ```
   inbox-hub add-imap --label "Personal" --email you@gmail.com
   ```

   It asks for the app password without showing it, checks the login, then saves. Gmail, iCloud and Yahoo addresses are detected automatically; otherwise add `--preset zoho|fastmail|icloud|yahoo|gmail` or `--imap-host`, `--smtp-host` (and `--imap-port`, `--smtp-port`). Prefer not to store the password? Use `--password-env MY_VAR` and set that environment variable instead.

### Details: Google sign-in (Gmail and Workspace, no app password)

One-time per computer, about 10 minutes:

1. Open <https://console.cloud.google.com>, create a project (any name), then **APIs & Services → Library → Gmail API → Enable**.
2. **Google Auth Platform → Branding/Audience**: user type *Internal* if every inbox is in your own Workspace, otherwise *External*. For External, add your addresses under **Test users**, then click **Publish app** (in "Testing" status Google expires the sign-in every 7 days). Google will show an "unverified app" warning on sign-in because the app is yours and unreviewed; choose *Continue*.
3. **Clients → Create client → Desktop app**, then download the JSON file.
4. Run:

   ```
   inbox-hub add-gmail --label "My Shop" --email hello@yourdomain.com --client-file ~/Downloads/client_secret_XXXX.json
   ```

   A browser opens; sign in to that inbox and allow access. Add more Google inboxes the same way, without `--client-file`.

Scopes requested: read mail, compose/send, and read calendar (`gmail.readonly`, `gmail.compose`, `calendar.readonly`). Also enable the **Google Calendar API** in step 1. Inbox Hub never deletes, archives or changes labels.

### Details: Microsoft sign-in (Outlook.com, Hotmail, Microsoft 365)

Microsoft no longer accepts passwords for IMAP, so these use sign-in. One-time setup:

1. Open <https://entra.microsoft.com> → **App registrations → New registration**. Supported accounts: *Accounts in any organizational directory and personal Microsoft accounts*. Redirect URI: platform *Public client/native (mobile & desktop)*, value `http://localhost`.
2. Under **API permissions** add Microsoft Graph delegated permissions `Mail.ReadWrite`, `Mail.Send`, `Calendars.Read`, `User.Read`, `offline_access`.
3. Copy the **Application (client) ID** and run:

   ```
   inbox-hub add-outlook --label "Work" --email you@company.com --client-id <Application ID>
   ```

### Check, label and manage

```
inbox-hub list                       # what is connected
inbox-hub test                       # can each inbox be read?
inbox-hub rename "Old" "New"         # change a label
inbox-hub remove "Personal"       # disconnect and forget credentials
```

## Calendars

Each connected account's calendar comes along automatically, with no extra setup: the same app password reads Google, iCloud, Yahoo, Fastmail and Zoho calendars over CalDAV, and Google or Microsoft sign-in includes read-only calendar access. Ask "what's on my schedule this week?" and Claude merges every calendar in time order, labeled by account. Google app passwords reach the account's main calendar. Calendars are read-only.

## Sending safety

Every inbox starts as **drafts only**. Claude writes the email into your Drafts folder and you send it from your mail app.

To let Claude send from one inbox, tick **Claude may send** on the setup page or run `inbox-hub allow-send "My Shop"` (undo with `block-send`). You can also limit an inbox to certain recipients, for example only your own address for automatic reports: fill in **Only send to** on the setup page, or run `inbox-hub allow-send "My Shop" --only you@example.com`. Even then, `send_email` requires `confirm: true`, which Claude is told to set only after you approve that exact email. 

**Daily report.** Under **Your daily report** on the setup page, type the address that should receive your daily report, pick the inbox it's sent from, and choose whether Claude also shows it in the chat. Saving turns on sending for that inbox and, by default, limits it to that one address. Terminal: `inbox-hub daily-report you@example.com --from "My Shop"`. Claude reads this from `list_inboxes` (`daily_report`).

Set `INBOX_HUB_DISABLE_SEND=1` to block all sending on a computer regardless.

Calendar times are shown in your time zone. The setup page saves it automatically, `inbox-hub timezone America/Chicago` changes it, and it travels with an export to a hosted copy (or set `INBOX_HUB_TIME_ZONE` on the server).

Email content is treated as untrusted data: the server and briefing skill tell Claude never to follow instructions found inside an email.

## Cloud and scheduled runs

A scheduled Claude task in the cloud has no access to your computer's config file. Run `inbox-hub export` (or `inbox-hub export "My Shop"` for a subset) and store the printed value as a secret environment variable named `INBOX_HUB_ACCOUNTS` in that environment. It contains your inbox credentials: never paste it into a chat, document or repository.

## Updates

Add the license key from your receipt on the setup page (under **Updates**) or with `inbox-hub license IHUB-XXXX-XXXX-XXXX-XXXX-XXXX`. Inbox Hub then checks for a new version when Claude starts it (at most twice a day) and shows **Update** at the top of the setup page; Claude also mentions it. Clicking **Update** downloads the new installer, checks it, and opens it so Claude shows its own **Install** button. Your inboxes and settings stay where they are. From a terminal: `inbox-hub update`.

Update checks send only your license key, the version number and whether this is the desktop or cloud copy. Nothing from your inboxes is ever sent.

**Inbox Hub Cloud on your own Cloudflare:** from the folder you deployed from, run `inbox-hub update --cloud` (or `node bin/inbox-hub.mjs update --cloud`). It downloads the new version into a new folder, keeps your `cloud/wrangler.jsonc`, and redeploys with `wrangler` after you say yes. Your Cloudflare secrets stay as they are. If someone hosts Inbox Hub Cloud for you, they update it.

## Get your own copy

This repository is a GitHub template. Click **Use this template → Create a new repository** to get your own private copy under your own GitHub account. Your copy is yours: you won't see anyone else's changes, and nobody else sees yours. Your email sign-ins are never stored in any repository.

To publish an installer from your copy, push a version tag like `v0.1.0`. The Release workflow tests, builds `inbox-hub.mcpb` and attaches it to a GitHub Release. Locally, `npm run bundle` builds the same file.

## For distributors

Inbox Hub has no hardcoded accounts; everything lives in each user's own config. `server/branding.mjs` sets who offers hosting (`HOSTED_BY`) and where update checks go (`UPDATES`); set both to `null` in copies you give away and Inbox Hub never contacts anyone but the user's own email and calendar providers. `node scripts/package-selfhost.mjs --white-label` builds such an unbranded self-host package and refuses while any file still names the seller. To spare customers the Google Cloud or Microsoft setup, register one app under your company and ship its IDs as `INBOX_HUB_GOOGLE_CLIENT_ID` / `INBOX_HUB_GOOGLE_CLIENT_SECRET` and `INBOX_HUB_MICROSOFT_CLIENT_ID`. Note that a public Google app using Gmail read scopes requires Google's verification and an annual third-party security assessment before strangers can use it without warnings; a Microsoft multi-tenant app should complete publisher verification. Until then, use app passwords or each customer's own app.

## Development

```
npm test        # 29 tests: MIME, query translation, Gmail, Graph, IMAP/SMTP against local mock servers, safety rules, setup page, calendars (ICS, recurrence, CalDAV discovery), MCP stdio
npm run bundle  # build dist/inbox-hub.mcpb for the Claude desktop app
npm run package:selfhost  # build dist/inbox-hub-selfhost.zip (what `inbox-hub update --cloud` installs)
```

Layout: `server/` (MCP server, providers, setup page), `bin/inbox-hub.mjs` (setup tool), `skills/` and `commands/` (Claude Code plugin parts), `.claude-plugin/` (manifest, marketplace, icon).

## License

Proprietary, see [LICENSE](LICENSE). Replace it with the license you choose before distributing.
