package shell

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/sarogithubacc/usenet-streamer/go/internal/engineclient"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Session is one shell-side playback session backed by an engine session.
type Session struct {
	Hash         string
	Filename     string
	DisplayTitle string // release title from the listing, when known (cosmetic)
	Size         int64
	EngineID     string
	EnginePath   string
	NZBURL       string
	ProviderIDs  []string // engine servers[] order at open time
	CachedLayout bool
	StartedAtMs  int64
	Served       atomic.Int64
	Last         atomic.Int64 // epoch ms
	Prewarm      atomic.Bool  // opened by listing prewarm, not yet user-played
	rateBits     atomic.Int64 // math.Float64bits(bytesPerSec), tick-updated
}

type openCall struct {
	done chan struct{}
	sess *Session
	err  error
}

type httpError struct {
	status int
	msg    string
}

func (e *httpError) Error() string { return e.msg }

type liveCounters struct {
	downloaded    atomic.Int64
	served        atomic.Int64
	streamsOpened atomic.Int64
	articles      atomic.Int64
	errors        atomic.Int64
	cacheHits     atomic.Int64
	cacheMisses   atomic.Int64
}

func (c *liveCounters) snapshot() Counters {
	return Counters{
		BytesDownloaded: c.downloaded.Load(),
		BytesServed:     c.served.Load(),
		StreamsOpened:   c.streamsOpened.Load(),
		Articles:        c.articles.Load(),
		Errors:          c.errors.Load(),
		CacheHits:       c.cacheHits.Load(),
		CacheMisses:     c.cacheMisses.Load(),
	}
}

type providerAgg struct {
	segmentsFetched     int64
	bytesDownloaded     int64
	missingSegments     int64
	undecodableSegments int64
	connectionErrors    int64
	latencySamples      int64
	latencyTotalMs      float64
}

// App is the Go shell HTTP application.
type App struct {
	cfg      *Config
	dataDir  string
	cacheDir string
	fetcher  *NZBFetcher
	blocked  *Blocklist
	engine   *engineclient.Client
	httpPort int
	uiDir    string

	store    *StatsStore
	activity *ActivityLog
	sampler  *SystemSampler
	counters liveCounters
	verdicts *VerdictStore

	preOn         bool
	preSync       int
	preBudget     time.Duration
	preBackground int
	preMu         sync.Mutex
	preQueue      []string
	preInflight   map[string]chan struct{}
	preRunning    int

	startedAtMs  int64
	snapMu       sync.Mutex
	lastSnapshot time.Time

	mu       sync.Mutex
	sessions map[string]*Session
	nzbURLs  map[string]string
	inflight map[string]*openCall
	provAggs map[string]*providerAgg

	blockCache *BlockCache

	// openMu serializes engine session opens: the engine rejects concurrent
	// opens with 409 "playback session busy", so queue shell-side instead
	// of failing the second play.
	openMu sync.Mutex

	// userOpens counts in-flight user-initiated opens; background prewarm
	// waits for it to reach zero and aborts if a user play arrives.
	userOpens   atomic.Int64
	prewarmMu   sync.Mutex
	prewarmURLs map[string]bool

	// internalToken authenticates the loopback NZB route. It is derived
	// stably from the access key so the internal URL (and therefore the
	// engine NZB-cache key) is identical across restarts.
	internalToken string

	diagMu    sync.Mutex
	diagCache map[string]diagEntry

	rateMu       sync.Mutex
	rateSamples  []rateSample
	rateCurBPS   int64
	ratePeakBPS  int64
	sessRateMu   sync.Mutex
	sessRateLast map[string]sessRateSample
	stopCh       chan struct{}
	stopOnce     sync.Once
}

var (
	streamPathRe  = regexp.MustCompile(`^/stream/([0-9a-f]+)/`)
	streamRouteRe = regexp.MustCompile(`^/stream/(movie|series)/([^/]+)\.json$`)
	internalNZBRe = regexp.MustCompile(`^/internal/nzb/([0-9a-f]+)\.nzb$`)
	manifestJSON  = map[string]any{
		"id": "community.mystreamer", "version": "0.1.0", "name": "Usenet Streaming",
		"description": "Stream Usenet releases from your own providers", "resources": []string{"stream"},
		"types": []string{"movie", "series"}, "idPrefixes": []string{"tt"}, "catalogs": []any{},
		"behaviorHints": map[string]any{"configurable": false},
	}
	mimeByExt = map[string]string{
		"mkv": "video/x-matroska", "mka": "audio/x-matroska", "mp4": "video/mp4", "m4v": "video/mp4",
		"avi": "video/x-msvideo", "ts": "video/mp2t", "m2ts": "video/mp2t", "webm": "video/webm",
		"mov": "video/quicktime", "wmv": "video/x-ms-wmv", "mpg": "video/mpeg", "mpeg": "video/mpeg",
		"mp3": "audio/mpeg", "flac": "audio/flac", "m4a": "audio/mp4",
	}
)

const (
	activityWindow24hMS = 86_400_000
	activityWindow10dMS = activityRetentionMS
)

// NewApp builds the shell with its stats store, activity log and sampler.
func NewApp(cfg *Config, dataDir, cacheDir string, engine *engineclient.Client) *App {
	port := 8787
	if v := os.Getenv("PORT"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			port = n
		}
	}
	store := OpenStatsStore(filepath.Join(dataDir, "stats.db"))
	tokenSum := sha256.Sum256([]byte(cfg.Key + "|usenet-go-internal-nzb"))
	blockMB := int64(envIntRange("BLOCK_CACHE_MB", 2048, 0, 65536))
	var bc *BlockCache
	if blockMB > 0 {
		bc = NewBlockCache(filepath.Join(cacheDir, "blockcache"), blockMB<<20)
	}
	app := &App{
		cfg: cfg, dataDir: dataDir, cacheDir: cacheDir,
		fetcher: NewNZBFetcher(cacheDir), blocked: NewBlocklist(cacheDir),
		engine: engine, httpPort: port, uiDir: resolveUIDir(),
		store: store, activity: NewActivityLog(store), sampler: NewSystemSampler(),
		verdicts:      NewVerdictStore(cacheDir),
		preOn:         os.Getenv("PRECHECK") != "0",
		preSync:       envIntRange("PRECHECK_SYNC", 2, 0, 8),
		preBudget:     time.Duration(envIntRange("PRECHECK_BUDGET_MS", 1500, 200, 10000)) * time.Millisecond,
		preBackground: envIntRange("PRECHECK_BACKGROUND", 8, 0, 16),
		preInflight:   map[string]chan struct{}{},
		startedAtMs:   time.Now().UnixMilli(),
		sessions:      map[string]*Session{}, nzbURLs: map[string]string{}, inflight: map[string]*openCall{},
		provAggs:      map[string]*providerAgg{},
		blockCache:    bc,
		internalToken: hex.EncodeToString(tokenSum[:]),
		diagCache:     map[string]diagEntry{},
		sessRateLast:  map[string]sessRateSample{},
		prewarmURLs:   map[string]bool{},
		stopCh:        make(chan struct{}),
	}
	go app.rateLoop()
	return app
}

