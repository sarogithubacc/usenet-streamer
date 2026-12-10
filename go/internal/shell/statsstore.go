package shell

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

// Counters is a cumulative snapshot folded into the daily rollup.
type Counters struct {
	BytesDownloaded int64
	BytesServed     int64
	StreamsOpened   int64
	Articles        int64
	Errors          int64
	CacheHits       int64
	CacheMisses     int64
}

type BandwidthWindow struct {
	Downloaded int64 `json:"downloaded"`
	Served     int64 `json:"served"`
}

type BandwidthSummary struct {
	Day          string          `json:"day"`
	Today        BandwidthWindow `json:"today"`
	Last7        BandwidthWindow `json:"last7"`
	Last30       BandwidthWindow `json:"last30"`
	Month        BandwidthWindow `json:"month"`
	MonthStart   string          `json:"monthStart"`
	TrackedSince *string         `json:"trackedSince"`
	CacheLast30  struct {
		Hits    int64   `json:"hits"`
		Misses  int64   `json:"misses"`
		HitRate float64 `json:"hitRate"`
	} `json:"cacheLast30"`
}

type StoredSession struct {
	Hash         string `json:"hash"`
	Filename     string `json:"filename"`
	Size         int64  `json:"size"`
	CachedLayout bool   `json:"cachedLayout"`
	LastAt       int64  `json:"lastAt"`
}

type StoredActivity struct {
	Seq    int64  `json:"seq"`
	At     int64  `json:"at"`
	Level  string `json:"level"`
	Module string `json:"module"`
	Msg    string `json:"msg"`
}

const (
	sessionRetentionDays  = 30
	activityRetentionDays = 10
	activityMaxRows       = 10_000
	dayMS                 = 86_400_000
)

var schemaStmts = []string{
	`CREATE TABLE IF NOT EXISTS daily_stats (
		day TEXT PRIMARY KEY,
		bytes_downloaded INTEGER NOT NULL DEFAULT 0,
		bytes_served INTEGER NOT NULL DEFAULT 0,
		streams_opened INTEGER NOT NULL DEFAULT 0,
		articles INTEGER NOT NULL DEFAULT 0,
		errors INTEGER NOT NULL DEFAULT 0,
		cache_hits INTEGER NOT NULL DEFAULT 0,
		cache_misses INTEGER NOT NULL DEFAULT 0
	)`,
	`CREATE TABLE IF NOT EXISTS recent_sessions (
		hash TEXT PRIMARY KEY,
		filename TEXT NOT NULL,
		size INTEGER NOT NULL DEFAULT 0,
		cached_layout INTEGER NOT NULL DEFAULT 0,
		last_at INTEGER NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS recent_sessions_last_at ON recent_sessions(last_at DESC)`,
	`CREATE TABLE IF NOT EXISTS activity (
		seq INTEGER PRIMARY KEY AUTOINCREMENT,
		at INTEGER NOT NULL,
		level TEXT NOT NULL,
		module TEXT NOT NULL,
		msg TEXT NOT NULL
	)`,
	`CREATE INDEX IF NOT EXISTS activity_at ON activity(at DESC)`,
}

func dayKey(t time.Time) string {
	y, m, d := t.Date()
	return fmt.Sprintf("%04d-%02d-%02d", y, int(m), d)
}

func startOfDay(t time.Time) time.Time {
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, t.Location())
}

// StatsStore is the Go port of src/stats-store.ts, byte-compatible with the
// TS SQLite schema (daily_stats, recent_sessions, activity). Best-effort:
// failures degrade to no persistence, never to a streaming failure.
type StatsStore struct {
	db     *sql.DB
	file   string
	mu     sync.Mutex
	last   *Counters
	closed bool

	activityWrites    int
	lastActivityPrune time.Time
}

// OpenStatsStore opens (creating if needed) the stats DB at file.
func OpenStatsStore(file string) *StatsStore {
	s := &StatsStore{file: file}
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "[warn] stats-store: disabled (%v)\n", err)
		return s
	}
	dsn := fmt.Sprintf("file:%s?_journal_mode=WAL&_synchronous=NORMAL&_busy_timeout=2000", file)
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		fmt.Fprintf(os.Stderr, "[warn] stats-store: disabled (%v)\n", err)
		return s
	}
	db.SetMaxOpenConns(1)
	s.harden()
	for _, stmt := range schemaStmts {
		if _, err := db.Exec(stmt); err != nil {
			fmt.Fprintf(os.Stderr, "[warn] stats-store: disabled (%v)\n", err)
			_ = db.Close()
			return &StatsStore{file: file}
		}
	}
	// Older builds stored the source NZB URL here; drop when supported (as TS).
	_, _ = db.Exec(`ALTER TABLE recent_sessions DROP COLUMN nzb_url`)
	s.db = db
	s.harden()
	s.pruneSessions()
	s.pruneActivity()
	return s
}

