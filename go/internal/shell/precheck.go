package shell

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/nntp"
)

// Precheck mirrors src/usenet/precheck.ts + the verdict store in
// release-store.ts: sample a spread of segments, STAT them on every
// provider, and call a release dead only when the full sample is absent
// everywhere with at least 3 definitive answers.

const precheckSample = 8

// SampleIDs picks an evenly spread, de-duplicated sample of message IDs.
func SampleIDs(ids []string, max int) []string {
	seen := map[string]bool{}
	all := []string{}
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		all = append(all, id)
	}
	if max <= 0 {
		return []string{}
	}
	if len(all) <= max {
		return all
	}
	if max == 1 {
		return all[:1]
	}
	pick := []string{}
	added := map[string]bool{}
	for i := 0; i < max; i++ {
		idx := int(math.Round(float64(i*(len(all)-1)) / float64(max-1)))
		if id := all[idx]; !added[id] {
			added[id] = true
			pick = append(pick, id)
		}
	}
	return pick
}

type PrecheckResult struct {
	Verdict string
	Checked int
	Present int
	Absent  int
}

// StatFunc reports (present, answered) for one message-id; err = no verdict.
type StatFunc func(ctx context.Context, messageID string) (present, answered bool, err error)

// PrecheckIDsWithStat runs the sample verdict logic against a StatFunc.
func PrecheckIDsWithStat(ctx context.Context, ids []string, stat StatFunc) PrecheckResult {
	sampled := SampleIDs(ids, precheckSample)
	if len(sampled) == 0 {
		return PrecheckResult{Verdict: "unknown"}
	}
	var present, absent atomic.Int64
	var next atomic.Int64
	next.Store(-1)
	workers := 4
	if len(sampled) < workers {
		workers = len(sampled)
	}
	var wg sync.WaitGroup
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				if ctx.Err() != nil {
					return
				}
				i := next.Add(1)
				if i >= int64(len(sampled)) {
					return
				}
				p, answered, err := stat(ctx, sampled[i])
				if err != nil {
					continue
				}
				if p {
					present.Add(1)
				} else if answered {
					absent.Add(1)
				}
			}
		}()
	}
	wg.Wait()
	checked := int(present.Load() + absent.Load())
	verdict := "unknown"
	switch {
	case present.Load() > 0:
		verdict = "ok"
	case ctx.Err() == nil && checked == len(sampled) && checked >= 3:
		verdict = "dead"
	}
	return PrecheckResult{Verdict: verdict, Checked: checked, Present: int(present.Load()), Absent: int(absent.Load())}
}

// --- verdict store (state/precheck/<sha256(url)>.json) ---

type PrecheckRecord struct {
	Verdict string `json:"verdict"`
	Checked int    `json:"checked"`
	Present int    `json:"present"`
	Absent  int    `json:"absent"`
	At      int64  `json:"at"`
	Expires int64  `json:"expires"`
}

var precheckTTLs = map[string]time.Duration{
	"ok":      6 * time.Hour,
	"dead":    12 * time.Hour,
	"unknown": 10 * time.Minute,
}

type VerdictStore struct {
	dir string

	mu      sync.Mutex
	loaded  bool
	records map[string]PrecheckRecord
}

func NewVerdictStore(cacheDir string) *VerdictStore {
	return &VerdictStore{dir: filepath.Join(cacheDir, "state", "precheck"), records: map[string]PrecheckRecord{}}
}

func (v *VerdictStore) ensureLoadedLocked() {
	if v.loaded {
		return
	}
	v.loaded = true
	entries, err := os.ReadDir(v.dir)
	if err != nil {
		return
	}
	now := time.Now().UnixMilli()
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(v.dir, e.Name()))
		if err != nil {
			continue
		}
		var rec PrecheckRecord
		if json.Unmarshal(raw, &rec) == nil && rec.Expires > now {
			v.records[strings.TrimSuffix(e.Name(), ".json")] = rec
		}
	}
}

