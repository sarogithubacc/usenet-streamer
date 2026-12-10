package shell

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var urlRe = regexp.MustCompile(`https?://\S+`)

// scrubURL removes URLs (which may carry indexer API keys) from error text.
func scrubURL(s string) string { return urlRe.ReplaceAllString(s, "<url>") }

// ComputeNZBHash mirrors computeNzbHash in src/usenet/nzb/model.ts: SHA-1 over
// the sorted, de-duplicated message IDs, each followed by "\n".
func ComputeNZBHash(ids []string) string {
	sorted := append([]string(nil), ids...)
	sort.Strings(sorted)
	h := sha1.New()
	prev := ""
	first := true
	for _, id := range sorted {
		if !first && id == prev {
			continue
		}
		first = false
		prev = id
		_, _ = io.WriteString(h, id+"\n")
	}
	return hex.EncodeToString(h.Sum(nil))
}

// ParseNZBIDs extracts every segment message-id and file count from NZB XML.
func ParseNZBIDs(data []byte) (ids []string, files int, err error) {
	dec := xml.NewDecoder(bytes.NewReader(data))
	var segmentText strings.Builder
	inSegment := false
	for {
		tok, terr := dec.Token()
		if terr == io.EOF {
			break
		}
		if terr != nil {
			return nil, 0, fmt.Errorf("NZB parse failed: %v", scrubURL(terr.Error()))
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "file":
				files++
			case "segment":
				inSegment = true
				segmentText.Reset()
			}
		case xml.CharData:
			if inSegment {
				segmentText.Write([]byte(t))
			}
		case xml.EndElement:
			if t.Name.Local == "segment" {
				inSegment = false
				if id := strings.TrimSpace(segmentText.String()); id != "" {
					ids = append(ids, id)
				}
			}
		}
	}
	if len(ids) == 0 {
		return nil, files, fmt.Errorf("NZB parse failed: no segments found")
	}
	return ids, files, nil
}

// NZBFetcher mirrors fetchNzb in src/server.ts: memory cache (32 entries),
// disk cache under <cacheDir>/nzb/<sha256(url)>.nzb with a 7-day fresh TTL
// and stale fallback, single-flight, and retry-with-backoff on 429/5xx.
type NZBFetcher struct {
	cacheDir string
	client   *http.Client

	mu       sync.Mutex
	mem      map[string][]byte
	order    []string
	inflight map[string]chan fetchResult
	negative map[string]negativeEntry
}

type negativeEntry struct {
	until time.Time
	err   string
}

type fetchResult struct {
	body []byte
	err  error
}

const nzbCacheTTL = 7 * 24 * time.Hour

func NewNZBFetcher(cacheDir string) *NZBFetcher {
	return &NZBFetcher{
		cacheDir: cacheDir,
		client:   &http.Client{},
		mem:      map[string][]byte{},
		inflight: map[string]chan fetchResult{},
		negative: map[string]negativeEntry{},
	}
}

func (f *NZBFetcher) diskPath(nzbURL string) string {
	sum := sha256.Sum256([]byte(nzbURL))
	return filepath.Join(f.cacheDir, "nzb", hex.EncodeToString(sum[:])+".nzb")
}

func (f *NZBFetcher) remember(url string, buf []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.mem[url]; !ok {
		f.order = append(f.order, url)
	}
	f.mem[url] = buf
	for len(f.order) > 32 {
		delete(f.mem, f.order[0])
		f.order = f.order[1:]
	}
}

func (f *NZBFetcher) cached(url string, allowStale bool) []byte {
	f.mu.Lock()
	buf, ok := f.mem[url]
	f.mu.Unlock()
	if ok {
		return buf
	}
	st, err := os.Stat(f.diskPath(url))
	if err != nil {
		return nil
	}
	if !allowStale && time.Since(st.ModTime()) > nzbCacheTTL {
		return nil
	}
	data, err := os.ReadFile(f.diskPath(url))
	if err != nil {
		return nil
	}
	f.remember(url, data)
	return data
}

// Cached returns a fresh cached copy or nil (exported for the NZB route).
func (f *NZBFetcher) Cached(url string, allowStale bool) []byte { return f.cached(url, allowStale) }

// Fetch returns the NZB bytes for url, using caches and retries like TS.
func (f *NZBFetcher) Fetch(url string) ([]byte, error) {
	return f.FetchCtx(context.Background(), url)
}