func (s *StatsStore) harden() {
	for _, f := range []string{s.file, s.file + "-wal", s.file + "-shm"} {
		_ = os.Chmod(f, 0o600)
	}
}

func (s *StatsStore) Close() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	if s.db != nil {
		_ = s.db.Close()
		s.db = nil
	}
}

// Record folds the delta since the previous snapshot into today's row,
// detecting counter resets. Mirrors StatsStore.record in TS.
func (s *StatsStore) Record(c Counters) {
	if s.db == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prev := s.last
	reset := prev == nil ||
		c.BytesDownloaded < prev.BytesDownloaded ||
		c.BytesServed < prev.BytesServed ||
		c.StreamsOpened < prev.StreamsOpened ||
		c.CacheHits < prev.CacheHits ||
		c.CacheMisses < prev.CacheMisses
	base := Counters{}
	if !reset {
		base = *prev
	}
	cp := c
	s.last = &cp
	d := Counters{
		BytesDownloaded: max64(0, c.BytesDownloaded-base.BytesDownloaded),
		BytesServed:     max64(0, c.BytesServed-base.BytesServed),
		StreamsOpened:   max64(0, c.StreamsOpened-base.StreamsOpened),
		Articles:        max64(0, c.Articles-base.Articles),
		Errors:          max64(0, c.Errors-base.Errors),
		CacheHits:       max64(0, c.CacheHits-base.CacheHits),
		CacheMisses:     max64(0, c.CacheMisses-base.CacheMisses),
	}
	if d.BytesDownloaded == 0 && d.BytesServed == 0 && d.StreamsOpened == 0 && d.Articles == 0 &&
		d.Errors == 0 && d.CacheHits == 0 && d.CacheMisses == 0 {
		return
	}
	_, _ = s.db.Exec(
		`INSERT INTO daily_stats (day, bytes_downloaded, bytes_served, streams_opened, articles, errors, cache_hits, cache_misses)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(day) DO UPDATE SET
		   bytes_downloaded = bytes_downloaded + excluded.bytes_downloaded,
		   bytes_served = bytes_served + excluded.bytes_served,
		   streams_opened = streams_opened + excluded.streams_opened,
		   articles = articles + excluded.articles,
		   errors = errors + excluded.errors,
		   cache_hits = cache_hits + excluded.cache_hits,
		   cache_misses = cache_misses + excluded.cache_misses`,
		dayKey(time.Now()),
		d.BytesDownloaded, d.BytesServed, d.StreamsOpened, d.Articles, d.Errors, d.CacheHits, d.CacheMisses,
	)
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

// Bandwidth returns today/7d/30d/month windows ending today (local days).
func (s *StatsStore) Bandwidth(now time.Time) BandwidthSummary {
	todayKey := dayKey(now)
	start30 := dayKey(startOfDay(now).AddDate(0, 0, -29))
	start7 := dayKey(startOfDay(now).AddDate(0, 0, -6))
	monthStart := dayKey(time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, now.Location()))
	queryStart := monthStart
	if start30 < queryStart {
		queryStart = start30
	}
	out := BandwidthSummary{Day: todayKey, MonthStart: monthStart}
	if s.db == nil {
		return out
	}
	rows, err := s.db.Query(
		`SELECT day, bytes_downloaded, bytes_served, cache_hits, cache_misses
		 FROM daily_stats WHERE day >= ? ORDER BY day`, queryStart)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var day string
		var dl, sv, hits, misses int64
		if rows.Scan(&day, &dl, &sv, &hits, &misses) != nil {
			continue
		}
		if day == todayKey {
			out.Today.Downloaded += dl
			out.Today.Served += sv
		}
		if day >= start7 {
			out.Last7.Downloaded += dl
			out.Last7.Served += sv
		}
		if day >= start30 {
			out.Last30.Downloaded += dl
			out.Last30.Served += sv
			out.CacheLast30.Hits += hits
			out.CacheLast30.Misses += misses
		}
		if day >= monthStart {
			out.Month.Downloaded += dl
			out.Month.Served += sv
		}
	}
	if q := out.CacheLast30.Hits + out.CacheLast30.Misses; q > 0 {
		out.CacheLast30.HitRate = float64(out.CacheLast30.Hits) / float64(q)
	}
	var first sql.NullString
	_ = s.db.QueryRow(`SELECT MIN(day) FROM daily_stats`).Scan(&first)
	if first.Valid {
		out.TrackedSince = &first.String
	}
	return out
}