// Get returns the cached verdict for url, if unexpired.
func (v *VerdictStore) Get(nzbURL string) (PrecheckRecord, bool) {
	if nzbURL == "" {
		return PrecheckRecord{}, false
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	v.ensureLoadedLocked()
	rec, ok := v.records[blockKey(nzbURL)]
	if !ok {
		return PrecheckRecord{}, false
	}
	if rec.Expires <= time.Now().UnixMilli() {
		delete(v.records, blockKey(nzbURL))
		return PrecheckRecord{}, false
	}
	return rec, true
}

// Set stores a verdict with the per-verdict TTL.
func (v *VerdictStore) Set(nzbURL string, res PrecheckResult) {
	if nzbURL == "" {
		return
	}
	now := time.Now()
	ttl, ok := precheckTTLs[res.Verdict]
	if !ok {
		ttl = precheckTTLs["unknown"]
	}
	rec := PrecheckRecord{
		Verdict: res.Verdict, Checked: res.Checked, Present: res.Present, Absent: res.Absent,
		At: now.UnixMilli(), Expires: now.Add(ttl).UnixMilli(),
	}
	key := blockKey(nzbURL)
	v.mu.Lock()
	v.ensureLoadedLocked()
	v.records[key] = rec
	v.mu.Unlock()
	_ = os.MkdirAll(v.dir, 0o755)
	raw, _ := json.Marshal(rec)
	tmp := filepath.Join(v.dir, key+".json.tmp")
	if os.WriteFile(tmp, raw, 0o644) == nil {
		_ = os.Rename(tmp, filepath.Join(v.dir, key+".json"))
	}
}

// Clear removes every verdict; returns how many there were.
func (v *VerdictStore) Clear() int {
	v.mu.Lock()
	v.ensureLoadedLocked()
	n := len(v.records)
	v.records = map[string]PrecheckRecord{}
	v.mu.Unlock()
	entries, _ := os.ReadDir(v.dir)
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			_ = os.Remove(filepath.Join(v.dir, e.Name()))
		}
	}
	return n
}

// --- App-level precheck (provider STAT fan-out + listing flow) ---

func envIntRange(k string, def, lo, hi int) int {
	v := def
	if s := os.Getenv(k); s != "" {
		if n, err := strconv.Atoi(s); err == nil {
			v = n
		}
	}
	if v < lo {
		v = lo
	}
	if v > hi {
		v = hi
	}
	return v
}

// statSample STATs the sampled IDs on every enabled provider (one connection
// per provider, providers in parallel) and folds results with the same
// verdict rule as TS (present anywhere => ok; fully answered + all absent
// + >=3 answers => dead; otherwise unknown).
func (a *App) statSample(ctx context.Context, ids []string) PrecheckResult {
	sampled := SampleIDs(ids, precheckSample)
	if len(sampled) == 0 {
		return PrecheckResult{Verdict: "unknown"}
	}
	providers := []Provider{}
	for _, p := range a.cfg.Providers {
		if p.Enabled != nil && !*p.Enabled {
			continue
		}
		providers = append(providers, p)
	}
	if len(providers) == 0 {
		return PrecheckResult{Verdict: "unknown"}
	}
	var mu sync.Mutex
	presentIDs := map[string]bool{}
	answeredIDs := map[string]bool{}
	var wg sync.WaitGroup
	for _, p := range providers {
		wg.Add(1)
		go func(p Provider) {
			defer wg.Done()
			if ctx.Err() != nil {
				return
			}
			addr := hostPort(p.Host, p.Port)
			dial := func() (*nntp.Client, error) {
				if p.TLS {
					cfg := &tls.Config{InsecureSkipVerify: p.TLSSkipVerify != nil && *p.TLSSkipVerify} //nolint:gosec // operator-configured provider
					return nntp.DialTLS(addr, p.Username, p.Password, 10*time.Second, cfg)
				}
				return nntp.Dial(addr, p.Username, p.Password, 10*time.Second)
			}
			client, err := dial()
			if err != nil {
				return
			}
			defer func() {
				if client != nil {
					_ = client.Close()
				}
			}()
			for _, id := range sampled {
				if ctx.Err() != nil {
					return
				}
				present, serr := client.Stat(id)
				if serr != nil && isConnDeathErr(serr) {
					// Retire the dead socket (EOF/reset/closed mid-loop):
					// redial once and retry this ID on the fresh connection
					// instead of burning the rest of the sample on it.
					_ = client.Close()
					nc, derr := dial()
					if derr != nil {
						client = nil
						return
					}
					client = nc
					present, serr = client.Stat(id)
					if serr != nil {
						if isConnDeathErr(serr) {
							_ = client.Close()
							client = nil
							return
						}
						continue
					}
				} else if serr != nil {
					continue
				}
				mu.Lock()
				answeredIDs[id] = true
				if present {
					presentIDs[id] = true
				}
				mu.Unlock()
			}
		}(p)
	}
	wg.Wait()
	present := len(presentIDs)
	absent := 0
	for _, id := range sampled {
		if answeredIDs[id] && !presentIDs[id] {
			absent++
		}
	}
	checked := present + absent
	verdict := "unknown"
	switch {
	case present > 0:
		verdict = "ok"
	case ctx.Err() == nil && checked == len(sampled) && checked >= 3:
		verdict = "dead"
	}
	return PrecheckResult{Verdict: verdict, Checked: checked, Present: present, Absent: absent}
}

