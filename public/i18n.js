// Interface texts. English is the default; Polish is used when the browser is set to Polish
// or when picked by hand (remembered in localStorage).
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
    'lang.label': 'Language',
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
  pl: {
    'title': 'GMLT — Genshin Map Location Tracker',
    'heading': 'Map Location Tracker',
    'map.aria': 'Mapa',
    'map.ariaNamed': 'Mapa: {name}',
    'map.label': 'Mapa',
    'map.loading': 'Wczytuję mapę {name}…',
    'map.missing': 'Brak danych mapy {name} — uruchom: npm run setup',
    'status.loading': 'Ładowanie mapy…',
    'status.idle': 'Udostępnij okno gry, żeby zacząć.',
    'status.demo': 'Tryb demo: symulowany ekran gry.',
    'status.scanning': 'Szukam pozycji…',
    'status.locked': 'Śledzę pozycję',
    'status.held': 'Słabe dopasowanie — trzymam ostatnią pozycję',
    'status.lost': 'Nie widzę minimapy lub nie rozpoznaję miejsca',
    'status.blank': 'Minimapa bez szczegółów (wnętrze lub domena) — trzymam ostatnią pozycję',
    'status.hidden': 'Minimapa niewidoczna — trzymam ostatnią pozycję',
    'status.waiting': 'Minimapa niewidoczna — czekam, aż się pojawi',
    'status.error': 'Błąd: {message}',
    'status.captureFailed': 'Nie udało się przechwycić ekranu: {message}',
    'btn.share': 'Udostępnij ekran gry',
    'btn.stop': 'Zatrzymaj',
    'btn.demo': 'Start demo',
    'btn.rescan': 'Szukaj od nowa',
    'btn.clearArea': 'Wyczyść zaznaczony obszar',
    'follow': 'Podążaj za graczem',
    'info.score': 'Dopasowanie',
    'info.pos': 'Pozycja (mapa)',
    'info.game': 'Pozycja (HoYoLAB)',
    'info.level': 'Poziom',
    'level.surface': 'powierzchnia',
    'level.underground': 'podziemia',
    'cal.summary': 'Kalibracja minimapy',
    'cal.preview': 'Podgląd wycinka minimapy',
    'cal.layout': 'Sterowanie',
    'cal.keyboard': 'Klawiatura i mysz',
    'cal.controller': 'Kontroler',
    'cal.dx': 'Przesunięcie X',
    'cal.dy': 'Przesunięcie Y',
    'cal.scale': 'Skala',
    'ext.on': 'Rozszerzenie przeglądarki połączone (v{version})',
    'ext.off': 'Nie wykryto rozszerzenia przeglądarki.',
    'ext.get': 'Zainstaluj je',
    'ext.why': 'Pokazuje Twoją pozycję na interaktywnej mapie.',
    'lang.label': 'Język',
    'hint':
      'Przeciąganie przesuwa mapę, kółko myszy przybliża. <strong>Shift + przeciągnięcie</strong> rysuje koło ' +
      '„jestem gdzieś tutaj” — tracker szuka wtedy tylko wśród teleportów w kole. <strong>Shift + klik</strong> ' +
      'wskazuje dokładne miejsce (także w jaskini, do której wszedłeś pieszo). Pozycję od zera tracker znajduje sam ' +
      'wszędzie tam, gdzie na minimapie widać teleport, statuę albo domenę (także z innego poziomu podziemi). ' +
      'Minimapa w grze musi być zablokowana na północ (ustawienie domyślne). Mapę wybierasz na stronie z interaktywną ' +
      'mapą — ta strona przełącza się sama (ręcznie: pole „Mapa”).',
    'privacy':
      'Wszystko działa w Twojej przeglądarce: obraz ekranu jest analizowany na Twoim komputerze i nigdzie nie jest ' +
      'wysyłany. Nieoficjalne narzędzie fanowskie, niezwiązane z HoYoverse.',
    'source': 'Kod źródłowy',
  },
};

export const LANGS = { en: 'English', pl: 'Polski' };
const KEY = 'gmlt.lang';

function pick() {
  let saved = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch {}
  if (saved && Object.hasOwn(STRINGS, saved)) return saved;
  return (navigator.language || '').toLowerCase().startsWith('pl') ? 'pl' : 'en';
}

export const lang = pick();

/** Text for a key; {name} placeholders are filled from vars. */
export function t(key, vars = {}) {
  const text = STRINGS[lang][key] ?? STRINGS.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (whole, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : whole));
}

export function setLang(next) {
  if (!Object.hasOwn(STRINGS, next) || next === lang) return;
  try {
    localStorage.setItem(KEY, next);
  } catch {}
  location.reload();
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
