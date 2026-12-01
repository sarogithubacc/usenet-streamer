# mystreamer

Minimal Usenet streamer: NZB -> NNTP (pipelined, multi-connection) -> yEnc decode -> HTTP Range.
Core extracted from AIOStreams' built-in engine (see NOTICE).

    cp .env.example .env   # fill in provider details + KEY
    docker compose up -d --build        # build locally, or pull the prebuilt image (below)

Play: `http://HOST:8787/play?nzb=<url-encoded NZB URL>&key=KEY` (302 -> /stream/<hash>/<file>).
Open that URL in VLC/mpv/Stremio-as-external-player. Seeking works via Range requests.

## Supported
Releases with a plain .mkv/.mp4/.avi etc. Provider failover/backups are in the pool code but
only one provider is wired in `src/server.ts`.

## Not yet (see AIOStreams `pool/archive`, `pool/inspect`, `par2`)
RAR/7z (stored) streaming, PAR2 filename recovery for obfuscated posts, Stremio addon endpoints
(/manifest.json, /stream/...), Prowlarr search, dead-release blocklist.

## Test
    npm install --nodedir=/usr   # only if node-gyp can't download headers
    npx tsc && node test/e2e.mjs # spins up a fake NNTP server; checks byte-exact ranges

## Web UI
Open `http://HOST:8787/?key=KEY`. Search needs PROWLARR_URL/PROWLARR_KEY; the NZB link tab works without.

## Prebuilt Docker image
Pushing to `main` builds `ghcr.io/<you>/mystreamer:latest` (amd64 + arm64) via GitHub Actions.
Private repo means a private image, so log in once on the VPS with a token that has `read:packages`:

    echo TOKEN | docker login ghcr.io -u YOUR_GITHUB_USER --password-stdin
    GHCR_OWNER=your-github-user docker compose pull && GHCR_OWNER=your-github-user docker compose up -d

(Put `GHCR_OWNER=...` in `.env` too if you prefer.)
