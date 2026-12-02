// Google Drive for accounts connected with "Sign in with Google". Uses the same OAuth
// refresh token as Gmail (the drive scope is requested at sign-in). No dependencies, and
// no Node-only APIs, so the hosted copy on Cloudflare Workers can use it too.
//
// Shared drives are always included (supportsAllDrives / includeItemsFromAllDrives).

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FILE_FIELDS = 'id,name,mimeType,modifiedTime,size,webViewLink,parents,driveId,trashed,owners(emailAddress),lastModifyingUser(emailAddress)';

// Sign in with Google asks for this so Claude can find, read, create, copy and move files, including shared drives.
export const GOOGLE_DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'];

export const FOLDER = 'application/vnd.google-apps.folder';
export const GOOGLE_TYPES = {
  document: 'application/vnd.google-apps.document',
  spreadsheet: 'application/vnd.google-apps.spreadsheet',
  presentation: 'application/vnd.google-apps.presentation',
  folder: FOLDER,
  form: 'application/vnd.google-apps.form',
  pdf: 'application/pdf',
};

// What a Google file is exported as when Claude reads it.
const EXPORTS = {
  'application/vnd.google-apps.document': ['text/markdown', 'text/plain'],
  'application/vnd.google-apps.spreadsheet': ['text/csv'],
  'application/vnd.google-apps.presentation': ['text/plain'],
  'application/vnd.google-apps.script': ['application/vnd.google-apps.script+json'],
};

// Office and text files Drive can turn into Google Docs, Sheets and Slides.
const CONVERT = {
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'application/vnd.google-apps.presentation',
  'application/vnd.ms-powerpoint': 'application/vnd.google-apps.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'application/vnd.google-apps.document',
  'application/msword': 'application/vnd.google-apps.document',
  'application/rtf': 'application/vnd.google-apps.document',
  'text/plain': 'application/vnd.google-apps.document',
  'text/markdown': 'application/vnd.google-apps.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'application/vnd.google-apps.spreadsheet',
  'application/vnd.ms-excel': 'application/vnd.google-apps.spreadsheet',
  'text/csv': 'application/vnd.google-apps.spreadsheet',
};

const READABLE = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml|csv|sql|x-sh)\b)|\+xml$|\+json$/;
export const MAX_CREATE_CHARS = 5_000_000;

export class DriveClient {
  constructor({ token, fetch, label }) {
    this.token = token;
    this.fetch = fetch;
    this.label = label;
  }

