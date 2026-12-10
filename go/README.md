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

## Recommended integration path (next steps, not yet implemented)

1. **Vendor the engine pinned** under `third_party/nuvio-usenet-engine/`
   (subtree copy at the pinned commit, license files intact). Add a
   Dockerfile stage (`golang:1.27-bookworm`, compiler toolchain) that builds
   `nuvio-usenet` into the runtime image alongside Node.
2. **Shell adapter first (TypeScript):** the Node server spawns the engine
   as a child in the same container (bootstrap token generated per boot,
   `nzbCacheDir=/data/nzb-cache`, readiness-port handshake, respawn on
   crash). `/play` opens an engine session — provider configs become
   `servers[]` URLs (`priority` = config order, path = `maxConnections`),
   candidate failover/blocklisting stays in the shell — and stores
   `hash → {engineId, enginePath}` in the existing session map. The
   `/stream/<hash>/…` route reverse-proxies Range requests to the engine
   capability path, preserving the public Stremio URL shape. Session close
   issues `DELETE` (provider stats can feed our counters by server index).
3. **Gate it:** feature flag (e.g. `USE_NUVIO_ENGINE=1`) with the current TS
   engine as fallback; A/B with `/tmp/opencode/usenet-bench.py` titles
   (click→byte, seek, stalls, CPU/GiB) before making it default. Keep the
   listing pre-check (STAT) shell-side during transition.
4. **Optional later:** rewrite the shell (dashboard/addon/stats) in Go
   around the same engine child, dropping Node entirely.

Open questions for step 2: NZB fetch for signed indexer URLs (engine
preserves addon URLs/headers and can gzip — verify against our indexers),
selection mapping for series (`season`/`episode` vs our current file pick),
`memoryMiB` sizing on this 3.8 GiB host, and whether shell-side proxying
costs enough to justify doing step 4 sooner.
