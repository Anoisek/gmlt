# GMLT — Genshin Map Location Tracker

Shows where you are in the game, live, on an interactive map in your browser.

GMLT watches the minimap in a screen share of the game window, recognises the place by comparing it
with the world map, and puts a marker on [genshin-impact-map.appsample.com](https://genshin-impact-map.appsample.com/)
that follows you as you move — including underground floors.

- **Tracker page:** https://gmlt.anois.workers.dev/
- **Browser extension:** see [Install](#install)

> Unofficial fan tool. Not affiliated with, endorsed by or connected to HoYoverse / miHoYo or the
> appsample map site. Genshin Impact and its map artwork belong to HoYoverse.

## How it works

1. The tracker page asks you to share the game window (the browser's normal screen-share prompt).
2. A few times a second it crops the minimap from the shared picture and matches it against the map
   (OpenCV compiled to WebAssembly, running in a worker in your browser).
3. The browser extension passes the resulting position from the tracker tab to the map tab and draws
   the player marker there.

**Privacy:** everything happens on your computer. The screen capture is never uploaded, there is no
server, no account and no analytics. The extension only runs on the tracker page and on the map site,
and only relays the position (a few numbers) between those two tabs.

**It does not touch the game.** GMLT only looks at the picture of your screen, the same way a
streaming program does. It does not read game memory, inject anything or automate input. Whether any
third-party tool is acceptable is always the publisher's call, so use it at your own judgement.

## Install

You need a Chromium browser (Chrome, Edge, Brave…) version 116 or newer.

1. Download the extension zip from the [Releases](../../releases) page and unpack it
   (or use the `extension` folder of this repository).
2. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the
   unpacked folder.
3. Click the GMLT icon in the browser toolbar (pin it from the puzzle-piece menu) and choose
   **Open the tracker page**, then click **Share game screen** and choose the game window.
4. Open [the interactive map](https://genshin-impact-map.appsample.com/) in another tab or on a second
   monitor (the toolbar panel has a button for it too). Your marker appears on it.

Tips:

- Keep the in-game minimap locked to north (the default).
- Run the game in windowed or borderless mode so the browser can capture it.
- If the marker does not appear, hold **Shift** and drag a circle on the tracker page around the area
  you are in, or Shift-click the exact spot.
- Playing with a controller? Pick it in **Minimap calibration** — the minimap sits in a different place.

Supported maps: Teyvat, Enkanomiya, The Chasm: Underground Mines, Sea of Bygone Eras, Ancient Sacred
Mountain, Temple of Space, Frost Moon. On the smaller maps the tracker is deliberately cautious: it
would rather say "I don't know" than show a wrong place.

## Run it yourself

The tracker page is a static site; you can host it anywhere or run it locally.

```
npm install
npm run setup     # downloads the current map images from HoYoLAB and builds the search maps
npm start         # http://localhost:5173
```

On Windows you can simply double-click `start.bat`.

The extension already accepts `http://localhost:5173` as a tracker page. To use a different address,
change it in `extension/config.js` and `extension/manifest.json` (a non-https address also needs adding
to `safeTrackerUrl` in `extension/inject.js`).

Map images are not stored in this repository — `npm run setup` fetches them.

## Project layout

| Path | What it is |
| --- | --- |
| `public/` | The tracker page (`app.js`), the matching engine (`engine.js`), its worker and translations |
| `extension/` | The browser extension (Manifest V3) |
| `tools/setup.mjs` | Downloads maps and prepares everything the page needs |
| `tools/simulate.cjs`, `tools/locate.cjs` | Accuracy simulations and a single-frame locator for development |
| `server.mjs` | Tiny local static server |

## Contributing

Issues and pull requests are welcome. If you change the engine, please run the simulations
(`npm run sim:teleport`, `npm run sim:surface`, `npm run sim:floors`) and check that the number of
wrong positions has not gone up.

## License

[MIT](LICENSE) for the code in this repository.

Third-party: [OpenCV.js](https://github.com/TechStark/opencv-js) (Apache License 2.0) is installed
from npm and copied into `public/vendor` by the setup script.