  async request(url, { method = 'GET', body, headers = {}, raw = false } = {}) {
    const response = await this.fetch(url, {
      method,
      headers: { ...(this.token ? { authorization: `Bearer ${await this.token()}` } : {}), ...headers },
      body,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw driveError(response.status, data, this.label);
    }
    if (raw) return response;
    if (response.status === 204) return {};
    return response.json().catch(() => ({}));
  }

  json(path, { method = 'GET', params = {}, body } = {}) {
    const query = new URLSearchParams({ supportsAllDrives: 'true', ...params });
    return this.request(`${API}${path}?${query}`, {
      method,
      ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
    });
  }

  async search({ text, name, folderId, driveId, type, query, maxResults = 20, includeTrashed = false }) {
    const q = [];
    if (query) q.push(`(${query})`);
    if (name) q.push(`name contains ${quote(name)}`);
    if (text) q.push(`fullText contains ${quote(text)}`);
    if (folderId) q.push(`${quote(folderId)} in parents`);
    if (type) q.push(`mimeType = ${quote(GOOGLE_TYPES[type] ?? type)}`);
    if (!includeTrashed) q.push('trashed = false');
    const params = {
      q: q.join(' and '),
      pageSize: String(Math.min(Math.max(Number(maxResults) || 20, 1), 100)),
      fields: `files(${FILE_FIELDS})`,
      includeItemsFromAllDrives: 'true',
      ...(driveId ? { corpora: 'drive', driveId } : { corpora: 'allDrives' }),
    };
    // Drive refuses to sort full-text searches; those come back by relevance.
    if (!text && !/fullText/i.test(query ?? '')) params.orderBy = 'folder,modifiedTime desc';
    const data = await this.json('/files', { params });
    return (data.files ?? []).map(publicFile);
  }

  async sharedDrives() {
    const data = await this.json('/drives', { params: { pageSize: '100', fields: 'drives(id,name)' } });
    return (data.drives ?? []).map((d) => ({ id: d.id, name: d.name }));
  }

  async metadata(id) {
    return this.json(`/files/${encodeURIComponent(id)}`, { params: { fields: FILE_FIELDS } });
  }

  async read({ id, maxChars = 20_000 }) {
    const file = await this.metadata(id);
    const out = publicFile(file);
    if (file.mimeType === FOLDER) {
      const children = await this.search({ folderId: id, maxResults: 100 });
      return { ...out, items: children };
    }
    let text = null;
    const exports = EXPORTS[file.mimeType];
    if (exports) {
      for (const mime of exports) {
        try {
          const response = await this.request(`${API}/files/${encodeURIComponent(id)}/export?${new URLSearchParams({ mimeType: mime })}`, { raw: true });
          text = await response.text();
          out.exported_as = mime;
          break;
        } catch (error) {
          if (mime === exports[exports.length - 1]) throw error;
        }
      }
      if (file.mimeType === GOOGLE_TYPES.spreadsheet) out.note = 'Only the first tab is exported. Use the Google Sheets tools or open the link for other tabs.';
    } else if (READABLE.test(file.mimeType ?? '')) {
      const response = await this.request(`${API}/files/${encodeURIComponent(id)}?${new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' })}`, { raw: true });
      text = await response.text();
    } else {
      return { ...out, note: `This is a ${file.mimeType} file; its contents can't be shown as text. Open it with the link.` };
    }
    const truncated = text.length > maxChars;
    return { ...out, text: truncated ? `${text.slice(0, maxChars)}\n[... truncated]` : text, ...(truncated ? { truncated: true, length: text.length } : {}) };
  }

  // kind: document (Google Doc from Markdown or plain text), spreadsheet (Google Sheet from CSV),
  // folder, or file (stored as is, with mime_type, default text/plain).
  async create({ name, kind = 'document', content = '', parentId, mimeType, format }) {
    if (!name) throw new Error('Give the new file a name.');
    const parents = parentId ? [parentId] : undefined;
    if (kind === 'folder') {
      const folder = await this.json('/files', { method: 'POST', params: { fields: FILE_FIELDS }, body: { name, mimeType: FOLDER, ...(parents ? { parents } : {}) } });
      return publicFile(folder);
    }
    if (String(content).length > MAX_CREATE_CHARS) throw new Error('That content is too large for one file (5 MB of text).');
    let target;
    let source;
    if (kind === 'document') {
      target = GOOGLE_TYPES.document;
      source = format === 'text' ? 'text/plain' : format === 'html' ? 'text/html' : 'text/markdown';
    } else if (kind === 'spreadsheet') {
      target = GOOGLE_TYPES.spreadsheet;
      source = 'text/csv';
    } else if (kind === 'file') {
      source = mimeType || guessType(name);
      target = source;
    } else {
      throw new Error('kind must be document, spreadsheet, folder or file.');
    }
    const metadata = { name, mimeType: target, ...(parents ? { parents } : {}) };
    const boundary = `ih-drive-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    const body = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`
      + `--${boundary}\r\nContent-Type: ${source}; charset=UTF-8\r\n\r\n${content}\r\n--${boundary}--`;
    const params = new URLSearchParams({ uploadType: 'multipart', supportsAllDrives: 'true', fields: FILE_FIELDS });
    const file = await this.request(`${UPLOAD}?${params}`, { method: 'POST', body, headers: { 'content-type': `multipart/related; boundary=${boundary}` } });
    return publicFile(file);
  }

  // convert: also turn an Office file (PowerPoint, Word, Excel) into its Google version.
  async copy({ id, name, parentId, convert = false }) {
    let mimeType;
    if (convert) {
      const source = await this.metadata(id);
      mimeType = CONVERT[source.mimeType];
      if (!mimeType) throw new Error(`"${source.name}" can't be converted; only PowerPoint, Word, Excel, CSV and text files can.`);
    }
    const body = { ...(name ? { name } : {}), ...(parentId ? { parents: [parentId] } : {}), ...(mimeType ? { mimeType } : {}) };
    const file = await this.json(`/files/${encodeURIComponent(id)}/copy`, { method: 'POST', params: { fields: FILE_FIELDS }, body });
    return publicFile(file);
  }

  // Moves into one folder (or shared drive), taking it out of its current folders. Optional rename.
  async move({ id, parentId, name }) {
    if (!parentId && !name) throw new Error('Give a folder_id to move to, a new name, or both.');
    const params = { fields: FILE_FIELDS };
    if (parentId) {
      const current = await this.json(`/files/${encodeURIComponent(id)}`, { params: { fields: 'parents' } });
      const remove = (current.parents ?? []).filter((p) => p !== parentId);
      params.addParents = parentId;
      if (remove.length) params.removeParents = remove.join(',');
    }
    const file = await this.json(`/files/${encodeURIComponent(id)}`, { method: 'PATCH', params, body: name ? { name } : {} });
    return publicFile(file);
  }
}

// The Drive bridge: a small Apps Script web app the owner deploys in their own Google account
// (drive-bridge/DriveBridge.gs). It calls the Drive API as them, so no Google sign-in app is
// needed. This turns it into a fetch-like function DriveClient can use unchanged.
export const BRIDGE_URL = /^https:\/\/script\.google\.com\/(a\/macros\/[^/?#]+|macros)\/s\/[A-Za-z0-9_-]+\/exec$/;

export function checkBridge({ url, key } = {}) {
  const cleanUrl = String(url ?? '').trim();
  const cleanKey = String(key ?? '').trim();
  if (!BRIDGE_URL.test(cleanUrl)) throw new Error('That is not a Drive bridge address. Copy the Web app URL from Deploy > Manage deployments; it starts with https://script.google.com/macros/s/ and ends with /exec.');
  if (!/^ihdb_[a-f0-9]{64}$/.test(cleanKey)) throw new Error('That is not a Drive bridge key. Run createInboxHubKey in the Apps Script project and copy the key it shows (it starts with ihdb_).');
  return { url: cleanUrl, key: cleanKey };
}

// One call to the bridge. Returns its reply ({ status, contentType, body }) or throws a plain-English error.
export async function bridgeCall({ url, key }, fetchImpl, label, payload) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key, ...payload }),
    });
  } catch (error) {
    throw new Error(`The Drive bridge for "${label}" could not be reached (${error.message}).`);
  }
  const text = await response.text();
  let reply;
  try { reply = JSON.parse(text); } catch {
    throw new Error(`The Drive bridge for "${label}" did not answer. In Apps Script, check Deploy > Manage deployments: type Web app, Execute as Me, Who has access Anyone, and that you copied the URL ending in /exec.`);
  }
  if (reply.error === 'bad_key' || reply.error === 'no_key') throw new Error(`The Drive bridge for "${label}" refused the key. Run createInboxHubKey again and paste the new key on the setup page.`);
  if (reply.error === 'not_allowed' && payload.action) throw new Error(OLD_BRIDGE(label));
  if (reply.error) throw new Error(`The Drive bridge for "${label}" refused that: ${reply.message || reply.error}`);
  return reply;
}

