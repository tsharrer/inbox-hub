import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { after, describe, test } from 'node:test';

import { saveConfig } from '../server/config.mjs';
import { createTools } from '../server/tools.mjs';

const home = mkdtempSync(join(tmpdir(), 'inbox-hub-edit-'));
process.env.INBOX_HUB_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const BRIDGE_URL = 'https://script.google.com/macros/s/AKfycbxEDIT/exec';

// --- tiny fakes of SlidesApp and DocumentApp, enough to check what the bridge does ---
function textRange(initial) {
  let value = initial;
  return { setText(t) { value = t; return this; }, asString: () => `${value}\n`, get: () => value };
}
function shape(id, text, placeholder) {
  const range = textRange(text);
  return {
    getObjectId: () => id, getPageElementType: () => 'SHAPE', getText: () => range,
    asShape() { return this; }, getPlaceholderType: () => { if (!placeholder) throw new Error('none'); return placeholder; },
  };
}
function makeDeck() {
  let n = 0;
  const slide = (id, elements) => {
    const notes = textRange('');
    const s = {
      id, elements,
      getObjectId: () => id, getPageElements: () => elements,
      getLayout: () => ({ getLayoutName: () => 'TITLE_AND_BODY' }),
      getNotesPage: () => ({ getSpeakerNotesShape: () => ({ getText: () => notes }) }),
      getPlaceholder: (type) => elements.find((e) => e.getPlaceholderType?.length !== undefined && (() => { try { return e.getPlaceholderType() === type; } catch { return false; } })()) ?? null,
      duplicate: () => { const copy = slide(`${id}_copy`, elements.map((e) => shape(`${e.getObjectId()}_c`, e.getText().get()))); deck.slides.splice(deck.slides.indexOf(s) + 1, 0, copy); return copy; },
      move: (i) => { deck.slides.splice(deck.slides.indexOf(s), 1); deck.slides.splice(i, 0, s); },
      remove: () => { deck.slides.splice(deck.slides.indexOf(s), 1); },
      insertImage: (url) => { const img = { url, getObjectId: () => 'img1', setLeft() { return this; }, setTop() { return this; }, setWidth() { return this; }, setHeight() { return this; } }; return img; },
    };
    return s;
  };
  const deck = {
    slides: [
      slide('s1', [shape('t1', 'Better Monday', 'TITLE'), shape('b1', 'We make work work better', 'BODY')]),
      slide('s2', [shape('t2', 'Pricing', 'TITLE'), shape('b2', 'Starter $1,500', 'BODY')]),
    ],
    getId: () => 'deck1', getName: () => 'Sales deck', getUrl: () => 'https://docs.google.com/presentation/d/deck1/edit',
    getSlides: () => deck.slides,
    getSlideById: (id) => deck.slides.find((s) => s.id === id) ?? null,
    replaceAllText(find, rep) {
      let count = 0;
      for (const s of deck.slides) for (const e of s.elements) { const t = e.getText().get(); if (t.includes(find)) { count += t.split(find).length - 1; e.getText().setText(t.split(find).join(rep)); } }
      return count;
    },
    insertSlide(index, layout) {
      n += 1;
      const s = slide(`new${n}`, [shape(`nt${n}`, '', 'TITLE'), shape(`nb${n}`, '', 'BODY')]);
      s.layout = layout;
      deck.slides.splice(index, 0, s);
      return s;
    },
  };
  return deck;
}