func resolveUIDir() string {
	candidates := []string{}
	if v := os.Getenv("PUBLIC_DIR_REACT"); v != "" {
		candidates = append(candidates, v)
	}
	candidates = append(candidates, "ui-dist", "ui/dist", "/app/ui-dist")
	for _, c := range candidates {
		if _, err := os.Stat(filepath.Join(c, "index.html")); err == nil {
			return c
		}
	}
	return ""
}

func logLine(level, msg string, kv ...any) {
	parts := []string{fmt.Sprintf("[%s] shell: %s", level, msg)}
	for i := 0; i+1 < len(kv); i += 2 {
		parts = append(parts, fmt.Sprintf("%v=%v", kv[i], kv[i+1]))
	}
	fmt.Fprintln(os.Stderr, strings.Join(parts, " "))
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func fmtSize(n int64) string {
	switch {
	case n >= 1<<30:
		return fmt.Sprintf("%.2f GB", float64(n)/(1<<30))
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	default:
		return fmt.Sprintf("%d KB", (n+512)/1024)
	}
}

func elapsedSec(started time.Time) string {
	return fmt.Sprintf("%.1fs", time.Since(started).Seconds())
}

func hostOf(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		return u.Host
	}
	return "indexer"
}

// SnapshotStats folds live counters into the daily rollup.
func (a *App) SnapshotStats() {
	if a.store == nil {
		return
	}
	a.store.Record(a.counters.snapshot())
}

// MaybeSnapshot persists at most every 5s unless forced (dashboard polls).
func (a *App) MaybeSnapshot(force bool) {
	a.snapMu.Lock()
	defer a.snapMu.Unlock()
	if !force && time.Since(a.lastSnapshot) < 5*time.Second {
		return
	}
	a.lastSnapshot = time.Now()
	a.SnapshotStats()
}

// Close snapshots counters and closes the store (shutdown path).
func (a *App) Close() {
	a.stopOnce.Do(func() { close(a.stopCh) })
	a.SnapshotStats()
	if a.store != nil {
		a.store.Close()
	}
}

func (a *App) rememberSession(s *Session) {
	if a.store != nil {
		a.store.RememberSession(s.Hash, s.DisplayName(), s.Size, s.CachedLayout, s.Last.Load())
	}
}

// DisplayName returns the pretty release title when known, else the raw
// (possibly obfuscated) inner filename.
func (s *Session) DisplayName() string {
	if s.DisplayTitle != "" {
		return s.DisplayTitle
	}
	return s.Filename
}

func (a *App) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Headers", "*")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	u := r.URL
	p := u.Path
	keyed := subtle.ConstantTimeCompare([]byte(u.Query().Get("key")), []byte(a.cfg.Key)) == 1
	if strings.HasPrefix(p, "/"+a.cfg.Key+"/") {
		keyed = true
		p = p[len(a.cfg.Key)+1:]
	} else if p == "/"+a.cfg.Key {
		keyed = true
		p = "/"
	}

	if p == "/healthz" {
		enginePort := 0
		if a.engine != nil {
			enginePort = a.engine.Port()
		}
		writeJSON(w, 200, map[string]any{"ok": true, "enginePort": enginePort})
		return
	}

	// Internal NZB route for the engine (token-gated, before the key gate).
	if m := internalNZBRe.FindStringSubmatch(p); m != nil {
		a.serveInternalNZB(w, r, u, m[1])
		return
	}

	// React UI assets + SPA shell (no secrets, before key checks, like TS).
	if a.uiDir != "" {
		if strings.HasPrefix(p, "/assets/") || p == "/favicon.svg" || p == "/favicon.ico" {
			if a.serveStatic(w, r, p) {
				return
			}
		}
		if p == "/" || p == "/index.html" || p == "/app" || p == "/app/" || p == "/app/index.html" {
			a.serveIndex(w, r)
			return
		}
	}

	if !keyed {
		writeJSON(w, 401, map[string]any{"error": "Access key required"})
		return
	}

	switch {
	case p == "/manifest.json":
		writeJSON(w, 200, manifestJSON)
	case streamRouteRe.MatchString(p):
		m := streamRouteRe.FindStringSubmatch(p)
		a.handleFindStreams(w, r, m[1], m[2])
	case p == "/play":
		a.handlePlay(w, r, u)
	case streamPathRe.MatchString(p):
		a.handleStream(w, r, streamPathRe.FindStringSubmatch(p)[1])
	case p == "/api/sessions" && r.Method == http.MethodGet:
		a.handleListSessions(w, r)
	case p == "/api/sessions/close" && r.Method == http.MethodPost:
		a.handleCloseSession(w, r)
	case p == "/api/activity" && r.Method == http.MethodGet:
		a.handleActivity(w, r)
	case p == "/api/activity/clear" && r.Method == http.MethodPost:
		writeJSON(w, 200, map[string]any{"cleared": a.activity.Clear()})
	case p == "/api/stats":
		a.handleStats(w, r)
	case p == "/api/blocked" && r.Method == http.MethodPost:
		writeJSON(w, 200, map[string]any{"cleared": a.blocked.Clear(), "prechecks": a.verdicts.Clear()})
	case p == "/api/config":
		writeJSON(w, 200, publicConfig(a.cfg, originURL(r)+"/"+a.cfg.Key+"/manifest.json"))
	case p == "/api/save" && r.Method == http.MethodPost:
		a.handleSave(w, r)
	case p == "/api/delete" && r.Method == http.MethodPost:
		a.handleDelete(w, r)
	case p == "/api/test" && r.Method == http.MethodPost:
		a.handleTest(w, r)
	case p == "/api/search":
		a.handleSearch(w, r)
	case p == "/api/add":
		a.handleAdd(w, r)
	case strings.HasPrefix(p, "/api/"):
		writeJSON(w, 501, map[string]any{"error": "not implemented in go shell yet (milestone 5)"})
	default:
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(404)
		_, _ = w.Write([]byte("not found"))
	}
}

