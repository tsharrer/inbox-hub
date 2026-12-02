import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { configDir } from '../server/config.mjs';
import { browserCommand } from '../server/setup-core.mjs';
import { expandHome, localCommand, localServerConfig } from '../bin/inbox-hub.mjs';

describe('works the same on Mac, Windows and Linux', () => {
  const url = 'http://127.0.0.1:5123/?t=abc&x=1';

  test('prints a local connector command other apps (Perplexity on Mac) can run', () => {
    const own = localServerConfig();
    assert.equal(own.command, process.execPath);
    assert.match(own.args[0], /server[\\/]index\.mjs$/);
    assert.equal(localCommand({ node: '/usr/local/bin/node', server: '/Users/jo/inbox-hub/server/index.mjs' }), '/usr/local/bin/node /Users/jo/inbox-hub/server/index.mjs');
    assert.equal(localCommand({ node: '/opt/my node/node', server: '/Users/jo/My Files/inbox-hub/server/index.mjs' }), '"/opt/my node/node" "/Users/jo/My Files/inbox-hub/server/index.mjs"');
  });

  test('opens links and files with each platform\'s own opener, without a shell', () => {
    assert.deepEqual(browserCommand(url, 'darwin'), { command: 'open', args: [url] });
    assert.deepEqual(browserCommand(url, 'linux'), { command: 'xdg-open', args: [url] });
    // Not "cmd /c start": cmd would cut the address at "&" and mangle paths with spaces.
    const file = 'C:\\Users\\Jane Doe\\Downloads\\inbox-hub-1.0.0.mcpb';
    assert.deepEqual(browserCommand(file, 'win32'), { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', file] });
    assert.deepEqual(browserCommand(url, 'win32').args.at(-1), url);
  });

  test('expands ~ in paths, which Windows terminals leave alone', () => {
    assert.equal(expandHome('~/Downloads/client_secret.json'), join(homedir(), 'Downloads', 'client_secret.json'));
    assert.equal(expandHome('~\\Downloads\\client_secret.json'), join(homedir(), '\\Downloads\\client_secret.json'));
    assert.equal(expandHome('~'), homedir());
    assert.equal(expandHome('C:\\keys\\client.json'), 'C:\\keys\\client.json');
    assert.equal(expandHome('~other/file'), '~other/file');
    assert.equal(expandHome(undefined), undefined);
  });

  test('keeps settings in the usual per-user folder', () => {
    const saved = { ...process.env };
    try {
      delete process.env.INBOX_HUB_HOME;
      delete process.env.XDG_CONFIG_HOME;
      if (process.platform === 'win32') {
        assert.equal(configDir(), join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'inbox-hub'));
      } else {
        assert.equal(configDir(), join(homedir(), '.config', 'inbox-hub'));
      }
    } finally {
      process.env = saved;
    }
  });
});
