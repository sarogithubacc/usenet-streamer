package shell

import (
	"context"
	"math"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/engineclient"
)

// Live-diagnostics polling + rate tracking for /api/stats tiles. The engine
// reports cumulative per-provider counters per session (Diagnostics); the
// shell folds those (live sessions) together with close-time aggregates
// (finished sessions) so provider rows and last-minute counts move during
// playback instead of only at session close.

type diagEntry struct {
	at      time.Time
	reports []engineclient.ProviderReport
}

type liveProvTotals struct {
	articles  int64
	bytes     int64
	missing   int64
	errors    int64
	ttfbSum   float64
	ttfbCount int64
}

type rateSample struct {
	at       int64
	served   int64
	articles int64
	errors   int64
}

type sessRateSample struct {
	served int64
	at     int64
	bps    float64
}

// pollDiagnostics returns per-provider live totals aggregated over live
// sessions, using a 2s per-session cache.
func (a *App) pollDiagnostics() map[string]*liveProvTotals {
	out := map[string]*liveProvTotals{}
	if a.engine == nil {
		return out
	}
	for _, s := range a.liveSessionsSorted() {
		var reports []engineclient.ProviderReport
		a.diagMu.Lock()
		if ent, ok := a.diagCache[s.Hash]; ok && time.Since(ent.at) < 2*time.Second {
			reports = ent.reports
		}
		a.diagMu.Unlock()
		if reports == nil {
			loaded, err := a.engine.Diagnostics(context.Background(), s.EngineID)
			if err == nil {
				reports = loaded
			}
			a.diagMu.Lock()
			if a.diagCache == nil {
				a.diagCache = map[string]diagEntry{}
			}
			a.diagCache[s.Hash] = diagEntry{at: time.Now(), reports: reports}
			a.diagMu.Unlock()
		}
		for _, rep := range reports {
			if rep.Server < 0 || rep.Server >= len(s.ProviderIDs) {
				continue
			}
			t := out[s.ProviderIDs[rep.Server]]
			if t == nil {
				t = &liveProvTotals{}
				out[s.ProviderIDs[rep.Server]] = t
			}
			t.articles += rep.Articles
			t.bytes += rep.Bytes
			t.missing += rep.Missing
			t.errors += rep.Errors
			if rep.TTFBMs > 0 {
				t.ttfbSum += rep.TTFBMs * float64(max64(rep.Articles, 1))
				t.ttfbCount += max64(rep.Articles, 1)
			}
		}
	}
	return out
}

func diagTotals(diag map[string]*liveProvTotals) (articles, errors int64) {
	for _, t := range diag {
		articles += t.articles
		errors += t.errors
	}
	return articles, errors
}

// rateLoop samples counters every second for tile rates and per-stream rates.
func (a *App) rateLoop() {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for {
		select {
		case <-a.stopCh:
			return
		case <-t.C:
			a.rateTick()
		}
	}
}

func (a *App) rateTick() {
	now := time.Now().UnixMilli()
	snap := a.counters.snapshot()
	diagArticles, diagErrors := diagTotals(a.pollDiagnostics())
	totalArticles := snap.Articles + diagArticles
	totalErrors := snap.Errors + diagErrors

	a.rateMu.Lock()
	if n := len(a.rateSamples); n > 0 {
		// Smooth over ~5s: find the newest sample at least 4s old and
		// average since then (1s deltas quantize badly with 4MiB blocks).
		base := a.rateSamples[0]
		for _, sm := range a.rateSamples {
			if sm.at <= now-4000 {
				base = sm
			} else {
				break
			}
		}
		if dt := now - base.at; dt > 0 && base.at != now {
			bps := (snap.BytesServed - base.served) * 1000 / dt
			if bps < 0 {
				bps = 0
			}
			a.rateCurBPS = bps
			if bps > a.ratePeakBPS {
				a.ratePeakBPS = bps
			}
		}
	}
	a.rateSamples = append(a.rateSamples, rateSample{at: now, served: snap.BytesServed, articles: totalArticles, errors: totalErrors})
	for len(a.rateSamples) > 2 && a.rateSamples[0].at < now-70_000 {
		a.rateSamples = a.rateSamples[1:]
	}
	a.rateMu.Unlock()

	// Per-session served rates.
	live := a.liveSessionsSorted()
	a.sessRateMu.Lock()
	seen := map[string]bool{}
	for _, s := range live {
		seen[s.Hash] = true
		served := s.Served.Load()
		bps := 0.0
		if prev, ok := a.sessRateLast[s.Hash]; ok && now > prev.at {
			inst := float64(served-prev.served) * 1000 / float64(now-prev.at)
			if inst < 0 {
				inst = 0
			}
			// EMA so 4MiB-block quantization does not read as on/off.
			bps = 0.7*prev.bps + 0.3*inst
			s.rateBits.Store(int64(math.Float64bits(bps)))
		}
		a.sessRateLast[s.Hash] = sessRateSample{served: served, at: now, bps: bps}
	}
	for h := range a.sessRateLast {
		if !seen[h] {
			delete(a.sessRateLast, h)
		}
	}
	a.sessRateMu.Unlock()
}

// tileRates returns current/peak served B/s and last-minute article/error
// counts from the 1s sample ring.
func (a *App) tileRates() (curBPS, peakBPS, articlesLastMin, errorsLastMin int64) {
	a.rateMu.Lock()
	defer a.rateMu.Unlock()
	curBPS = a.rateCurBPS
	peakBPS = a.ratePeakBPS
	if len(a.rateSamples) == 0 {
		return curBPS, peakBPS, 0, 0
	}
	now := time.Now().UnixMilli()
	last := a.rateSamples[len(a.rateSamples)-1]
	base := a.rateSamples[0]
	for _, sm := range a.rateSamples {
		if sm.at <= now-60_000 {
			base = sm
		} else {
			break
		}
	}
	articlesLastMin = max64(0, last.articles-base.articles)
	errorsLastMin = max64(0, last.errors-base.errors)
	return curBPS, peakBPS, articlesLastMin, errorsLastMin
}

// bytesLastMinute returns served bytes in the last minute from the ring.
func (a *App) bytesLastMinute() int64 {
	a.rateMu.Lock()
	defer a.rateMu.Unlock()
	if len(a.rateSamples) == 0 {
		return 0
	}
	now := time.Now().UnixMilli()
	last := a.rateSamples[len(a.rateSamples)-1]
	base := a.rateSamples[0]
	for _, sm := range a.rateSamples {
		if sm.at <= now-60_000 {
			base = sm
		} else {
			break
		}
	}
	return max64(0, last.served-base.served)
}
