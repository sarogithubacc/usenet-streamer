// Package engineclient is the Go shell's client for the vendored Nuvio
// engine sidecar (third_party/nuvio-usenet-engine). It mirrors the TypeScript
// client in src/nuvio-engine.ts: spawn the binary with a JSON bootstrap on
// stdin (control token, memory cap, NZB cache dir), hold stdin open, read the
// {"protocol":1,"port":N} readiness line from stdout, then drive the bearer-
// authenticated session API on 127.0.0.1. Provider credentials travel only
// inside server URLs on the loopback control call — never log them.
package engineclient

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Provider is one NNTP provider mapped to an engine server URL.
type Provider struct {
	Host           string
	Port           int
	TLS            bool
	Username       string
	Password       string
	MaxConnections int
	Priority       int
}

// URL renders the engine's server form:
// nntp(s)://user:pass@host:port/<connections>?priority=N
func (p Provider) URL() string {
	scheme := "nntp"
	if p.TLS {
		scheme = "nntps"
	}
	userinfo := ""
	if p.Username != "" {
		if p.Password != "" {
			userinfo = url.UserPassword(p.Username, p.Password).String() + "@"
		} else {
			userinfo = url.User(p.Username).String() + "@"
		}
	}
	host := p.Host
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	conns := p.MaxConnections
	if conns < 1 {
		conns = 1
	}
	if conns > 4096 {
		conns = 4096
	}
	priority := p.Priority
	if priority < 0 {
		priority = 0
	}
	return fmt.Sprintf("%s://%s%s:%d/%d?priority=%d", scheme, userinfo, host, p.Port, conns, priority)
}

// Opened is a successfully opened engine session.
type Opened struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	Filename string `json:"filename"`
	Size     int64  `json:"size"`

	// CacheLookup is the engine NZB-cache outcome for this open
	// ("hit"/"miss"/"disabled"), from the startup trace.
	CacheLookup string
}

// OpenConfig mirrors the engine session config the TS shell passes.
type OpenConfig struct {
	Profile               string `json:"profile"`
	MaxConnections        int    `json:"maxConnections"`
	FastMKVStartup        bool   `json:"fastMkvStartup"`
	FastNZBFetch          bool   `json:"fastNZBFetch"`
	CacheNZB              bool   `json:"cacheNZB"`
	AllowPrivateNetwork   bool   `json:"allowPrivateNetwork"`
	HoleFilling           bool   `json:"holeFilling"`
	MaxMissingArticles    int    `json:"maxMissingArticles"`
	MaxConsecutiveMissing int    `json:"maxConsecutiveMissing"`
}

// OpenError is a non-2xx session-open response (422 = definitive refusal).
type OpenError struct {
	Status int
	Msg    string
}

func (e *OpenError) Error() string {
	return fmt.Sprintf("nuvio open failed (HTTP %d): %s", e.Status, e.Msg)
}

var urlRe = regexp.MustCompile(`https?://\S+`)

func scrub(s string) string {
	s = urlRe.ReplaceAllString(s, "<url>")
	if len(s) > 300 {
		s = s[:300]
	}
	return s
}

// Client owns one engine child process.
type Client struct {
	binPath     string
	memoryMiB   int
	nzbCacheDir string
	token       string

	mu   sync.Mutex
	cmd  *exec.Cmd
	port int
	// startErr/startDone implement single-flight spawn.
	startDone chan struct{}
	startErr  error
}

func NewClient(binPath string, memoryMiB int, nzbCacheDir string) *Client {
	if memoryMiB < 64 {
		memoryMiB = 64
	}
	if memoryMiB > 512 {
		memoryMiB = 512
	}
	var b [24]byte
	_, _ = rand.Read(b[:])
	return &Client{
		binPath:     binPath,
		memoryMiB:   memoryMiB,
		nzbCacheDir: nzbCacheDir,
		token:       hex.EncodeToString(b[:]),
	}
}

// Port returns the engine TCP port, or 0 while not started.
func (c *Client) Port() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.port
}

