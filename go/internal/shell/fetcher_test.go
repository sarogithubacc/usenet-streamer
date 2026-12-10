package shell

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestFetcherNegativeCacheOnLong429(t *testing.T) {
	var hits atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Retry-After", "3600")
		w.WriteHeader(429)
	}))
	defer srv.Close()
	f := NewNZBFetcher(t.TempDir())
	start := time.Now()
	_, err := f.Fetch(srv.URL + "/x.nzb")
	if err == nil || !strings.Contains(err.Error(), "429") {
		t.Fatalf("first fetch err=%v", err)
	}
	if time.Since(start) > 5*time.Second {
		t.Fatalf("first fetch took %s, want fast fail on long Retry-After", time.Since(start))
	}
	_, err = f.Fetch(srv.URL + "/x.nzb")
	if err == nil || !strings.Contains(err.Error(), "429") {
		t.Fatalf("second fetch err=%v", err)
	}
	if hits.Load() != 1 {
		t.Fatalf("server hits=%d, want 1 (negative cache)", hits.Load())
	}
}

func TestFetcherContextTimeoutReturnsPromptly(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(2 * time.Second)
		_, _ = w.Write([]byte("<nzb/>"))
	}))
	defer srv.Close()
	f := NewNZBFetcher(t.TempDir())
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := f.FetchCtx(ctx, srv.URL+"/slow.nzb")
	if err == nil {
		t.Fatal("expected ctx error")
	}
	if time.Since(start) > time.Second {
		t.Fatalf("FetchCtx took %s despite 100ms ctx", time.Since(start))
	}
}
