package shell

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/engineclient"
)

// Session is one shell-side playback session backed by an engine session.
type Session struct {
	Hash       string
	Filename   string
	Size       int64
	EngineID   string
	EnginePath string
	NZBURL     string
	Last       time.Time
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

	mu       sync.Mutex
	sessions map[string]*Session
	nzbURLs  map[string]string
	inflight map[string]*openCall
}

var (
	streamPathRe  = regexp.MustCompile(`^/stream/([0-9a-f]+)/`)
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

// NewApp builds the shell. engineBin may be "" to disable engine-backed
// playback (then /play always fails with 502; milestone parity testing only).
func NewApp(cfg *Config, dataDir, cacheDir string, engine *engineclient.Client) *App {
	port := 8787
	if v := os.Getenv("PORT"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			port = n
		}
	}
	return &App{
		cfg: cfg, dataDir: dataDir, cacheDir: cacheDir,
		fetcher: NewNZBFetcher(cacheDir), blocked: NewBlocklist(cacheDir),
		engine: engine, httpPort: port, uiDir: resolveUIDir(),
		sessions: map[string]*Session{}, nzbURLs: map[string]string{}, inflight: map[string]*openCall{},
	}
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
		writeJSON(w, 200, map[string]any{"ok": true, "enginePort": a.engine.Port()})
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
	case p == "/play":
		a.handlePlay(w, r, u)
	case streamPathRe.MatchString(p):
		a.handleStream(w, r, streamPathRe.FindStringSubmatch(p)[1])
	case p == "/api/sessions/close" && r.Method == http.MethodPost:
		a.handleCloseSession(w, r)
	case p == "/api/stats":
		a.handleStats(w, r)
	case strings.HasPrefix(p, "/api/"):
		writeJSON(w, 501, map[string]any{"error": "not implemented in go shell yet (milestone 2)"})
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
	expected := a.engine.ControlToken()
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

func playCandidates(u *url.URL) []string {
	out := []string{}
	seen := map[string]bool{}
	add := func(s string) {
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	if n := u.Query().Get("n"); n != "" {
		if raw, err := decodePlayToken(n); err == nil {
			var parsed struct {
				U []string `json:"u"`
			}
			if json.Unmarshal(raw, &parsed) == nil && len(parsed.U) > 0 {
				for _, x := range parsed.U {
					if strings.HasPrefix(strings.ToLower(x), "http://") || strings.HasPrefix(strings.ToLower(x), "https://") {
						add(x)
					}
				}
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
	return out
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
	candidates := playCandidates(u)
	if len(candidates) == 0 {
		writeJSON(w, 400, map[string]any{"error": "Missing NZB link"})
		return
	}
	var lastErr error
	for _, cand := range candidates {
		if a.blocked.IsBlocked(cand) {
			continue
		}
		s, err := a.addNZB(r.Context(), cand)
		if err == nil {
			loc := "/" + a.cfg.Key + "/stream/" + s.Hash + "/" + url.PathEscape(s.Filename)
			w.Header().Set("Location", loc)
			w.WriteHeader(302)
			return
		}
		lastErr = err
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
		writeJSON(w, status, map[string]any{"error": scrubURL(err.Error())})
		return
	}
	if lastErr != nil {
		writeJSON(w, 422, map[string]any{"error": scrubURL(lastErr.Error())})
		return
	}
	writeJSON(w, 422, map[string]any{"error": "All matching releases are blocklisted as unplayable"})
}

func (a *App) addNZB(ctx context.Context, nzbURL string) (*Session, error) {
	if !strings.HasPrefix(strings.ToLower(nzbURL), "http://") && !strings.HasPrefix(strings.ToLower(nzbURL), "https://") {
		return nil, &httpError{400, "NZB link must start with http:// or https://"}
	}
	buf, err := a.fetcher.Fetch(nzbURL)
	if err != nil {
		return nil, err
	}
	ids, _, err := ParseNZBIDs(buf)
	if err != nil {
		return nil, err
	}
	hash := ComputeNZBHash(ids)

	a.mu.Lock()
	if s, ok := a.sessions[hash]; ok {
		s.Last = time.Now()
		a.mu.Unlock()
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

	sess, oerr := a.openNew(ctx, nzbURL, hash)

	a.mu.Lock()
	call.sess = sess
	call.err = oerr
	delete(a.inflight, hash)
	close(call.done)
	a.mu.Unlock()
	return sess, oerr
}

func (a *App) openNew(ctx context.Context, nzbURL, hash string) (*Session, error) {
	if a.engine == nil {
		return nil, fmt.Errorf("engine unavailable")
	}
	a.mu.Lock()
	a.nzbURLs[hash] = nzbURL
	a.mu.Unlock()
	providers := make([]engineclient.Provider, 0, len(a.cfg.Providers))
	total := 0
	for _, p := range a.cfg.Providers {
		if p.Enabled != nil && !*p.Enabled {
			continue
		}
		providers = append(providers, engineclient.Provider{
			Host: p.Host, Port: p.Port, TLS: p.TLS, Username: p.Username, Password: p.Password,
			MaxConnections: p.MaxConnections, Priority: len(providers),
		})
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
	internalURL := fmt.Sprintf("http://127.0.0.1:%d/internal/nzb/%s.nzb?token=%s", a.httpPort, hash, a.engine.ControlToken())
	opened, err := a.engine.OpenSession(ctx, internalURL, servers, engineclient.OpenConfig{
		Profile: "throughput", MaxConnections: total, FastNZBFetch: true, CacheNZB: true,
		AllowPrivateNetwork: true, HoleFilling: true, MaxMissingArticles: 50, MaxConsecutiveMissing: 4,
	})
	if err != nil {
		return nil, err
	}
	s := &Session{
		Hash: hash, Filename: opened.Filename, Size: opened.Size,
		EngineID: opened.ID, EnginePath: opened.Path, NZBURL: nzbURL, Last: time.Now(),
	}
	a.mu.Lock()
	a.sessions[hash] = s
	a.mu.Unlock()
	logLine("info", "nuvio engine session opened", "hash", hash, "file", s.Filename, "size", s.Size)
	return s, nil
}

func (a *App) dropSession(hash string) bool {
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
	go a.engine.CloseSession(context.Background(), s.EngineID)
	return true
}

// DropAllSessions closes every session (settings reset / shutdown).
func (a *App) DropAllSessions() {
	a.mu.Lock()
	hashes := make([]string, 0, len(a.sessions))
	for h := range a.sessions {
		hashes = append(hashes, h)
	}
	a.mu.Unlock()
	for _, h := range hashes {
		a.dropSession(h)
	}
}

// ReapExpired drops sessions idle longer than an hour.
func (a *App) ReapExpired() {
	now := time.Now()
	a.mu.Lock()
	var stale []string
	for h, s := range a.sessions {
		if now.Sub(s.Last) > time.Hour {
			stale = append(stale, h)
		}
	}
	a.mu.Unlock()
	for _, h := range stale {
		a.dropSession(h)
	}
}

func (a *App) handleStream(w http.ResponseWriter, r *http.Request, hash string) {
	a.mu.Lock()
	s, ok := a.sessions[hash]
	if ok {
		s.Last = time.Now()
		cp := *s
		s = &cp
	}
	a.mu.Unlock()
	if !ok {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(404)
		_, _ = w.Write([]byte("Session expired. Start playback again."))
		return
	}
	port := 0
	if a.engine != nil {
		port = a.engine.Port()
	}
	if port == 0 {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(502)
		_, _ = w.Write([]byte("engine unavailable"))
		return
	}
	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, fmt.Sprintf("http://127.0.0.1:%d%s", port, s.EnginePath), nil)
	if err != nil {
		w.WriteHeader(502)
		return
	}
	// EnginePath may contain raw spaces/unicode from the filename; escape per
	// segment while preserving slashes. Already-escaped input keeps its %.
	upReq.URL.Path = "/" + strings.Join(escapeSegments(strings.TrimPrefix(s.EnginePath, "/")), "/")
	if rangeHdr := r.Header.Get("Range"); rangeHdr != "" {
		upReq.Header.Set("Range", rangeHdr)
	}
	if v := r.Header.Get("If-Range"); v != "" {
		upReq.Header.Set("If-Range", v)
	}
	resp, err := http.DefaultTransport.RoundTrip(upReq)
	if err != nil {
		logLine("warn", "stream proxy error", "hash", hash, "err", scrubURL(err.Error()))
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(502)
		_, _ = w.Write([]byte("engine upstream error"))
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == 404 {
		a.dropSession(hash)
	}
	for _, k := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Last-Modified", "ETag"} {
		for _, v := range resp.Header.Values(k) {
			w.Header().Add(k, v)
		}
	}
	if w.Header().Get("Content-Type") == "" {
		ext := strings.ToLower(s.Filename[strings.LastIndex(s.Filename, ".")+1:])
		ct := mimeByExt[ext]
		if ct == "" {
			ct = "application/octet-stream"
		}
		w.Header().Set("Content-Type", ct)
	}
	w.WriteHeader(resp.StatusCode)
	if r.Method != http.MethodHead {
		_, _ = io.Copy(w, resp.Body)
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
		if a.dropSession(h) {
			closed++
		}
	}
	writeJSON(w, 200, map[string]any{"closed": closed})
}

func (a *App) handleStats(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	sessions := make([]map[string]any, 0, len(a.sessions))
	for _, s := range a.sessions {
		sessions = append(sessions, map[string]any{"hash": s.Hash, "filename": s.Filename, "size": s.Size})
	}
	a.mu.Unlock()
	writeJSON(w, 200, map[string]any{
		"sessions":            sessions,
		"providersConfigured": len(a.cfg.Providers) > 0,
		"shell":               "go-milestone1",
	})
}
