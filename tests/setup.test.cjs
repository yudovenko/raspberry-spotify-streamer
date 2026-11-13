const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const setup = path.resolve(__dirname, '../scripts/setup.sh');

function fixture(content, run) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-setup-test-'));
  try {
    const config = path.join(directory, 'config.local');
    fs.writeFileSync(config, content);
    const bash = (command, ...args) => {
      const result = spawnSync('bash', ['-c', `source "$1"; load_config "$2"; ${command}`, 'setup-test', setup, config, ...args], {
        encoding: 'utf8', env: { ...process.env, SUDO_USER: 'streamer-user', KIOSK_USER: '', KIOSK_URL: '' },
      });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trimEnd();
    };
    run({ directory, bash });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test('setup derives kiosk URL and user from the actual configuration', () => {
  for (const [host, expected] of [['127.0.0.1', '127.0.0.1'], ['0.0.0.0', '127.0.0.1'], ['::1', '[::1]'], ['::', '[::1]']]) {
    fixture(`WEB_HOST="${host}"\nWEB_PORT=4321\nKIOSK_USER=""\nKIOSK_URL=""\n`, ({ bash }) => {
      assert.equal(bash('printf "%s\\n" "$KIOSK_USER" "$KIOSK_URL"'), `streamer-user\nhttp://${expected}:4321`);
    });
  }
  fixture('KIOSK_URL="http://localhost:9876/custom"\n', ({ bash }) => {
    assert.equal(bash('printf "%s" "$KIOSK_URL"'), 'http://localhost:9876/custom');
  });
});

test('custom app path reaches the systemd unit and existing labwc startup without duplicates', () => {
  const appDir = "/opt/Spotify's streamer";
  fixture(`APP_DIR="${appDir}"\nWEB_PORT=4321\n`, ({ directory, bash }) => {
    const startup = path.join(directory, 'autostart');
    const unit = path.join(directory, 'kiosk.service');
    fs.writeFileSync(startup, '#!/bin/sh\nother-panel &\n# Spotify Now Playing kiosk\nKIOSK_URL="http://localhost:3000" /usr/local/bin/spotify-now-playing-kiosk &\n');
    bash('write_kiosk_autostart "$3"; write_kiosk_autostart "$3"; render_template "$REPO_DIR/systemd/spotify-kiosk.service.in" "$4"', startup, unit);
    const contents = fs.readFileSync(startup, 'utf8');
    assert.equal(contents.match(/\/usr\/local\/bin\/spotify-now-playing-kiosk/g).length, 1);
    assert.ok(contents.includes('other-panel &'));
    const line = contents.split('\n').find(line => line.startsWith('KIOSK_URL='));
    const assignments = line.slice(0, line.indexOf(' /usr/local/bin/'));
    const parsed = spawnSync('/bin/sh', ['-c', `${assignments}; printf '%s\\n' "$KIOSK_URL" "$STATIC_DIR"`], { encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.equal(parsed.stdout.trimEnd(), `http://127.0.0.1:4321\n${appDir}/app/static`);
    const rendered = fs.readFileSync(unit, 'utf8');
    assert.ok(rendered.includes('Environment="KIOSK_URL=http://127.0.0.1:4321"'));
    assert.ok(rendered.includes(`Environment="STATIC_DIR=${appDir}/app/static"`));
    assert.doesNotMatch(rendered, /@[A-Z_]+@/);
  });
});
