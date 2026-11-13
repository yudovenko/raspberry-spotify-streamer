const els = Object.fromEntries([
  'state', 'stateText', 'track', 'artist', 'album', 'albumArt', 'artFallback',
  'elapsed', 'duration', 'seekBar', 'previous', 'playPause', 'next', 'repeat',
  'playIcon', 'pauseIcon', 'repeatOne', 'notice', 'reelWindow',
].map(id => [id, document.getElementById(id)]));

let current = { empty: true, playing: false, duration_ms: 0, progress_ms: 0, repeat_state: 'off', received_at: performance.now() };
let busy = false;
let polling = false;
let seeking = false;
let playbackIntent = null;
let noticeTimer;
let noticeSource = null;
let commandRevision = 0;
let playbackAvailable = true;

function syncReels() {
  const running = playbackAvailable && !current.empty && current.playing
    && (!busy || !playbackIntent) && !document.hidden;
  els.reelWindow.setAttribute('data-running', String(Boolean(running)));
}

function formatMs(ms) {
  const total = Math.max(0, Math.floor((ms || 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function showNotice(message, source = 'control') {
  clearTimeout(noticeTimer);
  noticeSource = message ? source : null;
  els.notice.textContent = message || '';
  els.notice.toggleAttribute('hidden', !message);
  if (message) noticeTimer = setTimeout(() => showNotice(''), 8000);
}

function setArt(url) {
  if (url && els.albumArt.getAttribute('src') !== url) els.albumArt.src = url;
  if (!url) els.albumArt.removeAttribute('src');
  const loaded = Boolean(url && els.albumArt.complete && els.albumArt.naturalWidth);
  els.albumArt.toggleAttribute('hidden', !loaded);
  els.artFallback.toggleAttribute('hidden', loaded);
  els.albumArt.alt = url ? `${current.album || current.track || 'Album'} cover` : '';
}

els.albumArt.addEventListener('load', () => {
  if (current.empty || !els.albumArt.getAttribute('src') || !els.albumArt.naturalWidth) return;
  els.albumArt.toggleAttribute('hidden', false);
  els.artFallback.toggleAttribute('hidden', true);
});

els.albumArt.addEventListener('error', () => {
  els.albumArt.toggleAttribute('hidden', true);
  els.artFallback.toggleAttribute('hidden', false);
});

function setPlayIcon(playing) {
  els.playIcon.toggleAttribute('hidden', playing);
  els.pauseIcon.toggleAttribute('hidden', !playing);
  els.playPause.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  els.playPause.title = playing ? 'Pause' : 'Play';
}

function syncControls() {
  setPlayIcon(Boolean(current.playing));
  const repeat = current.repeat_state || 'off';
  els.repeat.classList.toggle('active', repeat !== 'off');
  els.repeat.setAttribute('aria-pressed', String(repeat !== 'off'));
  els.repeat.title = repeat === 'off' ? 'Enable repeat' : 'Disable repeat';
  els.repeat.setAttribute('aria-label', els.repeat.title);
  els.repeatOne.toggleAttribute('hidden', repeat !== 'track');
  for (const control of [els.previous, els.playPause, els.next, els.repeat]) control.disabled = busy;
  els.seekBar.disabled = busy || !current.duration_ms;
  els.state.className = current.unavailable ? 'state offline' : current.empty ? 'state idle' : current.playing ? 'state' : 'state paused';
  els.stateText.textContent = current.unavailable ? 'Spotify connection unavailable' : current.empty ? 'Ready to play' : current.playing ? 'Playing' : 'Paused';
  syncReels();
}

function progressNow() {
  const extra = current.playing ? performance.now() - current.received_at : 0;
  return Math.max(0, Math.min(current.duration_ms || 0, (current.progress_ms || 0) + extra));
}

function displayProgress() {
  const duration = current.duration_ms || 0;
  const progress = seeking ? Number(els.seekBar.value) : progressNow();
  els.elapsed.textContent = formatMs(progress);
  els.duration.textContent = duration ? `-${formatMs(duration - progress)}` : '0:00';
  els.seekBar.max = String(duration || 1);
  if (!seeking) els.seekBar.value = String(progress);
  els.seekBar.style.setProperty('--progress', `${duration ? Math.min(100, progress / duration * 100) : 0}%`);
  els.seekBar.setAttribute('aria-valuetext', `${formatMs(progress)} of ${formatMs(duration)}`);
}

function render(data) {
  if (data.empty || !data.configured) {
    playbackIntent = null;
    current = { empty: true, unavailable: data.configured === false, playing: false, duration_ms: 0, progress_ms: 0, repeat_state: 'off', received_at: performance.now() };
    els.track.textContent = 'Nothing playing';
    els.artist.textContent = '';
    els.album.textContent = '';
    setArt(null);
  } else {
    let playing = Boolean(data.playing);
    if (playbackIntent) {
      if (playing === playbackIntent.playing || performance.now() > playbackIntent.until) playbackIntent = null;
      else playing = playbackIntent.playing;
    }
    current = { ...data, playing, received_at: performance.now() };
    els.track.textContent = data.track || 'Unknown track';
    els.artist.textContent = data.artist || '';
    els.album.textContent = data.album || '';
    setArt(data.album_art);
  }
  syncControls();
  displayProgress();
}

async function poll() {
  if (polling || busy) return;
  polling = true;
  let failureState = 'Connection lost';
  // A response started before a control command must not overwrite its result.
  const requestRevision = commandRevision;
  try {
    const response = await fetch('/api/current', { cache: 'no-store', signal: AbortSignal.timeout(12000) });
    const data = await response.json();
    if (!response.ok) {
      failureState = data.configured === false ? 'Spotify connection unavailable' : 'Playback state unavailable';
      throw new Error(data.message || 'Playback state is unavailable.');
    }
    if (!busy && requestRevision === commandRevision) {
      playbackAvailable = true;
      render(data);
      if (noticeSource === 'poll') showNotice('');
    }
  } catch (error) {
    if (!busy && requestRevision === commandRevision) {
      playbackAvailable = false;
      syncReels();
      els.state.className = 'state offline';
      els.stateText.textContent = failureState;
      showNotice(error.message || 'Local service is not reachable.', 'poll');
    }
  } finally {
    polling = false;
  }
}

async function command(path, method, targetPlaying) {
  if (busy) return;
  commandRevision += 1;
  const previousPlaying = current.playing;
  if (typeof targetPlaying === 'boolean') {
    current.progress_ms = progressNow();
    current.received_at = performance.now();
    current.playing = targetPlaying;
    playbackIntent = { playing: targetPlaying, until: Infinity };
  }
  busy = true;
  syncControls();
  try {
    const response = await fetch(path, { method, cache: 'no-store', signal: AbortSignal.timeout(15000) });
    const data = await response.json();
    if (!response.ok || data.ok === false) throw new Error(data.message || 'Spotify control request failed.');
    if (playbackIntent) playbackIntent.until = performance.now() + 4000;
    showNotice('');
  } catch (error) {
    if (typeof targetPlaying === 'boolean') {
      current.progress_ms = progressNow();
      current.received_at = performance.now();
      current.playing = previousPlaying;
      playbackIntent = null;
    }
    showNotice(error.message || 'Local control service is not reachable.');
  } finally {
    busy = false;
    syncControls();
    setTimeout(poll, 350);
  }
}

els.previous.addEventListener('click', () => command('/api/previous', 'POST'));
els.next.addEventListener('click', () => command('/api/next', 'POST'));
els.playPause.addEventListener('click', () => command(current.playing ? '/api/pause' : '/api/play', 'PUT', !current.playing));
els.repeat.addEventListener('click', () => command(`/api/repeat?state=${current.repeat_state === 'off' ? 'context' : 'off'}`, 'PUT'));
els.seekBar.addEventListener('input', () => { seeking = true; displayProgress(); });
els.seekBar.addEventListener('change', () => {
  const position = Number(els.seekBar.value);
  current.progress_ms = position;
  current.received_at = performance.now();
  seeking = false;
  command(`/api/seek?position_ms=${Math.round(position)}`, 'PUT');
});
els.seekBar.addEventListener('pointercancel', () => { seeking = false; displayProgress(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) playbackAvailable = false;
  syncReels();
  if (!document.hidden) poll();
});
syncControls();
poll();
setInterval(poll, 1500);
setInterval(displayProgress, 250);