// FetchCtx is Fetch bounded by ctx for the caller: the underlying
// single-flight fetch keeps running in the background (and still populates
// the cache), but a caller whose budget expires returns ctx.Err() promptly
// instead of stalling on indexer retries. A recent 429 is negative-cached:
// repeat calls fail fast until the cooldown expires instead of hammering a
// rate-limited indexer.
func (f *NZBFetcher) FetchCtx(ctx context.Context, url string) ([]byte, error) {
	if buf := f.cached(url, false); buf != nil {
		return buf, nil
	}
	f.mu.Lock()
	if neg, ok := f.negative[url]; ok {
		if time.Now().Before(neg.until) {
			f.mu.Unlock()
			return nil, fmt.Errorf("%s", neg.err)
		}
		delete(f.negative, url)
	}
	if ch, ok := f.inflight[url]; ok {
		f.mu.Unlock()
		select {
		case r := <-ch:
			return r.body, r.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	ch := make(chan fetchResult, 1)
	f.inflight[url] = ch
	f.mu.Unlock()

	go func() {
		body, err := f.fetchWithRetries(context.Background(), url)
		f.mu.Lock()
		delete(f.inflight, url)
		f.mu.Unlock()
		ch <- fetchResult{body, err}
	}()

	select {
	case r := <-ch:
		return r.body, r.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (f *NZBFetcher) noteNegative(url string, d time.Duration, msg string) {
	if d <= 0 {
		d = 10 * time.Minute
	}
	if d > 24*time.Hour {
		d = 24 * time.Hour
	}
	f.mu.Lock()
	f.negative[url] = negativeEntry{until: time.Now().Add(d), err: msg}
	f.mu.Unlock()
}

func retryAfterDur(resp *http.Response) time.Duration {
	ra := resp.Header.Get("Retry-After")
	if ra == "" {
		return 0
	}
	if secs, err := strconv.Atoi(ra); err == nil && secs > 0 {
		return time.Duration(secs) * time.Second
	}
	if t, err := http.ParseTime(ra); err == nil {
		if d := time.Until(t); d > 0 {
			return d
		}
	}
	return 0
}

func (f *NZBFetcher) fetchWithRetries(ctx context.Context, url string) ([]byte, error) {
	var lastErr error
	var lastStatus int
	for attempt := 0; attempt < 4; attempt++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return nil, fmt.Errorf("NZB fetch failed: invalid URL")
		}
		req.Header.Set("User-Agent", "usenet-streamer/0.1")
		req.Header.Set("Accept", "application/x-nzb, application/xml, text/xml, */*")
		// 60s per attempt: some indexer download endpoints throttle Go TLS
		// clients to a slow drip (observed 13-20s for a ~1MB NZB).
		reqCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
		resp, err := f.client.Do(req.WithContext(reqCtx))
		if err == nil {
			body, rerr := io.ReadAll(resp.Body)
			status := resp.StatusCode
			ra := retryAfterDur(resp)
			resp.Body.Close()
			cancel()
			if rerr == nil && status == http.StatusOK {
				f.remember(url, body)
				f.mu.Lock()
				delete(f.negative, url)
				f.mu.Unlock()
				_ = os.MkdirAll(filepath.Dir(f.diskPath(url)), 0o755)
				_ = os.WriteFile(f.diskPath(url), body, 0o644)
				return body, nil
			}
			if rerr != nil {
				// Mid-body failure (timeout/reset while streaming): retryable
				// like a network error, not an HTTP status failure.
				lastErr = rerr
				if attempt < 3 {
					select {
					case <-ctx.Done():
						return nil, ctx.Err()
					case <-time.After(time.Second << attempt):
					}
					continue
				}
				break
			}
			lastStatus = status
			// Long indexer lockouts (429 with a far-future Retry-After) are
			// not retryable within any useful window: stop now and negative-
			// cache so listings/plays fail fast instead of storming retries.
			if status == http.StatusTooManyRequests && ra > 30*time.Second {
				msg := "NZB fetch failed: 429 (indexer rate limit, try again shortly)"
				f.noteNegative(url, ra, msg)
				break
			}
			if (status == http.StatusTooManyRequests || status >= 500) && attempt < 3 {
				wait := time.Second << attempt
				if ra > 0 {
					wait = ra
					if wait > 10*time.Second {
						wait = 10 * time.Second
					}
				}
				select {
				case <-ctx.Done():
					return nil, ctx.Err()
				case <-time.After(wait):
				}
				continue
			}
			break
		} else {
			cancel()
		}
		lastErr = err
		if attempt < 3 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Second << attempt):
			}
		}
	}
	if stale := f.cached(url, true); stale != nil {
		return stale, nil
	}
	if lastStatus != 0 {
		if lastStatus == http.StatusTooManyRequests {
			msg := "NZB fetch failed: 429 (indexer rate limit, try again shortly)"
			f.noteNegative(url, 10*time.Minute, msg)
			return nil, fmt.Errorf("%s", msg)
		}
		return nil, fmt.Errorf("NZB fetch failed: HTTP %d", lastStatus)
	}
	_ = lastErr
	return nil, fmt.Errorf("NZB fetch failed: network error")
}
