// calendar_events: every connected calendar, merged. Full version only: the free edition build
// replaces this file with a stub.
import { pickTimeZone, validTimeZone } from './chief.mjs';

export function calendarTools({ loadConfig, requireAccounts, selectAccounts, withProvider, multiAccountProp, now, env }) {
  return [
  {
    name: 'calendar_events',
    description: 'Events from the calendars of one, several or all connected accounts, merged in time order and labeled with the account they belong to. Use for "what\'s on my schedule", daily briefings, and checking availability before proposing meeting times.',
    inputSchema: {
      type: 'object',
      properties: {
        account: multiAccountProp,
        days: { type: 'number', description: 'How many days ahead from start (default 7).' },
        start: { type: 'string', description: 'Start date/time, ISO 8601 (default: now). Use the start of today for "today".' },
        end: { type: 'string', description: 'End date/time, ISO 8601. Overrides days.' },
        time_zone: { type: 'string', description: 'Show times in this time zone, e.g. America/Chicago (default: the owner\'s saved time zone).' },
      },
    },
    annotations: { readOnlyHint: true },
    handler: async ({ account, days = 7, start, end, time_zone: askedZone }) => {
      const config = loadConfig();
      requireAccounts(config);
      if (askedZone && !validTimeZone(askedZone)) throw new Error(`"${askedZone}" is not a time zone. Use a name like America/Chicago.`);
      const from = start ? new Date(start) : now();
      const to = end ? new Date(end) : new Date(from.getTime() + Number(days) * 86400e3);
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw new Error('Give a valid start and end (ISO 8601), end after start.');
      const accounts = selectAccounts(config, account);
      const settled = await Promise.allSettled(accounts.map((acct) =>
        withProvider(acct, config, (provider) => provider.events({ from, to }))));
      const events = [];
      const errors = [];
      const zone = pickTimeZone(askedZone, config.timeZone, env.INBOX_HUB_TIME_ZONE);
      const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
      settled.forEach((result, index) => {
        const acct = accounts[index];
        if (result.status === 'rejected') { errors.push({ account: acct.label, error: result.reason?.message ?? String(result.reason) }); return; }
        for (const e of result.value) {
          events.push({
            account: acct.label,
            calendar: e.calendar,
            title: e.title,
            start: e.start.toISOString(),
            end: e.end.toISOString(),
            when: e.all_day ? `${dayFmt.format(e.start)} (all day)` : `${fmt.format(e.start)} - ${fmt.format(e.end)}`,
            all_day: e.all_day,
            ...(e.location ? { location: e.location } : {}),
            ...(e.organizer ? { organizer: e.organizer } : {}),
            ...(e.attendees?.length ? { attendees: e.attendees.slice(0, 20) } : {}),
            ...(e.description ? { description: e.description.slice(0, 500) } : {}),
          });
        }
      });
      events.sort((a, b) => a.start.localeCompare(b.start));
      return {
        from: from.toISOString(), to: to.toISOString(), time_zone: zone, count: events.length,
        by_account: Object.fromEntries(accounts.map((a) => [a.label, events.filter((e) => e.account === a.label).length])),
        events,
        ...(errors.length ? { errors } : {}),
      };
    },
  },
  ];
}