func hostPort(host string, port int) string {
	return net.JoinHostPort(host, strconv.Itoa(port))
}

// isConnDeathErr mirrors nntppool's isConnectionDeathError: EOF, unexpected
// EOF, closed pipe/socket, or any net.Error means the socket is gone and
// must be retired, not reused for the next STAT.
func isConnDeathErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, io.ErrClosedPipe) || errors.Is(err, net.ErrClosed) {
		return true
	}
	var ne net.Error
	return errors.As(err, &ne)
}

// runPrecheck fetches+parses the NZB and STATs it. Never fails the listing:
// any error or aborted budget yields "unknown" (kept), and aborted verdicts
// are not persisted.
func (a *App) runPrecheck(ctx context.Context, nzbURL string) string {
	buf, err := a.fetcher.FetchCtx(ctx, nzbURL)
	if err != nil {
		return "unknown"
	}
	ids, _, err := ParseNZBIDs(buf)
	if err != nil {
		return "unknown"
	}
	res := a.statSample(ctx, ids)
	if ctx.Err() == nil {
		a.verdicts.Set(nzbURL, res)
	}
	return res.Verdict
}

func (a *App) pumpPrecheck() {
	for {
		a.preMu.Lock()
		if a.preRunning >= 2 || len(a.preQueue) == 0 {
			a.preMu.Unlock()
			return
		}
		nzbURL := a.preQueue[0]
		a.preQueue = a.preQueue[1:]
		if _, cached := a.verdicts.Get(nzbURL); cached {
			a.preMu.Unlock()
			continue
		}
		if _, inflight := a.preInflight[nzbURL]; inflight {
			a.preMu.Unlock()
			continue
		}
		a.preRunning++
		done := make(chan struct{})
		a.preInflight[nzbURL] = done
		a.preMu.Unlock()
		go func(url string, done chan struct{}) {
			defer func() {
				a.preMu.Lock()
				a.preRunning--
				delete(a.preInflight, url)
				a.preMu.Unlock()
				close(done)
				a.pumpPrecheck()
			}()
			_ = a.runPrecheck(context.Background(), url)
		}(nzbURL, done)
	}
}

func (a *App) schedulePrecheck(urls []string) {
	a.preMu.Lock()
	queued := 0
	for _, nzbURL := range urls {
		if queued >= a.preBackground || len(a.preQueue) >= 64 {
			break
		}
		if _, cached := a.verdicts.Get(nzbURL); cached {
			continue
		}
		if _, inflight := a.preInflight[nzbURL]; inflight {
			continue
		}
		already := false
		for _, q := range a.preQueue {
			if q == nzbURL {
				already = true
				break
			}
		}
		if already {
			continue
		}
		a.preQueue = append(a.preQueue, nzbURL)
		queued++
	}
	a.preMu.Unlock()
	a.pumpPrecheck()
}

// precheckListing mirrors TS: cached dead dropped immediately, first
// PRECHECK_SYNC uncached checked inline under budget, rest backgrounded.
func (a *App) precheckListing(ctx context.Context, urls []string) map[string]bool {
	dead := map[string]bool{}
	uncached := []string{}
	for _, nzbURL := range urls {
		if rec, ok := a.verdicts.Get(nzbURL); ok {
			if rec.Verdict == "dead" {
				dead[nzbURL] = true
			}
		} else {
			uncached = append(uncached, nzbURL)
		}
	}
	if !a.preOn || len(a.cfg.Providers) == 0 {
		return dead
	}
	inline := a.preSync
	if inline > len(uncached) {
		inline = len(uncached)
	}
	if inline > 0 {
		batch := uncached[:inline]
		budgetCtx, cancel := context.WithTimeout(ctx, a.preBudget)
		defer cancel()
		results := make([]string, len(batch))
		var wg sync.WaitGroup
		for i, u := range batch {
			wg.Add(1)
			go func(i int, u string) {
				defer wg.Done()
				results[i] = a.runPrecheck(budgetCtx, u)
			}(i, u)
		}
		wg.Wait()
		for i, v := range results {
			if v == "dead" {
				dead[batch[i]] = true
			}
		}
	}
	a.schedulePrecheck(uncached)
	return dead
}
