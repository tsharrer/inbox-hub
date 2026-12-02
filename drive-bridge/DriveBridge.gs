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
 * Safety limits, whatever the caller asks: it can only reach the Google Drive API and edit
 * Google Docs and Slides, it never deletes or trashes files, and it never changes sharing or
 * permissions.
 *
 * Updating from an older copy: replace this file's contents (and appsscript.json), Save, run
 * createInboxHubKey once to allow the new Docs and Slides access, then Deploy > Manage
 * deployments > edit (pencil) > Version: New version > Deploy. The URL stays the same; paste
 * the new key into the setup page.
 */

var BRIDGE_VERSION = 2;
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
  // Ask Google for every permission now, not on the first request.
  DriveApp.getRootFolder();
  try { DocumentApp.getActiveDocument(); } catch (e) { /* only to request Docs access */ }
  try { SlidesApp.getActivePresentation(); } catch (e) { /* only to request Slides access */ }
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

  if (request.action === 'slides' || request.action === 'docs') {
    try {
      var result = request.action === 'slides' ? slidesOp(String(request.op || ''), request.args || {}) : docsOp(String(request.op || ''), request.args || {});
      return json({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
    } catch (err) {
      return json({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { message: String(err && err.message || err) } }) });
    }
  }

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

// ---------- Google Slides (SlidesApp, runs as you; no Google Cloud setup) ----------

function slidesOp(op, a) {
  var deck = SlidesApp.openById(String(a.file_id || ''));
  if (op === 'read') return readDeck(deck);
  if (op === 'replace_all_text') {
    if (!a.find) throw new Error('find is required.');
    return { replaced: deck.replaceAllText(String(a.find), String(a.replace == null ? '' : a.replace), Boolean(a.match_case)) };
  }
  if (op === 'set_text') {
    var shape = findShape(deck, String(a.object_id || ''));
    shape.getText().setText(String(a.text == null ? '' : a.text));
    return { object_id: shape.getObjectId(), text: shape.getText().asString() };
  }
  if (op === 'set_notes') {
    var notesSlide = findSlide(deck, a.slide_id);
    notesSlide.getNotesPage().getSpeakerNotesShape().getText().setText(String(a.text == null ? '' : a.text));
    return { slide_id: notesSlide.getObjectId() };
  }
  if (op === 'add_slide') {
    var layouts = { blank: 'BLANK', title: 'TITLE', title_and_body: 'TITLE_AND_BODY', title_only: 'TITLE_ONLY', section: 'SECTION_HEADER', big_number: 'BIG_NUMBER', main_point: 'MAIN_POINT', one_column: 'ONE_COLUMN_TEXT', two_columns: 'TITLE_AND_TWO_COLUMNS', caption: 'CAPTION_ONLY' };
    var layout = SlidesApp.PredefinedLayout[layouts[a.layout || 'title_and_body'] || 'TITLE_AND_BODY'];
    var count = deck.getSlides().length;
    var index = a.index == null ? count : Math.max(0, Math.min(Number(a.index), count));
    var slide = deck.insertSlide(index, layout);
    fillPlaceholder(slide, [SlidesApp.PlaceholderType.TITLE, SlidesApp.PlaceholderType.CENTERED_TITLE], a.title);
    fillPlaceholder(slide, [SlidesApp.PlaceholderType.BODY, SlidesApp.PlaceholderType.SUBTITLE], a.body);
    if (a.notes) slide.getNotesPage().getSpeakerNotesShape().getText().setText(String(a.notes));
    return describeSlide(slide, index);
  }
  if (op === 'duplicate_slide') {
    var copy = findSlide(deck, a.slide_id).duplicate();
    if (a.index != null) copy.move(Number(a.index));
    return { slide_id: copy.getObjectId() };
  }
  if (op === 'move_slide') {
    var moving = findSlide(deck, a.slide_id);
    moving.move(Number(a.index));
    return { slide_id: moving.getObjectId(), index: Number(a.index) };
  }
  if (op === 'delete_slide') {
    var gone = findSlide(deck, a.slide_id);
    var goneId = gone.getObjectId();
    gone.remove();
    return { deleted_slide_id: goneId, note: 'Restore it from File > Version history if needed.' };
  }
  if (op === 'insert_image') {
    var target = findSlide(deck, a.slide_id);
    var image = target.insertImage(String(a.image_url || ''));
    if (a.left != null || a.top != null) image.setLeft(Number(a.left || 0)).setTop(Number(a.top || 0));
    if (a.width) image.setWidth(Number(a.width));
    if (a.height) image.setHeight(Number(a.height));
    return { object_id: image.getObjectId() };
  }
  throw new Error('Unknown Slides edit: ' + op);
}

function readDeck(deck) {
  return {
    id: deck.getId(),
    name: deck.getName(),
    url: deck.getUrl(),
    slides: deck.getSlides().map(function (slide, i) { return describeSlide(slide, i); }),
  };
}

