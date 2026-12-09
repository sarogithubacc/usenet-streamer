# Usenet Streaming

Usenet streamer with a web UI and a Stremio addon: NZB -> NNTP (pipelined, multi-connection) -> yEnc / archive parsing -> HTTP Range.
Core extracted/adapted from AIOStreams' built-in engine (see NOTICE).

    docker compose up -d --build
    docker compose logs mystreamer      # shows your access key and the UI link

1. Open `http://HOST:8787/?key=KEY`, go to **Setup**, add your Usenet provider and indexer(s), press Test on each.
   Providers and indexers can be edited later; leave the password/API-key field blank to keep the stored secret.
2. Copy the addon link from Setup and add it in Stremio. Stremio needs https for remote servers,
   so put the container behind your reverse proxy (set `BASE_URL` if the proxy hides the public address).

Settings live in the `data` volume (`/data/config.json`, `/data/stats.db`, also the segment cache). Keep the access key private: the addon link contains it.

## Supported
- Plain video NZBs (`.mkv`, `.mp4`, `.m4v`, `.avi`, `.ts`, `.webm`, `.mov`, `.m2ts`).
- Stored RAR/7z archive NZBs streamed by random access (no full extract-to-disk). The archive is parsed, the main inner video is located, and byte ranges are served on demand.
- Raw numeric-split videos (`Movie.mkv.001..NNN`) joined into one seekable stream; obfuscated plain videos identified by container magic.
- PAR2 FileDescription recovery for obfuscated filenames and volume sets (no Reed-Solomon repair).
- Archive layouts and confirmed damage holes are cached, so replays skip header re-parsing and known-dead articles.
- Live dashboard: in-flight stream stats, download speed (current/peak/throughput), cache hit rate, and per-provider counters via `/api/stats`.
- Persisted history: daily download/serve totals (today, 7d, 30d, calendar month), cache-hit rollups, and recent plays survive restarts in `/data/stats.db`.
- Recent warnings card: an in-memory ring of the last warnings/errors (player aborts filtered, secrets scrubbed).
- Newznab indexers (NZBHydra2, Prowlarr and most direct indexers).
- Multiple NNTP providers with backup/failover, dead-release blocklisting, and candidate failover.
- HTTP Range playback, Stremio addon endpoints, and Setup/Test UI.

## Limitations / not yet
- Compressed/solid/unsupported archive layouts may be unstreamable; random-access streaming works best for stored archives.
- PAR2 Reed-Solomon repair is not implemented; small missing parts are zero-filled under strict caps, and PAR2 is used for filename recovery only.
- Dead releases are blocklisted after they fail, and listing STAT-samples each release and drops ones whose sampled articles are all absent (leading candidates inline under a short budget, the rest in the background). This catches missing articles; it does not prove a release is streamable, so unsupported layouts still fail at play.
- First open of an archive release may take longer while headers/fragments are parsed and initial segments are fetched.

## Test
    npm install --nodedir=/usr   # only if node-gyp can't download headers
    npx tsc && node test/e2e.mjs            # fake NNTP server and fake indexer; checks byte-exact ranges, Setup API, addon routes, stats
    node test/stats-store.mjs               # daily rollup increments, resets, and the 31-day month window
    node test/no-provider.mjs               # fresh install: dashboard stays up with zeroed live data

CI (`.github/workflows/ci.yml`) runs the backend type-check/build, the UI build, all three tests, and a production image build on every push and pull request.
