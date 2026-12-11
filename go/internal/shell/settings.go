package shell

import (
	"bufio"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// publicCfg mirrors TS publicCfg(): secrets replaced by presence flags.
func publicConfig(cfg *Config, addon string) map[string]any {
	providers := make([]map[string]any, 0, len(cfg.Providers))
	for _, p := range cfg.Providers {
		m := map[string]any{
			"id": p.ID, "name": p.Name, "host": p.Host, "port": p.Port, "tls": p.TLS,
			"maxConnections": p.MaxConnections, "hasPassword": p.Password != "",
		}
		if p.Username != "" {
			m["username"] = p.Username
		}
		if p.IsBackup {
			m["isBackup"] = true
		}
		if p.Enabled != nil {
			m["enabled"] = *p.Enabled
		}
		if p.TLSSkipVerify != nil {
			m["tlsSkipVerify"] = *p.TLSSkipVerify
		}
		providers = append(providers, m)
	}
	indexers := make([]map[string]any, 0, len(cfg.Indexers))
	for _, ix := range cfg.Indexers {
		m := map[string]any{
			"id": ix.ID, "name": ix.Name, "url": ix.URL, "hasKey": ix.APIKey != "",
		}
		if ix.TimeoutMs > 0 {
			m["timeoutMs"] = ix.TimeoutMs
		}
		if ix.Priority != nil {
			m["priority"] = *ix.Priority
		}
		if ix.Enabled != nil {
			m["enabled"] = *ix.Enabled
		}
		indexers = append(indexers, m)
	}
	return map[string]any{
		"providers": providers,
		"indexers":  indexers,
		"settings": map[string]any{
			"maxSizeGB": cfg.Settings.MaxSizeGB, "maxResults": cfg.Settings.MaxResults,
			"searchTimeoutMs": cfg.Settings.SearchTimeoutMs, "indexerTimeoutMs": cfg.Settings.IndexerTimeoutMs,
			"maxPerIndexer": cfg.Settings.MaxPerIndexer, "dedupSizeTolerancePct": cfg.Settings.DedupSizeTolerancePct,
		},
		"addon": addon,
	}
}

func rid() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

type saveRequest struct {
	Kind string          `json:"kind"`
	Item json.RawMessage `json:"item"`
}

func readBodyJSON(r *http.Request, v any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(io.LimitReader(r.Body, 1<<16))
	return dec.Decode(v)
}

func itemString(m map[string]any, k string) string {
	if v, ok := m[k].(string); ok {
		return v
	}
	return ""
}

func itemBool(m map[string]any, k string) bool {
	v, _ := m[k].(bool)
	return v
}

func itemNum(m map[string]any, k string) float64 {
	switch v := m[k].(type) {
	case float64:
		return v
	case string:
		f, _ := strconv.ParseFloat(v, 10)
		return f
	}
	return 0
}

func (a *App) saveAndRespond(w http.ResponseWriter, r *http.Request) {
	if err := a.cfg.Save(a.dataDir); err != nil {
		writeJSON(w, 500, map[string]any{"error": scrubURL(err.Error())})
		return
	}
	writeJSON(w, 200, publicConfig(a.cfg, originURL(r)+"/"+a.cfg.Key+"/manifest.json"))
}

func (a *App) dropAllSessionsAsync() {
	a.mu.Lock()
	hashes := make([]string, 0, len(a.sessions))
	for h := range a.sessions {
		hashes = append(hashes, h)
	}
	a.mu.Unlock()
	for _, h := range hashes {
		a.dropSession(h, false)
	}
}

// handleSave mirrors POST /api/save (settings | provider | indexer).
func (a *App) handleSave(w http.ResponseWriter, r *http.Request) {
	var req saveRequest
	if err := readBodyJSON(r, &req); err != nil {
		writeJSON(w, 500, map[string]any{"error": "invalid JSON"})
		return
	}
	var item map[string]any
	_ = json.Unmarshal(req.Item, &item)
	if item == nil {
		item = map[string]any{}
	}
	switch req.Kind {
	case "settings":
		maxResults := int(itemNum(item, "maxResults"))
		if maxResults == 0 {
			maxResults = 20
		}
		if maxResults > 60 {
			maxResults = 60
		}
		if maxResults < 1 {
			maxResults = 1
		}
		maxSizeGB := itemNum(item, "maxSizeGB")
		if maxSizeGB < 0 {
			maxSizeGB = 0
		}
		a.cfg.Settings.MaxSizeGB = maxSizeGB
		a.cfg.Settings.MaxResults = maxResults
		// Advanced fields: override only when present in the payload.
		if v := itemNum(item, "searchTimeoutMs"); v > 0 {
			a.cfg.Settings.SearchTimeoutMs = int(v)
		}
		if v := itemNum(item, "indexerTimeoutMs"); v > 0 {
			a.cfg.Settings.IndexerTimeoutMs = int(v)
		}
		if _, ok := item["maxPerIndexer"]; ok {
			a.cfg.Settings.MaxPerIndexer = int(itemNum(item, "maxPerIndexer"))
		}
		if v := itemNum(item, "dedupSizeTolerancePct"); v > 0 {
			a.cfg.Settings.DedupSizeTolerancePct = v
		}
	case "provider":
		id := itemString(item, "id")
		var old *Provider
		for i := range a.cfg.Providers {
			if a.cfg.Providers[i].ID == id && id != "" {
				old = &a.cfg.Providers[i]
				break
			}
		}
		hostRaw := itemString(item, "host")
		if hostRaw == "" {
			writeJSON(w, 500, map[string]any{"error": "Host is required"})
			return
		}
		name := itemString(item, "name")
		if name == "" {
			name = hostRaw
		}
		port := int(itemNum(item, "port"))
		if port == 0 {
			port = 563
		}
		password := itemString(item, "password")
		if password == "" && old != nil {
			password = old.Password
		}
		maxConns := int(itemNum(item, "maxConnections"))
		if maxConns == 0 {
			maxConns = 20
		}
		if maxConns > 100 {
			maxConns = 100
		}
		if maxConns < 1 {
			maxConns = 1
		}
		v := Provider{
			ID: id, Name: name, Host: strings.TrimSpace(hostRaw), Port: port,
			TLS: itemBool(item, "tls"), Username: itemString(item, "username"), Password: password,
			MaxConnections: maxConns, IsBackup: itemBool(item, "isBackup"),
		}
		verb := "Added"
		if old != nil {
			// Preserve fields TS's explicit construction drops (enabled flags).
			v.Enabled = old.Enabled
			v.TLSSkipVerify = old.TLSSkipVerify
			*old = v
			verb = "Updated"
		} else {
			v.ID = rid()
			a.cfg.Providers = append(a.cfg.Providers, v)
		}
		a.activity.RecordActivity("setup", fmt.Sprintf("%s provider %q", verb, v.Name))
		a.dropAllSessionsAsync()
	case "indexer":
		id := itemString(item, "id")
		var old *Indexer
		for i := range a.cfg.Indexers {
			if a.cfg.Indexers[i].ID == id && id != "" {
				old = &a.cfg.Indexers[i]
				break
			}
		}
		rawURL := itemString(item, "url")
		low := strings.ToLower(rawURL)
		if !strings.HasPrefix(low, "http://") && !strings.HasPrefix(low, "https://") {
			writeJSON(w, 500, map[string]any{"error": "Indexer URL must start with http:// or https://"})
			return
		}
		name := itemString(item, "name")
		if name == "" {
			if u, err := url.Parse(rawURL); err == nil {
				name = u.Host
			}
		}
		apiKey := itemString(item, "apiKey")
		if apiKey == "" && old != nil {
			apiKey = old.APIKey
		}
		v := Indexer{ID: id, Name: name, URL: strings.TrimSpace(rawURL), APIKey: apiKey}
		if old != nil {
			// Preserve advanced fields unless the payload overrides them.
			v.TimeoutMs = old.TimeoutMs
			v.Priority = old.Priority
			v.Enabled = old.Enabled
		}
		if tv := itemNum(item, "timeoutMs"); tv > 0 {
			v.TimeoutMs = int(tv)
		}
		if _, ok := item["priority"]; ok {
			p := int(itemNum(item, "priority"))
			v.Priority = &p
		}
		if _, ok := item["enabled"]; ok {
			en := itemBool(item, "enabled")
			v.Enabled = &en
		}
		verb := "Added"
		if old != nil {
			*old = v
			verb = "Updated"
		} else {
			v.ID = rid()
			a.cfg.Indexers = append(a.cfg.Indexers, v)
		}
		a.activity.RecordActivity("setup", fmt.Sprintf("%s indexer %q", verb, v.Name))
	default:
		writeJSON(w, 500, map[string]any{"error": "Unknown kind"})
		return
	}
	a.saveAndRespond(w, r)
}

// handleDelete mirrors POST /api/delete.
func (a *App) handleDelete(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
	}
	if err := readBodyJSON(r, &req); err != nil {
		writeJSON(w, 500, map[string]any{"error": "invalid JSON"})
		return
	}
	var victim string
	if req.Kind == "provider" {
		for _, p := range a.cfg.Providers {
			if p.ID == req.ID {
				victim = p.Name
				if victim == "" {
					victim = p.Host
				}
			}
		}
		kept := a.cfg.Providers[:0]
		for _, p := range a.cfg.Providers {
			if p.ID != req.ID {
				kept = append(kept, p)
			}
		}
		a.cfg.Providers = kept
		a.dropAllSessionsAsync()
	} else {
		for _, ix := range a.cfg.Indexers {
			if ix.ID == req.ID {
				victim = ix.Name
				if victim == "" {
					victim = hostOf(ix.URL)
				}
			}
		}
		kept := a.cfg.Indexers[:0]
		for _, ix := range a.cfg.Indexers {
			if ix.ID != req.ID {
				kept = append(kept, ix)
			}
		}
		a.cfg.Indexers = kept
	}
	if victim != "" {
		a.activity.RecordActivity("setup", fmt.Sprintf("Removed %s %q", req.Kind, victim))
	}
	a.saveAndRespond(w, r)
}

