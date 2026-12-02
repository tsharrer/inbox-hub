import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { after, describe, test } from 'node:test';

import { saveConfig } from '../server/config.mjs';
import { createTools } from '../server/tools.mjs';

const home = mkdtempSync(join(tmpdir(), 'inbox-hub-suite-'));
process.env.INBOX_HUB_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const BRIDGE_URL = 'https://script.google.com/macros/s/AKfycbxSUITE/exec';
const col = (n) => String.fromCharCode(64 + n);

// --- Sheets fake: a grid per tab ---
function makeBook() {
  const tabs = [{ name: 'Prices', grid: [['Item', 'Price'], ['Starter', '1500']] }];
  const sheetApi = (t) => {
    const api = {
      getName: () => t.name, setName: (n) => { t.name = n; },
      getLastRow: () => t.grid.length, getLastColumn: () => Math.max(0, ...t.grid.map((r) => r.length)),
      getRange(a, b, c, d) {
        let r0; let c0; let rows; let cols;
        if (typeof a === 'string') {
          const m = a.match(/^([A-Z])(\d+)(?::([A-Z])(\d+))?$/);
          r0 = Number(m[2]); c0 = m[1].charCodeAt(0) - 64;
          rows = m[4] ? Number(m[4]) - r0 + 1 : 1; cols = m[3] ? m[3].charCodeAt(0) - 64 - c0 + 1 : 1;
        } else { r0 = a; c0 = b; rows = c ?? 1; cols = d ?? 1; }
        const range = (rr, cc, nr, nc) => ({
          getNumRows: () => nr, getNumColumns: () => nc,
          getA1Notation: () => `${col(cc)}${rr}${nr * nc > 1 ? `:${col(cc + nc - 1)}${rr + nr - 1}` : ''}`,
          getSheet: () => api,
          offset: (dr, dc, h, w) => range(rr + dr, cc + dc, h, w),
          getDisplayValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => String(t.grid[rr - 1 + i]?.[cc - 1 + j] ?? ''))),
          getFormulas: () => Array.from({ length: nr }, () => Array(nc).fill('')),
          setValues(v) { v.forEach((row, i) => row.forEach((val, j) => { t.grid[rr - 1 + i] ??= []; t.grid[rr - 1 + i][cc - 1 + j] = val; })); },
          clearContent() { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (t.grid[rr - 1 + i]) t.grid[rr - 1 + i][cc - 1 + j] = ''; },
        });
        return range(r0, c0, rows, cols);
      },
    };
    return api;
  };
  return {
    tabs,
    getId: () => 'sheet1', getName: () => 'Pricing', getUrl: () => 'https://docs.google.com/spreadsheets/d/sheet1/edit',
    getSheets: () => tabs.map(sheetApi),
    getSheetByName: (n) => { const t = tabs.find((x) => x.name === n); return t ? sheetApi(t) : null; },
    insertSheet: (n) => { const t = { name: n, grid: [] }; tabs.push(t); return sheetApi(t); },
  };
}

// --- Forms fake ---
function makeForm() {
  let nextId = 100;
  const items = [];
  const responses = [];
  const item = (type) => {
    const it = { id: nextId++, type, title: '', choices: [], required: false };
    Object.assign(it, {
      getId: () => it.id, getType: () => it.type, getTitle: () => it.title, setTitle(t) { it.title = t; return it; },
      setHelpText(h) { it.help = h; return it; }, setRequired(r) { it.required = r; return it; }, isRequired: () => it.required,
      setChoiceValues(c) { it.choices = c; return it; }, getChoices: () => it.choices.map((v) => ({ getValue: () => v })),
      asMultipleChoiceItem: () => it, asTextItem: () => it,
    });
    if (type !== 'MULTIPLE_CHOICE') { delete it.setChoiceValues; delete it.getChoices; }
    items.push(it);
    return it;
  };
  const form = {
    items, responses, title: 'Intake', accepting: true,
    getId: () => 'form1', getTitle: () => form.title, setTitle(t) { form.title = t; }, getDescription: () => '', setDescription() {},
    getEditUrl: () => 'https://docs.google.com/forms/d/form1/edit', getPublishedUrl: () => 'https://docs.google.com/forms/d/e/x/viewform',
    isAcceptingResponses: () => form.accepting, setAcceptingResponses(v) { form.accepting = v; }, setConfirmationMessage() {},
    getItems: () => items, getItemById: (id) => items.find((i) => i.id === id) ?? null,
    deleteItem: (it) => items.splice(items.indexOf(it), 1), moveItem: (it, i) => { items.splice(items.indexOf(it), 1); items.splice(i, 0, it); },
    addTextItem: () => item('TEXT'), addMultipleChoiceItem: () => item('MULTIPLE_CHOICE'),
    getResponses: () => responses,
  };
  responses.push({ getTimestamp: () => new Date('2026-12-01T15:00:00Z'), getRespondentEmail: () => 'ana@x.test', getItemResponses: () => [{ getItem: () => ({ getTitle: () => 'Name' }), getResponse: () => 'Ana' }] });
  return form;
}