// ControlToken authenticates the shell's loopback NZB route to the engine.
func (c *Client) ControlToken() string { return c.token }

func (c *Client) ensureStarted(ctx context.Context) (int, error) {
	c.mu.Lock()
	if c.port != 0 {
		port := c.port
		c.mu.Unlock()
		return port, nil
	}
	if c.startDone != nil {
		done := c.startDone
		c.mu.Unlock()
		select {
		case <-done:
			c.mu.Lock()
			defer c.mu.Unlock()
			if c.port != 0 {
				return c.port, nil
			}
			return 0, c.startErr
		case <-ctx.Done():
			return 0, ctx.Err()
		}
	}
	done := make(chan struct{})
	c.startDone = done
	c.mu.Unlock()

	port, err := c.spawn(ctx)

	c.mu.Lock()
	c.startErr = err
	if err == nil {
		c.port = port
	}
	c.startDone = nil
	close(done)
	c.mu.Unlock()
	return port, err
}

func (c *Client) spawn(ctx context.Context) (int, error) {
	if err := os.MkdirAll(c.nzbCacheDir, 0o755); err != nil {
		return 0, err
	}
	cmd := exec.Command(c.binPath)
	if cmd.Env == nil {
		cmd.Env = os.Environ()
	}
	found := false
	for _, kv := range cmd.Env {
		if strings.HasPrefix(kv, "GODEBUG=") {
			found = true
			break
		}
	}
	if !found {
		cmd.Env = append(cmd.Env, "GODEBUG=madvdontneed=1")
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return 0, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return 0, err
	}
	cmd.Stderr = &logWriter{}
	if err := cmd.Start(); err != nil {
		return 0, err
	}
	c.mu.Lock()
	c.cmd = cmd
	c.mu.Unlock()
	go func() {
		_ = cmd.Wait()
		c.mu.Lock()
		if c.cmd == cmd {
			c.cmd = nil
			c.port = 0
		}
		c.mu.Unlock()
	}()

	bootstrap, _ := json.Marshal(map[string]any{
		"token":       c.token,
		"memoryMiB":   c.memoryMiB,
		"nzbCacheDir": c.nzbCacheDir,
	})
	if _, err := stdin.Write(append(bootstrap, '\n')); err != nil {
		return 0, fmt.Errorf("engine bootstrap write: %w", err)
	}
	// stdin intentionally left open: EOF tells the engine the parent died.

	type result struct {
		port int
		err  error
	}
	ch := make(chan result, 1)
	go func() {
		line, err := bufio.NewReader(stdout).ReadString('\n')
		if err != nil && line == "" {
			ch <- result{0, fmt.Errorf("engine exited before ready: %w", err)}
			return
		}
		var ready struct {
			Protocol int `json:"protocol"`
			Port     int `json:"port"`
		}
		if err := json.Unmarshal([]byte(strings.TrimSpace(line)), &ready); err != nil || ready.Port == 0 {
			ch <- result{0, fmt.Errorf("engine bad readiness record: %s", scrub(line))}
			return
		}
		ch <- result{ready.Port, nil}
	}()
	select {
	case r := <-ch:
		return r.port, r.err
	case <-ctx.Done():
		return 0, ctx.Err()
	case <-time.After(30 * time.Second):
		return 0, fmt.Errorf("engine not ready within 30s")
	}
}

type logWriter struct{}

func (logWriter) Write(p []byte) (int, error) {
	for _, line := range strings.Split(strings.TrimSpace(string(p)), "\n") {
		if line != "" {
			fmt.Fprintf(os.Stderr, "[warn] nuvio-engine: %s\n", scrub(line))
		}
	}
	return len(p), nil
}

func (c *Client) request(ctx context.Context, method, path string, body any) (int, []byte, error) {
	port, err := c.ensureStarted(ctx)
	if err != nil {
		return 0, nil, err
	}
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, fmt.Sprintf("http://127.0.0.1:%d%s", port, path), reader)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	text, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, text, err
}

// Selection mirrors the engine session selection (series episodes).
type Selection struct {
	Season  int `json:"season,omitempty"`
	Episode int `json:"episode,omitempty"`
}

