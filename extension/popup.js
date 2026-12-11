// Toolbar popup: shortcuts to the tracker page and the map, plus a quick look at what is running.
const TEXT = {
  en: {
    openTracker: 'Open the tracker page',
    showTracker: 'Go to the tracker page',
    openMap: 'Open the interactive map',
    showMap: 'Go to the interactive map',
    trackerOn: 'Tracker page is open',
    trackerOff: 'Tracker page is not open',
    mapOn: 'Interactive map is open',
    mapOff: 'Interactive map is not open',
    hint: 'On the tracker page click “Share game screen” and pick the game window. Your marker then appears on the map.',
    help: 'Help & source code',
  },
  pl: {
    openTracker: 'Otwórz stronę trackera',
    showTracker: 'Przejdź do strony trackera',
    openMap: 'Otwórz interaktywną mapę',
    showMap: 'Przejdź do interaktywnej mapy',
    trackerOn: 'Strona trackera jest otwarta',
    trackerOff: 'Strona trackera nie jest otwarta',
    mapOn: 'Interaktywna mapa jest otwarta',
    mapOff: 'Interaktywna mapa nie jest otwarta',
    hint: 'Na stronie trackera kliknij „Udostępnij ekran gry” i wybierz okno gry. Znacznik pojawi się wtedy na mapie.',
    help: 'Pomoc i kod źródłowy',
  },
};
const isPolish = (navigator.language || '').toLowerCase().startsWith('pl');
const T = TEXT[isPolish ? 'pl' : 'en'];
const $ = (id) => document.getElementById(id);

document.documentElement.lang = isPolish ? 'pl' : 'en';
$('hint').textContent = T.hint;
$('help').textContent = T.help;
$('help').href = GMLT.REPO_URL;
$('version').textContent = `v${chrome.runtime.getManifest().version}`;

function render(state) {
  const tracker = Boolean(state?.tracker);
  const site = Boolean(state?.site);
  $('openTracker').textContent = tracker ? T.showTracker : T.openTracker;
  $('openMap').textContent = site ? T.showMap : T.openMap;
  $('trackerState').textContent = tracker ? T.trackerOn : T.trackerOff;
  $('trackerState').dataset.on = String(tracker);
  $('mapState').textContent = site ? T.mapOn : T.mapOff;
  $('mapState').dataset.on = String(site);
}

async function ask(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    return null;
  }
}

async function open(role) {
  await ask({ type: 'open', role });
  window.close();
}

$('openTracker').addEventListener('click', () => open('tracker'));
$('openMap').addEventListener('click', () => open('site'));

// The background script may have just woken up and not yet heard from open pages — ask again shortly.
const refresh = () => ask({ type: 'state' }).then(render);
render(null);
refresh();
setTimeout(refresh, 1200);
setTimeout(refresh, 2800);
