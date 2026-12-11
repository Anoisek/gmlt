// Shared settings: loaded by the service worker (importScripts) and before each content script.
const GMLT = {
  // Public tracker page (linked from the map site when the tracker is not running).
  TRACKER_URL: 'https://gmlt.anois.workers.dev/',
  // Origins allowed to act as the tracker page. localhost is for running the page yourself (npm start).
  TRACKER_ORIGINS: ['https://gmlt.anois.workers.dev', 'http://localhost:5173'],
  // The interactive map site the player marker is drawn on.
  SITE_ORIGIN: 'https://genshin-impact-map.appsample.com',
  SITE_URL: 'https://genshin-impact-map.appsample.com/',
  // Project page (help, source code) linked from the toolbar popup.
  REPO_URL: 'https://github.com/Anoisek/gmlt',
  // Map ids the tracker knows (folders in public/maps/<id>).
  MAPS: ['teyvat', 'enkanomiya', 'chasm', 'bygone-eras', 'sacred-mountain', 'temple-of-space', 'frost-moon'],

  // Only finite numbers and short strings ever cross from one site to the other.
  cleanPosition(p) {
    if (!p || typeof p !== 'object') return null;
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      x: num(p.x),
      y: num(p.y),
      value: num(p.value),
      state: typeof p.state === 'string' ? p.state.slice(0, 16) : '',
      floor: typeof p.floor === 'string' ? p.floor.slice(0, 80) : '',
      floorId: num(p.floorId),
      floorGroup: num(p.floorGroup),
      map: typeof p.map === 'string' && GMLT.MAPS.includes(p.map) ? p.map : '',
    };
  },
};
