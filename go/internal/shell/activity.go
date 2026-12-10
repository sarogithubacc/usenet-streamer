package shell

import (
	"net/url"
	"regexp"
	"sort"
	"sync"
	"time"
)

// Activity retention mirrors src/logging/recent.ts.
const (
	activityRetentionMS = 10 * 86_400_000
	activityMaxMemory   = 5000
	activityMaxMsg      = 240
)

type ActivityEntry struct {
	Seq    int64  `json:"seq"`
	At     int64  `json:"at"`
	Level  string `json:"level"`
	Module string `json:"module"`
	Msg    string `json:"msg"`
}

var (
	secretRe   = regexp.MustCompile(`(?i)\b(key|api[_-]?key|password|passwd|token)=([^&\s]+)`)
	urlQueryRe = regexp.MustCompile(`\bhttps?://[^\s]+`)
	abortRe    = regexp.MustCompile(`(?i)operation was aborted|aborted`)
)

// ScrubActivity scrubs secrets and URL query strings from a message, keeping
// only the URL origin. Mirrors scrub() in recent.ts.
func ScrubActivity(msg string) string {
	msg = secretRe.ReplaceAllString(msg, "${1}=***")
	msg = urlQueryRe.ReplaceAllStringFunc(msg, func(raw string) string {
		if u, err := url.Parse(raw); err == nil && u.Host != "" {
			return u.Scheme + "://" + u.Host
		}
		return "[url]"
	})
	r := []rune(msg)
	if len(r) > activityMaxMsg {
		r = r[:activityMaxMsg]
	}
	return string(r)
}

// ActivityLog is the in-memory activity ring mirrored to StatsStore.
type ActivityLog struct {
	mu      sync.Mutex
	entries []ActivityEntry // oldest first
	seq     int64
	store   *StatsStore
}

// NewActivityLog seeds memory from the durable store (oldest first, renumbered).
func NewActivityLog(store *StatsStore) *ActivityLog {
	a := &ActivityLog{store: store}
	if store != nil {
		rows := store.Activity(time.Now().UnixMilli()-activityRetentionMS, 5000)
		sort.Slice(rows, func(i, j int) bool {
			if rows[i].At != rows[j].At {
				return rows[i].At < rows[j].At
			}
			return rows[i].Seq < rows[j].Seq
		})
		for _, r := range rows {
			a.entries = append(a.entries, ActivityEntry{At: r.At, Level: r.Level, Module: r.Module, Msg: ScrubActivity(r.Msg)})
		}
		a.trimLocked(time.Now().UnixMilli())
		for i := range a.entries {
			a.seq++
			a.entries[i].Seq = a.seq
		}
	}
	return a
}

func (a *ActivityLog) trimLocked(now int64) {
	oldest := now - activityRetentionMS
	drop := 0
	for drop < len(a.entries) && a.entries[drop].At < oldest {
		drop++
	}
	if len(a.entries)-drop > activityMaxMemory {
		drop = len(a.entries) - activityMaxMemory
	}
	if drop > 0 {
		a.entries = append([]ActivityEntry(nil), a.entries[drop:]...)
	}
}

// Record adds a curated entry (scrubbed, mirrored to the store). Benign
// player-abort noise is dropped, like TS.
func (a *ActivityLog) Record(level, module, msg string) {
	if msg == "" || abortRe.MatchString(msg) {
		return
	}
	a.mu.Lock()
	a.seq++
	e := ActivityEntry{Seq: a.seq, At: time.Now().UnixMilli(), Level: level, Module: module, Msg: ScrubActivity(msg)}
	a.entries = append(a.entries, e)
	a.trimLocked(e.At)
	a.mu.Unlock()
	if a.store != nil {
		a.store.AppendActivity(e.At, e.Level, e.Module, e.Msg)
	}
}

// RecordActivity is the info-level convenience used across the shell.
func (a *ActivityLog) RecordActivity(module, msg string) { a.Record("info", module, msg) }

// Recent returns newest-first entries at or after since (ms).
func (a *ActivityLog) Recent(limit int, since int64) []ActivityEntry {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := []ActivityEntry{}
	for i := len(a.entries) - 1; i >= 0 && len(out) < limit; i-- {
		if a.entries[i].At >= since {
			out = append(out, a.entries[i])
		}
	}
	return out
}

// Count returns retained entries at or after since.
func (a *ActivityLog) Count(since int64) int {
	a.mu.Lock()
	defer a.mu.Unlock()
	n := 0
	for i := len(a.entries) - 1; i >= 0; i-- {
		if a.entries[i].At < since {
			break
		}
		n++
	}
	return n
}

// Clear removes memory entries and persisted rows; returns rows removed.
func (a *ActivityLog) Clear() int {
	a.mu.Lock()
	count := len(a.entries)
	a.entries = nil
	a.mu.Unlock()
	stored := 0
	if a.store != nil {
		stored = a.store.ClearActivity()
	}
	if stored > count {
		return stored
	}
	return count
}