func (a *App) serveStatic(w http.ResponseWriter, r *http.Request, p string) bool {
	root := filepath.Clean(a.uiDir)
	target := filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(p, "/")))
	if target != root && !strings.HasPrefix(target, root+string(filepath.Separator)) {
		return false
	}
	st, err := os.Stat(target)
	if err != nil || st.IsDir() {
		return false
	}
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	http.ServeFile(w, r, target)
	return true
}

func (a *App) serveIndex(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	http.ServeFile(w, r, filepath.Join(a.uiDir, "index.html"))
}

// serveInternalNZB serves shell-cached NZB bytes to the engine by hash.
func (a *App) serveInternalNZB(w http.ResponseWriter, r *http.Request, u *url.URL, hash string) {
	if a.engine == nil {
		w.WriteHeader(404)
		_, _ = w.Write([]byte("not found"))
		return
	}
	expected := a.internalToken
	if expected == "" && a.engine != nil {
		expected = a.engine.ControlToken()
	}
	given := u.Query().Get("token")
	if expected == "" || subtle.ConstantTimeCompare([]byte(given), []byte(expected)) != 1 {
		w.WriteHeader(404)
		_, _ = w.Write([]byte("not found"))
		return
	}
	a.mu.Lock()
	srcURL := a.nzbURLs[hash]
	a.mu.Unlock()
	if srcURL == "" {
		w.WriteHeader(404)
		_, _ = w.Write([]byte("not found"))
		return
	}
	buf := a.fetcher.Cached(srcURL, true)
	if buf == nil {
		var err error
		buf, err = a.fetcher.Fetch(srcURL)
		if err != nil {
			w.WriteHeader(404)
			_, _ = w.Write([]byte("not found"))
			return
		}
	}
	w.Header().Set("Content-Type", "application/x-nzb")
	w.Header().Set("Content-Length", strconv.Itoa(len(buf)))
	w.WriteHeader(200)
	if r.Method != http.MethodHead {
		_, _ = w.Write(buf)
	}
}

// playSelection carries series season/episode from the stream route through
// the play token to the engine session open.
type playSelection struct {
	Season  int
	Episode int
}

func playCandidates(u *url.URL) ([]string, playSelection, string) {
	out := []string{}
	seen := map[string]bool{}
	add := func(s string) {
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sel := playSelection{}
	title := ""
	if n := u.Query().Get("n"); n != "" {
		if raw, err := decodePlayToken(n); err == nil {
			var parsed struct {
				U []string `json:"u"`
				S int      `json:"s"`
				E int      `json:"e"`
				T string   `json:"t"`
			}
			if json.Unmarshal(raw, &parsed) == nil && len(parsed.U) > 0 {
				for _, x := range parsed.U {
					low := strings.ToLower(x)
					if strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "https://") {
						add(x)
					}
				}
				sel = playSelection{Season: parsed.S, Episode: parsed.E}
				title = parsed.T
			} else {
				var s string
				if json.Unmarshal(raw, &s) == nil {
					add(s)
				}
			}
		} else if strings.HasPrefix(strings.ToLower(n), "http") {
			add(n)
		}
	}
	add(u.Query().Get("nzb"))
	return out, sel, title
}

// encodePlayToken mirrors TS playToken ({u:[...]} base64url), plus optional
// series selection and a display title the Go shell understands.
func encodePlayToken(urls []string, sel playSelection, title string) string {
	payload := map[string]any{"u": urls}
	if sel.Season > 0 {
		payload["s"] = sel.Season
	}
	if sel.Episode > 0 {
		payload["e"] = sel.Episode
	}
	if title != "" {
		payload["t"] = title
	}
	raw, _ := json.Marshal(payload)
	return base64.RawURLEncoding.EncodeToString(raw)
}

func decodePlayToken(n string) ([]byte, error) {
	if raw, err := base64.RawURLEncoding.DecodeString(n); err == nil {
		return raw, nil
	}
	padded := n
	for len(padded)%4 != 0 {
		padded += "="
	}
	return base64.URLEncoding.DecodeString(padded)
}

func (a *App) handlePlay(w http.ResponseWriter, r *http.Request, u *url.URL) {
	candidates, sel, title := playCandidates(u)
	if len(candidates) == 0 {
		writeJSON(w, 400, map[string]any{"error": "Missing NZB link"})
		return
	}
	var lastErr error
	for _, cand := range candidates {
		if a.blocked.IsBlocked(cand) {
			continue
		}
		s, err := a.addNZB(r.Context(), cand, sel, title)
		if err == nil {
			loc := "/" + a.cfg.Key + "/stream/" + s.Hash + "/" + url.PathEscape(s.Filename)
			w.Header().Set("Location", loc)
			w.WriteHeader(302)
			return
		}
		lastErr = err
		a.counters.errors.Add(1)
		var oe *engineclient.OpenError
		if errors.As(err, &oe) && oe.Status == 422 {
			a.blocked.Mark(cand, oe.Msg)
			logLine("warn", "candidate release failed; trying next", "err", scrubURL(err.Error()), "remaining", len(candidates)-1)
			continue
		}
		status := 502
		if strings.Contains(err.Error(), "429") || strings.Contains(err.Error(), "network error") {
			status = 503
		}
		var he *httpError
		if errors.As(err, &he) {
			status = he.status
		}
		logLine("warn", "play failed", "err", scrubURL(err.Error()), "host", hostOf(cand))
		writeJSON(w, status, map[string]any{"error": scrubURL(err.Error())})
		return
	}
	if lastErr != nil {
		writeJSON(w, 422, map[string]any{"error": scrubURL(lastErr.Error())})
		return
	}
	writeJSON(w, 422, map[string]any{"error": "All matching releases are blocklisted as unplayable"})
}