// testProviderGo mirrors TS testProvider: connect, greeting, AUTHINFO flow.
func testProviderGo(p Provider) (string, error) {
	addr := hostPort(p.Host, p.Port)
	dialer := &net.Dialer{Timeout: 12 * time.Second}
	var conn net.Conn
	var err error
	if p.TLS {
		cfg := &tls.Config{ServerName: p.Host, InsecureSkipVerify: p.TLSSkipVerify != nil && *p.TLSSkipVerify} //nolint:gosec // operator-configured provider
		conn, err = tls.DialWithDialer(dialer, "tcp", addr, cfg)
	} else {
		conn, err = dialer.Dial("tcp", addr)
	}
	if err != nil {
		if ne, ok := err.(net.Error); ok && ne.Timeout() {
			return "", fmt.Errorf("Timed out connecting")
		}
		return "", fmt.Errorf("%s", scrubURL(err.Error()))
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(12 * time.Second))
	r := bufio.NewReader(conn)
	readCode := func() (int, error) {
		line, err := r.ReadString('\n')
		if err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				return 0, fmt.Errorf("Timed out connecting")
			}
			return 0, fmt.Errorf("%s", scrubURL(err.Error()))
		}
		code := 0
		if len(line) >= 3 {
			code, _ = strconv.Atoi(line[:3])
		}
		return code, nil
	}
	code, err := readCode()
	if err != nil {
		return "", err
	}
	if code != 200 && code != 201 {
		return "", fmt.Errorf("Unexpected greeting %d", code)
	}
	if p.Username == "" {
		return "Connected (no login set)", nil
	}
	if _, err := conn.Write([]byte("AUTHINFO USER " + p.Username + "\r\n")); err != nil {
		return "", err
	}
	code, err = readCode()
	if err != nil {
		return "", err
	}
	if code == 281 {
		return "Connected and signed in", nil
	}
	if code != 381 {
		return "", fmt.Errorf("Login rejected (%d)", code)
	}
	if _, err := conn.Write([]byte("AUTHINFO PASS " + p.Password + "\r\n")); err != nil {
		return "", err
	}
	code, err = readCode()
	if err != nil {
		return "", err
	}
	if code == 281 {
		return "Connected and signed in", nil
	}
	return "", fmt.Errorf("Wrong username or password (%d)", code)
}

