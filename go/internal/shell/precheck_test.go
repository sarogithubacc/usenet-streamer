package shell

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"testing"
	"time"
)

func TestSampleIDsSpread(t *testing.T) {
	ids := make([]string, 100)
	for i := range ids {
		ids[i] = fmt.Sprintf("id%d@test", i)
	}
	got := SampleIDs(ids, 8)
	if len(got) != 8 || got[0] != "id0@test" || got[7] != "id99@test" {
		t.Fatalf("sample = %v", got)
	}
	dup := SampleIDs([]string{"a@x", "a@x", "b@x"}, 8)
	if len(dup) != 2 {
		t.Fatalf("dedup sample = %v", dup)
	}
}

func TestPrecheckVerdicts(t *testing.T) {
	ids := []string{"s1@test", "s2@test", "s3@test", "s4@test", "s5@test", "s6@test", "s7@test", "s8@test"}
	absent := func(context.Context, string) (bool, bool, error) { return false, true, nil }
	if r := PrecheckIDsWithStat(context.Background(), ids, absent); r.Verdict != "dead" || r.Checked != 8 || r.Absent != 8 {
		t.Fatalf("all absent = %+v, want dead/8/8", r)
	}
	onePresent := func(_ context.Context, id string) (bool, bool, error) { return id == "s3@test", true, nil }
	if r := PrecheckIDsWithStat(context.Background(), ids, onePresent); r.Verdict != "ok" || r.Present != 1 {
		t.Fatalf("one present = %+v, want ok/1", r)
	}
	errStat := func(context.Context, string) (bool, bool, error) { return false, false, errors.New("boom") }
	if r := PrecheckIDsWithStat(context.Background(), ids, errStat); r.Verdict != "unknown" {
		t.Fatalf("all errors = %+v, want unknown", r)
	}
	if r := PrecheckIDsWithStat(context.Background(), ids[:2], absent); r.Verdict != "unknown" {
		t.Fatalf("tiny sample all absent = %+v, want unknown (<3 answers rule)", r)
	}
}

func TestVerdictStoreRoundTrip(t *testing.T) {
	dir := t.TempDir()
	vs := NewVerdictStore(dir)
	url := "http://idx.example/x.nzb?apikey=secret"
	if _, ok := vs.Get(url); ok {
		t.Fatal("unexpected verdict")
	}
	vs.Set(url, PrecheckResult{Verdict: "dead", Checked: 8, Present: 0, Absent: 8})
	rec, ok := vs.Get(url)
	if !ok || rec.Verdict != "dead" || rec.Expires <= time.Now().UnixMilli() {
		t.Fatalf("rec = %+v ok=%v", rec, ok)
	}
	vs2 := NewVerdictStore(dir)
	if _, ok := vs2.Get(url); !ok {
		t.Fatal("verdict did not persist for fresh instance")
	}
	// File lives under state/precheck keyed by sha256(url), like TS.
	if _, err := filepath.Glob(filepath.Join(dir, "state", "precheck", "*.json")); err != nil {
		t.Fatal(err)
	}
	if n := vs.Clear(); n != 1 {
		t.Fatalf("clear=%d", n)
	}
}

func TestPlayTokenSelection(t *testing.T) {
	token := encodePlayToken([]string{"http://i.example/a.nzb", "http://i.example/b.nzb"}, playSelection{Season: 2, Episode: 5}, "My Movie 2024 1080p")
	u, _ := url.Parse("http://x/play?n=" + token)
	urls, sel, title := playCandidates(u)
	if len(urls) != 2 || sel.Season != 2 || sel.Episode != 5 || title != "My Movie 2024 1080p" {
		t.Fatalf("urls=%v sel=%+v title=%q", urls, sel, title)
	}
	// Legacy token without selection/title still decodes.
	legacy := encodePlayToken([]string{"http://i.example/a.nzb"}, playSelection{}, "")
	u2, _ := url.Parse("http://x/play?n=" + legacy)
	urls2, sel2, title2 := playCandidates(u2)
	if len(urls2) != 1 || sel2.Season != 0 || title2 != "" {
		t.Fatalf("legacy urls=%v sel=%+v title=%q", urls2, sel2, title2)
	}
}