func (a *App) addNZB(ctx context.Context, nzbURL string, sel playSelection, title string) (*Session, error) {
	started := time.Now()
	if !strings.HasPrefix(strings.ToLower(nzbURL), "http://") && !strings.HasPrefix(strings.ToLower(nzbURL), "https://") {
		return nil, &httpError{400, "NZB link must start with http:// or https://"}
	}
	wasCached := a.fetcher.Cached(nzbURL, false) != nil
	if wasCached {
		a.counters.cacheHits.Add(1)
	} else {
		a.counters.cacheMisses.Add(1)
	}
	buf, err := a.fetcher.FetchCtx(ctx, nzbURL)
	if err != nil {
		a.activity.Record("error", "nzb", fmt.Sprintf("NZB download failed · %s after %s · %s", scrubURL(err.Error()), elapsedSec(started), hostOf(nzbURL)))
		return nil, err
	}
	if !wasCached {
		a.activity.RecordActivity("nzb", fmt.Sprintf("NZB downloaded · %s in %s · %s", fmtSize(int64(len(buf))), elapsedSec(started), hostOf(nzbURL)))
	}
	ids, _, err := ParseNZBIDs(buf)
	if err != nil {
		return nil, err
	}
	hash := ComputeNZBHash(ids)

	a.mu.Lock()
	if s, ok := a.sessions[hash]; ok {
		prevLast := s.Last.Load()
		s.Last.Store(time.Now().UnixMilli())
		s.Prewarm.Store(false) // user is playing it now, not just prewarmed
		a.mu.Unlock()
		if time.Now().UnixMilli()-prevLast > 10_000 {
			a.activity.RecordActivity("play", fmt.Sprintf("Stream resumed in %s · %q · %s", elapsedSec(started), s.DisplayName(), fmtSize(s.Size)))
		}
		a.rememberSession(s)
		a.dropPrewarmedSessions(s.Hash)
		return s, nil
	}
	if call, ok := a.inflight[hash]; ok {
		a.mu.Unlock()
		<-call.done
		return call.sess, call.err
	}
	call := &openCall{done: make(chan struct{})}
	a.inflight[hash] = call
	a.mu.Unlock()

	a.userOpens.Add(1)
	sess, oerr := a.openNew(ctx, nzbURL, hash, started, sel, title, true)
	a.userOpens.Add(-1)

	a.mu.Lock()
	call.sess = sess
	call.err = oerr
	delete(a.inflight, hash)
	close(call.done)
	a.mu.Unlock()
	if sess != nil {
		a.dropPrewarmedSessions(sess.Hash)
	}
	return sess, oerr
}

func (a *App) openNew(ctx context.Context, nzbURL, hash string, started time.Time, sel playSelection, title string, userInitiated bool) (*Session, error) {
	if a.engine == nil {
		return nil, fmt.Errorf("engine unavailable")
	}
	if !userInitiated {
		// Prewarm only while idle: wait for user opens to drain, and abort
		// the engine open if a user play arrives while it is in flight.
		for a.userOpens.Load() > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(100 * time.Millisecond):
			}
		}
	}
	a.mu.Lock()
	a.nzbURLs[hash] = nzbURL
	a.mu.Unlock()
	providers := make([]engineclient.Provider, 0, len(a.cfg.Providers))
	providerIDs := []string{}
	total := 0
	for _, p := range a.cfg.Providers {
		if p.Enabled != nil && !*p.Enabled {
			continue
		}
		providers = append(providers, engineclient.Provider{
			Host: p.Host, Port: p.Port, TLS: p.TLS, Username: p.Username, Password: p.Password,
			MaxConnections: p.MaxConnections, Priority: len(providers),
		})
		providerIDs = append(providerIDs, p.ID)
		conns := p.MaxConnections
		if conns < 1 {
			conns = 1
		}
		total += conns
	}
	if len(providers) == 0 {
		return nil, &httpError{400, "Add a Usenet provider in Setup first."}
	}
	servers := make([]string, len(providers))
	for i, p := range providers {
		servers[i] = p.URL()
	}
	internalURL := fmt.Sprintf("http://127.0.0.1:%d/internal/nzb/%s.nzb?token=%s", a.httpPort, hash, a.internalToken)
	var selection *engineclient.Selection
	if sel.Season > 0 || sel.Episode > 0 {
		selection = &engineclient.Selection{Season: sel.Season, Episode: sel.Episode}
	}
	a.openMu.Lock()
	openCtx := ctx
	var cancel context.CancelFunc
	var watchDone chan struct{}
	if !userInitiated {
		openCtx, cancel = context.WithCancel(ctx)
		watchDone = make(chan struct{})
		go func() {
			defer close(watchDone)
			t := time.NewTicker(100 * time.Millisecond)
			defer t.Stop()
			for {
				select {
				case <-openCtx.Done():
					return
				case <-t.C:
					if a.userOpens.Load() > 0 {
						cancel()
						return
					}
				}
			}
		}()
	}
	opened, err := a.engine.OpenSession(openCtx, internalURL, servers, engineclient.OpenConfig{
		Profile: "throughput", MaxConnections: total, FastMKVStartup: true, FastNZBFetch: true, CacheNZB: true,
		AllowPrivateNetwork: true, HoleFilling: true, MaxMissingArticles: 50, MaxConsecutiveMissing: 4,
	}, selection, hash)
	if cancel != nil {
		cancel()
		<-watchDone
	}
	a.openMu.Unlock()
	if err != nil {
		return nil, err
	}
	now := time.Now()
	s := &Session{
		Hash: hash, Filename: opened.Filename, DisplayTitle: title, Size: opened.Size,
		EngineID: opened.ID, EnginePath: opened.Path, NZBURL: nzbURL, ProviderIDs: providerIDs,
		CachedLayout: opened.CacheLookup == "hit",
		StartedAtMs:  now.UnixMilli(),
	}
	s.Last.Store(now.UnixMilli())
	s.Prewarm.Store(!userInitiated)
	a.mu.Lock()
	a.sessions[hash] = s
	a.mu.Unlock()
	a.counters.streamsOpened.Add(1)
	a.rememberSession(s)
	logLine("info", "nuvio engine session opened", "hash", hash, "file", s.Filename, "size", s.Size, "nzbCache", opened.CacheLookup, "prewarm", !userInitiated)
	a.activity.RecordActivity("play", fmt.Sprintf("Stream started in %s · %q · %s · nuvio engine", elapsedSec(started), s.DisplayName(), fmtSize(s.Size)))
	return s, nil
}

