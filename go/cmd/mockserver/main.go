// Command mockserver serves a deterministic payload as yEnc articles over a
// mock NNTP server plus an NZB over HTTP, for integration smoke tests (e.g.
// opening a session on the Nuvio engine referenced in ../README.md). It
// prints one JSON line describing the endpoints and blocks until killed.
package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"strings"

	"github.com/sarogithubacc/usenet-streamer/go/internal/mocknntp"
)

func main() {
	out := flag.String("out", "", "also write the ready JSON to this file")
	size := flag.Int("size", 2_345_678, "payload bytes")
	part := flag.Int("part", 200_000, "decoded bytes per article")
	seed := flag.Uint64("seed", 1, "payload PRNG seed")
	flag.Parse()
	if err := run(*out, *size, *part, *seed); err != nil {
		fmt.Fprintln(os.Stderr, "mockserver:", err)
		os.Exit(1)
	}
}

func run(outPath string, size, part int, seed uint64) error {
	payload := make([]byte, size)
	copy(payload, []byte{0x1a, 0x45, 0xdf, 0xa3}) // Matroska magic, like test/e2e.mjs
	rng := rand.New(rand.NewPCG(seed, seed^0x9E3779B97F4A7C15))
	full := 4 + ((len(payload)-4)/8)*8
	for i := 4; i < full; i += 8 {
		binary.LittleEndian.PutUint64(payload[i:i+8], rng.Uint64())
	}
	for i := full; i < len(payload); i++ {
		payload[i] = byte(rng.Uint64())
	}
	// Restore magic possibly overwritten by the fill above (i starts at 4, so
	// bytes 0..3 are untouched).

	n := (size + part - 1) / part
	articles := make(map[string][]byte, n)
	var segs strings.Builder
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("seg%d@test", i+1)
		body := mocknntp.BuildArticle(payload, "Show.S01E01.1080p.mkv", i, part)
		articles[id] = body
		fmt.Fprintf(&segs, `<segment bytes="%d" number="%d">%s</segment>`, len(body), i+1, id)
	}
	nntpSrv, err := mocknntp.Serve(articles)
	if err != nil {
		return err
	}
	defer nntpSrv.Close()

	nzbXML := `<?xml version="1.0" encoding="UTF-8"?>` +
		`<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">` +
		`<file poster="a@b" date="1700000000" subject="[1/1] - &quot;Show.S01E01.1080p.mkv&quot; yEnc (1/` +
		fmt.Sprint(n) + `)"><groups><group>alt.binaries.test</group></groups><segments>` +
		segs.String() + `</segments></file></nzb>`

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	go func() {
		_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/x-nzb")
			_, _ = w.Write([]byte(nzbXML))
		}))
	}()

	sum := sha256.Sum256(payload)
	ready := map[string]any{
		"nntpAddr": nntpSrv.Addr(),
		"nzbUrl":   "http://" + ln.Addr().String() + "/x.nzb",
		"sha256":   hex.EncodeToString(sum[:]),
		"size":     size,
	}
	line, _ := json.Marshal(ready)
	fmt.Println(string(line))
	if outPath != "" {
		if err := os.WriteFile(outPath, line, 0o644); err != nil {
			return err
		}
	}
	select {} // serve until killed
}
