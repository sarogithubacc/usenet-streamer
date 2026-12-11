# Usenet Streaming

Usenet streamer with a web UI and a Stremio addon, implemented in Go:
NZB -> NNTP (pipelined, multi-connection) -> yEnc / archive parsing -> HTTP Range.

    docker compose up -d --build

1. Open `http://HOST:8787/?key=KEY`, go to **Setup**, add your Usenet provider and indexer(s), press Test on each.
   Providers and indexers can be edited later; leave the password/API-key field blank to keep the stored secret.
2. Copy the addon link from Setup and add it in Stremio. Stremio needs https for remote servers,
   so put the container behind your reverse proxy (set `BASE_URL` if the proxy hides the public address).

Settings live in the `data` volume (`/data/config.json`, `/data/stats.db`, caches under `/data/cache`).
Keep the access key private: the addon link contains it.

## Architecture

- `go/cmd/server` — the Go shell: config, NZB fetch/cache, indexer search
  (Newznab), Cinemeta stream lookup, listing pre-check (STAT sampling),
  dead-release blocklist, the Stremio addon routes, the dashboard APIs
  (`/api/stats`, `/api/activity`, `/api/config`, `/api/save`, `/api/test`,
  `/api/search`), static React UI serving, a disk block cache for repeat
  plays, and the SQLite stats store (daily rollups, recent sessions,
  activity log — schema-compatible with the former TS shell).
- `third_party/nuvio-usenet-engine` — vendored Go streaming engine
  (GPL-3.0, see `third_party/README.md`): pipelined NNTP pool, SIMD yEnc,
  lazy RAR/7z archive handling, PAR2 name recovery, hole filling. The
  shell spawns it as a loopback sidecar and proxies byte ranges to its
  session capability URLs.
- `ui/` — React dashboard frontend, built at image-build time to static
  assets (`ui-dist`); no Node runtime in the production image.

## Supported

- Plain video NZBs (`.mkv`, `.mp4`, `.m4v`, `.avi`, `.ts`, `.webm`, `.mov`, `.m2ts`).
- Stored RAR/7z archive NZBs streamed by random access (no full extract-to-disk).
- Raw numeric-split videos joined into one seekable stream; obfuscated plain videos identified by container magic.
- PAR2 FileDescription recovery for obfuscated filenames and volume sets (no Reed-Solomon repair).
- Damaged releases zero-filled under strict caps; confirmed holes cached so replays skip known-dead articles.
- Live dashboard: stream tiles with rates, per-provider counters from engine
  diagnostics, daily bandwidth totals (today/7d/30d/month), cache stats,
  recent sessions and a scrubbed activity feed, all persisted in `/data/stats.db`.
- Newznab indexers (NZBHydra2, Prowlarr and most direct indexers), including
  indexers whose movie search only supports title queries (per-indexer fallback).
- Multiple NNTP providers with backup/failover, dead-release blocklisting,
  candidate failover, and listing STAT pre-checks.
- HTTP Range playback, Stremio addon endpoints, and Setup/Test UI.

## Limitations

- Compressed/solid/unsupported archive layouts may be unstreamable; random-access streaming works best for stored archives.
- PAR2 Reed-Solomon repair is not implemented; small missing parts are zero-filled under strict caps.
- The listing pre-check catches missing articles; it does not prove a release is streamable.
- First play of a release from an indexer that throttles Go TLS clients can be slow while its NZB downloads; it is cached afterwards.
- Indexers rate-limit NZB downloads hard: a long `Retry-After` lockout makes uncached releases fail fast by design until the window passes.

## Configuration (environment)

`PORT` (8787), `DATA_DIR` (/data), `CACHE_DIR` (DATA_DIR/cache),
`KEY` (access key override), `NNTP_HOST/PORT/TLS/USER/PASS/CONNS` (seed a
provider when none is configured), `CINEMETA_URL`, `BASE_URL`,
`PRECHECK`/`PRECHECK_SYNC`/`PRECHECK_BUDGET_MS`/`PRECHECK_BACKGROUND`,
`BLOCK_CACHE_MB` (default 2048), `NUVIO_ENGINE_BIN`, `NUVIO_ENGINE_MEMORY_MIB`,
`PUBLIC_DIR_REACT`.

Advanced search tuning lives in `config.json` and is backward compatible
(all optional, zero values use defaults): per-indexer `timeoutMs`,
`priority`, `enabled`; settings `searchTimeoutMs` (global budget),
`indexerTimeoutMs`, `maxPerIndexer` (display cap per indexer; stream route
auto-balances when unset), and `dedupSizeTolerancePct` (smart-dedupe size
tolerance, default 1%). Duplicate releases are merged into one canonical
result (deterministic winner by indexer priority/completeness/age) with
alternate download sources retained as variants for play-time failover;
`GET /api/search?diag=1` returns per-indexer outcomes alongside hits.

## Test

    cd go && CGO_ENABLED=1 go test ./...
    docker run --rm -v "$PWD/go:/src" -v /tmp/nuvio-smoke:/work -w /src \
      golang:1.27-bookworm bash /src/scripts/shell-smoke.sh

The smoke script builds the vendored engine and runs the Go shell against a
mock NNTP/NZB/Cinemeta/indexer stack, verifying byte-exact streams, the
stream route (including dead-candidate filtering), stats and settings APIs.