function describeSlide(slide, index) {
  var elements = slide.getPageElements().map(function (el) {
    var item = { object_id: el.getObjectId(), type: String(el.getPageElementType()) };
    if (el.getPageElementType() === SlidesApp.PageElementType.SHAPE) {
      var shape = el.asShape();
      try { item.placeholder = String(shape.getPlaceholderType()); } catch (e) { /* not a placeholder */ }
      item.text = shape.getText().asString().replace(/\n$/, '');
    }
    if (el.getPageElementType() === SlidesApp.PageElementType.TABLE) {
      var table = el.asTable();
      var rows = [];
      for (var r = 0; r < table.getNumRows(); r++) {
        var cells = [];
        for (var c = 0; c < table.getNumColumns(); c++) cells.push(table.getCell(r, c).getText().asString().replace(/\n$/, ''));
        rows.push(cells);
      }
      item.rows = rows;
    }
    return item;
  });
  var notes = '';
  try { notes = slide.getNotesPage().getSpeakerNotesShape().getText().asString().replace(/\n$/, ''); } catch (e) { /* no notes */ }
  return { index: index, slide_id: slide.getObjectId(), layout: String(slide.getLayout() ? slide.getLayout().getLayoutName() : ''), elements: elements, notes: notes };
}

function findSlide(deck, id) {
  var slide = deck.getSlideById(String(id || ''));
  if (!slide) throw new Error('No slide with id ' + id + '. Read the deck first to get slide ids.');
  return slide;
}

function findShape(deck, id) {
  var slides = deck.getSlides();
  for (var i = 0; i < slides.length; i++) {
    var els = slides[i].getPageElements();
    for (var j = 0; j < els.length; j++) {
      if (els[j].getObjectId() === id) {
        if (els[j].getPageElementType() !== SlidesApp.PageElementType.SHAPE) throw new Error(id + ' is not a text box or shape.');
        return els[j].asShape();
      }
    }
  }
  throw new Error('No text box with id ' + id + '. Read the deck first to get ids.');
}

function fillPlaceholder(slide, types, text) {
  if (text == null || text === '') return;
  for (var i = 0; i < types.length; i++) {
    var ph = slide.getPlaceholder(types[i]);
    if (ph) { ph.asShape().getText().setText(String(text)); return; }
  }
}

// ---------- Google Docs (DocumentApp, runs as you) ----------

function docsOp(op, a) {
  var doc = DocumentApp.openById(String(a.file_id || ''));
  var body = doc.getBody();
  if (op === 'replace_text') {
    if (!a.find) throw new Error('find is required.');
    var before = body.getText();
    var pattern = escapeRegex(String(a.find));
    body.replaceText(pattern, String(a.replace == null ? '' : a.replace).replace(/\$/g, '$$$$'));
    var count = before.split(String(a.find)).length - 1;
    doc.saveAndClose();
    return { replaced: count };
  }
  if (op === 'append') {
    var added = writeLines(body, String(a.text || ''), null);
    doc.saveAndClose();
    return { paragraphs_added: added };
  }
  if (op === 'insert_after') {
    var found = body.findText(escapeRegex(String(a.after || '')));
    if (!found) throw new Error('Could not find "' + a.after + '" in the document.');
    var el = found.getElement();
    while (el.getParent() && el.getParent().getType() !== DocumentApp.ElementType.BODY_SECTION) el = el.getParent();
    var inserted = writeLines(body, String(a.text || ''), body.getChildIndex(el) + 1);
    doc.saveAndClose();
    return { paragraphs_added: inserted };
  }
  if (op === 'replace_all') {
    body.clear();
    var written = writeLines(body, String(a.text || ''), null);
    if (body.getNumChildren() > 1 && body.getChild(0).getType() === DocumentApp.ElementType.PARAGRAPH && body.getChild(0).asParagraph().getText() === '') body.getChild(0).removeFromParent();
    doc.saveAndClose();
    return { paragraphs_written: written, note: 'Earlier text is in File > Version history.' };
  }
  throw new Error('Unknown Docs edit: ' + op);
}

// Simple Markdown: # headings, - or * bullets, 1. numbers, plain paragraphs.
function writeLines(body, text, index) {
  var lines = text.replace(/\r/g, '').split('\n');
  var n = 0;
  lines.forEach(function (line) {
    var heading = line.match(/^(#{1,6})\s+(.*)$/);
    var bullet = line.match(/^\s*[-*]\s+(.*)$/);
    var number = line.match(/^\s*\d+[.)]\s+(.*)$/);
    var item;
    if (bullet || number) {
      var words = (bullet || number)[1];
      item = index == null ? body.appendListItem(words) : body.insertListItem(index + n, words);
      item.setGlyphType(bullet ? DocumentApp.GlyphType.BULLET : DocumentApp.GlyphType.NUMBER);
    } else {
      item = index == null ? body.appendParagraph(heading ? heading[2] : line) : body.insertParagraph(index + n, heading ? heading[2] : line);
      if (heading) item.setHeading(DocumentApp.ParagraphHeading['HEADING' + heading[1].length]);
    }
    n += 1;
  });
  return n;
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