func (a *App) recordEngineReports(s *Session, reports []engineclient.ProviderReport) {
	for _, rep := range reports {
		a.counters.downloaded.Add(rep.Bytes)
		a.counters.articles.Add(rep.Articles)
		a.counters.errors.Add(rep.Errors)
		if rep.Server < 0 || rep.Server >= len(s.ProviderIDs) {
			continue
		}
		pid := s.ProviderIDs[rep.Server]
		a.mu.Lock()
		agg := a.provAggs[pid]
		if agg == nil {
			agg = &providerAgg{}
			a.provAggs[pid] = agg
		}
		agg.segmentsFetched += rep.Articles
		agg.bytesDownloaded += rep.Bytes
		agg.missingSegments += rep.Missing
		agg.connectionErrors += rep.Errors
		if rep.TTFBMs > 0 {
			agg.latencySamples++
			agg.latencyTotalMs += rep.TTFBMs
		}
		a.mu.Unlock()
	}
}

// dropPrewarmedSessions closes idle prewarm-only sessions (except keepHash)
// once the user actually plays something: they hold provider connections
// and otherwise inflate the active-stream count.
func (a *App) dropPrewarmedSessions(keepHash string) {
	a.mu.Lock()
	var stale []string
	for h, s := range a.sessions {
		if h != keepHash && s.Prewarm.Load() {
			stale = append(stale, h)
		}
	}
	a.mu.Unlock()
	for _, h := range stale {
		a.dropSession(h, false)
	}
}

func (a *App) dropSession(hash string, wait bool) bool {
	a.mu.Lock()
	s, ok := a.sessions[hash]
	if ok {
		delete(a.sessions, hash)
		delete(a.nzbURLs, hash)
	}
	a.mu.Unlock()
	if !ok {
		return false
	}
	if wait {
		reports := a.engine.CloseSession(context.Background(), s.EngineID)
		a.recordEngineReports(s, reports)
	} else {
		go func() {
			reports := a.engine.CloseSession(context.Background(), s.EngineID)
			a.recordEngineReports(s, reports)
		}()
	}
	return true
}

// DropAllSessions closes every session, waiting for engine reports (shutdown).
func (a *App) DropAllSessions() {
	a.mu.Lock()
	hashes := make([]string, 0, len(a.sessions))
	for h := range a.sessions {
		hashes = append(hashes, h)
	}
	a.mu.Unlock()
	for _, h := range hashes {
		a.dropSession(h, true)
	}
}

// ReapExpired drops sessions idle longer than an hour.
func (a *App) ReapExpired() {
	now := time.Now().UnixMilli()
	a.mu.Lock()
	var stale []string
	for h, s := range a.sessions {
		if now-s.Last.Load() > 3_600_000 {
			stale = append(stale, h)
		}
	}
	a.mu.Unlock()
	for _, h := range stale {
		a.dropSession(h, false)
	}
}

type countingReader struct {
	r  io.Reader
	fn func(int)
}

func (c countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	if n > 0 && c.fn != nil {
		c.fn(n)
	}
	return n, err
}

func (a *App) handleStream(w http.ResponseWriter, r *http.Request, hash string) {
	a.mu.Lock()
	s, ok := a.sessions[hash]
	a.mu.Unlock()
	if !ok {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(404)
		_, _ = w.Write([]byte("Session expired. Start playback again."))
		return
	}
	s.Last.Store(time.Now().UnixMilli())
	if r.Method == http.MethodGet && r.Header.Get("If-Range") == "" && a.blockCache.Enabled() {
		a.serveBlocks(w, r, s)
		return
	}
	a.serveDirect(w, r, s)
}

func (a *App) serveDirect(w http.ResponseWriter, r *http.Request, s *Session) {
	if a.engine == nil || a.engine.Port() == 0 {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(502)
		_, _ = w.Write([]byte("engine unavailable"))
		return
	}
	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, a.engineURL(s).String(), nil)
	if err != nil {
		w.WriteHeader(502)
		return
	}
	if rangeHdr := r.Header.Get("Range"); rangeHdr != "" {
		upReq.Header.Set("Range", rangeHdr)
	}
	if v := r.Header.Get("If-Range"); v != "" {
		upReq.Header.Set("If-Range", v)
	}
	resp, err := http.DefaultTransport.RoundTrip(upReq)
	if err != nil {
		logLine("warn", "stream proxy error", "hash", s.Hash, "err", scrubURL(err.Error()))
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(502)
		_, _ = w.Write([]byte("engine upstream error"))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == 404 {
		a.dropSession(s.Hash, false)
	}
	for _, k := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"} {
		for _, v := range resp.Header.Values(k) {
			w.Header().Add(k, v)
		}
	}
	if w.Header().Get("Content-Type") == "" {
		ext := ""
		if idx := strings.LastIndex(s.Filename, "."); idx >= 0 {
			ext = strings.ToLower(s.Filename[idx+1:])
		}
		ct := mimeByExt[ext]
		if ct == "" {
			ct = "application/octet-stream"
		}
		w.Header().Set("Content-Type", ct)
	}
	w.WriteHeader(resp.StatusCode)
	if r.Method != http.MethodHead {
		body := countingReader{resp.Body, func(n int) {
			s.Served.Add(int64(n))
			a.counters.served.Add(int64(n))
		}}
		_, _ = io.Copy(w, body)
	}
}

var (
	errUpstream404       = fmt.Errorf("engine upstream 404")
	errBlockUnsupported  = fmt.Errorf("engine block fetch unsupported")
	rangeHeaderRe        = regexp.MustCompile(`^bytes=(\d*)-(\d*)$`)
	singleRangeHeaderFmt = "bytes=%d-%d"
)

// engineURL builds the loopback URL for a session capability path, escaping
// per segment (engine paths may contain raw spaces/unicode in filenames).
func (a *App) engineURL(s *Session) *url.URL {
	decoded := strings.TrimPrefix(s.EnginePath, "/")
	escaped := "/" + strings.Join(escapeSegments(decoded), "/")
	u := &url.URL{Scheme: "http", Host: fmt.Sprintf("127.0.0.1:%d", a.engine.Port()), Path: "/" + decoded}
	if escaped != u.Path {
		u.RawPath = escaped
	}
	return u
}

