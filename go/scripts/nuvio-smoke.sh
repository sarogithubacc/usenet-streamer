#!/usr/bin/env bash
# Smoke test: build the pinned NuvioMedia/nuvio-usenet-engine, open a session
# against this repo's mock NNTP/NZB server (cmd/mockserver), fetch the full
# stream and a Range, and verify bytes (SHA-256 + range slice).
#
# Run inside a golang:1.27 container with this repo's go/ mounted at /src and
# a writable scratch dir mounted at /work:
#
#   docker run --rm -v "$PWD/go:/src" -v /tmp/nuvio-smoke:/work -w /src \
#     golang:1.27-bookworm bash /src/scripts/nuvio-smoke.sh
set -u
PINNED_ENGINE=b10299213fa8d9c04bd54c1c7db3250b98ea6d39
TOKEN="0123456789abcdef0123456789abcdef0123456789abcdef"
cd /src || exit 1
mkdir -p /work/nzb-cache
rm -f /work/smoke.json /work/engine-ready.json /work/open.json /work/infifo /work/full.bin /work/out.bin

if [ ! -x /work/nuvio-usenet ]; then
  echo "building nuvio-usenet-engine @$PINNED_ENGINE ..."
  rm -rf /work/engine-src
  git clone -q https://github.com/NuvioMedia/nuvio-usenet-engine.git /work/engine-src || exit 1
  (cd /work/engine-src && git checkout -q "$PINNED_ENGINE" \
    && CGO_ENABLED=1 go build -trimpath -o /work/nuvio-usenet ./cmd/nuvio-usenet) || exit 1
fi

go build -o /work/mockserver ./cmd/mockserver || { echo "mockserver build failed"; exit 1; }
/work/mockserver -out /work/smoke.json > /work/mockserver.log 2>&1 &
MOCKPID=$!
for i in $(seq 1 60); do [ -s /work/smoke.json ] && break; sleep 0.25; done
echo "--- smoke.json:"; cat /work/smoke.json; echo
NNTPADDR=$(python3 -c 'import json;print(json.load(open("/work/smoke.json"))["nntpAddr"])')
NZBURL=$(python3 -c 'import json;print(json.load(open("/work/smoke.json"))["nzbUrl"])')
NNTPPORT=${NNTPADDR##*:}

printf '{"token":"%s","memoryMiB":128,"nzbCacheDir":"/work/nzb-cache"}' "$TOKEN" > /work/bootstrap.json
mkfifo /work/infifo
(sleep 1; cat /work/bootstrap.json; sleep 600) > /work/infifo &
/work/nuvio-usenet < /work/infifo > /work/engine-ready.json 2> /work/engine.log &
ENGPID=$!
for i in $(seq 1 40); do [ -s /work/engine-ready.json ] && break; sleep 0.25; done
echo "--- engine-ready:"; cat /work/engine-ready.json; echo "--- engine.log:"; cat /work/engine.log
PORT=$(python3 -c 'import json;print(json.load(open("/work/engine-ready.json"))["port"])')
echo "engine=$PORT nntp_port=$NNTPPORT nzb=$NZBURL"

curl -s -X POST "http://127.0.0.1:$PORT/sessions" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"nzbUrl\":\"$NZBURL\",\"servers\":[\"nntp://u:p@127.0.0.1:$NNTPPORT/2?priority=0\"],\"config\":{\"profile\":\"balanced\",\"allowPrivateNetwork\":true}}" \
  > /work/open.json
echo "--- open.json:"; cat /work/open.json; echo
PATH_FIELD=$(python3 -c 'import json;print(json.load(open("/work/open.json"))["path"])')
SID=$(python3 -c 'import json;print(json.load(open("/work/open.json"))["id"])')
curl -s -o /work/full.bin "http://127.0.0.1:$PORT$PATH_FIELD" -w 'full: status %{http_code} bytes %{size_download}\n'
curl -s -o /work/out.bin -H "Range: bytes=1000000-1000999" "http://127.0.0.1:$PORT$PATH_FIELD" -w 'range: status %{http_code} bytes %{size_download}\n'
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
curl -s -X DELETE "http://127.0.0.1:$PORT/sessions/$SID" -H "Authorization: Bearer $TOKEN" -w '\ndelete: status %{http_code}\n'
kill $ENGPID $MOCKPID 2>/dev/null || true
exit $STATUS
