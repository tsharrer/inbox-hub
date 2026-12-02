# Inbox Hub Drive bridge

Gives Inbox Hub your Google Drive (and shared drives) without "Sign in with Google": no Google
Cloud project, no Google review. It works like an app password: a tiny script runs in your own
Google account and Inbox Hub talks to it with a private URL and key. It works whether the inbox
itself is connected with an app password or with Google sign-in, on your computer, on your own
Cloudflare, or hosted.

The easiest way is the setup page: under an inbox, click **Add Google Drive** and follow the steps
there (it has copy buttons for the script and manifest). By hand:

1. Signed in to Google as the account whose Drive you want, open <https://script.google.com/create>.
   Name the project **Inbox Hub Drive**.
2. Replace the editor's contents with [DriveBridge.gs](DriveBridge.gs) and click Save.
3. Project Settings (gear) → tick **Show "appsscript.json" manifest file** → open `appsscript.json`
   and replace it with [appsscript.json](appsscript.json). Save.
4. Choose `createInboxHubKey` next to **Run** and click Run. Allow access. If Google says the app
   isn't verified, it is your own copy: **Advanced → Go to Inbox Hub Drive (unsafe) → Allow**.
   Copy the key (`ihdb_…`) from the execution log.
5. **Deploy → New deployment → Web app**. Execute as **Me**, Who has access **Anyone**. Deploy and
   copy the **Web app URL** (ends in `/exec`).
6. On the Inbox Hub setup page, paste the URL and key under the inbox and click **Connect Drive**.
   For a cloud copy, export your inboxes again afterwards (the bridge travels with them).

What it can do: find, read, create, copy and move files and folders through the Google Drive API, and edit Google Docs, Sheets, Slides and Forms and your Google Calendar events (Apps Script's own services, running as you). Calendar invitations are only emailed to guests when you approve them.
What it refuses, whatever it's asked: anything outside the Drive API, deleting or trashing files,
and changing sharing or permissions.

To cut off access: run `createInboxHubKey` again (the old key stops working) or archive the
deployment under **Deploy → Manage deployments**.

Google Workspace: if **Anyone** isn't offered under "Who has access", your admin blocks public web
apps. Ask them to allow it, or use "Sign in with Google" instead.

## Updating an older bridge

Bridges from an older Inbox Hub can't do everything above (0.11 added Docs and Slides; 0.13 added Sheets, Forms and Calendar). Claude tells you when yours needs updating. Replace both files with the new ones (setup page copy buttons), Save, run `createInboxHubKey` and allow the new access, then **Deploy → Manage deployments → edit (pencil) → Version: New version → Deploy**. The URL stays the same; paste the new key on the setup page.

## One-click template (for sellers)

Put the script in a Google Sheet (**Extensions → Apps Script**, paste both files), share the sheet as
**Anyone with the link: Viewer**, and set `DRIVE_BRIDGE_TEMPLATE` in `server/branding.mjs` to the
sheet link with `/edit…` replaced by `/copy`. Buyers then get a **Make a copy** link and an
**Inbox Hub → Create my key** menu in their copy.
