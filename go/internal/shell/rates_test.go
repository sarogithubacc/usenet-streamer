package shell

import (
	"path/filepath"
	"testing"
	"time"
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
