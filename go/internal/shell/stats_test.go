package shell

import (
	"path/filepath"
	"testing"
	"time"
)

func TestStatsStoreRoundTrip(t *testing.T) {
	file := filepath.Join(t.TempDir(), "stats.db")
	s := OpenStatsStore(file)
	if s.db == nil {
		t.Fatal("store disabled (no db)")
	}
	s.Record(Counters{BytesDownloaded: 100, BytesServed: 90, StreamsOpened: 1, Articles: 3, Errors: 1, CacheHits: 2, CacheMisses: 1})
	s.Record(Counters{BytesDownloaded: 250, BytesServed: 200, StreamsOpened: 2, Articles: 5, Errors: 1, CacheHits: 3, CacheMisses: 1})
	s.RememberSession("abc", "Movie.mkv", 12345, false, time.Now().UnixMilli()-2000)
	s.RememberSession("def", "Other.mkv", 999, true, time.Now().UnixMilli()-1000)
	s.AppendActivity(time.Now().UnixMilli()-1000, "info", "play", "hello")
	s.AppendActivity(time.Now().UnixMilli(), "warn", "nzb", "slow")

	bw := s.Bandwidth(time.Now())
	if bw.Today.Downloaded != 250 || bw.Today.Served != 200 {
		t.Fatalf("bandwidth today = %+v, want 250/200 (delta-folded)", bw.Today)
	}
	if bw.CacheLast30.Hits != 3 || bw.CacheLast30.Misses != 1 {
		t.Fatalf("cache rollup = %+v", bw.CacheLast30)
	}
	if bw.TrackedSince == nil {
		t.Fatal("trackedSince nil")
	}
	sessions := s.RecentSessions(10)
	if len(sessions) != 2 || sessions[0].Hash != "def" || !sessions[0].CachedLayout {
		t.Fatalf("sessions = %+v", sessions)
	}
	acts := s.Activity(0, 10)
	if len(acts) != 2 || acts[0].Msg != "slow" {
		t.Fatalf("activity = %+v", acts)
	}
	if n := s.ActivityCount(time.Now().UnixMilli() - 500); n != 1 {
		t.Fatalf("count recent = %d, want 1", n)
	}
	if n := s.ClearActivity(); n != 2 {
		t.Fatalf("clear = %d, want 2", n)
	}
	s.Close()

	// Reopen: sessions persist, activity cleared, schema compatible.
	s2 := OpenStatsStore(file)
	defer s2.Close()
	if got := s2.RecentSessions(10); len(got) != 2 {
		t.Fatalf("after reopen sessions = %+v", got)
	}
	if got := s2.Activity(0, 10); len(got) != 0 {
		t.Fatalf("after reopen activity = %+v", got)
	}
}

func TestActivityLogScrubAndSeed(t *testing.T) {
	store := OpenStatsStore(filepath.Join(t.TempDir(), "stats.db"))
	defer store.Close()
	log := NewActivityLog(store)
	log.Record("info", "play", "Stream started http://indexer.example/x.nzb?apikey=SECRET12345 token=abc")
	log.Record("info", "play", "operation was aborted by user") // noise, dropped
	entries := log.Recent(10, 0)
	if len(entries) != 1 {
		t.Fatalf("entries = %+v", entries)
	}
	msg := entries[0].Msg
	if contains(msg, "SECRET12345") || contains(msg, "token=abc") {
		t.Fatalf("secret leaked in msg: %s", msg)
	}
	if !contains(msg, "http://indexer.example") {
		t.Fatalf("origin not kept: %s", msg)
	}
	// Fresh log seeds from the store.
	log2 := NewActivityLog(store)
	if got := log2.Recent(10, 0); len(got) != 1 {
		t.Fatalf("seeded entries = %+v", got)
	}
	if n := log2.Clear(); n != 1 {
		t.Fatalf("clear = %d", n)
	}
	if got := log2.Recent(10, 0); len(got) != 0 {
		t.Fatalf("after clear = %+v", got)
	}
}

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (func() bool {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
		return false
	})()
}

func TestSystemSamplerSmoke(t *testing.T) {
	s := NewSystemSampler()
	st := s.Stats()
	if st.CPU.Cores < 1 || st.Memory.Total <= 0 {
		t.Fatalf("system stats = %+v", st)
	}
	v := s.Version()
	if v.Platform == "" || v.Arch == "" || v.Node == "" {
		t.Fatalf("version = %+v", v)
	}
}