// parseRangeHeader mirrors TS serve() range parsing. valid=false means the
// range is unsatisfiable (416); a non-matching header means full-body 200.
func parseRangeHeader(hdr string, size int64) (start, end int64, isRange, valid bool) {
	if hdr == "" {
		return 0, size, false, true
	}
	m := rangeHeaderRe.FindStringSubmatch(hdr)
	if m == nil {
		return 0, size, false, true
	}
	isRange = true
	if m[1] == "" && m[2] != "" {
		suffix, _ := strconv.ParseInt(m[2], 10, 64)
		start = size - suffix
		if start < 0 {
			start = 0
		}
		end = size
	} else {
		start, _ = strconv.ParseInt(m[1], 10, 64)
		end = size
		if m[2] != "" {
			e, _ := strconv.ParseInt(m[2], 10, 64)
			end = e + 1
			if end > size {
				end = size
			}
		}
	}
	if size == 0 || start >= size || start >= end {
		return 0, 0, true, false
	}
	return start, end, true, true
}

// fetchEngineBytes GETs one aligned block from the engine.
func (a *App) fetchEngineBytes(r *http.Request, s *Session, start, endExcl int64) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, a.engineURL(s).String(), nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Range", fmt.Sprintf(singleRangeHeaderFmt, start, endExcl-1))
	resp, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	body, rerr := io.ReadAll(io.LimitReader(resp.Body, endExcl-start+1))
	if rerr != nil {
		return nil, resp.StatusCode, rerr
	}
	return body, resp.StatusCode, nil
}

// serveBlocks serves a GET range from the disk block cache, fetching missing
// blocks from the engine. Falls back to direct proxying when the engine
// block fetch is unsupported (non-206) before any bytes were written.
func (a *App) serveBlocks(w http.ResponseWriter, r *http.Request, s *Session) {
	size := s.Size
	start, end, isRange, valid := parseRangeHeader(r.Header.Get("Range"), size)
	if !valid {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", size))
		w.WriteHeader(416)
		return
	}
	ext := ""
	if idx := strings.LastIndex(s.Filename, "."); idx >= 0 {
		ext = strings.ToLower(s.Filename[idx+1:])
	}
	ct := mimeByExt[ext]
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Length", strconv.FormatInt(end-start, 10))
	status := 200
	if isRange {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end-1, size))
		status = 206
	}
	responded := false
	writeHeader := func() {
		if !responded {
			w.WriteHeader(status)
			responded = true
		}
	}
	bc := a.blockCache
	for off := start; off < end; {
		bs := (off / bc.BlockSize()) * bc.BlockSize()
		be := bs + bc.BlockSize()
		if be > size {
			be = size
		}
		expected := be - bs
		data, err := bc.Fetch(s.Hash, bs, expected, func() ([]byte, error) {
			body, st, ferr := a.fetchEngineBytes(r, s, bs, be)
			if ferr != nil {
				return nil, ferr
			}
			if st == 404 {
				return nil, errUpstream404
			}
			if st != 206 || int64(len(body)) != expected {
				return nil, errBlockUnsupported
			}
			return body, nil
		})
		if err != nil {
			if errors.Is(err, errUpstream404) {
				a.dropSession(s.Hash, false)
				if !responded {
					w.WriteHeader(404)
					return
				}
			}
			if errors.Is(err, errBlockUnsupported) && !responded {
				a.serveDirect(w, r, s)
				return
			}
			logLine("warn", "stream block fetch failed", "hash", s.Hash, "err", scrubURL(err.Error()))
			if !responded {
				w.Header().Set("Content-Type", "text/plain")
				w.WriteHeader(502)
				_, _ = w.Write([]byte("engine upstream error"))
			}
			return
		}
		writeHeader()
		sliceEnd := be
		if sliceEnd > end {
			sliceEnd = end
		}
		slice := data[off-bs : sliceEnd-bs]
		if _, werr := w.Write(slice); werr != nil {
			return
		}
		s.Served.Add(int64(len(slice)))
		a.counters.served.Add(int64(len(slice)))
		off += int64(len(slice))
	}
	if !responded {
		writeHeader()
	}
}

func escapeSegments(path string) []string {
	parts := strings.Split(path, "/")
	for i, seg := range parts {
		parts[i] = url.PathEscape(seg)
	}
	return parts
}

func (a *App) handleCloseSession(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Hash string `json:"hash"`
	}
	raw, _ := io.ReadAll(io.LimitReader(r.Body, 1<<16))
	_ = json.Unmarshal(raw, &body)
	closed := 0
	a.mu.Lock()
	hashes := make([]string, 0, len(a.sessions))
	for h := range a.sessions {
		if body.Hash == "" || h == body.Hash {
			hashes = append(hashes, h)
		}
	}
	a.mu.Unlock()
	for _, h := range hashes {
		if a.dropSession(h, false) {
			closed++
		}
	}
	writeJSON(w, 200, map[string]any{"closed": closed})
}

func sessionInfo(s *Session, live bool) map[string]any {
	return map[string]any{
		"hash": s.Hash, "filename": s.DisplayName(), "size": s.Size,
		"cachedLayout": s.CachedLayout,
		"url":          "/stream/" + s.Hash + "/" + url.PathEscape(s.Filename),
		"live":         live,
		"prewarm":      s.Prewarm.Load(),
	}
}

func (a *App) liveSessionsSorted() []*Session {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]*Session, 0, len(a.sessions))
	for _, s := range a.sessions {
		out = append(out, s)
	}
	// Sort by Last descending (insertion sort is fine at session scale).
	for i := 1; i < len(out); i++ {
		for j := i; j > 0 && out[j].Last.Load() > out[j-1].Last.Load(); j-- {
			out[j], out[j-1] = out[j-1], out[j]
		}
	}
	return out
}

func (a *App) handleListSessions(w http.ResponseWriter, r *http.Request) {
	live := a.liveSessionsSorted()
	out := make([]map[string]any, 0, len(live))
	for _, s := range live {
		out = append(out, sessionInfo(s, true))
	}
	writeJSON(w, 200, out)
}

