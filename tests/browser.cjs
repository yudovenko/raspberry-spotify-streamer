const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../app/static');
const screenshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotify-browser-'));
const screenshot = name => path.join(screenshotDir, name);
let state = {
  configured: true, empty: false, playing: true, progress_ms: 82633,
  duration_ms: 462093, track: 'Civil War', artist: "Guns N' Roses", album: 'Use Your Illusion II',
  album_art: '/idle-cassette.png', repeat_state: 'off',
};
let stalePolls = 0;
let failPlay = false;
let failPoll = false;
let authFailure = false;
const viewports = [
  { width: 800, height: 480 }, { width: 1280, height: 720 },
  { width: 720, height: 420 }, { width: 720, height: 1280 },
  { width: 640, height: 360 }, { width: 390, height: 844 }, { width: 320, height: 568 },
];
const requests = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const json = (value, status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  if (url.pathname === '/api/current') {
    if (authFailure) return json({ configured: false, message: 'Could not refresh Spotify access token.' }, 502);
    if (failPoll) return json({ message: 'Test connection interrupted' }, 502);
    const data = { ...state };
    if (stalePolls > 0) { data.playing = !state.playing; stalePolls--; }
    return json(data);
  }
  if (url.pathname.startsWith('/api/')) {
    requests.push({ path: url.pathname, method: req.method, query: url.search });
    if (url.pathname === '/api/play' && failPlay) return json({ ok: false, message: 'Test control rejected' }, 403);
    if (url.pathname === '/api/play' || url.pathname === '/api/pause') {
      state.playing = url.pathname === '/api/play'; stalePolls = 1;
    }
    if (url.pathname === '/api/repeat') state.repeat_state = url.searchParams.get('state');
    if (url.pathname === '/api/seek') state.progress_ms = Number(url.searchParams.get('position_ms'));
    return setTimeout(() => json({ ok: true }), 100);
  }
  const file = path.resolve(root, url.pathname === '/' ? 'index.html' : `.${url.pathname}`);
  if (!file.startsWith(`${root}${path.sep}`)) { res.writeHead(404); return res.end(); }
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
  fs.readFile(file, (error, content) => {
    res.writeHead(error ? 404 : 200, { 'content-type': types[path.extname(file)] || 'text/plain' });
    res.end(error ? 'Missing' : content);
  });
});

