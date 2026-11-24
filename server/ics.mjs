// Minimal iCalendar (RFC 5545) reader for VEVENTs, with time zones via Intl and
// a basic recurrence expander for servers that don't expand recurring events.

const WINDOWS_ZONES = {
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'US Mountain Standard Time': 'America/Phoenix',
  'Pacific Standard Time': 'America/Los_Angeles',
  'Alaskan Standard Time': 'America/Anchorage',
  'Hawaiian Standard Time': 'Pacific/Honolulu',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'Central Europe Standard Time': 'Europe/Budapest',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  'India Standard Time': 'Asia/Kolkata',
  UTC: 'UTC',
};

function unescapeText(value = '') {
  return value.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
}

export function parseIcsLines(text) {
  const unfolded = String(text).replace(/\r?\n[ \t]/g, '');
  return unfolded.split(/\r?\n/).filter(Boolean).map((line) => {
    // NAME;PARAM=a;PARAM2="b:c":value  (colons may appear inside quoted params)
    let i = 0;
    let quoted = false;
    for (; i < line.length; i += 1) {
      if (line[i] === '"') quoted = !quoted;
      else if (line[i] === ':' && !quoted) break;
    }
    const head = line.slice(0, i);
    const value = line.slice(i + 1);
    const [name, ...rawParams] = head.split(';');
    const params = {};
    for (const p of rawParams) {
      const eq = p.indexOf('=');
      if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
    }
    return { name: name.toUpperCase(), params, value };
  });
}

function tzOffsetMs(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - utcMs;
}

export function zonedToUtc(fields, timeZone) {
  const naive = Date.UTC(fields.y, fields.m - 1, fields.d, fields.h, fields.mi, fields.s);
  const zone = WINDOWS_ZONES[timeZone] || timeZone;
  try {
    let utc = naive - tzOffsetMs(naive, zone);
    utc = naive - tzOffsetMs(utc, zone); // settle across DST changes
    return new Date(utc);
  } catch {
    return new Date(naive);
  }
}

// Returns { date: Date, allDay: boolean }
export function parseIcsDate(prop, defaultZone) {
  if (!prop) return null;
  const value = prop.value.trim();
  const m = value.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return null;
  const fields = { y: +m[1], m: +m[2], d: +m[3], h: +(m[4] ?? 0), mi: +(m[5] ?? 0), s: +(m[6] ?? 0) };
  if (!m[4] || prop.params.VALUE === 'DATE') return { date: new Date(Date.UTC(fields.y, fields.m - 1, fields.d)), allDay: true };
  if (m[7]) return { date: new Date(Date.UTC(fields.y, fields.m - 1, fields.d, fields.h, fields.mi, fields.s)), allDay: false };
  const zone = prop.params.TZID || defaultZone;
  return { date: zone ? zonedToUtc(fields, zone) : new Date(Date.UTC(fields.y, fields.m - 1, fields.d, fields.h, fields.mi, fields.s)), allDay: false };
}

function parseDuration(value = '') {
  const m = String(value).match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const ms = ((+m[2] || 0) * 7 * 86400 + (+m[3] || 0) * 86400 + (+m[4] || 0) * 3600 + (+m[5] || 0) * 60 + (+m[6] || 0)) * 1000;
  return m[1] === '-' ? -ms : ms;
}

function cleanAddress(value = '') {
  return value.replace(/^mailto:/i, '');
}

// Parse every VEVENT in one or more calendar objects.
export function parseEvents(text, { defaultZone } = {}) {
  const events = [];
  let current = null;
  let depth = 0;
  for (const prop of parseIcsLines(text)) {
    if (prop.name === 'BEGIN' && prop.value.toUpperCase() === 'VEVENT') { current = { props: {}, multi: {} }; depth = 0; continue; }
    if (!current) continue;
    if (prop.name === 'BEGIN') { depth += 1; continue; } // e.g. VALARM
    if (prop.name === 'END' && depth > 0) { depth -= 1; continue; }
    if (prop.name === 'END' && prop.value.toUpperCase() === 'VEVENT') {
      events.push(toEvent(current, defaultZone));
      current = null;
      continue;
    }
    if (depth > 0) continue;
    if (['ATTENDEE', 'EXDATE'].includes(prop.name)) (current.multi[prop.name] ??= []).push(prop);
    else current.props[prop.name] = prop;
  }
  return events.filter((e) => e.start);
}

