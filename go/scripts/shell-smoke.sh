#!/usr/bin/env bash
# Smoke test for the Go shell (cmd/server): build the pinned Nuvio engine,
# serve a deterministic payload via cmd/mockserver (mock NNTP + NZB HTTP),
# then drive the Go shell's /play -> /stream/<hash>/... proxy and verify the
# full body (SHA-256) and a Range slice byte-exactly. Also exercises the
# Stremio stream route against mock Cinemeta/indexer servers (including a
# dead candidate the listing pre-check must filter) and /api/stats.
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
rm -f /work/smoke.json /work/full.bin /work/out.bin /work/play.headers /work/streams.json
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

# Mock Cinemeta (18081) + mock indexer (18082). The indexer reads the live
# NZB URL/size from smoke.json per request and also offers a dead release
# whose segments the mock NNTP does not have (precheck must filter it).
cat > /work/mockmeta.py <<'PY'
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_GET(self):
        if self.path.startswith("/meta/"):
            body = b'{"meta":{"name":"Show","year":"2024"}}'
            self.send_response(200); self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()

HTTPServer(("127.0.0.1", 18081), H).serve_forever()
PY
cat > /work/mockindexer.py <<'PY'
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, parse_qs

def dead_nzb():
    segs = "".join(f'<segment bytes="200000" number="{i+1}">dead{i+1}@test</segment>' for i in range(8))
    return ('<?xml version="1.0" encoding="UTF-8"?>'
            '<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a@b" date="1700000000" '
            'subject="Dead.mkv"><groups><group>alt.binaries.test</group></groups><segments>'
            + segs + '</segments></file></nzb>').encode()

class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/dead.nzb":
            body = dead_nzb()
            self.send_response(200); self.send_header("Content-Type", "application/x-nzb")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        if parse_qs(u.query).get("t") == ["caps"]:
            body = b'<?xml version="1.0"?><caps><server/></caps>'
            self.send_response(200); self.send_header("Content-Type", "application/xml")
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
            return
        meta = json.load(open("/work/smoke.json"))
        r = ('<?xml version="1.0" encoding="UTF-8"?>'
             '<rss version="2.0" xmlns:newznab="http://www.newznab.com/schema/2010/feed/"><channel>'
             '<item><title>Show.2024.1080p.WEB-DL</title><pubDate>Wed, 04 Dec 2024 00:00:00 +0000</pubDate>'
             f'<enclosure url="{meta["nzbUrl"]}" length="{meta["size"]}" type="application/x-nzb"/></item>'
             '<item><title>Show.2024.720p.WEB-DL</title><pubDate>Wed, 04 Dec 2024 00:00:00 +0000</pubDate>'
             '<enclosure url="http://127.0.0.1:18082/dead.nzb" length="1600000" type="application/x-nzb"/></item>'
             '</channel></rss>').encode()
        self.send_response(200); self.send_header("Content-Type", "application/rss+xml")
        self.send_header("Content-Length", str(len(r))); self.end_headers(); self.wfile.write(r)

HTTPServer(("127.0.0.1", 18082), H).serve_forever()
PY
python3 /work/mockmeta.py > /work/mockmeta.log 2>&1 &
METAPID=$!
python3 /work/mockindexer.py > /work/mockindexer.log 2>&1 &
IDXPID=$!
sleep 0.5

mkdir -p /work/shell-data
printf '%s' '{"key":"shellsmokekey","providers":[],"indexers":[{"id":"mock","name":"MockIdx","url":"http://127.0.0.1:18082","apiKey":"testkey"}],"settings":{"maxSizeGB":0,"maxResults":20}}' > /work/shell-data/config.json
DATA_DIR=/work/shell-data PORT=8792 KEY=shellsmokekey CINEMETA_URL=http://127.0.0.1:18081 \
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
import json, urllib.request, base64
base = "http://127.0.0.1:8792"
def get(p):
    with urllib.request.urlopen(base + p, timeout=20) as r:
        return json.load(r)
stats = get("/api/stats?key=shellsmokekey")
assert stats["providersConfigured"] is True
assert any(s["filename"].endswith(".mkv") for s in stats["sessions"]), stats["sessions"]
assert stats["totals"]["streamsOpened"] >= 1, stats["totals"]
assert stats["totals"]["bytesServed"] > 0, stats["totals"]
assert stats["system"]["cpu"]["cores"] >= 1 and "bandwidth" in stats
act = get("/api/activity?range=24h&key=shellsmokekey")
assert any("nuvio engine" in e["msg"] for e in act["entries"]), act["entries"][:3]
# Settings + search APIs (milestone 4)
with urllib.request.urlopen(base + "/api/config?key=shellsmokekey", timeout=10) as r:
    cfg_text = r.read().decode()
assert "MockIdx" in cfg_text and "testkey" not in cfg_text and '"hasKey":true' in cfg_text, cfg_text
req = urllib.request.Request(base + "/api/test?key=shellsmokekey",
    data=json.dumps({"kind": "indexer", "id": "mock"}).encode(),
    headers={"Content-Type": "application/json"}, method="POST")
with urllib.request.urlopen(req, timeout=10) as r:
    tres = json.load(r)
assert tres["ok"] is True and tres["message"] == "Connected", tres
hits = get("/api/search?q=show&key=shellsmokekey")
assert any("1080p" in h["title"] for h in hits), hits
diag = get("/api/search?q=show&key=shellsmokekey&diag=1")
assert any(o["indexer"] == "MockIdx" and o["status"] == "ok" for o in diag["outcomes"]), diag
doc = get("/stream/movie/tt1234567.json?key=shellsmokekey")
streams = doc["streams"]
assert len(streams) == 1, streams
assert "1080p" in streams[0]["title"], streams[0]
token = streams[0]["url"].split("n=", 1)[1]
payload = json.loads(base64.urlsafe_b64decode(token + "=" * (-len(token) % 4)))
meta = json.load(open("/work/smoke.json"))
assert payload["u"] == [meta["nzbUrl"]], payload
print("stats/activity/stream-route checks ok; totals =", stats["totals"], "; streams =", len(streams))
PY
S2=$?
if [ $S2 -ne 0 ]; then STATUS=$S2; fi
echo "--- go-shell.log:"; cat /work/go-shell.log
kill $SHELLPID $MOCKPID $METAPID $IDXPID 2>/dev/null || true
exit $STATUS
