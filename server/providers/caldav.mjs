// Calendars over CalDAV with the same app password as the inbox
// (Google, iCloud, Yahoo, Fastmail, Zoho, and most hosts that publish /.well-known/caldav).

import { expandEvents, parseEvents } from '../ics.mjs';

// Where each provider's calendars live. Google's current CalDAV endpoint needs OAuth,
// but its original endpoint still accepts an app password for the primary calendar.
export function caldavEndpoint(account) {
  if (account.caldav?.url) return { url: account.caldav.url, discover: account.caldav.discover !== false };
  const host = String(account.imap?.host ?? '').toLowerCase();
  const email = encodeURIComponent(account.username || account.email);
  if (host === 'imap.gmail.com') return { url: `https://www.google.com/calendar/dav/${email}/events/`, discover: false, name: 'Calendar' };
  if (host === 'imap.mail.me.com') return { url: 'https://caldav.icloud.com/', discover: true };
  if (host === 'imap.mail.yahoo.com') return { url: 'https://caldav.calendar.yahoo.com/', discover: true };
  if (host === 'imap.fastmail.com') return { url: 'https://caldav.fastmail.com/dav/', discover: true };
  if (host.startsWith('imap.zoho.')) return { url: `https://calendar.${host.slice('imap.'.length)}/caldav/`, discover: true };
  const domain = String(account.email).split('@')[1];
  return domain ? { url: `https://${domain}/.well-known/caldav`, discover: true, guessed: true } : null;
}

// XML helpers: drop namespace prefixes, then read simple elements.
function stripNs(xml) {
  return String(xml).replace(/<(\/?)[A-Za-z0-9_-]+:/g, '<$1').replace(/\sxmlns(:[A-Za-z0-9_-]+)?="[^"]*"/g, '');
}
function xmlText(value = '') {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}
function element(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? m[1] : null;
}
function responses(xml) {
  return [...stripNs(xml).matchAll(/<response(?:\s[^>]*)?>([\s\S]*?)<\/response>/gi)].map((m) => m[1]);
}

function caldavTime(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

export class CalDavClient {
  constructor(account, password, { fetchImpl = globalThis.fetch } = {}) {
    this.account = account;
    // Never call fetch as a method: Cloudflare Workers throw "Illegal invocation" when `this` is not the global.
    this.fetch = (...args) => fetchImpl(...args);
    this.auth = `Basic ${Buffer.from(`${account.username || account.email}:${password}`).toString('base64')}`;
  }

  async request(method, url, { depth, body } = {}) {
    const response = await this.fetch(url, {
      method,
      redirect: 'follow',
      headers: {
        authorization: this.auth,
        ...(depth !== undefined ? { depth: String(depth) } : {}),
        ...(body ? { 'content-type': 'application/xml; charset=utf-8' } : {}),
      },
      body,
    });
    const text = await response.text();
    if (response.status === 401 || response.status === 403) {
      throw new Error('The calendar server rejected the app password. For Google, make sure the account can use app passwords; for Workspace, the admin may block calendar access with them.');
    }
    if (!response.ok && response.status !== 207) throw new Error(`Calendar server answered ${response.status} for ${method}.`);
    return { text, url: response.url || url };
  }

  async propfind(url, depth, props) {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ic="http://apple.com/ns/ical/"><d:prop>${props}</d:prop></d:propfind>`;
    return this.request('PROPFIND', url, { depth, body });
  }

  // Find the user's event calendars: principal -> calendar home -> collections.
  async calendars(start) {
    let { text, url } = await this.propfind(start, 0, '<d:current-user-principal/>');
    const principalHref = xmlText(element(element(stripNs(text), 'current-user-principal') ?? '', 'href') ?? '').trim();
    const principal = principalHref ? new URL(principalHref, url).href : url;
    ({ text, url } = await this.propfind(principal, 0, '<c:calendar-home-set/>'));
    const homeHref = xmlText(element(element(stripNs(text), 'calendar-home-set') ?? '', 'href') ?? '').trim();
    const home = homeHref ? new URL(homeHref, url).href : principal;
    ({ text, url } = await this.propfind(home, 1, '<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>'));
    return responses(text)
      .filter((r) => /<calendar\s*\/>|<calendar>/i.test(element(r, 'resourcetype') ?? ''))
      .filter((r) => {
        const comps = element(r, 'supported-calendar-component-set');
        return !comps || /name="VEVENT"/i.test(comps);
      })
      .map((r) => ({
        url: new URL(xmlText(element(r, 'href') ?? '').trim(), url).href,
        name: xmlText(element(r, 'displayname') ?? '').trim() || 'Calendar',
      }));
  }

  async events(calendarUrl, from, to) {
    const range = `start="${caldavTime(from)}" end="${caldavTime(to)}"`;
    const body = `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data><c:expand ${range}/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range ${range}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const { text } = await this.request('REPORT', calendarUrl, { depth: 1, body });
    const ics = responses(text).map((r) => xmlText(element(r, 'calendar-data') ?? '')).filter(Boolean);
    // Servers that ignore <expand/> return recurring masters; expand those ourselves.
    return expandEvents(ics.flatMap((data) => parseEvents(data)), from, to);
  }
}

export async function caldavEvents(account, password, { from, to, fetchImpl }) {
  const endpoint = caldavEndpoint(account);
  if (!endpoint) throw new Error('No calendar server known for this inbox.');
  const client = new CalDavClient(account, password, { fetchImpl });
  let calendars;
  try {
    calendars = endpoint.discover ? await client.calendars(endpoint.url) : [{ url: endpoint.url, name: endpoint.name || 'Calendar' }];
  } catch (error) {
    if (endpoint.guessed) throw new Error(`Calendar not available for this inbox (${error.message}). Your email host may not offer CalDAV.`);
    throw error;
  }
  const lists = await Promise.all(calendars.map(async (cal) => (await client.events(cal.url, from, to)).map((e) => ({ ...e, calendar: cal.name }))));
  return lists.flat();
}