// OpenSession opens a streaming session for an NZB URL. cacheScope, when
// non-empty, namespaces the engine NZB cache entry (stable across restarts
// when paired with a stable URL, unlike the per-boot control token).
func (c *Client) OpenSession(ctx context.Context, nzbURL string, servers []string, cfg OpenConfig, selection *Selection, cacheScope string) (*Opened, error) {
	ctx, cancel := context.WithTimeout(ctx, 180*time.Second)
	defer cancel()
	body := map[string]any{
		"nzbUrl":  nzbURL,
		"servers": servers,
		"config":  cfg,
	}
	if cacheScope != "" {
		body["cacheScope"] = cacheScope
	}
	if selection != nil && (selection.Season > 0 || selection.Episode > 0) {
		body["selection"] = selection
	}
	var status int
	var text []byte
	var err error
	// The engine rejects concurrent opens with 409; retry briefly in case
	// an open from elsewhere is still in flight (the shell also serializes).
	for attempt := 0; ; attempt++ {
		status, text, err = c.request(ctx, http.MethodPost, "/sessions", body)
		if err != nil {
			return nil, err
		}
		if status != 409 || attempt >= 5 {
			break
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Duration(500<<attempt) * time.Millisecond):
		}
	}
	if status < 200 || status >= 300 {
		return nil, &OpenError{Status: status, Msg: scrub(strings.TrimSpace(string(text)))}
	}
	var raw struct {
		Opened
		Startup *struct {
			NZBCache *struct {
				Lookup string `json:"lookup"`
			} `json:"nzbCache"`
		} `json:"startup"`
	}
	if err := json.Unmarshal(text, &raw); err != nil || raw.ID == "" || raw.Path == "" || raw.Filename == "" {
		return nil, fmt.Errorf("nuvio open failed: incomplete response")
	}
	opened := raw.Opened
	if raw.Startup != nil && raw.Startup.NZBCache != nil {
		opened.CacheLookup = raw.Startup.NZBCache.Lookup
	}
	return &opened, nil
}

// Diagnostics returns live per-provider reports for a session (cumulative
// session-to-date), mirroring DELETE's reports but without closing it.
func (c *Client) Diagnostics(ctx context.Context, id string) ([]ProviderReport, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	status, text, err := c.request(ctx, http.MethodGet, "/sessions/"+url.PathEscape(id)+"/diagnostics", nil)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("diagnostics HTTP %d", status)
	}
	var parsed struct {
		Providers []ProviderReport `json:"providers"`
	}
	if json.Unmarshal(text, &parsed) != nil {
		return nil, nil
	}
	return parsed.Providers, nil
}

// ProviderReport is one provider's contribution to a closed session, as
// reported by DELETE /sessions/<id> (server = index into the open request's
// servers array; never host/account).
type ProviderReport struct {
	Server   int     `json:"server"`
	Articles int64   `json:"articles"`
	Bytes    int64   `json:"bytes"`
	Missing  int64   `json:"missing"`
	Errors   int64   `json:"errors"`
	TTFBMs   float64 `json:"ttfbMs"`
}

// CloseSession closes a session and returns per-provider reports (empty on
// 204/no-body or failure). Best-effort: never fails the caller hard.
func (c *Client) CloseSession(ctx context.Context, id string) []ProviderReport {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	status, text, err := c.request(ctx, http.MethodDelete, "/sessions/"+url.PathEscape(id), nil)
	if err != nil || status < 200 || status >= 300 || len(text) == 0 {
		return nil
	}
	var parsed struct {
		Providers []ProviderReport `json:"providers"`
	}
	if json.Unmarshal(text, &parsed) != nil {
		return nil
	}
	return parsed.Providers
}

// Stop terminates the child (stdin EOF, then SIGTERM via process kill).
func (c *Client) Stop() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cmd != nil && c.cmd.Process != nil {
		_ = c.cmd.Process.Kill()
		c.cmd = nil
	}
	c.port = 0
}
