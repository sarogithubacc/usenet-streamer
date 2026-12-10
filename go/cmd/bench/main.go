// Command bench is the Go-rewrite prototype gate: it measures the NNTP
// fetch + yEnc decode hot path against an in-process mock server (same
// article shape as test/e2e.mjs), with N worker connections, and verifies
// every decoded chunk byte-exactly (plus pcrc32 inside DecodeArticle).
//
//	bench -articles 120 -part 750000 -workers 4
//
// With -addr/-ids it fetches real message-ids instead (no verification, no
// output of ids). -write-encoded dumps one encoded copy of the whole payload
// so node-yencode can be benchmarked on identical input bytes.
package main

import (
	"bytes"
	"encoding/binary"
	"flag"
	"fmt"
	"hash/crc32"
	"math/rand/v2"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/mocknntp"
	"github.com/sarogithubacc/usenet-streamer/go/internal/nntp"
	"github.com/sarogithubacc/usenet-streamer/go/internal/yenc"
)

func fillRandom(rng *rand.Rand, dst []byte) {
	n := len(dst) &^ 7
	for i := 0; i < n; i += 8 {
		binary.LittleEndian.PutUint64(dst[i:i+8], rng.Uint64())
	}
	for i := n; i < len(dst); i++ {
		dst[i] = byte(rng.Uint64())
	}
}

func main() {
	var (
		addr         = flag.String("addr", "", "real NNTP host:port (default: in-process mock)")
		idsFile      = flag.String("ids", "", "file with one message-id per line (real mode)")
		user         = flag.String("user", "", "NNTP user (real mode)")
		pass         = flag.String("pass", "", "NNTP password (real mode)")
		workers      = flag.Int("workers", 4, "worker connections")
		articles     = flag.Int("articles", 120, "articles to generate (mock mode)")
		part         = flag.Int("part", 750_000, "decoded bytes per article (mock mode)")
		seed         = flag.Uint64("seed", 1, "payload PRNG seed (mock mode)")
		writeEncoded = flag.String("write-encoded", "", "also write encoded payload to this path (mock mode)")
	)
	flag.Parse()
	if err := run(*addr, *idsFile, *user, *pass, *workers, *articles, *part, *seed, *writeEncoded); err != nil {
		fmt.Fprintln(os.Stderr, "bench:", err)
		os.Exit(1)
	}
}

func run(addr, idsFile, user, pass string, workers, nArticles, part int, seed uint64, writeEncoded string) error {
	type job struct {
		id      string
		compare []byte // expected decoded bytes; nil in real mode
	}
	var jobs []job
	var server *mocknntp.Server
	var payloadCrc uint32

	target := addr
	if addr == "" {
		// Mock mode: deterministic payload, article i covers
		// payload[i*part : (i+1)*part].
		total := nArticles * part
		payload := make([]byte, total)
		rng := rand.New(rand.NewPCG(seed, seed^0x9E3779B97F4A7C15))
		fillRandom(rng, payload)
		payloadCrc = crc32.ChecksumIEEE(payload)
		encoded := yenc.Encode(payload, 128)
		if writeEncoded != "" {
			if err := os.WriteFile(writeEncoded, encoded, 0o644); err != nil {
				return err
			}
		}
		articles := make(map[string][]byte, nArticles)
		for i := 0; i < nArticles; i++ {
			id := fmt.Sprintf("seg%d@test", i+1)
			articles[id] = mocknntp.BuildArticle(payload, "Bench.mkv", i, part)
			jobs = append(jobs, job{id: id, compare: payload[i*part : (i+1)*part]})
		}
		var err error
		server, err = mocknntp.Serve(articles)
		if err != nil {
			return err
		}
		defer server.Close()
		target = server.Addr()
	} else {
		data, err := os.ReadFile(idsFile)
		if err != nil {
			return err
		}
		for _, line := range strings.Split(string(data), "\n") {
			line = strings.TrimSpace(strings.Trim(line, "<>"))
			if line != "" && !strings.HasPrefix(line, "#") {
				jobs = append(jobs, job{id: line})
			}
		}
	}
	if workers < 1 {
		workers = 1
	}

	start := time.Now()
	var wg sync.WaitGroup
	var mu sync.Mutex
	var totalBytes int64
	var failures int
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			c, err := nntp.Dial(target, user, pass, 60*time.Second)
			if err != nil {
				mu.Lock()
				failures++
				mu.Unlock()
				fmt.Fprintf(os.Stderr, "worker %d dial: %v\n", w, err)
				return
			}
			defer c.Close()
			dst := make([]byte, part*2+1<<16)
			for i := w; i < len(jobs); i += workers {
				j := jobs[i]
				raw, err := c.Body(j.id)
				if err != nil {
					mu.Lock()
					failures++
					mu.Unlock()
					fmt.Fprintf(os.Stderr, "worker %d body %s: %v\n", w, j.id, err)
					return
				}
				art, err := yenc.DecodeArticle(raw, dst)
				if err != nil {
					mu.Lock()
					failures++
					mu.Unlock()
					fmt.Fprintf(os.Stderr, "worker %d decode %s: %v\n", w, j.id, err)
					return
				}
				if j.compare != nil && !bytes.Equal(art.Body, j.compare) {
					mu.Lock()
					failures++
					mu.Unlock()
					fmt.Fprintf(os.Stderr, "worker %d verify %s: mismatch\n", w, j.id)
					return
				}
				mu.Lock()
				totalBytes += int64(len(art.Body))
				mu.Unlock()
			}
		}(w)
	}
	wg.Wait()
	elapsed := time.Since(start)
	mib := float64(totalBytes) / (1 << 20)
	fmt.Printf("mode=%s workers=%d articles=%d decoded_bytes=%d elapsed=%s throughput=%.1f MiB/s articles/s=%.0f errors=%d payload_crc32=%08x\n",
		map[bool]string{true: "mock", false: "real"}[addr == ""],
		workers, len(jobs), totalBytes, elapsed.Round(time.Millisecond),
		mib/elapsed.Seconds(), float64(len(jobs))/elapsed.Seconds(), failures, payloadCrc)
	if failures > 0 {
		return fmt.Errorf("%d failures", failures)
	}
	return nil
}