// handleTest mirrors POST /api/test.
func (a *App) handleTest(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
	}
	if err := readBodyJSON(r, &req); err != nil {
		writeJSON(w, 500, map[string]any{"error": "invalid JSON"})
		return
	}
	started := time.Now()
	var message string
	var err error
	label := ""
	kindLabel := "Indexer"
	if req.Kind == "provider" {
		kindLabel = "Provider"
		var target *Provider
		for i := range a.cfg.Providers {
			if a.cfg.Providers[i].ID == req.ID {
				target = &a.cfg.Providers[i]
			}
		}
		if target == nil {
			writeJSON(w, 500, map[string]any{"error": "Not found"})
			return
		}
		label = target.Name
		if label == "" {
			label = target.Host
		}
		message, err = testProviderGo(*target)
	} else {
		var target *Indexer
		for i := range a.cfg.Indexers {
			if a.cfg.Indexers[i].ID == req.ID {
				target = &a.cfg.Indexers[i]
			}
		}
		if target == nil {
			writeJSON(w, 500, map[string]any{"error": "Not found"})
			return
		}
		label = target.Name
		if label == "" {
			label = hostOf(target.URL)
		}
		message, err = TestIndexer(r.Context(), *target)
	}
	if err != nil {
		a.activity.Record("error", req.Kind, fmt.Sprintf("%s %q failed after %s · %s", kindLabel, label, elapsedSec(started), err.Error()))
		writeJSON(w, 422, map[string]any{"error": scrubURL(err.Error())})
		return
	}
	a.activity.RecordActivity(req.Kind, fmt.Sprintf("%s %q connected in %s", kindLabel, label, elapsedSec(started)))
	writeJSON(w, 200, map[string]any{"ok": true, "message": message})
}

