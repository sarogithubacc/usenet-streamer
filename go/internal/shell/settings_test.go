package shell

import (
	"bytes"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/sarogithubacc/usenet-streamer/go/internal/engineclient"
	"github.com/sarogithubacc/usenet-streamer/go/internal/mocknntp"
)

func newTestApp(t *testing.T, cfg *Config) (*httptest.Server, string) {
	t.Helper()
	dir := t.TempDir()
	cacheDir := filepath.Join(dir, "cache")
	engine := engineclient.NewClient(filepath.Join(dir, "no-engine"), 128, filepath.Join(dir, "nzb-cache"))
	app := NewApp(cfg, dir, cacheDir, engine)
	srv := httptest.NewServer(app)
	t.Cleanup(srv.Close)
	return srv, dir
}

func doJSON(t *testing.T, method, url string, body any) (int, []byte) {
	t.Helper()
	var rd io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	}
	req, _ := http.NewRequest(method, url, rd)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, out
}

func TestSettingsSaveConfigAndDelete(t *testing.T) {
	cfg := &Config{Key: "k123", Providers: []Provider{{ID: "p1", Name: "P1", Host: "news.example.com", Port: 563, TLS: true, Username: "u", Password: "secretpw", MaxConnections: 20}}}
	srv, dir := newTestApp(t, cfg)
	base := srv.URL + "?key=k123"

	// /api/config masks secrets.
	status, body := doJSON(t, "GET", srv.URL+"/api/config?key=k123", nil)
	if status != 200 || strings.Contains(string(body), "secretpw") || !strings.Contains(string(body), `"hasPassword":true`) {
		t.Fatalf("config status=%d body=%s", status, body)
	}
	// Add indexer.
	status, body = doJSON(t, "POST", srv.URL+"/api/save?key=k123", map[string]any{
		"kind": "indexer",
		"item": map[string]any{"name": "MyIdx", "url": "http://idx.example", "apiKey": "idxkey"},
	})
	if status != 200 || !strings.Contains(string(body), "MyIdx") || strings.Contains(string(body), "idxkey") {
		t.Fatalf("save indexer status=%d body=%s", status, body)
	}
	if len(cfg.Indexers) != 1 || cfg.Indexers[0].APIKey != "idxkey" {
		t.Fatalf("indexers=%+v", cfg.Indexers)
	}
	// Persisted to disk.
	raw, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil || !strings.Contains(string(raw), "idxkey") {
		t.Fatalf("persisted config missing indexer: %v", err)
	}
	// Update provider with empty password keeps the old secret.
	status, _ = doJSON(t, "POST", srv.URL+"/api/save?key=k123", map[string]any{
		"kind": "provider",
		"item": map[string]any{"id": "p1", "name": "P1 Renamed", "host": "news2.example.com", "port": 119, "tls": false, "username": "u2", "password": "", "maxConnections": 5},
	})
	if status != 200 || cfg.Providers[0].Password != "secretpw" || cfg.Providers[0].Name != "P1 Renamed" {
		t.Fatalf("update provider status=%d cfg=%+v", status, cfg.Providers[0])
	}
	// Invalid provider (no host) -> 500.
	status, body = doJSON(t, "POST", srv.URL+"/api/save?key=k123", map[string]any{
		"kind": "provider", "item": map[string]any{"name": "NoHost"},
	})
	if status != 500 || !strings.Contains(string(body), "Host is required") {
		t.Fatalf("missing host status=%d body=%s", status, body)
	}
	// Delete provider.
	status, _ = doJSON(t, "POST", srv.URL+"/api/delete?key=k123", map[string]any{"kind": "provider", "id": "p1"})
	if status != 200 || len(cfg.Providers) != 0 {
		t.Fatalf("delete status=%d providers=%d", status, len(cfg.Providers))
	}
	_ = base
}

func TestSettingsTestAndSearch(t *testing.T) {
	// Mock NNTP for the provider test; mock indexer for caps + search.
	payload := make([]byte, 100)
	nntpSrv, err := mocknntp.Serve(map[string][]byte{"seg1@test": mocknntp.BuildArticle(payload, "x.mkv", 0, 100)})
	if err != nil {
		t.Fatal(err)
	}
	defer nntpSrv.Close()
	idxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("t") == "caps" {
			_, _ = w.Write([]byte(`<?xml version="1.0"?><caps><server/></caps>`))
			return
		}
		_, _ = w.Write([]byte(nabXML))
	}))
	defer idxSrv.Close()

	host, port := splitAddr(t, nntpSrv.Addr())
	cfg := &Config{
		Key:       "k123",
		Providers: []Provider{{ID: "p1", Name: "MockNNTP", Host: host, Port: port, Username: "u", Password: "p", MaxConnections: 2}},
		Indexers:  []Indexer{{ID: "i1", Name: "MockIdx", URL: idxSrv.URL, APIKey: "k"}},
	}
	srv, _ := newTestApp(t, cfg)

	status, body := doJSON(t, "POST", srv.URL+"/api/test?key=k123", map[string]any{"kind": "provider", "id": "p1"})
	if status != 200 || !strings.Contains(string(body), "Connected and signed in") {
		t.Fatalf("provider test status=%d body=%s", status, body)
	}
	status, body = doJSON(t, "POST", srv.URL+"/api/test?key=k123", map[string]any{"kind": "indexer", "id": "i1"})
	if status != 200 || !strings.Contains(string(body), "Connected") {
		t.Fatalf("indexer test status=%d body=%s", status, body)
	}
	status, body = doJSON(t, "GET", srv.URL+"/api/search?q=some+movie&key=k123", nil)
	if status != 200 || !strings.Contains(string(body), "Some.Movie.2024.2160p") {
		t.Fatalf("search status=%d body=%s", status, body)
	}
}

func splitAddr(t *testing.T, addr string) (string, int) {
	t.Helper()
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		t.Fatal(err)
	}
	return host, port
}
