/**
 * Inbox Hub Drive bridge.
 *
 * A tiny web app that runs in YOUR Google account and lets Inbox Hub use your Google Drive
 * (find, read, create, copy and move files, including shared drives), the way an app
 * password lets it use your email. Nothing goes through anyone else's server.
 *
 * One-time setup (about 3 minutes):
 *  1. Run "createInboxHubKey" once (the Run button above, or the Inbox Hub menu in the
 *     sheet). Allow access when Google asks. Copy the key it shows.
 *     Google may say "Google hasn't verified this app": it is your own copy, so click
 *     Advanced, then "Go to ... (unsafe)", then Allow.
 *  2. Deploy > New deployment > type Web app.
 *     Execute as: Me.   Who has access: Anyone.   Click Deploy and copy the Web app URL.
 *  3. In the Inbox Hub setup page, under the inbox, click "Add Google Drive" and paste the
 *     URL and the key.
 *
 * Only someone with BOTH the URL and the key can use it. To cut off access, run
 * createInboxHubKey again (the old key stops working) or delete the deployment.
 *
 * Safety limits, whatever the caller asks: it can only reach the Google Drive API, it never
 * deletes or trashes files, and it never changes sharing or permissions.
 */

var BRIDGE_VERSION = 1;
var KEY_PROPERTY = 'INBOX_HUB_KEY';

// Paths (after https://www.googleapis.com) and the methods allowed on each.
var ALLOWED = [
  { re: /^\/drive\/v3\/files$/, methods: ['GET', 'POST'] },
  { re: /^\/drive\/v3\/files\/[A-Za-z0-9_-]+$/, methods: ['GET', 'PATCH'] },
  { re: /^\/drive\/v3\/files\/[A-Za-z0-9_-]+\/copy$/, methods: ['POST'] },
  { re: /^\/drive\/v3\/files\/[A-Za-z0-9_-]+\/export$/, methods: ['GET'] },
  { re: /^\/drive\/v3\/drives$/, methods: ['GET'] },
  { re: /^\/drive\/v3\/about$/, methods: ['GET'] },
  { re: /^\/upload\/drive\/v3\/files$/, methods: ['POST'] },
];

function onOpen() {
  try {
    SpreadsheetApp.getUi().createMenu('Inbox Hub')
      .addItem('Create my key', 'createInboxHubKey')
      .addToUi();
  } catch (e) { /* not in a sheet */ }
}

// Makes a new secret key (replacing any old one) and shows it once.
function createInboxHubKey() {
  DriveApp.getRootFolder(); // asks Google for Drive access now, not on the first request
  var key = 'ihdb_' + Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  PropertiesService.getScriptProperties().setProperty(KEY_PROPERTY, key);
  var text = 'Your Inbox Hub Drive key (paste it into the Inbox Hub setup page; keep it private):\n\n' + key;
  try { SpreadsheetApp.getUi().alert(text); } catch (e) { Logger.log(text); }
  return key;
}

function doGet() {
  return json({ ok: true, app: 'inbox-hub-drive-bridge', version: BRIDGE_VERSION, message: 'Inbox Hub Drive bridge is running. Inbox Hub talks to it with your key.' });
}

function doPost(e) {
  var request;
  try { request = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { return json({ error: 'bad_request' }); }
  var expected = PropertiesService.getScriptProperties().getProperty(KEY_PROPERTY);
  if (!expected) return json({ error: 'no_key', message: 'Run createInboxHubKey in the Apps Script project first.' });
  if (!sameKey(String(request.key || ''), expected)) return json({ error: 'bad_key', message: 'That key is not this bridge\'s key.' });

  var method = String(request.method || 'GET').toUpperCase();
  var url = String(request.url || '');
  var match = url.match(/^https:\/\/www\.googleapis\.com(\/[^?#]*)(\?[^#]*)?$/);
  if (!match) return json({ error: 'not_allowed', message: 'Only the Google Drive API can be reached.' });
  var path = match[1];
  var query = match[2] || '';
  var rule = ALLOWED.filter(function (r) { return r.re.test(path); })[0];
  if (!rule || rule.methods.indexOf(method) === -1) return json({ error: 'not_allowed', message: method + ' ' + path + ' is not allowed.' });
  var body = request.body == null ? '' : String(request.body);
  if (/"trashed"\s*:\s*true/.test(body) || /[?&](addPermission|transferOwnership)/i.test(query)) {
    return json({ error: 'not_allowed', message: 'The bridge never trashes files or changes sharing.' });
  }

  var options = { method: method.toLowerCase(), muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } };
  if (body) {
    options.contentType = String(request.contentType || 'application/json');
    options.payload = Utilities.newBlob(body).getBytes(); // UTF-8
  }
  var response = UrlFetchApp.fetch(url, options);
  var headers = response.getHeaders();
  return json({
    status: response.getResponseCode(),
    contentType: headers['Content-Type'] || headers['content-type'] || '',
    body: response.getContentText(),
  });
}

function sameKey(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function json(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
