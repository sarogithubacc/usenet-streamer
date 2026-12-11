package shell

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// BlockCache is a bounded on-disk byte-block cache for streamed content,
// keyed by (NZB content hash, block start). The engine's article cache is
// memory-only, so without this every restart re-downloads repeat plays;
// the block cache restores the TS shell's disk-cache behavior (content
// addressed by the NZB hash, so entries stay valid across restarts).
type BlockCache struct {
	dir       string
	maxBytes  int64
	blockSize int64

	mu       sync.Mutex
	inflight map[string]*blockCall
	curBytes int64
}

type blockCall struct {
	done chan struct{}
	data []byte
	err  error
}

const defaultBlockSize = 4 << 20

func NewBlockCache(dir string, maxBytes int64) *BlockCache {
	bc := &BlockCache{dir: dir, maxBytes: maxBytes, blockSize: defaultBlockSize, inflight: map[string]*blockCall{}}
	if maxBytes <= 0 {
		return bc
	}
	_ = os.MkdirAll(dir, 0o755)
	entries, err := os.ReadDir(dir)
	if err == nil {
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			if info, ierr := e.Info(); ierr == nil {
				bc.curBytes += info.Size()
			}
		}
	}
	return bc
}

func (bc *BlockCache) Enabled() bool { return bc != nil && bc.maxBytes > 0 }

func (bc *BlockCache) BlockSize() int64 { return bc.blockSize }

func (bc *BlockCache) path(hash string, start int64) string {
	return filepath.Join(bc.dir, fmt.Sprintf("%s_%d.bin", hash, start))
}

// Get returns the cached block only when its length matches expected.
func (bc *BlockCache) Get(hash string, start, expected int64) ([]byte, bool) {
	if !bc.Enabled() {
		return nil, false
	}
	data, err := os.ReadFile(bc.path(hash, start))
	if err != nil || int64(len(data)) != expected {
		return nil, false
	}
	now := time.Now()
	_ = os.Chtimes(bc.path(hash, start), now, now) // LRU touch
	return data, true
}

func (bc *BlockCache) putLocked(hash string, start int64, data []byte) {
	if int64(len(data)) > bc.maxBytes {
		return
	}
	_ = os.MkdirAll(bc.dir, 0o755)
	p := bc.path(hash, start)
	var oldSize int64
	if st, err := os.Stat(p); err == nil {
		oldSize = st.Size()
	}
	tmp := p + ".tmp"
	if os.WriteFile(tmp, data, 0o644) != nil {
		return
	}
	if os.Rename(tmp, p) != nil {
		_ = os.Remove(tmp)
		return
	}
	bc.curBytes += int64(len(data)) - oldSize
	bc.evictLocked(p)
}

func (bc *BlockCache) evictLocked(keep string) {
	if bc.curBytes <= bc.maxBytes {
		return
	}
	// Evict in batches down to 90% of budget so a full cache does not
	// re-list and re-sort the whole directory on every block put.
	target := bc.maxBytes * 9 / 10
	if target >= bc.maxBytes {
		target = bc.maxBytes
	}
	entries, err := os.ReadDir(bc.dir)
	if err != nil {
		return
	}
	type ent struct {
		path string
		size int64
		mod  time.Time
	}
	var files []ent
	for _, e := range entries {
		if e.IsDir() || strings.HasSuffix(e.Name(), ".tmp") {
			continue
		}
		info, ierr := e.Info()
		if ierr != nil {
			continue
		}
		p := filepath.Join(bc.dir, e.Name())
		if p == keep {
			continue
		}
		files = append(files, ent{p, info.Size(), info.ModTime()})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mod.Before(files[j].mod) })
	for _, f := range files {
		if bc.curBytes <= target {
			break
		}
		if os.Remove(f.path) == nil {
			bc.curBytes -= f.size
		}
	}
}

// Fetch returns the block bytes, from cache or via fetch (single-flighted),
// storing successful results.
func (bc *BlockCache) Fetch(hash string, start, expected int64, fetch func() ([]byte, error)) ([]byte, error) {
	if data, ok := bc.Get(hash, start, expected); ok {
		return data, nil
	}
	if !bc.Enabled() {
		return fetch()
	}
	key := fmt.Sprintf("%s:%d", hash, start)
	bc.mu.Lock()
	if call, ok := bc.inflight[key]; ok {
		bc.mu.Unlock()
		<-call.done
		if call.err == nil && int64(len(call.data)) == expected {
			return call.data, nil
		}
		if data, ok2 := bc.Get(hash, start, expected); ok2 {
			return data, nil
		}
		if call.err != nil {
			return nil, call.err
		}
		return bc.Fetch(hash, start, expected, fetch)
	}
	call := &blockCall{done: make(chan struct{})}
	bc.inflight[key] = call
	bc.mu.Unlock()

	data, err := fetch()

	bc.mu.Lock()
	if err == nil && int64(len(data)) == expected {
		bc.putLocked(hash, start, data)
	}
	call.data = data
	call.err = err
	delete(bc.inflight, key)
	close(call.done)
	bc.mu.Unlock()
	return data, err
}