const OLD_BRIDGE = (label) => `The Drive bridge for "${label}" is an older version without this kind of editing (Docs, Sheets, Slides, Forms or Calendar). Update it: open the Apps Script project, replace the script and appsscript.json with the new ones (copy buttons under Add Google Drive on the setup page), Save, run createInboxHubKey, then Deploy > Manage deployments > edit > Version: New version > Deploy, and paste the new key on the setup page.`;

export function bridgeFetch(bridge, fetchImpl, label) {
  return async (target, { method = 'GET', headers = {}, body } = {}) => {
    const reply = await bridgeCall(bridge, fetchImpl, label, { method, url: target, ...(body != null ? { body, contentType: headers['content-type'] } : {}) });
    const status = Number(reply.status) || 502;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name) => (/^content-type$/i.test(name) ? reply.contentType ?? '' : null) },
      text: async () => reply.body ?? '',
      json: async () => JSON.parse(reply.body ?? ''),
    };
  };
}

// Google Slides and Docs edits, done by the bridge with Apps Script's SlidesApp/DocumentApp.
export async function bridgeEdit(bridge, fetchImpl, label, action, op, args) {
  const reply = await bridgeCall(bridge, fetchImpl, label, { action, op, args });
  let body = {};
  try { body = JSON.parse(reply.body ?? '{}'); } catch { body = {}; }
  if (Number(reply.status) >= 400) {
    const message = body.error?.message || 'request failed';
    const kind = { slides: 'Slides', docs: 'Docs', sheets: 'Sheets', forms: 'Forms', calendar: 'Calendar' }[action];
    if (action !== 'calendar' && /not found|does not exist|is missing|no item with the given id/i.test(message)) throw new Error(`That file isn't in "${label}"'s Drive, or isn't a Google ${{ Slides: 'Slides deck', Docs: 'Doc', Sheets: 'Sheet', Forms: 'Form' }[kind]}. Find it with drive_search; a PowerPoint, Word or Excel file must be converted first (drive_copy_file with convert: true).`);
    throw new Error(`Google ${kind}: ${message}`);
  }
  return body;
}

