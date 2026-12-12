package shell

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/engineclient"
)

func TestRateSmoothingWindow(t *testing.T) {
	dir := t.TempDir()
	app := NewApp(&Config{Key: "k"}, dir, filepath.Join(dir, "cache"), nil)
	defer app.Close()

	now := time.Now().UnixMilli()
	app.rateMu.Lock()
	app.rateSamples = []rateSample{
		{at: now - 10000, served: 0, articles: 0, errors: 0},
		{at: now - 5000, served: 25_000_000, articles: 10, errors: 1},
	}
	app.rateMu.Unlock()
	app.counters.served.Store(50_000_000)
	app.counters.articles.Store(20)
	app.counters.errors.Store(2)

	app.rateTick()
	cur, peak, artLast, errLast := app.tileRates()
	// Smoothed over the ~5s-old sample: (50M-25M)/~5s ≈ 5 MB/s, not a 1s spike.
	if cur < 3_900_000 || cur > 5_000_001 {
		t.Fatalf("currentBPS=%d, want ~5_000_000 (5s-smoothed)", cur)
	}
	if peak < cur {
		t.Fatalf("peak %d < cur %d", peak, cur)
	}
	if artLast < 10 || errLast < 1 {
		t.Fatalf("last-minute counts art=%d err=%d, want >=10/>=1", artLast, errLast)
	}
}

// A prewarmed (idle, never-played) session must not count as an active
// stream, and playing something else drops it.
func TestPrewarmExcludedFromActiveTiles(t *testing.T) {
	dir := t.TempDir()
	engine := engineclient.NewClient(filepath.Join(dir, "no-engine"), 128, filepath.Join(dir, "nzb-cache"))
	app := NewApp(&Config{Key: "k"}, dir, filepath.Join(dir, "cache"), engine)
	defer app.Close()
	srv := httptest.NewServer(app)
	defer srv.Close()

	mk := func(hash string, prewarm bool) *Session {
		s := &Session{Hash: hash, Filename: hash + ".mkv", EngineID: "eid-" + hash, StartedAtMs: time.Now().UnixMilli()}
		s.Last.Store(time.Now().UnixMilli())
		s.Prewarm.Store(prewarm)
		return s
	}
	app.mu.Lock()
	app.sessions["aaaa"] = mk("aaaa", true)
	app.sessions["bbbb"] = mk("bbbb", false)
	app.mu.Unlock()

	resp, err := http.Get(srv.URL + "/api/stats?key=k")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var stats struct {
		Tiles struct {
			ActiveStreams int `json:"activeStreams"`
		} `json:"tiles"`
		Streams []struct {
			Hash    string `json:"nzbHash"`
			Prewarm bool   `json:"prewarm"`
		} `json:"streams"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&stats); err != nil {
		t.Fatal(err)
	}
	if stats.Tiles.ActiveStreams != 1 {
		t.Fatalf("activeStreams=%d, want 1 (prewarm excluded)", stats.Tiles.ActiveStreams)
	}
	flags := map[string]bool{}
	for _, s := range stats.Streams {
		flags[s.Hash] = s.Prewarm
	}
	if !flags["aaaa"] || flags["bbbb"] {
		t.Fatalf("stream prewarm flags=%v", flags)
	}

	app.dropPrewarmedSessions("bbbb")
	app.mu.Lock()
	_, hasPrewarm := app.sessions["aaaa"]
	_, hasUser := app.sessions["bbbb"]
	app.mu.Unlock()
	if hasPrewarm || !hasUser {
		t.Fatalf("after drop: prewarm present=%v user present=%v", hasPrewarm, hasUser)
	}
}