// RememberSession upserts a played release (Recent survives restarts).
func (s *StatsStore) RememberSession(hash, filename string, size int64, cachedLayout bool, lastMs int64) {
	if s.db == nil {
		return
	}
	cl := 0
	if cachedLayout {
		cl = 1
	}
	_, _ = s.db.Exec(
		`INSERT INTO recent_sessions (hash, filename, size, cached_layout, last_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(hash) DO UPDATE SET
		   filename = excluded.filename,
		   size = excluded.size,
		   cached_layout = excluded.cached_layout,
		   last_at = MAX(recent_sessions.last_at, excluded.last_at)`,
		hash, filename, size, cl, lastMs)
}

// RecentSessions returns newest-first persisted sessions.
func (s *StatsStore) RecentSessions(limit int) []StoredSession {
	out := []StoredSession{}
	if s.db == nil {
		return out
	}
	rows, err := s.db.Query(
		`SELECT hash, filename, size, cached_layout, last_at
		 FROM recent_sessions ORDER BY last_at DESC LIMIT ?`, limit)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var r StoredSession
		var cl int
		if rows.Scan(&r.Hash, &r.Filename, &r.Size, &cl, &r.LastAt) == nil {
			r.CachedLayout = cl == 1
			out = append(out, r)
		}
	}
	return out
}

func (s *StatsStore) pruneSessions() {
	if s.db == nil {
		return
	}
	_, _ = s.db.Exec(`DELETE FROM recent_sessions WHERE last_at < ?`,
		time.Now().UnixMilli()-sessionRetentionDays*dayMS)
}

// AppendActivity persists one already-scrubbed activity row.
func (s *StatsStore) AppendActivity(at int64, level, module, msg string) {
	if s.db == nil {
		return
	}
	if _, err := s.db.Exec(`INSERT INTO activity (at, level, module, msg) VALUES (?, ?, ?, ?)`, at, level, module, msg); err != nil {
		return
	}
	s.mu.Lock()
	s.activityWrites++
	shouldPrune := s.activityWrites%100 == 0 || time.Since(s.lastActivityPrune) > time.Hour
	if shouldPrune {
		s.lastActivityPrune = time.Now()
	}
	s.mu.Unlock()
	if shouldPrune {
		s.pruneActivity()
	}
}

// Activity returns newest-first persisted activity at or after since.
func (s *StatsStore) Activity(since int64, limit int) []StoredActivity {
	out := []StoredActivity{}
	if s.db == nil {
		return out
	}
	if limit < 1 {
		limit = 1
	}
	if limit > 5000 {
		limit = 5000
	}
	rows, err := s.db.Query(
		`SELECT seq, at, level, module, msg FROM activity WHERE at >= ? ORDER BY at DESC, seq DESC LIMIT ?`,
		since, limit)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var r StoredActivity
		if rows.Scan(&r.Seq, &r.At, &r.Level, &r.Module, &r.Msg) == nil {
			if r.Level != "warn" && r.Level != "error" {
				r.Level = "info"
			}
			out = append(out, r)
		}
	}
	return out
}

// ActivityCount counts retained activity at or after since.
func (s *StatsStore) ActivityCount(since int64) int {
	if s.db == nil {
		return 0
	}
	var n int
	_ = s.db.QueryRow(`SELECT COUNT(*) FROM activity WHERE at >= ?`, since).Scan(&n)
	return n
}

// ClearActivity deletes all persisted activity; returns rows removed.
func (s *StatsStore) ClearActivity() int {
	if s.db == nil {
		return 0
	}
	res, err := s.db.Exec(`DELETE FROM activity`)
	if err != nil {
		return 0
	}
	n, _ := res.RowsAffected()
	return int(n)
}

func (s *StatsStore) pruneActivity() {
	if s.db == nil {
		return
	}
	_, _ = s.db.Exec(`DELETE FROM activity WHERE at < ?`,
		time.Now().UnixMilli()-activityRetentionDays*dayMS)
	_, _ = s.db.Exec(
		`DELETE FROM activity WHERE seq NOT IN (
		   SELECT seq FROM activity ORDER BY at DESC, seq DESC LIMIT ?)`, activityMaxRows)
}
