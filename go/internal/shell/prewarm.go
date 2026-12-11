package shell

import (
	"context"
	"time"
)

// schedulePrewarm background-opens an engine session for the top listing
// candidate so a subsequent click reuses it (session exists -> instant
// redirect, engine pool already dialed, layout already probed). It yields
// to user-initiated opens (see openNew) and is de-duplicated per NZB URL.
func (a *App) schedulePrewarm(nzbURL string, sel playSelection, title string) {
	if a.engine == nil || nzbURL == "" || len(a.cfg.Providers) == 0 {
		return
	}
	a.prewarmMu.Lock()
	if a.prewarmURLs == nil {
		a.prewarmURLs = map[string]bool{}
	}
	if a.prewarmURLs[nzbURL] {
		a.prewarmMu.Unlock()
		return
	}
	a.prewarmURLs[nzbURL] = true
	a.prewarmMu.Unlock()

	go func() {
		defer func() {
			a.prewarmMu.Lock()
			delete(a.prewarmURLs, nzbURL)
			a.prewarmMu.Unlock()
		}()
		// Small settle delay so a click racing the listing wins outright.
		select {
		case <-a.stopCh:
			return
		case <-time.After(250 * time.Millisecond):
		}
		buf, err := a.fetcher.Fetch(nzbURL)
		if err != nil {
			logLine("debug", "prewarm skipped (nzb fetch)", "err", scrubURL(err.Error()))
			return
		}
		ids, _, err := ParseNZBIDs(buf)
		if err != nil {
			return
		}
		hash := ComputeNZBHash(ids)
		a.mu.Lock()
		_, exists := a.sessions[hash]
		a.mu.Unlock()
		if exists {
			return
		}
		if _, err := a.openNew(context.Background(), nzbURL, hash, time.Now(), sel, title, false); err != nil {
			logLine("debug", "prewarm failed", "err", scrubURL(err.Error()))
		}
	}()
}