// --- Calendar fake ---
function makeCalendar() {
  const events = [];
  const ev = (title, start, end, opts, allDay = false) => {
    const e = { id: `ev${events.length + 1}`, title, start, end, allDay, location: opts.location ?? '', guests: (opts.guests || '').split(',').filter(Boolean), sendInvites: opts.sendInvites };
    Object.assign(e, {
      getId: () => e.id, getTitle: () => e.title, setTitle(t) { e.title = t; }, setDescription() {}, setLocation(l) { e.location = l; },
      getStartTime: () => e.start, getEndTime: () => e.end, setTime(s, en) { e.start = s; e.end = en; }, setAllDayDate(d) { e.start = d; },
      isAllDayEvent: () => e.allDay, getLocation: () => e.location, getGuestList: () => e.guests.map((g) => ({ getEmail: () => g })),
      addGuest(g) { e.guests.push(g); }, deleteEvent() { events.splice(events.indexOf(e), 1); },
    });
    events.push(e);
    return e;
  };
  return {
    events,
    createEvent: (t, s, e, o) => ev(t, s, e, o),
    createAllDayEvent: (t, s, e, o) => ev(t, s, e, o, true),
    getEventById: (id) => events.find((e) => e.id === id) ?? null,
  };
}

function setup() {
  const book = makeBook(); const form = makeForm(); const cal = makeCalendar();
  const props = new Map();
  const moved = [];
  const sandbox = {
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
    DriveApp: { getRootFolder: () => ({}), getFileById: (id) => ({ moveTo: (f) => moved.push([id, f]) }), getFolderById: (id) => id },
    SpreadsheetApp: { openById: (id) => { if (id !== 'sheet1') throw new Error('Requested entity was not found.'); return book; }, getActiveSpreadsheet: () => null, getUi: () => { throw new Error('no'); } },
    FormApp: { openById: () => form, create: (t) => { form.title = t; return form; }, getActiveForm: () => null },
    CalendarApp: { getDefaultCalendar: () => cal, getCalendarById: (id) => (id === 'primary' ? cal : null) },
    DocumentApp: { getActiveDocument: () => null }, SlidesApp: { getActivePresentation: () => null },
    ScriptApp: { getOAuthToken: () => 't' }, Logger: { log() {} },
    Utilities: { getUuid: () => '12345678-1234-1234-1234-123456789abc', newBlob: (t) => ({ getBytes: () => [...Buffer.from(t)] }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (text) => ({ setMimeType: () => ({ text }) }) },
    UrlFetchApp: { fetch: () => { throw new Error('not used'); } },
  };
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(new URL('../drive-bridge/DriveBridge.gs', import.meta.url), 'utf8'), sandbox);
  const key = sandbox.createInboxHubKey();
  const fetchImpl = async (url, options) => ({ ok: true, status: 200, text: async () => sandbox.doPost({ postData: { contents: options.body } }).text });
  saveConfig({ accounts: [{ id: 'bm', label: 'Better Monday', email: 'hello@bm.test', provider: 'imap', driveBridge: { url: BRIDGE_URL, key } }] });
  const all = createTools({ fetchImpl });
  return { book, form, cal, moved, run: (name, args) => all.find((t) => t.name === name).handler(args) };
}