func (a *App) handleActivity(w http.ResponseWriter, r *http.Request) {
	now := time.Now().UnixMilli()
	rangeKey := "24h"
	window := int64(activityWindow24hMS)
	if r.URL.Query().Get("range") == "10d" {
		rangeKey = "10d"
		window = activityWindow10dMS
	}
	counts := map[string]int{
		"24h": a.activity.Count(now - activityWindow24hMS),
		"10d": a.activity.Count(now - activityWindow10dMS),
	}
	limit := 500
	if rangeKey == "10d" {
		limit = 1000
	}
	entries := a.activity.Recent(limit, now-window)
	writeJSON(w, 200, map[string]any{
		"range": rangeKey, "since": now - window, "counts": counts,
		"entries": entries, "truncated": len(entries) < counts[rangeKey],
	})
}

func (a *App) diskCacheStats() (bytesTotal int64, count int) {
	_ = filepath.WalkDir(a.cacheDir, func(_ string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, ierr := d.Info(); ierr == nil {
			bytesTotal += info.Size()
			count++
		}
		return nil
	})
	return bytesTotal, count
}

func (a *App) handleStats(w http.ResponseWriter, r *http.Request) {
	a.MaybeSnapshot(false)
	now := time.Now()
	live := a.liveSessionsSorted()
	liveHashes := map[string]bool{}
	sessionsOut := []map[string]any{}
	streamsOut := []map[string]any{}
	activeCount := 0
	for _, s := range live {
		liveHashes[s.Hash] = true
		if !s.Prewarm.Load() {
			activeCount++
		}
		sessionsOut = append(sessionsOut, sessionInfo(s, true))
		streamsOut = append(streamsOut, map[string]any{
			"id": s.Hash, "nzbHash": s.Hash, "filename": s.DisplayName(), "size": s.Size,
			"start": s.StartedAtMs, "bytesServed": s.Served.Load(), "bytesPerSec": math.Float64frombits(uint64(s.rateBits.Load())), "openedAt": s.StartedAtMs,
			"prewarm": s.Prewarm.Load(),
		})
	}
	if a.store != nil {
		for _, rec := range a.store.RecentSessions(30) {
			if liveHashes[rec.Hash] {
				continue
			}
			sessionsOut = append(sessionsOut, map[string]any{
				"hash": rec.Hash, "filename": rec.Filename, "size": rec.Size,
				"cachedLayout": rec.CachedLayout,
				"url":          "/stream/" + rec.Hash + "/" + url.PathEscape(rec.Filename),
				"live":         false,
			})
		}
	}
	providersOut := []map[string]any{}
	liveDiag := a.pollDiagnostics()
	for _, p := range a.cfg.Providers {
		row := map[string]any{
			"providerId": p.ID, "name": providerDisplayName(p), "isBackup": p.IsBackup,
			"segmentsFetched": int64(0), "bytesDownloaded": int64(0), "missingSegments": int64(0),
			"undecodableSegments": int64(0), "connectionErrors": int64(0),
			"avgLatencyMs": 0.0, "p95LatencyMs": 0.0, "successRate": 1.0,
			"bytesPerSec": 0, "inFlight": 0,
		}
		a.mu.Lock()
		var latSamples int64
		var latTotal float64
		if agg := a.provAggs[p.ID]; agg != nil {
			row["segmentsFetched"] = agg.segmentsFetched
			row["bytesDownloaded"] = agg.bytesDownloaded
			row["missingSegments"] = agg.missingSegments
			row["undecodableSegments"] = agg.undecodableSegments
			row["connectionErrors"] = agg.connectionErrors
			latSamples = agg.latencySamples
			latTotal = agg.latencyTotalMs
		}
		a.mu.Unlock()
		if live, ok := liveDiag[p.ID]; ok && live != nil {
			row["segmentsFetched"] = row["segmentsFetched"].(int64) + live.articles
			row["bytesDownloaded"] = row["bytesDownloaded"].(int64) + live.bytes
			row["missingSegments"] = row["missingSegments"].(int64) + live.missing
			row["connectionErrors"] = row["connectionErrors"].(int64) + live.errors
			latSamples += live.ttfbCount
			latTotal += live.ttfbSum
		}
		if latSamples > 0 {
			row["avgLatencyMs"] = latTotal / float64(latSamples)
		}
		providersOut = append(providersOut, row)
	}
	snap := a.counters.snapshot()
	hitRate := 0.0
	if q := snap.CacheHits + snap.CacheMisses; q > 0 {
		hitRate = float64(snap.CacheHits) / float64(q)
	}
	diskBytes, diskCount := a.diskCacheStats()
	curBPS, peakBPS, artLastMin, errLastMin := a.tileRates()
	bytesLastMin := a.bytesLastMinute()
	bandwidth := BandwidthSummary{Day: dayKey(now), MonthStart: dayKey(time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, now.Location()))}
	if a.store != nil {
		bandwidth = a.store.Bandwidth(now)
	}
	writeJSON(w, 200, map[string]any{
		"tiles": map[string]any{
			"activeStreams": activeCount, "currentBytesPerSec": curBPS, "peakBytesPerSec": peakBPS,
			"articlesLastMinute": artLastMin, "errorsLastMinute": errLastMin, "bytesLastMinute": bytesLastMin,
		},
		"streams":   streamsOut,
		"providers": providersOut,
		"sessions":  sessionsOut,
		"cache": map[string]any{
			"hits": snap.CacheHits, "misses": snap.CacheMisses, "hitRate": hitRate,
			"arenaHits": 0, "diskHits": 0, "memBytes": 0, "memCount": 0,
			"diskBytes": diskBytes, "diskCount": diskCount,
		},
		"pool": map[string]any{
			"providerCount": len(a.cfg.Providers), "globalDownloadsInUse": 0,
			"globalDownloadMax": 0, "globalDownloadsOnWire": 0, "globalDownloadsWaiting": 0,
		},
		"totals": map[string]any{
			"bytesDownloaded": snap.BytesDownloaded, "bytesServed": snap.BytesServed,
			"streamsOpened": snap.StreamsOpened, "articles": snap.Articles, "errors": snap.Errors,
			"startedAt": a.startedAtMs,
		},
		"bandwidth":           bandwidth,
		"system":              a.sampler.Stats(),
		"version":             a.sampler.Version(),
		"recentLogs":          a.activity.Recent(10, 0),
		"providersConfigured": len(a.cfg.Providers) > 0,
	})
}

