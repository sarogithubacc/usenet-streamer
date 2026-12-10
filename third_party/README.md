# Vendored components

## nuvio-usenet-engine

Source: https://github.com/NuvioMedia/nuvio-usenet-engine at commit
`b10299213fa8d9c04bd54c1c7db3250b98ea6d39` (branch `main` when vendored).

License: GNU GPL-3.0 (see `nuvio-usenet-engine/LICENSE`); components retain
their own licenses — see `nuvio-usenet-engine/NOTICE.md` and
`nuvio-usenet-engine/licenses/`. This project's core is already AGPL-3.0
derivative work (see `../NOTICE`); preserve all upstream notices when
redistributing.

The engine is built in the Dockerfile `enginebuild` stage into
`/usr/local/bin/nuvio-usenet` and run as a loopback sidecar by
`src/nuvio-engine.ts` when `USE_NUVIO_ENGINE=1`.

To update: clone the upstream repo at the new commit and replace
`nuvio-usenet-engine/` (excluding `.git`), then update the commit hash above
and re-run `go/scripts/nuvio-smoke.sh` plus `test/nuvio-engine.mjs`.
