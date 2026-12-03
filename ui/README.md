# Usenet Streaming — React UI (MUI v6)

A clean React + TypeScript + [Material UI](https://mui.com/) frontend for the
Usenet Streamer backend. It talks to the same `/api/*` endpoints as the bundled
vanilla UI (`public/index.html`); nothing in the backend changes and **no
functionality is removed**.

## Stack

- **React 18** + **Vite 5** (2-tab UI: **Dashboard** + **Setup**)
- **Material UI (MUI) v6** (`@mui/material`, `@mui/icons-material`, Emotion)
- **MUI X Charts v7** — reactive live-throughput chart
- Strict TypeScript, `noUnusedLocals`, `noUnusedParameters`

## Structure

```
ui/
├─ index.html
├─ vite.config.ts            # dev proxy: /api -> 127.0.0.1:8787
├─ package.json
└─ src/
   ├─ main.tsx               # React root + ThemeProvider
   ├─ App.tsx                # 3-tab shell + reactive stats polling (2s)
   ├─ index.css              # brand palette + safe-area shell
   ├─ theme.tsx              # dark branded theme + ThemeProvider
   ├─ api/
   │  └─ client.ts           # typed API client; key auth; withKey()
   ├─ components/
   │  └─ LiveThroughput.tsx  # rolling MUI X Chart of download speed
   └─ pages/
      ├─ Dashboard.tsx       # live tiles, usenet activity, active streams,
      │                      # bandwidth, system+version, providers, recent, throughput
      └─ Setup.tsx           # addon, providers, indexers, inline test status
```

## Scripts

```sh
cd ui
npm install
npm run dev        # Vite dev server; proxies /api to 127.0.0.1:8787
npm run build      # tsc -b && vite build  -> ui/dist
npm run preview    # preview the production build
```

On a host without Node, build in Docker:

```sh
docker run --rm -v "$PWD:/app" -w /app node:22 \
  sh -c 'npm install && npm run build'
```

## Backend contract (unchanged)

- Auth: key read from `?key=` or `localStorage`, then appended to every request.
- `GET /api/stats` → `{ tiles, streams, providers, sessions, cache, pool, totals, system, version }`
- `GET /api/config`
- `POST /api/save`, `POST /api/delete`, `POST /api/test`
- Playback `/stream/<hash>/<filename>` (+ `key=`); `/play?...` redirect for Stremio.
- Playback (Streams inside Stremio) is unchanged; there is no in-app Watch tab.

## Coexistence / serving

This source is **not committed** until you say so, and it does **not** replace
or break the currently served `public/index.html`. To try it, run `npm run dev`
(proxying `/api` to your backend) or serve `ui/dist` statically behind the same
origin and add the access key as `?key=…`. Backend changes to serve `ui/dist`
can be added separately when you're ready.