func providerDisplayName(p Provider) string {
	if p.Name != "" {
		return p.Name
	}
	if p.Host != "" {
		return p.Host
	}
	return p.ID
}

// originURL mirrors TS origin(): BASE_URL env, else forwarded proto/host.
func originURL(r *http.Request) string {
	if v := strings.TrimRight(os.Getenv("BASE_URL"), "/"); v != "" {
		return v
	}
	proto := "http"
	if v := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]); v != "" {
		proto = v
	}
	host := r.Header.Get("X-Forwarded-Host")
	if host == "" {
		host = r.Host
	}
	return proto + "://" + host
}

// handleFindStreams is the Stremio /stream/:type/:id.json route: Cinemeta +
// indexer search, size filter, resolution sort, blocklist + precheck
// filtering, then play-token URLs with nearby fallbacks (and series
// selection) embedded.
func (a *App) handleFindStreams(w http.ResponseWriter, r *http.Request, streamType, rawID string) {
	id, err := url.PathUnescape(rawID)
	if err != nil {
		id = rawID
	}
	started := time.Now()
	earlyExit := 0
	if a.cfg.Settings.MaxResults > 0 {
		earlyExit = 2 * a.cfg.Settings.MaxResults
	}
	hits, outcomes, ferr := FindStreamsOpts(r.Context(), a.cfg.Indexers, streamType, id, a.searchOpts(earlyExit))
	if ferr != nil {
		a.activity.Record("error", "search", fmt.Sprintf("Lookup failed after %s · %s · %s", elapsedSec(started), id, scrubURL(ferr.Error())))
		writeJSON(w, 500, map[string]any{"error": scrubURL(ferr.Error())})
		return
	}
	maxSize := int64(a.cfg.Settings.MaxSizeGB * float64(1<<30))
	filtered := make([]Hit, 0, len(hits))
	for _, h := range hits {
		if maxSize > 0 && h.Size > maxSize {
			continue
		}
		filtered = append(filtered, h)
	}
	filtered = rankHits(filtered, "")
	visible := make([]Hit, 0, len(filtered))
	for _, h := range filtered {
		if !a.blocked.IsBlocked(h.NZB) {
			visible = append(visible, h)
		}
	}
	blockedCount := len(filtered) - len(visible)
	urls := make([]string, len(visible))
	for i, h := range visible {
		urls[i] = h.NZB
	}
	dead := a.precheckListing(r.Context(), urls)
	offeredAll := make([]Hit, 0, len(visible))
	for _, h := range visible {
		if !dead[h.NZB] {
			offeredAll = append(offeredAll, h)
		}
	}
	deadCount := len(visible) - len(offeredAll)
	// Slice AFTER blocked/dead filtering: slicing before it (the TS order)
	// lets a few giant files from one indexer crowd out every other
	// indexer's playable results when maxResults is small. Selection is
	// balanced per indexer (auto cap when MaxPerIndexer is unset) with a
	// rank-order fill pass so the list is always full.
	offered := selectBalanced(offeredAll, a.cfg.Settings.MaxResults, a.cfg.Settings.MaxPerIndexer)
	kind := "Movie"
	if streamType == "series" {
		kind = "Series"
	}
	streamsWord := "streams"
	if len(offered) == 1 {
		streamsWord = "stream"
	}
	msg := fmt.Sprintf("%s %s · %d %s in %s", kind, id, len(offered), streamsWord, elapsedSec(started))
	if blockedCount > 0 {
		msg += fmt.Sprintf(" · %d blocked", blockedCount)
	}
	if deadCount > 0 {
		msg += fmt.Sprintf(" · %d dead", deadCount)
	}
	var issues []string
	for _, o := range outcomes {
		if o.Status == "error" || o.Status == "timeout" || o.Status == "cut_off" {
			issues = append(issues, fmt.Sprintf("%s(%s)", o.Indexer, o.Status))
		}
	}
	if len(issues) > 0 {
		if len(issues) > 3 {
			issues = issues[:3]
		}
		msg += fmt.Sprintf(" · indexer issues: %s", strings.Join(issues, ", "))
	}
	level := "info"
	if len(issues) > 0 {
		level = "warn"
	}
	if len(offered) == 0 {
		level = "warn"
	}
	a.activity.Record(level, "search", msg)

	// Series selection from the id carries into the play token.
	sel := playSelection{}
	if streamType == "series" {
		parts := strings.Split(id, ":")
		if len(parts) > 1 {
			sel.Season, _ = strconv.Atoi(parts[1])
		}
		if len(parts) > 2 {
			sel.Episode, _ = strconv.Atoi(parts[2])
		}
	}
	base := originURL(r)
	if len(offered) > 0 {
		// Background-open the top candidate so a click reuses a live
		// session. Idle-only: yields/aborts when a user play arrives.
		a.schedulePrewarm(offered[0].NZB, sel, offered[0].Title)
	}
	streams := make([]map[string]any, 0, len(offered))
	for i, h := range offered {
		res := ResOf(h.Title)
		// Token candidates: this release's primary NZB, then its merged
		// alternate sources (failover for the same release), then the
		// next offered releases — up to 5 URLs total.
		candidates := []string{h.NZB}
		for _, v := range h.Variants {
			if len(candidates) >= 5 {
				break
			}
			candidates = append(candidates, v.URL)
		}
		for j := i + 1; j < len(offered) && len(candidates) < 5; j++ {
			candidates = append(candidates, offered[j].NZB)
		}
		name := "Usenet Streaming"
		if res > 0 {
			name += fmt.Sprintf("\n%dp", res)
		}
		titleLine := fmt.Sprintf("%s\n%.2f GB  %s", h.Title, float64(h.Size)/float64(1<<30), h.Indexer)
		if len(h.Variants) > 0 {
			titleLine += fmt.Sprintf(" (+%d alt)", len(h.Variants))
		}
		streams = append(streams, map[string]any{
			"name":  name,
			"title": titleLine,
			"url":   fmt.Sprintf("%s/%s/play?n=%s", base, a.cfg.Key, encodePlayToken(candidates, sel, h.Title)),
			"behaviorHints": map[string]any{
				"notWebReady": true,
				"bingeGroup":  fmt.Sprintf("mystreamer-%d", res),
			},
		})
	}
	writeJSON(w, 200, map[string]any{"streams": streams})
}
