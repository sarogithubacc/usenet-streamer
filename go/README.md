# Go rewrite prototype (branch `rewrite/go`)

Experiments only — production remains the TypeScript app on `main`. This
directory records (a) a clean-room hot-path prototype and its gate numbers,
and (b) the evaluation of the reference engine we should build on instead of
reinventing: [NuvioMedia/nuvio-usenet-engine](https://github.com/NuvioMedia/nuvio-usenet-engine).

## Clean-room prototype (`cmd/bench`, `internal/yenc`, `internal/nntp`)

Sequential NNTP `BODY` fetch + yEnc decode mirroring `decodeArticle` in
`src/usenet/pool/yenc.ts` (header parse, raw-slice dot-unstuff decode,
`=yend size=/pcrc32=` verification). `cmd/mockserver` serves the same article
shape as `test/e2e.mjs` for tests/smoke runs.

Gate measurements on this host (Xeon E5-2680 v2, 2 vCPU):

| Measurement | Result |
|---|---|
| Go scalar decode, single thread (`BenchmarkDecode`) | 211.73 MB/s |
| Go chunked decode (scan to next special byte, then bulk transform) | 250.37 MB/s, 0 allocs |
| Node `yencode.decodeTo` on the *same* 90 MB encoded input | 2524.3 MiB/s, CRC32 verified (`2bf293dd`) |
| Go loopback fetch+decode+verify vs mock (240×750 KB, 4 workers, `GOMAXPROCS=2`) | 208.0 MiB/s, byte-exact |

Conclusion: correctness is easy to match, but a pure-Go scalar decoder is
~10× slower than the SIMD native one (at a 40 MB/s provider feed that's
~16% of one core vs ~2%). Reimplementing yEnc/archive handling from scratch
is the wrong spend — see the reference engine below, which already vendors
SIMD RapidYenc.

## Reference engine: NuvioMedia/nuvio-usenet-engine

Pinned for evaluation: `b10299213fa8d9c04bd54c1c7db3250b98ea6d39` (`main`).

- Go sidecar built for NuvioTV: reads a JSON bootstrap on stdin
  (`token`, `memoryMiB`, `nzbCacheDir`), binds `127.0.0.1` on a random port,
  prints `{"protocol":1,"port":N}` on stdout; stdin EOF shuts it down.
- Control API (bearer token): `POST /sessions` with
  `{nzbUrl, servers: ["nntp(s)://user:pass@host:port/<connections>?priority=N"],
  headers, selection{fileIdx,season,episode,fileMustInclude}, config{profile,…}}`
  → `{id, path: "/stream/<id>/<filename>", filename, size, subtitles, startup}`.
  `GET` the capability path for HTTP Range streaming; `DELETE /sessions/<id>`
  returns per-provider stats (articles, bytes, missing, errors, TTFB by
  server index — never host/account).
- Internals: pipelined NNTP pool (`javi11/nntppool`, MIT, vendored with local
  fixes), SIMD yEnc via vendored `rapidyenc` CGO wrapper + public-domain
  RapidYenc kernels, lazy RAR handling (own parser; no decompression),
  7z header parsing (`javi11/sevenzip`, BSD), PAR2 name recovery, damaged-NZB
  hole filling, disc/UDF + episode selection, subtitles, binary NZB cache
  with hints, bounded in-memory article cache. ~23k lines of Go (excl.
  `third_party`), extensive tests.
- License: **GPL-3.0** for the engine itself; components MIT/BSD/CC0/MPL-2.0
  (see its `NOTICE.md` + `licenses/`). This repo is already an AGPL-3.0
  derivative (see `../NOTICE`, AIOStreams-derived core), so notices and
  source-availability obligations apply either way — preserve the engine's
  `LICENSE`, `NOTICE.md`, `licenses/` and `third_party/` notices verbatim if
  vendored.

Verified here:

- Build: `golang:1.27-bookworm` (Go 1.27.5, gcc present) +
  `CGO_ENABLED=1 go build -trimpath ./cmd/nuvio-usenet` → 15.7 MB binary.
- Smoke: `scripts/nuvio-smoke.sh` in this directory clones the pinned
  engine, builds it, opens a session against `cmd/mockserver` (mock NNTP +
  NZB over HTTP), and verifies: session open response, full GET byte-exact
  (SHA-256 of 2,345,678-byte payload), `Range` 206 slice-exact, `DELETE`
  provider stats. Reproduce:

  ```sh
  docker run --rm -v "$PWD/go:/src" -v /tmp/nuvio-smoke:/work -w /src \
    golang:1.27-bookworm bash /src/scripts/nuvio-smoke.sh
  ```

## Integration status

Implemented on this branch behind `USE_NUVIO_ENGINE=1` (off by default):

1. Engine vendored pinned at `third_party/nuvio-usenet-engine/` (see
   `third_party/README.md` for provenance/licenses); Dockerfile
   `enginebuild` stage (Go 1.27 + CGO) builds `/usr/local/bin/nuvio-usenet`
   into the runtime image.
2. Shell adapter (`src/nuvio-engine.ts`): Node spawns the engine child with
   a per-boot token on stdin (`nzbCacheDir=<data>/nzb-cache`), tracks the
   readiness port, and respawns after crashes. `/play` opens engine sessions
   first (providers -> server URLs with priority/allowance; config:
   throughput profile, fast NZB fetch, NZB cache, hole filling 50/4) and
   stores `hash -> {engineId, enginePath}`; the engine fetches the NZB from
   the shell's loopback cache route (`/internal/nzb/<hash>.nzb`, token-gated)
   rather than re-hitting the indexer. `/stream/<hash>/...`
   reverse-proxies Range requests to the engine capability path. Any engine
   failure logs once and falls back to the built-in TS engine for that
   release; session close/expiry issues engine `DELETE`.
3. Verified in the built image: `test/nuvio-engine.mjs` (byte-exact full +
   range through the proxy, session close) plus the existing suites
   (`e2e`, `nntp-stall`, `stats-store`, `no-provider`) all pass with the
   flag off. CI builds the image and runs the nuvio smoke inside it.

## Full Go shell (`cmd/server`, milestone 1)

The end goal is Go for everything: the TS shell is replaced by
`cmd/server`, which spawns the same Nuvio engine sidecar internally.
This implements, compatibly with the TS state formats in the same DATA_DIR:

- config load/save (`config.json`, env provider seed, key persistence)
- NZB fetch with the TS retry/cache policy + disk cache layout, NZB parse
  and the TS SHA-1 content hash (sorted de-duplicated message IDs)
- dead-release blocklist (`cache/state/blocked/<sha256(url)>.json`, 7d TTL)
- access-key auth (`?key=` or `/<key>/` prefix), addon `manifest.json`
- `/play` candidate failover (422 -> blocklist + next candidate) and
  `/stream/<hash>/...` Range proxy to the engine, loopback NZB serving,
  session close/reaper, static React UI serving, `/healthz`
- stats store: schema-identical SQLite (`daily_stats` rollups,
  `recent_sessions`, `activity`), activity ring with TS scrubbing/retention,
  `/api/stats` (tiles/streams/providers/sessions/cache/pool/totals/
  bandwidth/system/version/recentLogs), `/api/activity` (+clear),
  `/api/sessions`; counters track proxy-served bytes live and fold engine
  per-provider reports (articles/bytes/errors) in at session close
- engine client (`internal/engineclient`) mirroring `src/nuvio-engine.ts`
- indexer search (`searchAllDetailed` with per-indexer errors and
  title+size dedupe, Newznab XML incl. enclosure/attr sizes, caps probe)
  and `findStreams` (Cinemeta lookup, tvsearch/movie-by-imdb with
  title-query fallbacks, `resOf` scoring)
- multi-indexer aggregation: normalized result schema (GUID/NZBID/infohash,
  grabs, publish date, parsed resolution/codec/group/season/episode,
  fetch latency), parallel fetch with per-indexer/global timeouts, early
  exit and per-indexer outcomes (ok/empty/error/timeout/cut_off/disabled),
  deterministic merge/dedupe (trustworthy GUID, then normalized title +
  release attributes + size tolerance; losers kept as failover variants
  and offered first in play tokens), ranked ordering with deterministic
  tie-breakers, and balanced display (per-indexer cap + fill pass;
  stream route auto-balances across indexers present)
- Stremio `/stream/:type/:id.json`: size filter, resolution sort,
  blocklist filtering, play tokens carrying up to 5 fallbacks plus series
  season/episode selection (passed to the engine session open)
- listing pre-check: order-preserving 8-segment sample, STAT fan-out over
  all providers (plain + TLS NNTP), conservative dead rule (>=3 definitive
  answers, full sample absent), verdict store with TS TTLs (ok 6h / dead
  12h / unknown 10m), inline checks for the first `PRECHECK_SYNC`
  uncached candidates under `PRECHECK_BUDGET_MS`, background pump for the
  rest (bounded, de-duplicated)
- settings APIs: `GET /api/config` (publicCfg with secrets masked),
  `POST /api/save` (settings/provider/indexer with TS validation,
  clamping, password/apiKey preservation on update, session reset on
  provider changes, persisted to the same `config.json`),
  `POST /api/delete`, `POST /api/test` (provider AUTHINFO flow and
  indexer caps probe with TS messages; 422 + activity on failure),
  dashboard `GET /api/search` (501 without indexers, 502 when all fail),
  and `GET /api/add`
- Docker packaging: `shellbuild` stage (Go 1.27 + CGO for SQLite) builds
  `/usr/local/bin/usenet-go` into a slim Go-only runtime image (no Node);
  the container entrypoint execs it directly. The former TS shell has been
  removed from the repo (git history retains it pre-cutover).

Verified: `go test ./...` (config, hash vector, blocklist, provider URL
escaping, stats round-trip/persistence, activity scrub/seed, sampler,
indexer XML/dedupe/caps, Cinemeta flow, precheck verdict rules, verdict
store, play-token selection, settings save/delete masking + persistence,
provider/indexer tests, search), `scripts/shell-smoke.sh` (mock NNTP ->
Go shell -> engine, full + Range byte-exact, stats/activity assertions,
stream route with a dead candidate filtered by the pre-check, config
masking, indexer test and search), and `test/go-shell.mjs` inside the
built image (Go shell binary spawned against mock NNTP/NZB: play, full +
Range byte-exact, stats counters, config masking, session close).

Caveat: the Go shell has no TS-engine fallback: engine open failures
abort the play request (422 candidates still fail over via the blocklist).

Remaining: deploy behind the flag and A/B with `usenet-bench.py` titles
(click-to-byte, seek, stalls, CPU/GiB) before making it default; finish
the Go shell milestones above and cut over when parity is proven. Open
questions: NZB fetch for signed indexer URLs (engine
preserves addon URLs/headers and can gzip - verify against real indexers),
selection mapping for series, `memoryMiB` sizing on this 3.8 GiB host, and
proxy overhead vs a Go shell.
