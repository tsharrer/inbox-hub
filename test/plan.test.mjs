import test from 'node:test';
import assert from 'node:assert/strict';
import { FREE_TOOLS, planStatus, toolsForPlan, withPlanInList } from '../server/plan.mjs';
import { createTools } from '../server/tools.mjs';

const now = new Date('2026-12-02T12:00:00Z');
const all = createTools({ env: {}, openSetup: false, updates: null });

test('trial covers email only, and every free tool really exists', () => {
  const names = new Set(all.map((t) => t.name));
  for (const name of FREE_TOOLS) assert.ok(names.has(name), `${name} is in FREE_TOOLS but not a tool`);
  const trial = toolsForPlan(all, planStatus({ trialStartedAt: now.toISOString() }, now)).map((t) => t.name);
  assert.ok(trial.includes('search_email') && trial.includes('draft_email') && trial.includes('triage_email'));
  for (const paidOnly of ['calendar_events', 'calendar_edit', 'drive_search', 'drive_create_file', 'docs_edit', 'sheets_edit', 'slides_edit', 'forms_edit']) {
    assert.ok(!trial.includes(paidOnly), `${paidOnly} must be paid only`);
  }
});

test('paid gets every tool; no plan keeps every tool', () => {
  assert.equal(toolsForPlan(all, planStatus({ paid: true }, now)).length, all.length);
  assert.equal(toolsForPlan(all, null).length, all.length);
});

test('trial clock: 14 days, then ended', () => {
  const start = '2026-11-20T12:00:00Z';
  assert.deepEqual(planStatus({ trialStartedAt: start }, now), { tier: 'trial', trial_ends: '2026-12-04T12:00:00.000Z', days_left: 2 });
  assert.equal(planStatus({ trialStartedAt: start }, new Date('2026-12-04T12:00:01Z')).tier, 'trial_ended');
  assert.equal(planStatus({}, now).days_left, 14);
});

test('after the trial, email tools answer with the upgrade link and list_inboxes still works', async () => {
  const status = planStatus({ trialStartedAt: '2026-01-01T00:00:00Z' }, now);
  const tools = withPlanInList(toolsForPlan(all, status, { upgradeUrl: 'https://example.com/up' }), status, { upgradeUrl: 'https://example.com/up' });
  const search = tools.find((t) => t.name === 'search_email');
  await assert.rejects(search.handler({ query: 'x' }), /free trial ended on 2026-01-15.*example\.com\/up/);
  const listed = tools.find((t) => t.name === 'list_inboxes');
  process.env.INBOX_HUB_ACCOUNTS = JSON.stringify({ accounts: [] });
  try {
    const out = await listed.handler({});
    assert.equal(out.plan.tier, 'trial_ended');
    assert.equal(out.plan.upgrade_url, 'https://example.com/up');
  } finally { delete process.env.INBOX_HUB_ACCOUNTS; }
});

test('no tool description advertises the upgrade (directory rule)', () => {
  for (const t of all) assert.ok(!/upgrade|\$79|buy /i.test(t.description), `${t.name} description promotes`);
});