// handleSearch mirrors GET /api/search?q=.
func (a *App) handleSearch(w http.ResponseWriter, r *http.Request) {
	if len(a.cfg.Indexers) == 0 {
		writeJSON(w, 501, map[string]any{"error": "Add an indexer in Setup first, or use the NZB link tab."})
		return
	}
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	runes := []rune(q)
	if len(runes) > 80 {
		q = string(runes[:80])
	}
	started := time.Now()
	hits, outcomes, errs := SearchAllDetailedOpts(r.Context(), a.cfg.Indexers, map[string]string{"t": "search", "q": q}, a.searchOpts(0))
	hits = rankHits(hits, q)
	if a.cfg.Settings.MaxPerIndexer > 0 {
		hits = selectBalanced(hits, 0, a.cfg.Settings.MaxPerIndexer)
	}
	secs := elapsedSec(started)
	shown := q
	if shown == "" {
		shown = "everything"
	}
	if len(hits) == 0 && len(errs) > 0 {
		plural := "errors"
		if len(errs) == 1 {
			plural = "error"
		}
		a.activity.Record("error", "search", fmt.Sprintf("Search %q failed after %s · %d indexer %s · %s", shown, secs, len(errs), plural, errs[0]))
		writeJSON(w, 502, map[string]any{"error": strings.Join(errs, "; ")})
		return
	}
	msg := fmt.Sprintf("Search %q · %d result%s in %s", shown, len(hits), pluralSuffix(len(hits)), secs)
	level := "info"
	if len(errs) > 0 {
		plural := "errors"
		if len(errs) == 1 {
			plural = "error"
		}
		msg += fmt.Sprintf(" · %d indexer %s", len(errs), plural)
		level = "warn"
	}
	var cutOff []string
	for _, o := range outcomes {
		if o.Status == "cut_off" {
			cutOff = append(cutOff, o.Indexer)
		}
	}
	if len(cutOff) > 0 {
		msg += fmt.Sprintf(" · cut off: %s", strings.Join(cutOff, ", "))
		level = "warn"
	}
	a.activity.Record(level, "search", msg)
	if r.URL.Query().Get("diag") == "1" {
		writeJSON(w, 200, map[string]any{"hits": hits, "outcomes": outcomes, "errors": errs})
		return
	}
	writeJSON(w, 200, hits)
}

func pluralSuffix(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

// handleAdd mirrors GET/POST /api/add?nzb=.
func (a *App) handleAdd(w http.ResponseWriter, r *http.Request) {
	s, err := a.addNZB(r.Context(), r.URL.Query().Get("nzb"), playSelection{}, "")
	if err != nil {
		status := 500
		var he *httpError
		if errors.As(err, &he) {
			status = he.status
		}
		writeJSON(w, status, map[string]any{"error": scrubURL(err.Error())})
		return
	}
	writeJSON(w, 200, sessionInfo(s, true))
}
