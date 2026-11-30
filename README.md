<div align="center">

# OpenRadio

**A 24/7 live web radio where everyone hears the same moment, powered by nothing but a clock.**

![Zero Backend](https://img.shields.io/badge/Zero-Backend-2ea44f?style=flat-square)
![Vanilla JS](https://img.shields.io/badge/Vanilla-JS-f7df1e?style=flat-square&logo=javascript&logoColor=black)
![Cloudflare Pages](https://img.shields.io/badge/Cloudflare-Pages-f38020?style=flat-square&logo=cloudflare&logoColor=white)
![Cloudflare R2](https://img.shields.io/badge/Cloudflare-R2-f38020?style=flat-square&logo=cloudflare&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)

</div>

---

## Overview

OpenRadio is a dependency-free, client-side static radio player template. Everything runs in the browser: no backend, no framework, no database.

### How it works

Each station is a single long audio file. Instead of streaming from a server, every browser works out *where the broadcast should be right now* from the wall clock and jumps to that point. Two listeners who open the page at different moments land on the same second of the same track, the same way two people tuning an FM dial would.

The trick is a modulo: take the current Unix time, add a per-station offset, and wrap it around the broadcast length. When the file ends, the clock simply wraps back to the start, so the station loops forever.

```javascript
position = ((Date.now() / 1000) + station.offset) % station.duration
```

- `station.duration` is the full broadcast length in seconds.
- `station.offset` shifts each station to a different live point.
- The browser-reported duration may override the manifest only when it is finite, positive, and differs by more than two seconds.
- Drift checks and foreground recovery keep playback near the live position without exposing a seekable timeline.

## Architecture

```text
                    ┌──────────────────────────────────────┐
                    │              Listener's browser      │
                    │                                      │
                    │   Date.now() ──► modulo engine       │
                    │   (wall clock)   (app.js)            │
                    │                    │                 │
                    │                    ▼                 │
                    │           live position (seconds)    │
                    └───────┬────────────────────┬─────────┘
                            │                    │
              1. load app   │                    │  2. HTTP Range request
              + manifests   │                    │     at live position
                            ▼                    ▼
              ┌───────────────────────┐  ┌───────────────────────────┐
              │   Cloudflare Pages    │  │       Cloudflare R2       │
              │  (static frontend)    │  │  (byte-range audio host)  │
              │                       │  │                           │
              │  index.html           │  │  station-1.webm           │
              │  app.js, style.css    │  │  station-2.webm           │
              │  stations.json        │  │  station-3.webm           │
              │  tracklists.json      │  │  audio/webm + CORS        │
              │  covers/              │  │                           │
              └───────────────────────┘  └───────────────────────────┘

        No origin server  ·  No database  ·  No stream relay  ·  No sync service
```

Nothing coordinates listeners. Sync is a pure function of the clock, so there is no server to scale, pay for, or keep alive: static files from Pages, byte ranges from R2.

### Files

| Path | Purpose |
| --- | --- |
| `index.html` | Player shell. |
| `style.css` | Responsive radio interface. |
| `app.js` | Live-offset engine, ticker, Media Session, and recovery logic. |
| `stations.json` | Active demo station manifest. |
| `stations.example.json` | Schema reference with the same demo records. |
| `tracklists.json` | Optional track titles keyed by station id. |
| `covers/` | Local SVG demo artwork. |
| `_headers` | Cache and security headers for Cloudflare Pages. |
| `scripts/build-pages.js` | Builds the deployable `pages-dist/` folder. |
| `scripts/extract-tracklists.js` | Optional metadata-to-tracklist utility. |

## Quick Start (Local)

Serve the template over HTTP rather than opening the HTML directly:

```bash
python -m http.server 5500
```

or:

```bash
npx serve .
```

Open `http://localhost:5500` (or the port printed by your server).

## Configuration

### `stations.json`

An array of station records:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | number | Stable numeric station id. |
| `name` | string | Display name. |
| `audio` | string | Absolute HTTPS URL for a WebM audio file. |
| `cover` | string | Relative path such as `./covers/name.svg`. |
| `duration` | number | Full broadcast length in seconds. |
| `offset` | number | Live-position offset in seconds. |

```json
{"id": 1, "name": "Midnight Lo-Fi", "audio": "https://example.com/audio/midnight-lo-fi.webm", "cover": "./covers/midnight-lofi.svg", "duration": 3600, "offset": 0}
```

The included demo uses three generic stations and placeholder URLs. Replace them with your own user-owned audio, duration, and offset values before deploying. `stations.example.json` contains the same demo records as a documented schema reference.

### `tracklists.json`

Keyed by station id. Each value is an array of `{ "start": <seconds>, "title": "<title>" }` records sorted by `start`.

```json
{"1": [{"start": 0, "title": "Night Drive Intro"}, {"start": 900, "title": "Neon Rain"}]}
```

The live ticker resolves the last track whose `start` is at or before the current live offset. A station with no tracks, or no matching start, displays `Live Broadcast` while the station name remains visible. Track metadata never becomes a user-facing timeline.

#### Optional: extract tracklists from metadata

If you keep yt-dlp-style `.info.json` files beside your media, you can generate tracklists:

```bash
node scripts/extract-tracklists.js [audioDir] [stations.json] [tracklists.json]
```

The utility reads chapter metadata or HH:MM:SS / MM:SS timestamp lines from descriptions. It never modifies audio and leaves `tracklists.json` untouched when no metadata is found.

### Covers and licensing

The included SVG covers are original demo artwork. Replace them with your own SVG, JPG, or PNG covers and keep the relative `./covers/...` references in the manifest. Only use artwork you own or that is properly licensed for your deployment.

## Deployment: Cloudflare Pages & R2

### 1. Host audio on R2 (or another object store)

Each station can point to a large WebM file on a user-controlled HTTPS object host, such as a Cloudflare R2 bucket or another CDN/object store. Configure:

- Public access or a custom domain for the object host.
- `audio/webm` as the media MIME type.
- CORS for `GET` and `HEAD`, with `Range` allowed and `Content-Range`/`Accept-Ranges` exposed where needed.
- Byte-range support so browsers can seek within the media.

Use placeholder URLs such as `https://example.com/audio/station-1.webm`. No audio is bundled with this template. Never commit private credentials.

### 2. Build the static site

```bash
node scripts/build-pages.js
```

### 3. Deploy to Pages

Upload the generated `pages-dist/` folder with Cloudflare Pages → **Create a new deployment** → **Direct Upload**. The `_headers` file supplies no-cache behavior for JSON manifests and long-lived caching for covers.

## Hardware & Lockscreen Media Session

Where supported, the player exposes play, pause, previous, next, and seek actions to lockscreen and Bluetooth controls.

- Seek actions snap back to the current live position, so the broadcast cannot be scrubbed off its sync point.
- Metadata uses the current track title (or station name), the station name as artist, `OpenRadio` as album, and the station cover.

## License

MIT. See `LICENSE`.