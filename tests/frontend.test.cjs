const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/static/app.js'), 'utf8');
const initialPlayer = {
  configured: true, empty: false, playing: true, progress_ms: 60000,
  duration_ms: 240000, track: 'Example', artist: 'Artist', album: 'Album',
  album_art: 'https://example.test/cover.jpg', repeat_state: 'off',
};

class Element {
  constructor() {
    this.attributes = new Map();
    this.listeners = new Map();
    this.style = { setProperty() {} };
    this.classList = { toggle() {} };
    this.complete = true;
    this.naturalWidth = 640;
    this.disabled = false;
    this.value = '0';
    this.textContent = '';
  }

  set src(value) { this.attributes.set('src', value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  toggleAttribute(name, value = !this.hasAttribute(name)) {
    if (value) this.attributes.set(name, '');
    else this.attributes.delete(name);
  }
  get hidden() { return this.hasAttribute('hidden'); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  emit(type) {
    if (type === 'click' && this.disabled) return;
    this.listeners.get(type)?.();
  }
}

function response(data, status = 200) {
  return { ok: status >= 200 && status < 300, json: async () => structuredClone(data) };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  await new Promise(resolve => setImmediate(resolve));
}

async function setup() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const model = { player: { ...initialPlayer }, offline: false, rejectControl: false, holdPoll: null, holdControl: null };
  const requests = [];
  const clock = { now: 0 };
  const timers = new Set();
  const documentEvents = new Map();
  const document = {
    getElementById: element,
    addEventListener(type, listener) { documentEvents.set(type, listener); },
    hidden: false,
  };
  const context = vm.createContext({
    document,
    performance: { now: () => clock.now },
    AbortSignal,
    setInterval() {},
    setTimeout(callback) { timers.add(callback); return callback; },
    clearTimeout(callback) { timers.delete(callback); },
    fetch: async (url, options = {}) => {
      requests.push({ url, method: options.method || 'GET' });
      if (url === '/api/current') {
        if (model.holdPoll) {
          const pending = model.holdPoll;
          model.holdPoll = null;
          return pending.promise;
        }
        if (model.offline) throw new TypeError('Network request failed');
        if (model.authUnavailable) return response({ configured: false, message: 'Could not refresh Spotify access token.' }, 502);
        return response(model.player);
      }
      if (model.holdControl) return model.holdControl.promise;
      if (model.rejectControl) return response({ ok: false, message: 'Control rejected' }, 403);
      if (url === '/api/play' || url === '/api/pause') model.player.playing = url === '/api/play';
      return response({ ok: true });
    },
  });
  vm.runInContext(source, context, { filename: 'app.js' });
  await settle();
  return {
    element, model, requests, clock, refresh: () => vm.runInContext('poll()', context),
    setHidden(hidden) { document.hidden = hidden; documentEvents.get('visibilitychange')?.(); },
  };
}

test('playing shows Pause; tapping toggles to Play and back', async () => {
  const ui = await setup();
  assert.equal(ui.element('playPause').getAttribute('aria-label'), 'Pause');
  assert.equal(ui.element('playIcon').hidden, true);
  assert.equal(ui.element('pauseIcon').hidden, false);
  ui.element('playPause').emit('click');
  await settle();
  assert.equal(ui.element('playPause').getAttribute('aria-label'), 'Play');
  assert.equal(ui.element('playIcon').hidden, false);
  assert.equal(ui.element('pauseIcon').hidden, true);
  ui.element('playPause').emit('click');
  await settle();
  assert.equal(ui.element('playPause').getAttribute('aria-label'), 'Pause');
  assert.deepEqual(ui.requests.filter(item => item.method === 'PUT').map(item => item.url), ['/api/pause', '/api/play']);
});

test('a poll started before Pause cannot undo the icon after the optimistic window expires', async () => {
  const ui = await setup();
  const oldResponse = deferred();
  ui.model.holdPoll = oldResponse;
  const poll = ui.refresh();
  ui.element('playPause').emit('click');
  await settle();
  ui.clock.now += 5000;
  oldResponse.resolve(response(initialPlayer));
  await poll;
  assert.equal(ui.element('playPause').getAttribute('aria-label'), 'Play');
  assert.equal(ui.element('stateText').textContent, 'Paused');
  await ui.refresh();
  assert.equal(ui.element('playPause').getAttribute('aria-label'), 'Play');
});

test('connection error clears on recovery', async () => {
  const ui = await setup();
  ui.model.offline = true;
  await ui.refresh();
  assert.equal(ui.element('stateText').textContent, 'Connection lost');
  assert.equal(ui.element('notice').hidden, false);
  ui.model.offline = false;
  await ui.refresh();
  assert.equal(ui.element('stateText').textContent, 'Playing');
  assert.equal(ui.element('notice').hidden, true);
});

test('failed Pause rolls back and a successful poll preserves its error notice', async () => {
  const ui = await setup();
  ui.model.rejectControl = true;
  ui.element('playPause').emit('click');
  await settle();
  assert.equal(ui.element('playPause').getAttribute('aria-label'), 'Pause');
  assert.equal(ui.element('notice').textContent, 'Control rejected');
  await ui.refresh();
  assert.equal(ui.element('notice').hidden, false);
  assert.equal(ui.element('notice').textContent, 'Control rejected');
});

test('a late artwork load cannot replace the Nothing playing cassette', async () => {
  const ui = await setup();
  ui.model.player = { configured: true, empty: true, playing: false };
  await ui.refresh();
  ui.element('albumArt').emit('load');
  assert.equal(ui.element('track').textContent, 'Nothing playing');
  assert.equal(ui.element('artFallback').hidden, false);
  assert.equal(ui.element('albumArt').hidden, true);
});

test('rapid taps send only one command while the control request is pending', async () => {
  const ui = await setup();
  const pending = deferred();
  ui.model.holdControl = pending;
  ui.element('playPause').emit('click');
  ui.element('playPause').emit('click');
  assert.equal(ui.requests.filter(item => item.method === 'PUT').length, 1);
  assert.equal(ui.element('playPause').disabled, true);
  pending.resolve(response({ ok: true }));
  await settle();
  assert.equal(ui.element('playPause').disabled, false);
});

test('a refresh during seeking preserves the chosen position and cancellation sends no command', async () => {
  const ui = await setup();
  ui.element('seekBar').value = '150000';
  ui.element('seekBar').emit('input');
  await ui.refresh();
  assert.equal(ui.element('seekBar').value, '150000');
  assert.equal(ui.element('elapsed').textContent, '2:30');
  ui.element('seekBar').emit('pointercancel');
  assert.equal(ui.element('elapsed').textContent, '1:00');
  assert.equal(ui.requests.filter(item => item.method === 'PUT').length, 0);
});

test('reels run only with confirmed playback and stop on pause, disconnect, empty state and hidden page', async () => {
  const ui = await setup();
  const running = () => ui.element('reelWindow').getAttribute('data-running');
  assert.equal(running(), 'true');
  ui.element('playPause').emit('click');
  await settle();
  assert.equal(running(), 'false');
  ui.element('playPause').emit('click');
  assert.equal(running(), 'false', 'do not spin before Play is accepted');
  await settle();
  assert.equal(running(), 'true');
  ui.setHidden(true);
  assert.equal(running(), 'false');
  ui.setHidden(false);
  await settle();
  assert.equal(running(), 'true');
  ui.model.offline = true;
  await ui.refresh();
  assert.equal(running(), 'false');
  ui.model.offline = false;
  ui.model.player = { configured: true, empty: true, playing: false };
  await ui.refresh();
  assert.equal(running(), 'false');
});

const themeSource = fs.readFileSync(path.join(__dirname, '../app/static/theme.js'), 'utf8');

function setupTheme(saved, blocked = false) {
  const body = new Element();
  const buttons = { themeModern: new Element(), themeCassette: new Element() };
  const savedValues = new Map([['spotify-player-theme', saved]]);
  vm.runInNewContext(themeSource, {
    document: { body, getElementById: id => buttons[id] },
    localStorage: {
      getItem(key) { if (blocked) throw new Error('Storage blocked'); return savedValues.get(key); },
      setItem(key, value) { if (blocked) throw new Error('Storage blocked'); savedValues.set(key, value); },
    },
  });
  return { body, buttons, savedValues };
}

test('Modern stays the default, and selecting Cassette persists across reloads', () => {
  const ui = setupTheme(null);
  assert.equal(ui.body.getAttribute('data-theme'), 'modern');
  ui.buttons.themeCassette.emit('click');
  assert.equal(ui.body.getAttribute('data-theme'), 'cassette');
  assert.equal(ui.buttons.themeCassette.getAttribute('aria-pressed'), 'true');
  const reloaded = setupTheme(ui.savedValues.get('spotify-player-theme'));
  assert.equal(reloaded.body.getAttribute('data-theme'), 'cassette');
  reloaded.buttons.themeModern.emit('click');
  assert.equal(reloaded.savedValues.get('spotify-player-theme'), 'modern');
});

test('invalid or blocked storage cannot prevent changing themes', () => {
  assert.equal(setupTheme('invalid').body.getAttribute('data-theme'), 'modern');
  const ui = setupTheme(null, true);
  ui.buttons.themeCassette.emit('click');
  assert.equal(ui.body.getAttribute('data-theme'), 'cassette');
});

test('Spotify authentication failure is not labelled as a lost local connection', async () => {
  const ui = await setup();
  ui.model.authUnavailable = true;
  await ui.refresh();
  assert.equal(ui.element('stateText').textContent, 'Spotify connection unavailable');
  assert.equal(ui.element('reelWindow').getAttribute('data-running'), 'false');
  assert.equal(ui.element('track').textContent, 'Example');
  ui.model.authUnavailable = false;
  await ui.refresh();
  assert.equal(ui.element('stateText').textContent, 'Playing');
  assert.equal(ui.element('notice').hidden, true);
});

test('missing Spotify configuration does not show Ready to play', async () => {
  const ui = await setup();
  ui.model.player = { configured: false, empty: true, playing: false };
  await ui.refresh();
  assert.equal(ui.element('stateText').textContent, 'Spotify connection unavailable');
  assert.equal(ui.element('reelWindow').getAttribute('data-running'), 'false');
});
