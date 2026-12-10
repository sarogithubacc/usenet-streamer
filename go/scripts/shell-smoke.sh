#!/usr/bin/env bash
# Smoke test for the Go shell (cmd/server): build the pinned Nuvio engine,
# serve a deterministic payload via cmd/mockserver (mock NNTP + NZB HTTP),
# then drive the Go shell's /play -> /stream/<hash>/... proxy and verify the
# full body (SHA-256) and a Range slice byte-exactly.
#
# Run inside golang:1.27 with this repo's go/ mounted at /src and a writable
# scratch dir at /work:
#
#   docker run --rm -v "$PWD/go:/src" -v /tmp/nuvio-smoke:/work -w /src \
#     golang:1.27-bookworm bash /src/scripts/shell-smoke.sh
set -u
PINNED_ENGINE=b10299213fa8d9c04bd54c1c7db3250b98ea6d39
cd /src || exit 1
mkdir -p /work
rm -f /work/smoke.json /work/full.bin /work/out.bin /work/play.headers
rm -rf /work/shell-data

if [ ! -x /work/nuvio-usenet ]; then
  echo "building nuvio-usenet-engine @$PINNED_ENGINE ..."
  rm -rf /work/engine-src
  git clone -q https://github.com/NuvioMedia/nuvio-usenet-engine.git /work/engine-src || exit 1
  (cd /work/engine-src && git checkout -q "$PINNED_ENGINE" \
    && CGO_ENABLED=1 go build -trimpath -o /work/nuvio-usenet ./cmd/nuvio-usenet) || exit 1
fi

go build -o /work/mockserver ./cmd/mockserver || exit 1
CGO_ENABLED=1 go build -o /work/go-shell ./cmd/server || exit 1

/work/mockserver -out /work/smoke.json > /work/mockserver.log 2>&1 &
MOCKPID=$!
for i in $(seq 1 60); do [ -s /work/smoke.json ] && break; sleep 0.25; done
NNTPADDR=$(python3 -c 'import json;print(json.load(open("/work/smoke.json"))["nntpAddr"])')
NZBURL=$(python3 -c 'import json;print(json.load(open("/work/smoke.json"))["nzbUrl"])')
NNTPPORT=${NNTPADDR##*:}
echo "mockserver nntp=$NNTPADDR nzb=$NZBURL"

mkdir -p /work/shell-data
DATA_DIR=/work/shell-data PORT=8792 KEY=shellsmokekey \
NNTP_HOST=127.0.0.1 NNTP_PORT=$NNTPPORT NNTP_TLS=0 NNTP_USER=u NNTP_PASS=p NNTP_CONNS=2 \
NUVIO_ENGINE_BIN=/work/nuvio-usenet \
/work/go-shell > /work/go-shell.log 2>&1 &
SHELLPID=$!
for i in $(seq 1 40); do curl -s http://127.0.0.1:8792/healthz >/dev/null 2>&1 && break; sleep 0.25; done
echo "--- healthz:"; curl -s http://127.0.0.1:8792/healthz; echo

curl -s -o /dev/null -D /work/play.headers -w 'play: status %{http_code}\n' \
  "http://127.0.0.1:8792/play?nzb=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "$NZBURL")&key=shellsmokekey"
LOC=$(grep -i '^location:' /work/play.headers | tr -d '\r' | sed 's/^[Ll]ocation: //')
echo "location: $LOC"
[ -n "$LOC" ] || { echo "no redirect"; cat /work/go-shell.log; exit 1; }

curl -s -o /work/full.bin "http://127.0.0.1:8792$LOC" -w 'full: status %{http_code} bytes %{size_download}\n'
curl -s -o /work/out.bin -H "Range: bytes=1000000-1000999" "http://127.0.0.1:8792$LOC" -w 'range: status %{http_code} bytes %{size_download}\n'
python3 - <<'PY'
import json, hashlib, sys
meta = json.load(open("/work/smoke.json"))
data = open("/work/full.bin", "rb").read()
sha_ok = hashlib.sha256(data).hexdigest() == meta["sha256"]
range_ok = open("/work/out.bin", "rb").read() == data[1000000:1001000]
print("full_len", len(data), "expected", meta["size"], "sha_ok", sha_ok, "range_ok", range_ok)
sys.exit(0 if (sha_ok and range_ok and len(data) == meta["size"]) else 1)
PY
STATUS=$?
python3 - <<'PY'
import json, urllib.request
base = "http://127.0.0.1:8792"
def get(p):
    with urllib.request.urlopen(base + p, timeout=10) as r:
        return json.load(r)
stats = get("/api/stats?key=shellsmokekey")
assert stats["providersConfigured"] is True
assert any(s["filename"].endswith(".mkv") for s in stats["sessions"]), stats["sessions"]
assert stats["totals"]["streamsOpened"] >= 1, stats["totals"]
assert stats["totals"]["bytesServed"] > 0, stats["totals"]
assert stats["system"]["cpu"]["cores"] >= 1 and "bandwidth" in stats
act = get("/api/activity?range=24h&key=shellsmokekey")
assert any("nuvio engine" in e["msg"] for e in act["entries"]), act["entries"][:3]
print("stats/activity checks ok; totals =", stats["totals"])
PY
S2=$?
if [ $S2 -ne 0 ]; then STATUS=$S2; fi
echo "--- go-shell.log:"; cat /work/go-shell.log
kill $SHELLPID $MOCKPID 2>/dev/null || true
exit $STATUS