function makeDoc() {
  const paras = [];
  const para = (text, kind = 'p') => ({ text, kind, getType: () => 'PARAGRAPH', setHeading(h) { this.heading = h; return this; }, setGlyphType(g) { this.glyph = g; return this; }, asParagraph() { return this; }, getText() { return this.text; }, getParent: () => ({ getType: () => 'BODY_SECTION' }), removeFromParent() { paras.splice(paras.indexOf(this), 1); } });
  paras.push(para('Intro'), para('Pricing: $99'));
  const body = {
    getText: () => paras.map((p) => p.text).join('\n'),
    replaceText(pattern, rep) { const re = new RegExp(pattern, 'g'); for (const p of paras) p.text = p.text.replace(re, rep.replace(/\$\$/g, '$')); },
    appendParagraph: (t) => { const p = para(t); paras.push(p); return p; },
    insertParagraph: (i, t) => { const p = para(t); paras.splice(i, 0, p); return p; },
    appendListItem: (t) => { const p = para(t, 'li'); paras.push(p); return p; },
    insertListItem: (i, t) => { const p = para(t, 'li'); paras.splice(i, 0, p); return p; },
    findText: (pattern) => { const p = paras.find((x) => new RegExp(pattern).test(x.text)); return p ? { getElement: () => p } : null; },
    getChildIndex: (p) => paras.indexOf(p),
    clear() { paras.splice(0, paras.length, para('')); },
    getNumChildren: () => paras.length,
    getChild: (i) => paras[i],
  };
  return { paras, doc: { getBody: () => body, saveAndClose() {} } };
}

function bridgeWith({ deck, doc }) {
  const props = new Map();
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
    ScriptApp: { getOAuthToken: () => 't' },
    DriveApp: { getRootFolder: () => ({}) },
    DocumentApp: {
      openById: (id) => { if (id !== 'doc1') throw new Error('Document is missing (perhaps it was deleted, or you don\'t have read access?)'); return doc.doc; },
      getActiveDocument: () => null,
      ElementType: { BODY_SECTION: 'BODY_SECTION', PARAGRAPH: 'PARAGRAPH' },
      GlyphType: { BULLET: 'BULLET', NUMBER: 'NUMBER' },
      ParagraphHeading: { HEADING1: 'H1', HEADING2: 'H2', HEADING3: 'H3', HEADING4: 'H4', HEADING5: 'H5', HEADING6: 'H6' },
    },
    SlidesApp: {
      openById: (id) => { if (id !== 'deck1') throw new Error('Requested entity was not found.'); return deck; },
      getActivePresentation: () => null,
      PredefinedLayout: { TITLE_AND_BODY: 'TITLE_AND_BODY', TITLE: 'TITLE', BLANK: 'BLANK', SECTION_HEADER: 'SECTION_HEADER' },
      PlaceholderType: { TITLE: 'TITLE', CENTERED_TITLE: 'CENTERED_TITLE', BODY: 'BODY', SUBTITLE: 'SUBTITLE' },
      PageElementType: { SHAPE: 'SHAPE', TABLE: 'TABLE' },
    },
    SpreadsheetApp: { getUi: () => { throw new Error('no'); } },
    Logger: { log() {} },
    Utilities: { getUuid: () => '12345678-1234-1234-1234-123456789abc', newBlob: (t) => ({ getBytes: () => [...Buffer.from(t)] }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text) => ({ setMimeType: () => ({ text }) }) },
    UrlFetchApp: { fetch: () => { throw new Error('not used'); } },
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../drive-bridge/DriveBridge.gs', import.meta.url), 'utf8'), sandbox);
  const key = sandbox.createInboxHubKey();
  const fetchImpl = async (url, options) => {
    assert.equal(url, BRIDGE_URL);
    const text = sandbox.doPost({ postData: { contents: options.body } }).text;
    return { ok: true, status: 200, text: async () => text };
  };
  return { key, fetchImpl };
}

function tools({ deck = makeDeck(), doc = makeDoc() } = {}) {
  const { key, fetchImpl } = bridgeWith({ deck, doc });
  saveConfig({ accounts: [{ id: 'bm', label: 'Better Monday', email: 'hello@bm.test', provider: 'imap', password: 'x', imap: { host: 'imap.gmail.com' }, smtp: { host: 'smtp.gmail.com' }, driveBridge: { url: BRIDGE_URL, key } }] });
  const all = createTools({ fetchImpl });
  return { deck, doc, run: (name, args) => all.find((t) => t.name === name).handler(args) };
}

