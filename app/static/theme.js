const appearance = {
  modern: document.getElementById('themeModern'),
  cassette: document.getElementById('themeCassette'),
};
const themeStorageKey = 'spotify-player-theme';

function applyTheme(value, persist = true) {
  const theme = value === 'cassette' ? 'cassette' : 'modern';
  document.body.setAttribute('data-theme', theme);
  for (const [name, button] of Object.entries(appearance)) {
    button.setAttribute('aria-pressed', String(name === theme));
  }
  if (persist) {
    try { localStorage.setItem(themeStorageKey, theme); } catch { /* Storage may be unavailable in private sessions. */ }
  }
}

for (const [name, button] of Object.entries(appearance)) {
  button.addEventListener('click', () => applyTheme(name));
}
let savedTheme = 'modern';
try { savedTheme = localStorage.getItem(themeStorageKey) || 'modern'; } catch { /* Keep the default view. */ }
applyTheme(savedTheme, false);
