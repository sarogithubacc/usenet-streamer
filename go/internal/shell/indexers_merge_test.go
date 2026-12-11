package shell

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func mkHit(title string, size int64, indexer string, priority int) Hit {
	return Hit{Title: title, Size: size, Indexer: indexer, IndexerID: indexer, Priority: priority, NZB: "http://i.example/" + indexer + ".nzb"}
}

func TestMergeDedupByGUID(t *testing.T) {
	a := mkHit("Film.2024.2160p.A", 2_000_000_000, "IdxA", 0)
	a.InfoHash = "ABCDEF0123456789ABCDEF0123456789ABCDEF01"
	b := mkHit("Film 2024 2160p B", 2_500_000_000, "IdxB", 1)
	b.InfoHash = "abcdef0123456789abcdef0123456789abcdef01"
	out := mergeHits([]Hit{a, b}, 1.0)
	if len(out) != 1 {
		t.Fatalf("guid dedup merged=%d, want 1: %+v", len(out), out)
	}
	if len(out[0].Variants) != 1 || out[0].Variants[0].Indexer != "IdxB" {
		t.Fatalf("variants=%+v", out[0].Variants)
	}
}

func TestMergeDedupNormalizedTitle(t *testing.T) {
	a := mkHit("Film.2024.1080p.WEB-DL", 1_000_000_000, "IdxA", 0)
	b := mkHit("film 2024 1080p web-dl", 1_000_000_000, "IdxB", 1)
	out := mergeHits([]Hit{b, a}, 1.0) // reversed input: priority must still win
	if len(out) != 1 || out[0].Indexer != "IdxA" {
		t.Fatalf("normalized dedup = %+v", out)
	}
}

func TestMergeSmartSizeTolerance(t *testing.T) {
	a := mkHit("Film.2024.1080p.WEB-DL", 1_000_000_000, "IdxA", 0)
	near := mkHit("Film.2024.1080p.WEB-DL", 1_005_000_000, "IdxB", 1) // +0.5%
	if out := mergeHits([]Hit{a, near}, 1.0); len(out) != 1 {
		t.Fatalf("+0.5%% size diff: merged=%d, want 1", len(out))
	}
	far := mkHit("Film.2024.1080p.WEB-DL", 1_020_000_000, "IdxB", 1) // +2%
	if out := mergeHits([]Hit{a, far}, 1.0); len(out) != 2 {
		t.Fatalf("+2%% size diff: merged=%d, want 2 (no merge)", len(out))
	}
}

func TestMergeNoFalseMerges(t *testing.T) {
	ep1 := mkHit("Show.S01E01.1080p.WEB-DL", 1_000_000_000, "IdxA", 0)
	ep2 := mkHit("Show.S01E02.1080p.WEB-DL", 1_000_000_000, "IdxA", 0)
	if out := mergeHits([]Hit{ep1, ep2}, 1.0); len(out) != 2 {
		t.Fatalf("different episodes merged=%d, want 2", len(out))
	}
	hd := mkHit("Film.2024.720p.WEB-DL", 1_000_000_000, "IdxA", 0)
	uhd := mkHit("Film.2024.2160p.WEB-DL", 1_000_000_000, "IdxB", 1)
	if out := mergeHits([]Hit{hd, uhd}, 1.0); len(out) != 2 {
		t.Fatalf("different resolutions merged=%d, want 2", len(out))
	}
}

func TestMergeKeepsVariantsAndFillsMetadata(t *testing.T) {
	winner := mkHit("Film.2024.2160p.WEB-DL-GRP", 2_000_000_000, "IdxA", 0)
	dup := mkHit("Film.2024.2160p.WEB-DL-GRP", 2_000_500_000, "IdxB", 1)
	dup.GUID = "http://idx.example/guid/42"
	dup.Grabs = 77
	dup.Age = 3
	out := mergeHits([]Hit{dup, winner}, 1.0)
	if len(out) != 1 {
		t.Fatalf("merged=%d", len(out))
	}
	got := out[0]
	if got.Indexer != "IdxA" || got.Grabs != 77 || got.GUID == "" || got.Age != 3 {
		t.Fatalf("winner metadata not filled: %+v", got)
	}
	if len(got.Variants) != 1 || got.Variants[0].URL != dup.NZB || got.Variants[0].Priority != 1 {
		t.Fatalf("variants=%+v", got.Variants)
	}
	if got.ID == "" || got.DownloadURL != got.NZB || got.SizeBytes != got.Size {
		t.Fatalf("stable id/aliases missing: %+v", got)
	}
}

