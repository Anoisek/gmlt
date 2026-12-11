// Interface texts, kept in one place. Add another language by adding a table next to `en`.
const STRINGS = {
  en: {
    'title': 'GMLT — Genshin Map Location Tracker',
    'heading': 'Map Location Tracker',
    'map.aria': 'Map',
    'map.ariaNamed': 'Map: {name}',
    'map.label': 'Map',
    'map.loading': 'Loading map {name}…',
    'map.missing': 'Map data for {name} is missing — run: npm run setup',
    'status.loading': 'Loading map…',
    'status.idle': 'Share the game window to start.',
    'status.demo': 'Demo mode: simulated game screen.',
    'status.scanning': 'Looking for your position…',
    'status.locked': 'Tracking your position',
    'status.held': 'Weak match — keeping the last position',
    'status.lost': 'Minimap not visible or place not recognised',
    'status.blank': 'Minimap has no detail (interior or domain) — keeping the last position',
    'status.hidden': 'Minimap not visible — keeping the last position',
    'status.waiting': 'Minimap not visible — waiting for it to appear',
    'status.error': 'Error: {message}',
    'status.captureFailed': 'Could not capture the screen: {message}',
    'btn.share': 'Share game screen',
    'btn.stop': 'Stop',
    'btn.demo': 'Start demo',
    'btn.rescan': 'Search again',
    'btn.clearArea': 'Clear selected area',
    'follow': 'Follow player',
    'info.score': 'Match',
    'info.pos': 'Position (map)',
    'info.game': 'Position (HoYoLAB)',
    'info.level': 'Level',
    'level.surface': 'surface',
    'level.underground': 'underground',
    'cal.summary': 'Minimap calibration',
    'cal.preview': 'Preview of the minimap crop',
    'cal.layout': 'Controls',
    'cal.keyboard': 'Keyboard and mouse',
    'cal.controller': 'Controller',
    'cal.dx': 'Offset X',
    'cal.dy': 'Offset Y',
    'cal.scale': 'Scale',
    'ext.on': 'Browser extension connected (v{version})',
    'ext.off': 'Browser extension not detected.',
    'ext.get': 'Install it',
    'ext.why': 'It shows your position on the interactive map.',
    'hint':
      'Drag to move the map, scroll to zoom. <strong>Shift + drag</strong> draws an “I am somewhere here” circle — ' +
      'the tracker then searches only among the teleports inside it. <strong>Shift + click</strong> points at an exact ' +
      'place (also inside a cave you walked into). From scratch, the tracker finds you wherever the minimap shows a ' +
      'teleport waypoint, a statue or a domain (also from another underground level). The in-game minimap must be ' +
      'locked to north (the default setting). Pick the map on the interactive map site — this page switches by itself ' +
      '(or by hand with the “Map” field).',
    'privacy':
      'Everything runs in your browser: the screen capture is analysed on your computer and is never uploaded. ' +
      'Unofficial fan tool, not affiliated with HoYoverse.',
    'source': 'Source code',
  },
};

export const lang = 'en';

/** Text for a key; {name} placeholders are filled from vars. */
export function t(key, vars = {}) {
  const text = STRINGS[lang][key] ?? STRINGS.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : whole));
}

/** Fills elements marked with data-i18n (text), data-i18n-html (own static markup), data-i18n-aria. */
export function applyI18n(root = document) {
  document.documentElement.lang = lang;
  document.title = t('title');
  for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  // Only the constant strings above go through innerHTML — never page or user data.
  for (const el of root.querySelectorAll('[data-i18n-html]')) el.innerHTML = STRINGS[lang][el.dataset.i18nHtml] ?? '';
  for (const el of root.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', t(el.dataset.i18nAria));
}
