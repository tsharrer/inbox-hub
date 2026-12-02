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
 * Google Docs, Sheets, Slides, Forms and Calendar events, it never deletes or trashes files, and it never changes sharing or
 * permissions.
 *
 * Updating from an older copy: replace this file's contents (and appsscript.json), Save, run
 * createInboxHubKey once to allow the new access, then Deploy > Manage
 * deployments > edit (pencil) > Version: New version > Deploy. The URL stays the same; paste
 * the new key into the setup page.
 */

var BRIDGE_VERSION = 3;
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
  try { SpreadsheetApp.getActiveSpreadsheet(); } catch (e) { /* only to request Sheets access */ }
  try { FormApp.getActiveForm(); } catch (e) { /* only to request Forms access */ }
  try { CalendarApp.getDefaultCalendar(); } catch (e) { /* only to request Calendar access */ }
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

  var editors = { slides: slidesOp, docs: docsOp, sheets: sheetsOp, forms: formsOp, calendar: calendarOp };
  if (editors[request.action]) {
    try {
      var result = editors[request.action](String(request.op || ''), request.args || {});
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

// ---------- Google Sheets (SpreadsheetApp, runs as you) ----------

var MAX_READ_CELLS = 20000;

function sheetsOp(op, a) {
  var book = SpreadsheetApp.openById(String(a.file_id || ''));
  if (op === 'read') {
    var tabs = book.getSheets().map(function (s) { return { name: s.getName(), rows: s.getLastRow(), columns: s.getLastColumn() }; });
    var sheet = tabFor(book, a.tab);
    var range = a.range ? sheet.getRange(String(a.range)) : usedRange(sheet);
    var out = { id: book.getId(), name: book.getName(), url: book.getUrl(), tabs: tabs, tab: sheet.getName() };
    if (!range) return Object.assign(out, { range: '', values: [] });
    if (range.getNumRows() * range.getNumColumns() > MAX_READ_CELLS) throw new Error('That range is too big to read at once (over ' + MAX_READ_CELLS + ' cells). Ask for a smaller range, like A1:Z500.');
    out.range = range.getA1Notation();
    out.values = range.getDisplayValues();
    if (a.formulas) out.formulas = range.getFormulas();
    return out;
  }
  if (op === 'update') {
    var values = matrix(a.values);
    var target = tabFor(book, a.tab).getRange(String(a.range || 'A1'));
    target = target.offset(0, 0, values.length, values[0].length);
    target.setValues(values);
    return { tab: target.getSheet().getName(), range: target.getA1Notation(), cells: values.length * values[0].length };
  }
  if (op === 'append') {
    var rows = matrix(a.values);
    var tab = tabFor(book, a.tab);
    var start = tab.getLastRow() + 1;
    tab.getRange(start, 1, rows.length, rows[0].length).setValues(rows);
    return { tab: tab.getName(), rows_added: rows.length, first_row: start };
  }
  if (op === 'clear') {
    var area = tabFor(book, a.tab).getRange(String(a.range || ''));
    area.clearContent();
    return { tab: area.getSheet().getName(), cleared: area.getA1Notation() };
  }
  if (op === 'add_tab') {
    if (!a.tab) throw new Error('tab (the new tab name) is required.');
    var made = book.insertSheet(String(a.tab));
    return { tab: made.getName() };
  }
  if (op === 'rename_tab') {
    var renamed = tabFor(book, a.tab);
    renamed.setName(String(a.new_name || ''));
    return { tab: renamed.getName() };
  }
  throw new Error('Unknown Sheets edit: ' + op);
}

function tabFor(book, name) {
  if (!name) return book.getSheets()[0];
  var sheet = book.getSheetByName(String(name));
  if (!sheet) throw new Error('No tab named "' + name + '". Tabs: ' + book.getSheets().map(function (s) { return s.getName(); }).join(', '));
  return sheet;
}

function usedRange(sheet) {
  var rows = sheet.getLastRow();
  var cols = sheet.getLastColumn();
  return rows && cols ? sheet.getRange(1, 1, rows, cols) : null;
}

function matrix(values) {
  if (!Array.isArray(values) || !values.length) throw new Error('values must be rows, like [["Name", "Price"], ["Starter", 1500]].');
  var rows = values.map(function (r) { return Array.isArray(r) ? r : [r]; });
  var width = Math.max.apply(null, rows.map(function (r) { return r.length; }));
  return rows.map(function (r) { var copy = r.slice(); while (copy.length < width) copy.push(''); return copy; });
}

// ---------- Google Forms (FormApp, runs as you) ----------

function formsOp(op, a) {
  if (op === 'create') {
    if (!a.title) throw new Error('title is required.');
    var created = FormApp.create(String(a.title));
    if (a.description) created.setDescription(String(a.description));
    if (a.folder_id) DriveApp.getFileById(created.getId()).moveTo(DriveApp.getFolderById(String(a.folder_id)));
    return describeForm(created, false, 0);
  }
  var form = FormApp.openById(String(a.file_id || ''));
  if (op === 'read') return describeForm(form, Boolean(a.include_responses), Number(a.max_responses || 50));
  if (op === 'add_question') {
    var item = addItem(form, String(a.type || 'text'));
    applyItem(item, a);
    if (a.index != null) form.moveItem(item, Number(a.index));
    return { item_id: String(item.getId()), title: item.getTitle() };
  }
  if (op === 'update_question') {
    var existing = form.getItemById(Number(a.item_id));
    if (!existing) throw new Error('No question with id ' + a.item_id + '. Read the form first.');
    applyItem(typedItem(existing), a);
    if (a.index != null) form.moveItem(existing, Number(a.index));
    return { item_id: String(existing.getId()), title: existing.getTitle() };
  }
  if (op === 'delete_question') {
    var doomed = form.getItemById(Number(a.item_id));
    if (!doomed) throw new Error('No question with id ' + a.item_id + '.');
    form.deleteItem(doomed);
    return { deleted_item_id: String(a.item_id) };
  }
  if (op === 'settings') {
    if (a.title != null) form.setTitle(String(a.title));
    if (a.description != null) form.setDescription(String(a.description));
    if (a.accepting_responses != null) form.setAcceptingResponses(Boolean(a.accepting_responses));
    if (a.confirmation_message != null) form.setConfirmationMessage(String(a.confirmation_message));
    return describeForm(form, false, 0);
  }
  throw new Error('Unknown Forms edit: ' + op);
}

function addItem(form, type) {
  var makers = {
    text: 'addTextItem', paragraph: 'addParagraphTextItem', multiple_choice: 'addMultipleChoiceItem',
    checkbox: 'addCheckboxItem', dropdown: 'addListItem', scale: 'addScaleItem', date: 'addDateItem',
    time: 'addTimeItem', section: 'addSectionHeaderItem',
  };
  if (!makers[type]) throw new Error('type must be one of: ' + Object.keys(makers).join(', '));
  return form[makers[type]]();
}

function typedItem(item) {
  var casts = {
    TEXT: 'asTextItem', PARAGRAPH_TEXT: 'asParagraphTextItem', MULTIPLE_CHOICE: 'asMultipleChoiceItem',
    CHECKBOX: 'asCheckboxItem', LIST: 'asListItem', SCALE: 'asScaleItem', DATE: 'asDateItem',
    TIME: 'asTimeItem', SECTION_HEADER: 'asSectionHeaderItem',
  };
  var cast = casts[String(item.getType())];
  return cast ? item[cast]() : item;
}

function applyItem(item, a) {
  if (a.title != null) item.setTitle(String(a.title));
  if (a.help != null && item.setHelpText) item.setHelpText(String(a.help));
  if (a.required != null && item.setRequired) item.setRequired(Boolean(a.required));
  if (a.choices && item.setChoiceValues) item.setChoiceValues(a.choices.map(String));
  if (item.setBounds && (a.low != null || a.high != null)) item.setBounds(Number(a.low == null ? 1 : a.low), Number(a.high == null ? 5 : a.high));
}

function describeForm(form, withResponses, max) {
  var out = {
    id: form.getId(), title: form.getTitle(), description: form.getDescription(),
    edit_url: form.getEditUrl(), share_url: form.getPublishedUrl(),
    accepting_responses: form.isAcceptingResponses(),
    questions: form.getItems().map(function (item, i) {
      var typed = typedItem(item);
      var q = { index: i, item_id: String(item.getId()), type: String(item.getType()), title: item.getTitle() };
      if (typed.getChoices) q.choices = typed.getChoices().map(function (c) { return c.getValue(); });
      if (typed.isRequired) q.required = typed.isRequired();
      return q;
    }),
  };
  var responses = form.getResponses();
  out.response_count = responses.length;
  if (withResponses) {
    out.responses = responses.slice(-Math.max(1, Math.min(max || 50, 500))).map(function (r) {
      var answers = {};
      r.getItemResponses().forEach(function (ir) { answers[ir.getItem().getTitle()] = ir.getResponse(); });
      return { submitted: r.getTimestamp().toISOString(), email: r.getRespondentEmail() || '', answers: answers };
    });
  }
  return out;
}

// ---------- Google Calendar (CalendarApp, runs as you) ----------

function calendarOp(op, a) {
  var cal = a.calendar_id ? CalendarApp.getCalendarById(String(a.calendar_id)) : CalendarApp.getDefaultCalendar();
  if (!cal) throw new Error('No calendar with id ' + a.calendar_id + '.');
  var guests = String(a.guests || '').split(/[,;\s]+/).filter(Boolean);
  if (guests.length && a.send_invites && a.confirm !== true) throw new Error('Sending invitations emails the guests: set confirm to true only after the owner approved this exact invitation.');
  if (op === 'create_event') {
    if (!a.title || !a.start) throw new Error('title and start are required.');
    var options = { description: String(a.description || ''), location: String(a.location || ''), guests: guests.join(','), sendInvites: Boolean(a.send_invites && a.confirm === true) };
    var event = a.all_day
      ? cal.createAllDayEvent(String(a.title), new Date(a.start), a.end ? new Date(a.end) : new Date(new Date(a.start).getTime() + 86400000), options)
      : cal.createEvent(String(a.title), new Date(a.start), new Date(a.end || new Date(new Date(a.start).getTime() + 3600000)), options);
    return describeEvent(event);
  }
  var found = cal.getEventById(String(a.event_id || ''));
  if (!found) throw new Error('No event with id ' + a.event_id + ' in that calendar.');
  if (op === 'update_event') {
    if (a.title != null) found.setTitle(String(a.title));
    if (a.description != null) found.setDescription(String(a.description));
    if (a.location != null) found.setLocation(String(a.location));
    if (a.start) {
      if (a.all_day) found.setAllDayDate(new Date(a.start));
      else found.setTime(new Date(a.start), new Date(a.end || new Date(new Date(a.start).getTime() + (found.getEndTime() - found.getStartTime()))));
    }
    guests.forEach(function (g) { found.addGuest(g); });
    return describeEvent(found);
  }
  if (op === 'cancel_event') {
    var gone = describeEvent(found);
    found.deleteEvent();
    return { cancelled: gone };
  }
  throw new Error('Unknown Calendar edit: ' + op);
}

function describeEvent(e) {
  return {
    event_id: e.getId(), title: e.getTitle(), start: e.getStartTime().toISOString(), end: e.getEndTime().toISOString(),
    all_day: e.isAllDayEvent(), location: e.getLocation(), guests: e.getGuestList().map(function (g) { return g.getEmail(); }),
  };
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
