// Free trial vs paid. The free trial covers email only: every inbox type, reading, searching,
// triage, drafting and sending. Everything else (calendars, Google Drive, Docs, Sheets, Slides,
// Forms, and any tool added later) needs the paid upgrade.
//
// The list below is an allowlist on purpose: a new tool is paid unless it is added here.
// A copy with no plan (desktop buyers, white-label copies) keeps every tool.

export const TRIAL_DAYS = 14;

export const FREE_TOOLS = new Set([
  'open_inbox_setup',
  'list_inboxes',
  'search_email',
  'recent_email',
  'read_email',
  'read_thread',
  'triage_email',
  'follow_ups',
  'noise_report',
  'set_vips',
  'set_house_rules',
  'save_snippet',
  'draft_email',
  'send_email',
]);

// Still answer these after a trial ends, so Claude can explain what happened.
const ALWAYS_ON = new Set(['list_inboxes', 'open_inbox_setup']);

const DAY_MS = 86400e3;

// account: { paid, trialStartedAt } as stored for this user. Returns what the tools need.
export function planStatus(account = {}, now = new Date(), { trialDays = TRIAL_DAYS } = {}) {
  if (account.paid) return { tier: 'paid' };
  const started = new Date(account.trialStartedAt ?? now);
  const start = Number.isNaN(started.getTime()) ? now : started;
  const ends = new Date(start.getTime() + trialDays * DAY_MS);
  const left = Math.ceil((ends.getTime() - now.getTime()) / DAY_MS);
  return left > 0
    ? { tier: 'trial', trial_ends: ends.toISOString(), days_left: left }
    : { tier: 'trial_ended', trial_ends: ends.toISOString(), days_left: 0 };
}

// What list_inboxes says about the plan, so Claude can answer "what do I get" honestly.
export function planSummary(status, { upgradeUrl } = {}) {
  if (status.tier === 'paid') return { tier: 'paid', includes: 'everything' };
  return {
    tier: status.tier,
    trial_ends: status.trial_ends,
    days_left: status.days_left,
    includes: 'email only (all connected inboxes)',
    not_included: 'calendars, Google Drive, Docs, Sheets, Slides, Forms and other non-email tools',
    ...(upgradeUrl ? { upgrade_url: upgradeUrl } : {}),
    tell_user_once: status.tier === 'trial_ended'
      ? 'The free trial has ended. The owner can keep using it by upgrading at upgrade_url, then starting a new chat.'
      : 'Only if the user asks for something outside email: it needs the paid upgrade at upgrade_url; after paying, start a new chat to see the new tools.',
  };
}

// Returns the tools this user may see. Paid: all of them. Trial: email tools only.
// Trial ended: every tool stays listed for the trial set but answers with the upgrade note,
// except list_inboxes and open_inbox_setup.
export function toolsForPlan(tools, status, { upgradeUrl } = {}) {
  if (!status || status.tier === 'paid') return tools;
  const visible = tools.filter((t) => FREE_TOOLS.has(t.name));
  if (status.tier === 'trial') return visible;
  return visible.map((tool) => (ALWAYS_ON.has(tool.name) ? tool : {
    ...tool,
    handler: async () => {
      throw new Error(`The free trial ended on ${status.trial_ends.slice(0, 10)}.${upgradeUrl ? ` Upgrade at ${upgradeUrl}, then start a new chat.` : ''}`);
    },
  }));
}

// Adds the plan to list_inboxes output without changing the tool itself.
export function withPlanInList(tools, status, options) {
  if (!status) return tools;
  return tools.map((tool) => (tool.name !== 'list_inboxes' ? tool : {
    ...tool,
    handler: async (args) => ({ ...(await tool.handler(args)), plan: planSummary(status, options) }),
  }));
}
