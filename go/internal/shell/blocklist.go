package shell

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Blocklist mirrors release-store.ts blocked releases: one JSON file per
// sha256(NZB URL) under <cacheDir>/state/blocked/, 7-day TTL.
type Blocklist struct {
	dir string

	mu      sync.Mutex
	loaded  bool
	records map[string]blockRecord
}

type blockRecord struct {
	Reason  string `json:"reason"`
	At      int64  `json:"at"`
	Expires int64  `json:"expires"`
}

const blockTTL = 7 * 24 * time.Hour

func NewBlocklist(cacheDir string) *Blocklist {
	return &Blocklist{dir: filepath.Join(cacheDir, "state", "blocked"), records: map[string]blockRecord{}}
}

func blockKey(nzbURL string) string {
	sum := sha256.Sum256([]byte(nzbURL))
	return hex.EncodeToString(sum[:])
}

func (b *Blocklist) ensureLoadedLocked() {
	if b.loaded {
		return
	}
	b.loaded = true
	entries, err := os.ReadDir(b.dir)
	if err != nil {
		return
	}
	now := time.Now().UnixMilli()
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(b.dir, e.Name()))
		if err != nil {
			continue
		}
		var rec blockRecord
		if json.Unmarshal(raw, &rec) == nil && rec.Expires > now {
			b.records[strings.TrimSuffix(e.Name(), ".json")] = rec
		}
	}
}

// IsBlocked reports whether url has an unexpired block record.
func (b *Blocklist) IsBlocked(nzbURL string) bool {
	if nzbURL == "" {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.ensureLoadedLocked()
	key := blockKey(nzbURL)
	rec, ok := b.records[key]
	if !ok {
		return false
	}
	if rec.Expires <= time.Now().UnixMilli() {
		delete(b.records, key)
		return false
	}
	return true
}

// Mark records url as definitively unplayable.
func (b *Blocklist) Mark(nzbURL, reason string) {
	if nzbURL == "" {
		return
	}
	if len(reason) > 300 {
		reason = reason[:300]
	}
	now := time.Now()
	rec := blockRecord{Reason: reason, At: now.UnixMilli(), Expires: now.Add(blockTTL).UnixMilli()}
	key := blockKey(nzbURL)
	b.mu.Lock()
	b.ensureLoadedLocked()
	b.records[key] = rec
	b.mu.Unlock()
	_ = os.MkdirAll(b.dir, 0o755)
	raw, _ := json.Marshal(rec)
	tmp := filepath.Join(b.dir, key+".json.tmp")
	if os.WriteFile(tmp, raw, 0o644) == nil {
		_ = os.Rename(tmp, filepath.Join(b.dir, key+".json"))
	}
}

// Clear removes all block records and returns how many there were.
func (b *Blocklist) Clear() int {
	b.mu.Lock()
	b.ensureLoadedLocked()
	n := len(b.records)
	b.records = map[string]blockRecord{}
	b.mu.Unlock()
	entries, _ := os.ReadDir(b.dir)
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			_ = os.Remove(filepath.Join(b.dir, e.Name()))
		}
	}
	return n
}