func TestSelectBalancedCapsDominantIndexer(t *testing.T) {
	ranked := []Hit{}
	for i := 0; i < 10; i++ {
		ranked = append(ranked, mkHit("Film.2024.2160p.A"+string(rune('a'+i)), 3_000_000_000-int64(i), "IdxA", 0))
	}
	for i := 0; i < 2; i++ {
		ranked = append(ranked, mkHit("Film.2024.2160p.B"+string(rune('a'+i)), 1_000_000_000, "IdxB", 1))
	}
	out := selectBalanced(ranked, 4, 0) // auto cap = ceil(4/2) = 2
	if len(out) != 4 {
		t.Fatalf("selected=%d, want 4", len(out))
	}
	counts := map[string]int{}
	for _, h := range out {
		counts[h.Indexer]++
	}
	if counts["IdxA"] != 2 || counts["IdxB"] != 2 {
		t.Fatalf("balance counts=%v, want 2/2", counts)
	}
	if out[0].Indexer != "IdxA" {
		t.Fatalf("top-ranked hit must stay first: %+v", out[0])
	}
}

func TestRankDeterministicTieBreakers(t *testing.T) {
	lowPrioBig := mkHit("same title 1080p", 5_000_000_000, "IdxB", 1)
	highPrioSmall := mkHit("same title 1080p", 1_000_000_000, "IdxA", 0)
	out := rankHits([]Hit{lowPrioBig, highPrioSmall}, "")
	if out[0].Indexer != "IdxA" {
		t.Fatalf("priority should beat size at equal resolution: %+v", out)
	}
	a := mkHit("Beta.1080p", 1_000_000_000, "IdxA", 0)
	b := mkHit("Alpha.1080p", 1_000_000_000, "IdxA", 0)
	out = rankHits([]Hit{a, b}, "")
	if out[0].Title != "Alpha.1080p" {
		t.Fatalf("title tie-break failed: %+v", out[0])
	}
}

func TestSearchIsolationAndOutcomes(t *testing.T) {
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(nabXML))
	}))
	defer okSrv.Close()
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`<?xml version="1.0"?><error code="100" description="Invalid API Key"/>`))
	}))
	defer errSrv.Close()
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(2 * time.Second)
		_, _ = w.Write([]byte(nabXML))
	}))
	defer slowSrv.Close()
	off := false
	indexers := []Indexer{
		{ID: "ok", Name: "OKIdx", URL: okSrv.URL, APIKey: "k"},
		{ID: "bad", Name: "BadIdx", URL: errSrv.URL, APIKey: "k"},
		{ID: "slow", Name: "SlowIdx", URL: slowSrv.URL, APIKey: "k"},
		{ID: "off", Name: "OffIdx", URL: okSrv.URL, APIKey: "k", Enabled: &off},
	}
	hits, outcomes, errs := SearchAllDetailedOpts(context.Background(), indexers, map[string]string{"t": "search", "q": "x"},
		SearchOpts{PerIndexerTimeout: 150 * time.Millisecond, GlobalTimeout: 5 * time.Second})
	if len(hits) == 0 {
		t.Fatal("expected hits from the healthy indexer")
	}
	byStatus := map[string]string{}
	for _, o := range outcomes {
		byStatus[o.IndexerID] = o.Status
	}
	if byStatus["ok"] != "ok" || byStatus["bad"] != "error" || byStatus["slow"] != "timeout" || byStatus["off"] != "disabled" {
		t.Fatalf("outcomes=%+v", outcomes)
	}
	if len(errs) != 2 {
		t.Fatalf("errors=%v, want error+timeout entries", errs)
	}
}

func TestMissingFieldsDoNotCrash(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`<?xml version="1.0"?><rss version="2.0"><channel>` +
			`<item><title>Bare.Release.2024</title><link>http://i.example/bare.nzb</link></item>` +
			`</channel></rss>`))
	}))
	defer srv.Close()
	hits, _ := SearchAllDetailed(context.Background(), []Indexer{{ID: "x", Name: "BareIdx", URL: srv.URL, APIKey: "k"}}, map[string]string{"t": "search", "q": "bare"})
	if len(hits) != 1 || hits[0].Size != 0 || hits[0].NormalizedTitle == "" {
		t.Fatalf("bare hit = %+v", hits)
	}
	out := mergeHits(hits, 1.0)
	if len(out) != 1 || out[0].ID == "" {
		t.Fatalf("merged bare hit = %+v", out)
	}
}