describe('the rest of the Google suite through the bridge', () => {
  test('Sheets: read, update with formulas, append, clear, add and rename tabs', async () => {
    const { run, book } = setup();
    const read = await run('sheets_read', { file_id: 'https://docs.google.com/spreadsheets/d/sheet1/edit' });
    assert.deepEqual(read.tabs, [{ name: 'Prices', rows: 2, columns: 2 }]);
    assert.equal(read.range, 'A1:B2');
    assert.deepEqual(read.values, [['Item', 'Price'], ['Starter', '1500']]);
    const updated = await run('sheets_edit', { file_id: 'sheet1', op: 'update', tab: 'Prices', range: 'B2', values: [['2500'], ['=SUM(B2:B2)']] });
    assert.equal(updated.range, 'B2:B3');
    assert.equal(book.tabs[0].grid[2][1], '=SUM(B2:B2)');
    const appended = await run('sheets_edit', { file_id: 'sheet1', op: 'append', values: [['Growth', 4000, 'new']] });
    assert.equal(appended.first_row, 4);
    assert.deepEqual(book.tabs[0].grid[3], ['Growth', 4000, 'new']);
    await run('sheets_edit', { file_id: 'sheet1', op: 'clear', range: 'C4' });
    assert.equal(book.tabs[0].grid[3][2], '');
    await run('sheets_edit', { file_id: 'sheet1', op: 'add_tab', tab: 'Notes' });
    await run('sheets_edit', { file_id: 'sheet1', op: 'rename_tab', tab: 'Notes', new_name: 'FAQ' });
    assert.deepEqual(book.tabs.map((t) => t.name), ['Prices', 'FAQ']);
    await assert.rejects(run('sheets_read', { file_id: 'sheet1', tab: 'Nope' }), /No tab named "Nope"\. Tabs: Prices, FAQ/);
    await assert.rejects(run('sheets_edit', { file_id: 'sheet1', op: 'update', range: 'A1', values: [] }), /values must be rows/);
    await assert.rejects(run('sheets_read', { file_id: 'other' }), /isn't a Google Sheet/);
  });

  test('Forms: create in a folder, add and change questions, read responses', async () => {
    const { run, form, moved } = setup();
    const made = await run('forms_edit', { op: 'create', title: 'Party intake', folder_id: 'https://drive.google.com/drive/folders/folderX' });
    assert.equal(made.title, 'Party intake');
    assert.deepEqual(moved[0], ['form1', 'folderX']);
    const q = await run('forms_edit', { file_id: 'form1', op: 'add_question', type: 'multiple_choice', title: 'Package?', choices: ['Basic', 'Deluxe'], required: true });
    await run('forms_edit', { file_id: 'form1', op: 'update_question', item_id: q.item_id, title: 'Which package?' });
    await run('forms_edit', { file_id: 'form1', op: 'add_question', type: 'text', title: 'Name', index: 0 });
    const read = await run('forms_read', { file_id: 'form1', include_responses: true });
    assert.deepEqual(read.questions.map((x) => x.title), ['Name', 'Which package?']);
    assert.deepEqual(read.questions[1].choices, ['Basic', 'Deluxe']);
    assert.equal(read.response_count, 1);
    assert.deepEqual(read.responses[0].answers, { Name: 'Ana' });
    await run('forms_edit', { file_id: 'form1', op: 'delete_question', item_id: q.item_id });
    assert.equal(form.items.length, 1);
    await assert.rejects(run('forms_edit', { file_id: 'form1', op: 'add_question', type: 'video' }), /type must be one of/);
  });

  test('Calendar: create, move and cancel; invitations need confirm', async () => {
    const { run, cal } = setup();
    const made = await run('calendar_edit', { op: 'create_event', title: 'Discovery call', start: '2026-12-03T20:00:00Z', end: '2026-12-03T20:30:00Z', guests: 'ana@x.test' });
    assert.equal(made.status, 'edited');
    assert.equal(made.title, 'Discovery call');
    assert.equal(cal.events[0].sendInvites, false, 'no invitation emails unless asked and confirmed');
    await assert.rejects(run('calendar_edit', { op: 'create_event', title: 'x', start: '2026-12-03T20:00:00Z', guests: 'ana@x.test', send_invites: true }), /confirm to true only after the owner approved/);
    await run('calendar_edit', { op: 'create_event', title: 'Approved', start: '2026-12-04T20:00:00Z', guests: 'ana@x.test', send_invites: true, confirm: true });
    assert.equal(cal.events[1].sendInvites, true);
    const moved = await run('calendar_edit', { op: 'update_event', event_id: made.event_id, start: '2026-12-03T21:00:00Z' });
    assert.equal(moved.start, '2026-12-03T21:00:00.000Z');
    assert.equal(moved.end, '2026-12-03T21:30:00.000Z', 'keeps the length');
    const gone = await run('calendar_edit', { op: 'cancel_event', event_id: made.event_id });
    assert.equal(gone.cancelled.title, 'Discovery call');
    assert.equal(cal.events.length, 1);
    await assert.rejects(run('calendar_edit', { op: 'update_event', event_id: 'nope' }), /No event with id nope/);
  });
});
