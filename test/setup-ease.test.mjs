// Setup friction removed in 0.16.0: optional inbox names, license key built into the installer,
// and the free plugin stepping aside once the full version is installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultLabel } from '../server/setup-core.mjs';
import { adoptBundledLicense, fullVersionInstalled, markFullInstalled } from '../server/update-install.mjs';
import { loadConfig, saveConfig } from '../server/config.mjs';

const home = () => { process.env.INBOX_HUB_HOME = mkdtempSync(join(tmpdir(), 'orbit-ease-')); };

test('inbox name is optional: business name from a custom domain, the address for personal mail', () => {
  assert.equal(defaultLabel('hello@ridgeroofing.com'), 'Ridgeroofing');
  assert.equal(defaultLabel('owner@shop.co.uk'), 'Shop');
  assert.equal(defaultLabel('jane@gmail.com'), 'jane@gmail.com');
  assert.equal(defaultLabel('jane@outlook.com'), 'jane@outlook.com');
  assert.equal(defaultLabel('jane@icloud.com'), 'jane@icloud.com');
});

test('the license key inside a buyer installer is saved on first run, once', () => {
  home();
  saveConfig({ oauthClients: {}, accounts: [] });
  const dir = mkdtempSync(join(tmpdir(), 'orbit-lic-'));
  const file = join(dir, 'license.json');
  writeFileSync(file, JSON.stringify({ license: 'ihub aaaa bbbb cccc dddd eeee' }));
  assert.equal(adoptBundledLicense({ file }), 'IHUB-AAAA-BBBB-CCCC-DDDD-EEEE');
  assert.equal(loadConfig().license, 'IHUB-AAAA-BBBB-CCCC-DDDD-EEEE');
  writeFileSync(file, JSON.stringify({ license: 'IHUB-ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ' }));
  assert.equal(adoptBundledLicense({ file }), null, 'a saved key is never replaced');
  assert.equal(adoptBundledLicense({ file: join(dir, 'missing.json') }), null);
  writeFileSync(file, 'not json');
  assert.doesNotThrow(() => adoptBundledLicense({ file }));
  delete process.env.INBOX_HUB_HOME;
});

test('the full version leaves a note so the free plugin steps aside, for 14 days', () => {
  home();
  assert.equal(fullVersionInstalled(), false);
  markFullInstalled('0.16.0');
  assert.equal(fullVersionInstalled(), true);
  assert.equal(fullVersionInstalled(Date.now() + 15 * 86400e3), false);
  delete process.env.INBOX_HUB_HOME;
});
