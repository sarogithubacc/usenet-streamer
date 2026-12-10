package shell

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestBlockCachePutGetEvict(t *testing.T) {
	dir := t.TempDir()
	bc := NewBlockCache(dir, 10) // 10-byte budget
	if !bc.Enabled() {
		t.Fatal("not enabled")
	}
	data, err := bc.Fetch("h1", 0, 6, func() ([]byte, error) { return []byte("abcdef"), nil })
	if err != nil || string(data) != "abcdef" {
		t.Fatalf("fetch1: %q err=%v", data, err)
	}
	if got, ok := bc.Get("h1", 0, 6); !ok || string(got) != "abcdef" {
		t.Fatalf("get after put: %q ok=%v", got, ok)
	}
	if _, ok := bc.Get("h1", 0, 5); ok {
		t.Fatal("size mismatch must miss")
	}
	// Age the first block, then add two more: oldest evicted over budget.
	old := time.Now().Add(-time.Hour)
	_ = os.Chtimes(bc.path("h1", 0), old, old)
	_, _ = bc.Fetch("h2", 0, 6, func() ([]byte, error) { return []byte("123456"), nil })
	_, _ = bc.Fetch("h3", 0, 6, func() ([]byte, error) { return []byte("XYZXYZ"), nil })
	if _, ok := bc.Get("h1", 0, 6); ok {
		t.Fatal("oldest block should be evicted")
	}
	if _, ok := bc.Get("h3", 0, 6); !ok {
		t.Fatal("newest block should remain")
	}
	seen := 0
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && filepath.Ext(d.Name()) == ".bin" {
			seen++
		}
		return nil
	})
	if seen == 0 {
		t.Fatal("no block files on disk")
	}
}

func TestBlockCacheSingleFlight(t *testing.T) {
	bc := NewBlockCache(t.TempDir(), 1<<20)
	var calls atomic.Int64
	fetch := func() ([]byte, error) {
		calls.Add(1)
		time.Sleep(50 * time.Millisecond)
		return []byte("hello-block"), nil
	}
	var wg sync.WaitGroup
	results := make([][]byte, 4)
	errs := make([]error, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], errs[i] = bc.Fetch("hh", 0, 11, fetch)
		}(i)
	}
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatalf("fetch calls=%d, want 1", calls.Load())
	}
	for i := range results {
		if errs[i] != nil || string(results[i]) != "hello-block" {
			t.Fatalf("result %d: %q err=%v", i, results[i], errs[i])
		}
	}
	fmt.Println("singleflight ok")
}