export function publicFile(f = {}) {
  return {
    id: f.id,
    name: f.name,
    type: friendlyType(f.mimeType),
    mime_type: f.mimeType,
    ...(f.modifiedTime ? { modified: f.modifiedTime } : {}),
    ...(f.size ? { size: Number(f.size) } : {}),
    ...(f.webViewLink ? { link: f.webViewLink } : {}),
    ...(f.parents?.length ? { parents: f.parents } : {}),
    ...(f.driveId ? { shared_drive_id: f.driveId } : {}),
    ...(f.owners?.[0]?.emailAddress ? { owner: f.owners[0].emailAddress } : {}),
    ...(f.trashed ? { trashed: true } : {}),
  };
}

function friendlyType(mime = '') {
  const entry = Object.entries(GOOGLE_TYPES).find(([, value]) => value === mime);
  if (entry) return entry[0];
  if (mime.startsWith('application/vnd.google-apps.')) return mime.slice('application/vnd.google-apps.'.length);
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('text/')) return 'text';
  return 'file';
}

// Drive query strings are single-quoted; escape backslashes and quotes.
export function quote(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function guessType(name) {
  const ext = String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return {
    md: 'text/markdown', csv: 'text/csv', html: 'text/html', htm: 'text/html', json: 'application/json',
    xml: 'application/xml', svg: 'image/svg+xml', js: 'text/javascript', css: 'text/css', ics: 'text/calendar',
  }[ext] ?? 'text/plain';
}

function driveError(status, data, label) {
  const error = data.error ?? {};
  const reasons = [error.status, ...(error.errors ?? []).map((e) => e.reason), ...(error.details ?? []).map((d) => d.reason)].filter(Boolean).join(' ');
  const message = error.message || 'request failed';
  if (/SERVICE_DISABLED|accessNotConfigured/i.test(reasons) || /has not been used in project|is disabled/i.test(message)) {
    return new Error('The Google Drive API is turned off in your Google Cloud project. Turn it on at https://console.cloud.google.com/apis/library/drive.googleapis.com (same project as your Google sign-in app), wait a minute and try again.');
  }
  if (status === 401 || /insufficient|SCOPE_INSUFFICIENT/i.test(reasons) || /insufficient (authentication )?scopes?/i.test(message)) {
    return new Error(`Google Drive access wasn't granted for "${label}". On the Inbox Hub setup page, add Google Drive to it (Drive bridge), or reconnect it with "Sign in with Google" and allow Google Drive.`);
  }
  if (status === 404) return new Error(`Drive file or folder not found in "${label}" (or this account can't see it).`);
  return new Error(`Google Drive ${status}: ${message}`);
}

// Whose Drive a bridge opens (the bridge may run under a different Google account than the inbox).
export async function bridgeOwner(bridge, fetchImpl, label) {
  const drive = new DriveClient({ fetch: bridgeFetch(bridge, fetchImpl, label), label });
  const about = await drive.request('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)');
  return about.user?.emailAddress ?? '';
}
