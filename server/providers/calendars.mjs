// Reading calendars (Google Calendar and Microsoft 365; CalDAV is in caldav.mjs). Full version only:
// the free edition build replaces this file with a stub.

export const GOOGLE_CALENDAR_SCOPES = ['https://www.googleapis.com/auth/calendar.readonly'];
export const MS_CALENDAR_SCOPES = ['Calendars.Read'];

export async function googleEvents(p, { from, to }) {
  const params = new URLSearchParams({
    timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '250',
  });
  const response = await p.fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`, {
    headers: { authorization: `Bearer ${await p.token()}` },
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 403 || response.status === 401) {
    throw new Error(`Calendar access wasn't granted for "${p.account.label}". Reconnect it with Google sign-in on the setup page to allow calendar.`);
  }
  if (!response.ok) throw new Error(`Google Calendar ${response.status}: ${data.error?.message || 'request failed'}`);
  return (data.items ?? []).filter((e) => e.status !== 'cancelled').map((e) => ({
    uid: e.id,
    calendar: data.summary || 'Calendar',
    title: e.summary || '(no title)',
    start: new Date(e.start?.dateTime || `${e.start?.date}T00:00:00Z`),
    end: new Date(e.end?.dateTime || `${e.end?.date}T00:00:00Z`),
    all_day: Boolean(e.start?.date),
    location: e.location || '',
    description: e.description || '',
    organizer: e.organizer?.email || '',
    attendees: (e.attendees ?? []).map((a) => ({ email: a.email, name: a.displayName || '', status: a.responseStatus || '' })),
    url: e.htmlLink || '',
  }));
}

export async function outlookEvents(p, { from, to }) {
  const params = new URLSearchParams({
    startDateTime: from.toISOString(), endDateTime: to.toISOString(), $top: '250', $orderby: 'start/dateTime',
    $select: 'id,subject,start,end,isAllDay,location,organizer,attendees,bodyPreview,webLink,isCancelled',
  });
  const data = await p.api(`/calendarView?${params}`, { headers: { Prefer: 'outlook.timezone="UTC"' } });
  return (data.value ?? []).filter((e) => !e.isCancelled).map((e) => ({
    uid: e.id,
    calendar: 'Calendar',
    title: e.subject || '(no title)',
    start: new Date(`${e.start.dateTime.replace(/Z$/, '')}Z`),
    end: new Date(`${e.end.dateTime.replace(/Z$/, '')}Z`),
    all_day: Boolean(e.isAllDay),
    location: e.location?.displayName || '',
    description: e.bodyPreview || '',
    organizer: e.organizer?.emailAddress?.address || '',
    attendees: (e.attendees ?? []).map((a) => ({ email: a.emailAddress?.address, name: a.emailAddress?.name || '', status: a.status?.response || '' })),
    url: e.webLink || '',
  }));
}