describe('slides and docs editing through the bridge', () => {
  test('reads a deck with slide ids, text boxes and notes', async () => {
    const { run } = tools();
    const deck = await run('slides_read', { file_id: 'https://docs.google.com/presentation/d/deck1/edit' });
    assert.equal(deck.account, 'Better Monday');
    assert.equal(deck.name, 'Sales deck');
    assert.deepEqual(deck.slides.map((s) => s.slide_id), ['s1', 's2']);
    assert.deepEqual(deck.slides[1].elements.map((e) => [e.object_id, e.placeholder, e.text]), [['t2', 'TITLE', 'Pricing'], ['b2', 'BODY', 'Starter $1,500']]);
  });

  test('replaces text, rewrites a box, adds, duplicates, moves and removes slides', async () => {
    const { run, deck } = tools();
    assert.equal((await run('slides_edit', { file_id: 'deck1', op: 'replace_all_text', find: '$1,500', replace: '$2,500' })).replaced, 1);
    await run('slides_edit', { file_id: 'deck1', op: 'set_text', object_id: 't1', text: 'Better Monday Services' });
    await run('slides_edit', { file_id: 'deck1', op: 'set_notes', slide_id: 's1', text: 'Open with the story' });
    const added = await run('slides_edit', { file_id: 'deck1', op: 'add_slide', title: 'How we work', body: 'Process first', index: 1 });
    assert.equal(added.status, 'edited');
    assert.equal(added.index, 1);
    await run('slides_edit', { file_id: 'deck1', op: 'duplicate_slide', slide_id: 's2' });
    await run('slides_edit', { file_id: 'deck1', op: 'move_slide', slide_id: 's2', index: 0 });
    await run('slides_edit', { file_id: 'deck1', op: 'delete_slide', slide_id: 's2_copy' });
    const after = await run('slides_read', { file_id: 'deck1' });
    assert.deepEqual(after.slides.map((s) => s.elements[0].text), ['Pricing', 'Better Monday Services', 'How we work']);
    assert.equal(after.slides[0].elements[1].text, 'Starter $2,500');
    assert.equal(after.slides[1].notes, 'Open with the story');
    assert.equal(deck.slides[2].elements[1].getText().get(), 'Process first');
    await assert.rejects(run('slides_edit', { file_id: 'deck1', op: 'set_text', object_id: 'nope', text: 'x' }), /No text box with id nope/);
    await assert.rejects(run('slides_read', { file_id: 'other' }), /isn't a Google Slides deck|convert/);
  });

  test('edits a Doc: replace, append Markdown, insert after, rewrite', async () => {
    const { run, doc } = tools();
    assert.equal((await run('docs_edit', { file_id: 'doc1', op: 'replace_text', find: '$99', replace: '$79' })).replaced, 1);
    assert.equal(doc.paras[1].text, 'Pricing: $79');
    await run('docs_edit', { file_id: 'doc1', op: 'append', text: '## Next steps\n- Book a call\n1. Sign' });
    assert.deepEqual(doc.paras.slice(2).map((p) => [p.text, p.heading ?? p.glyph ?? null]), [['Next steps', 'H2'], ['Book a call', 'BULLET'], ['Sign', 'NUMBER']]);
    await run('docs_edit', { file_id: 'doc1', op: 'insert_after', after: 'Intro', text: 'Hello there' });
    assert.equal(doc.paras[1].text, 'Hello there');
    const rewritten = await run('docs_edit', { file_id: 'doc1', op: 'replace_all', text: '# New\nBody' });
    assert.equal(rewritten.paragraphs_written, 2);
    assert.deepEqual(doc.paras.map((p) => p.text), ['New', 'Body']);
  });

  test('explains a missing bridge and an old bridge', async () => {
    saveConfig({ accounts: [{ id: 'bm', label: 'Better Monday', email: 'hello@bm.test', provider: 'gmail', refreshToken: 'rt' }], oauthClients: { google: { clientId: 'c' } } });
    await assert.rejects(createTools({}).find((t) => t.name === 'slides_read').handler({ file_id: 'deck1' }), /needs the Drive bridge on "Better Monday"/);
    saveConfig({ accounts: [{ id: 'bm', label: 'Better Monday', email: 'hello@bm.test', provider: 'imap', driveBridge: { url: BRIDGE_URL, key: 'k' } }] });
    const oldBridge = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: 'not_allowed', message: 'GET  is not allowed.' }) });
    await assert.rejects(createTools({ fetchImpl: oldBridge }).find((t) => t.name === 'docs_edit').handler({ file_id: 'doc1', op: 'append', text: 'x' }), /older version without Docs and Slides editing/);
  });
});
