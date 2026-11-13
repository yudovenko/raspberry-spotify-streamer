const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('kiosk cache version includes both theme assets and supports older installations', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-kiosk-test-'));
  try {
    const bin = path.join(directory, 'bin');
    const assets = path.join(directory, 'static');
    const capture = path.join(directory, 'arguments');
    fs.mkdirSync(bin);
    fs.mkdirSync(assets);
    const mock = (name, source) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${source}\n`, { mode: 0o755 });
    mock('chromium', 'printf \'%s\\n\' "$@" > "$CAPTURE_FILE"');
    mock('pgrep', 'exit 1');
    mock('curl', 'exit 0');
    for (const name of ['index.html', 'style.css', 'app.js', 'theme.js', 'cassette.css']) {
      fs.writeFileSync(path.join(assets, name), name);
    }
    const launch = () => {
      const result = spawnSync('/bin/sh', [path.resolve(__dirname, '../scripts/spotify-now-playing-kiosk')], {
        encoding: 'utf8',
        env: {
          ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          HOME: directory, XDG_CONFIG_HOME: path.join(directory, 'config'),
          STATIC_DIR: assets, CAPTURE_FILE: capture, KIOSK_URL: 'http://127.0.0.1:3000?test=1',
        },
      });
      assert.equal(result.status, 0, result.stderr);
      const url = fs.readFileSync(capture, 'utf8').split('\n')[1];
      assert.match(url, /^http:\/\/127\.0\.0\.1:3000\?test=1&ui=[a-f0-9]{12}$/);
      return url;
    };
    const initial = launch();
    assert.equal(launch(), initial, 'unchanged assets keep a stable URL');
    fs.appendFileSync(path.join(assets, 'theme.js'), '\nchanged');
    const changedTheme = launch();
    assert.notEqual(changedTheme, initial);
    fs.appendFileSync(path.join(assets, 'cassette.css'), '\nchanged');
    const changedStyle = launch();
    assert.notEqual(changedStyle, changedTheme);
    fs.writeFileSync(path.join(assets, 'cover.png'), 'image fixture');
    assert.notEqual(launch(), changedStyle, 'image changes also invalidate the page version');
    fs.unlinkSync(path.join(assets, 'theme.js'));
    fs.unlinkSync(path.join(assets, 'cassette.css'));
    launch();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