function toEvent({ props, multi }, defaultZone) {
  const start = parseIcsDate(props.DTSTART, defaultZone);
  let end = parseIcsDate(props.DTEND, defaultZone);
  if (!end && start) {
    const duration = props.DURATION ? parseDuration(props.DURATION.value) : (start.allDay ? 86400e3 : 0);
    end = { date: new Date(start.date.getTime() + duration), allDay: start.allDay };
  }
  const exdates = (multi.EXDATE ?? []).flatMap((p) => p.value.split(',').map((v) => parseIcsDate({ ...p, value: v }, defaultZone)?.date.getTime()));
  return {
    uid: props.UID?.value ?? '',
    title: unescapeText(props.SUMMARY?.value ?? '(no title)'),
    start: start?.date ?? null,
    end: end?.date ?? null,
    all_day: Boolean(start?.allDay),
    location: unescapeText(props.LOCATION?.value ?? ''),
    description: unescapeText(props.DESCRIPTION?.value ?? ''),
    organizer: cleanAddress(props.ORGANIZER?.value ?? ''),
    attendees: (multi.ATTENDEE ?? []).map((a) => ({ email: cleanAddress(a.value), name: a.params.CN ?? '', status: (a.params.PARTSTAT ?? '').toLowerCase() })),
    status: (props.STATUS?.value ?? '').toLowerCase(),
    rrule: props.RRULE?.value ?? null,
    recurrence_id: props['RECURRENCE-ID'] ? parseIcsDate(props['RECURRENCE-ID'], defaultZone)?.date.getTime() : null,
    exdates: exdates.filter(Boolean),
    url: props.URL?.value ?? '',
  };
}

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

// Expand simple RRULEs (DAILY/WEEKLY/MONTHLY/YEARLY with INTERVAL, COUNT, UNTIL, weekly BYDAY)
// into instances inside [from, to). Overridden instances (RECURRENCE-ID) replace generated ones.
export function expandEvents(events, from, to) {
  const overrides = new Map();
  for (const e of events) if (e.recurrence_id) overrides.set(`${e.uid}|${e.recurrence_id}`, e);
  const out = [];
  for (const e of events) {
    if (e.recurrence_id) continue;
    if (!e.rrule) { out.push(e); continue; }
    const rule = Object.fromEntries(e.rrule.split(';').map((p) => p.split('=')).map(([k, v]) => [k.toUpperCase(), v]));
    const interval = Math.max(1, Number(rule.INTERVAL) || 1);
    const count = rule.COUNT ? Number(rule.COUNT) : Infinity;
    const until = rule.UNTIL ? parseIcsDate({ value: rule.UNTIL, params: {} })?.date : null;
    const duration = e.end - e.start;
    const byDay = rule.BYDAY ? rule.BYDAY.split(',').map((d) => DAYS.indexOf(d.slice(-2))).filter((d) => d >= 0) : null;
    let n = 0;
    const push = (startMs) => {
      n += 1;
      if (startMs + duration <= from.getTime() || startMs >= to.getTime()) return;
      if (e.exdates.includes(startMs)) return;
      const override = overrides.get(`${e.uid}|${startMs}`);
      out.push(override ?? { ...e, start: new Date(startMs), end: new Date(startMs + duration) });
    };
    const base = e.start.getTime();
    for (let i = 0; n < count && i < 5000; i += 1) {
      let occurrences;
      const d = new Date(base);
      if (rule.FREQ === 'DAILY') occurrences = [base + i * interval * 86400e3];
      else if (rule.FREQ === 'WEEKLY') {
        const weekStart = base + i * interval * 7 * 86400e3;
        const startDay = new Date(weekStart).getUTCDay();
        occurrences = (byDay ?? [startDay]).map((day) => weekStart + (((day - startDay) + 7) % 7) * 86400e3).sort((a, b) => a - b);
      } else if (rule.FREQ === 'MONTHLY') {
        const next = new Date(d); next.setUTCMonth(d.getUTCMonth() + i * interval);
        occurrences = next.getUTCDate() === d.getUTCDate() ? [next.getTime()] : [];
      } else if (rule.FREQ === 'YEARLY') {
        const next = new Date(d); next.setUTCFullYear(d.getUTCFullYear() + i * interval);
        occurrences = [next.getTime()];
      } else { out.push(e); break; }
      let stop = false;
      for (const startMs of occurrences) {
        if (startMs < base) continue;
        if ((until && startMs > until.getTime()) || n >= count || startMs >= to.getTime()) { stop = true; break; }
        push(startMs);
      }
      if (stop) break;
    }
  }
  // Overrides whose master was outside the data we have.
  for (const o of overrides.values()) if (!out.includes(o) && !events.some((e) => e.uid === o.uid && e.rrule)) out.push(o);
  return out.filter((e) => e.end > from && e.start < to && e.status !== 'cancelled');
}