async function run() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}) });
    const context = await browser.newContext({ viewport: { width: 800, height: 480 }, hasTouch: true });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.waitForFunction(() => document.querySelector('#playPause').getAttribute('aria-label') === 'Pause');
    assert.equal(await page.locator('#pauseIcon').isVisible(), true);
    assert.equal(await page.locator('#playIcon').isVisible(), false);
    const svgHidden = await page.evaluate(() => {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.hidden = true;
      return svg.hasAttribute('hidden');
    });
    assert.equal(svgHidden, false, 'Original SVG.hidden bug reproduced');
    await page.waitForFunction(() => document.querySelector('#albumArt').complete && document.querySelector('#albumArt').naturalWidth > 0, null, { timeout: 15000 });
    await page.screenshot({ path: screenshot('modern-800x480.png') });
    const beforeThemeCommands = requests.length;
    await page.locator('#themeCassette').tap();
    await page.waitForFunction(() => document.body.getAttribute('data-theme') === 'cassette' && [...document.querySelectorAll('.cassette-skin img')].every(image => image.complete && image.naturalWidth > 0));
    assert.equal(requests.length, beforeThemeCommands, 'theme switching must not send playback commands');
    assert.equal(await page.locator('.reel-left').evaluate(element => getComputedStyle(element).animationPlayState), 'running');
    assert.equal(await page.locator('.reel-left').evaluate(element => getComputedStyle(element).animationDuration), await page.locator('.reel-right').evaluate(element => getComputedStyle(element).animationDuration), 'both cassette reels rotate at the same speed');
    const moving = await page.locator('.reel-left').evaluate(element => getComputedStyle(element).transform);
    await page.waitForTimeout(250);
    assert.notEqual(await page.locator('.reel-left').evaluate(element => getComputedStyle(element).transform), moving);
    assert.equal(await page.locator('.reel-left').evaluate(image => {
      const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, 1, 1).data[3];
    }), 0, 'reel sprite must have real transparent alpha');
    await page.screenshot({ path: screenshot('cassette-playing.png') });
    await page.reload();
    await page.waitForFunction(() => document.body.getAttribute('data-theme') === 'cassette' && document.querySelector('#reelWindow').getAttribute('data-running') === 'true' && [...document.querySelectorAll('.cassette-skin img')].every(image => image.complete && image.naturalWidth > 0));
    for (const size of viewports) {
      await page.setViewportSize(size);
      await page.waitForTimeout(350);
      const issues = await page.evaluate(() => {
        const selectors = ['.art-wrap', '.meta', '.progress', '#previous', '#playPause', '#next', '#repeat', '.theme-picker', '#state'];
        for (const selector of selectors) {
          const box = document.querySelector(selector).getBoundingClientRect();
          if (box.left < -.5 || box.top < -.5 || box.right > innerWidth + .5 || box.bottom > innerHeight + .5) return `${selector} outside viewport: ${JSON.stringify(box)}`;
        }
        const label = document.querySelector('.meta').getBoundingClientRect();
        for (const selector of ['#track', '#artist', '#album']) {
          const text = document.querySelector(selector).getBoundingClientRect();
          if (text.top < label.top - .5 || text.bottom > label.bottom + .5) return `${selector} overflows cassette label`;
        }
        const controls = ['#previous', '#playPause', '#next', '#repeat'].map(selector => document.querySelector(selector).getBoundingClientRect());
        for (let index = 1; index < controls.length; index++) {
          if (controls[index - 1].right > controls[index].left + .5) return 'Touch targets overlap';
        }
        return null;
      });
      assert.equal(issues, null, `cassette ${size.width}x${size.height}: ${issues}`);
      await page.screenshot({ path: screenshot(`cassette-${size.width}x${size.height}.png`) });
    }
    await page.setViewportSize({ width: 800, height: 480 });
    await page.locator('#playPause').tap();
    await page.waitForFunction(() => !document.querySelector('#playPause').disabled && document.querySelector('#playPause').getAttribute('aria-label') === 'Play');
    assert.equal(await page.locator('#reelWindow').getAttribute('data-running'), 'false');
    assert.equal(await page.locator('.reel-left').evaluate(element => getComputedStyle(element).animationPlayState), 'paused');
    const stopped = await page.locator('.reel-left').evaluate(element => getComputedStyle(element).transform);
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.reel-left').evaluate(element => getComputedStyle(element).transform), stopped, 'reels freeze on Pause');
    await page.screenshot({ path: screenshot('cassette-paused.png') });
    await page.locator('#playPause').tap();
    await page.waitForFunction(() => !document.querySelector('#playPause').disabled && document.querySelector('#playPause').getAttribute('aria-label') === 'Pause');
    await page.locator('#themeModern').tap();
    requests.length = 0;
    await page.locator('#playPause').tap();
    await page.waitForFunction(() => document.querySelector('#playPause').getAttribute('aria-label') === 'Play' && !document.querySelector('#playPause').disabled);
    assert.equal(await page.locator('#playIcon').isVisible(), true);
    assert.equal(await page.locator('#pauseIcon').isVisible(), false);
    await page.waitForTimeout(800);
    assert.equal(await page.locator('#playPause').getAttribute('aria-label'), 'Play', 'stale poll must not undo a successful pause');
    assert.equal(requests.filter(item => item.path === '/api/pause').length, 1, 'touch creates one command');
    await page.screenshot({ path: screenshot('modern-paused.png') });
    failPlay = true;
    await page.locator('#playPause').tap();
    await page.waitForFunction(() => !document.querySelector('#notice').hidden);
    assert.equal(await page.locator('#playPause').getAttribute('aria-label'), 'Play', 'failed play rolls back');
    failPlay = false;
    await page.locator('#playPause').tap();
    await page.waitForFunction(() => document.querySelector('#playPause').getAttribute('aria-label') === 'Pause' && !document.querySelector('#playPause').disabled);
    await page.locator('#repeat').tap();
    await page.waitForFunction(() => document.querySelector('#repeat').getAttribute('aria-pressed') === 'true');
    await page.locator('#repeat').tap();
    await page.waitForFunction(() => document.querySelector('#repeat').getAttribute('aria-pressed') === 'false');
    const seek = await page.locator('#seekBar').boundingBox();
    await page.touchscreen.tap(seek.x + seek.width * .6, seek.y + seek.height / 2);
    await page.waitForTimeout(200);
    assert.equal(requests.filter(item => item.path === '/api/seek').length, 1, 'native slider sends one seek on touch');
    await page.waitForTimeout(500);
    for (const size of [{ width: 800, height: 480 }, { width: 390, height: 844 }, { width: 1280, height: 720 }, { width: 640, height: 360 }, { width: 320, height: 568 }]) {
      await page.setViewportSize(size);
      await page.waitForTimeout(50);
      const issue = await page.evaluate(() => {
        for (const selector of ['.art-wrap', '.meta', '.player', '#playPause', '#previous', '#next', '#repeat', '.progress']) {
          const b = document.querySelector(selector).getBoundingClientRect();
          if (b.x < -.5 || b.y < -.5 || b.right > innerWidth + .5 || b.bottom > innerHeight + .5) return `${selector}: ${JSON.stringify(b)}`;
        }
        const a = document.querySelector('.now-playing').getBoundingClientRect();
        const b = document.querySelector('.player').getBoundingClientRect();
        if (a.bottom > b.top + .5) return 'Content overlaps controls';
        return null;
      });
      assert.equal(issue, null, `layout ${size.width}x${size.height}: ${issue}`);
      await page.screenshot({ path: screenshot(`modern-${size.width}x${size.height}.png`) });
    }
    state.track = 'A very long track title that must remain readable without colliding with the controls';
    state.artist = 'A very long artist name featuring several other musicians';
    await page.waitForTimeout(1600);
    for (const size of [{ width: 800, height: 480 }, { width: 390, height: 844 }, { width: 320, height: 568 }, { width: 640, height: 360 }]) {
      await page.setViewportSize(size);
      const issue = await page.evaluate(() => {
        const art = document.querySelector('.art-wrap').getBoundingClientRect();
        const meta = document.querySelector('.meta').getBoundingClientRect();
        const player = document.querySelector('.player').getBoundingClientRect();
        if (meta.bottom > player.top + .5) return 'long metadata overlaps controls';
        if (innerWidth < 600 && art.bottom > meta.top) return 'cover overlaps metadata';
        return null;
      });
      assert.equal(issue, null, `long title ${size.width}x${size.height}: ${issue}`);
    }
    await page.setViewportSize({ width: 800, height: 480 });
    await page.screenshot({ path: screenshot('modern-long-title.png') });
    failPoll = true;
    await page.waitForFunction(() => document.querySelector('#stateText').textContent === 'Playback state unavailable');
    assert.equal(await page.locator('#track').textContent(), state.track, 'network outage retains track info');
    failPoll = false;
    const lastTrack = { ...state };
    state = { configured: true, empty: true, playing: false };
    await page.waitForFunction(() => document.querySelector('#track').textContent === 'Nothing playing');
    assert.equal(await page.locator('#playIcon').isVisible(), true);
    assert.equal(await page.locator('#seekBar').isDisabled(), true);
    await page.waitForFunction(() => document.querySelector('.idle-art').complete && document.querySelector('.idle-art').naturalWidth > 0);
    assert.equal(await page.locator('#artFallback').isVisible(), true);
    assert.equal(await page.locator('#albumArt').isVisible(), false);
    await page.waitForFunction(() => document.querySelector('#notice').hidden, null, { timeout: 10000 });
    await page.screenshot({ path: screenshot('modern-idle.png') });
    assert.equal(await page.locator('.side-label').isVisible(), false, 'Modern keeps its idle artwork');
    await page.locator('#themeCassette').tap();
    assert.equal(await page.locator('.side-label').isVisible(), true, 'Cassette idle shows Side A');
    assert.equal(await page.locator('.idle-art').isVisible(), false, 'No cassette inside the cassette');
    assert.equal(await page.locator('.side-label').textContent(), 'A');
    assert.equal(await page.locator('#reelWindow').getAttribute('data-running'), 'false');
    await page.screenshot({ path: screenshot('cassette-side-a.png') });
    for (const size of viewports) {
      await page.setViewportSize(size);
      assert.equal(await page.locator('.side-label').evaluate(element => {
        const box = element.getBoundingClientRect();
        const parent = element.closest('.art-wrap').getBoundingClientRect();
        return box.left >= parent.left && box.top >= parent.top && box.right <= parent.right && box.bottom <= parent.bottom;
      }), true, 'Side A stays within the label');
    }
    state = lastTrack;
    await page.waitForFunction(() => !document.querySelector('#albumArt').hidden);
    assert.equal(await page.locator('.side-label').isVisible(), false, 'Track artwork replaces Side A');
    assert.equal(await page.locator('#albumArt').isVisible(), true);
    for (const size of viewports) {
      await page.setViewportSize(size);
      assert.equal(await page.locator('.meta').evaluate(label => {
        const bounds = label.getBoundingClientRect();
        return ['track', 'artist', 'album'].every(id => {
          const text = document.getElementById(id).getBoundingClientRect();
          return text.top >= bounds.top - .5 && text.bottom <= bounds.bottom + .5;
        });
      }), true, `long metadata stays inside the label at ${size.width}x${size.height}`);
    }
    authFailure = true;
    await page.waitForFunction(() => document.querySelector('#stateText').textContent === 'Spotify connection unavailable');
    for (const size of viewports) {
      await page.setViewportSize(size);
      assert.equal(await page.locator('#stateText').evaluate(element => {
        const box = element.getBoundingClientRect();
        const picker = document.querySelector('.theme-picker').getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
          && (box.right <= picker.left || box.left >= picker.right || box.bottom <= picker.top || box.top >= picker.bottom);
      }), true, `Spotify error fits without obscuring the theme picker at ${size.width}x${size.height}`);
    }
    authFailure = false;
    assert.deepEqual(errors, []);
    console.log('PASS: playback controls, both themes, label bounds, auth errors, artwork and 7 viewports');
    console.log(`Screenshots: ${screenshotDir}`);
    await context.close();
  } finally {
    if (browser) await browser.close();
    server.close();
  }
}
run().catch(error => { console.error(error); server.close(); process.exitCode = 1; });
