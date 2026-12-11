package shell

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Hit is one normalized indexer search result. Original TS fields
// (title/size/indexer/age/nzb) are preserved for API compatibility; the
// rest are additive.
type Hit struct {
	ID              string      `json:"id"`
	Title           string      `json:"title"`
	RawTitle        string      `json:"rawTitle"`
	NormalizedTitle string      `json:"normalizedTitle"`
	Indexer         string      `json:"indexer"`
	IndexerID       string      `json:"indexerId"`
	Priority        int         `json:"priority"`
	Size            int64       `json:"size"`
	SizeBytes       int64       `json:"sizeBytes"`
	Age             int         `json:"age"`
	PublishDate     string      `json:"publishDate,omitempty"`
	Grabs           int64       `json:"grabs,omitempty"`
	GUID            string      `json:"guid,omitempty"`
	NZBID           string      `json:"nzbId,omitempty"`
	InfoHash        string      `json:"infoHash,omitempty"`
	NZB             string      `json:"nzb"`
	DownloadURL     string      `json:"downloadUrl"`
	Resolution      int         `json:"resolution,omitempty"`
	Codec           string      `json:"codec,omitempty"`
	ReleaseGroup    string      `json:"releaseGroup,omitempty"`
	Season          int         `json:"season,omitempty"`
	Episode         int         `json:"episode,omitempty"`
	FetchLatencyMs  int64       `json:"fetchLatencyMs,omitempty"`
	Variants        []AltSource `json:"variants,omitempty"`
}

// AltSource is a merged duplicate's alternate download source, retained for
// play-time failover without showing a duplicate row.
type AltSource struct {
	Indexer   string `json:"indexer"`
	IndexerID string `json:"indexerId"`
	URL       string `json:"url"`
	GUID      string `json:"guid,omitempty"`
	Priority  int    `json:"priority"`
}

// IndexerOutcome records one indexer's fetch result for diagnostics.
type IndexerOutcome struct {
	IndexerID string `json:"indexerId"`
	Indexer   string `json:"indexer"`
	Status    string `json:"status"` // ok | empty | error | timeout | cut_off | disabled
	Count     int    `json:"count"`
	LatencyMs int64  `json:"latencyMs"`
	Error     string `json:"error,omitempty"`
}

// SearchOpts tunes a multi-indexer fetch. Zero values get defaults in
// searchPerIndexer (per-indexer 20s, global 25s, dedupe tolerance 1%).
type SearchOpts struct {
	PerIndexerTimeout time.Duration
	GlobalTimeout     time.Duration
	EarlyExitAt       int // stop fetching once raw hits reach this (0 = off)
	DedupTolPct       float64
}

func (o SearchOpts) perIndexer(ix Indexer) time.Duration {
	if ix.TimeoutMs > 0 {
		return time.Duration(ix.TimeoutMs) * time.Millisecond
	}
	if o.PerIndexerTimeout > 0 {
		return o.PerIndexerTimeout
	}
	return 20 * time.Second
}

func (o SearchOpts) global() time.Duration {
	if o.GlobalTimeout > 0 {
		return o.GlobalTimeout
	}
	return 25 * time.Second
}

func (o SearchOpts) tolPct() float64 {
	if o.DedupTolPct > 0 {
		return o.DedupTolPct
	}
	return 1.0
}

func indexerPriority(ix Indexer, idx int) int {
	if ix.Priority != nil {
		return *ix.Priority
	}
	return idx
}

func indexerEnabled(ix Indexer) bool {
	return ix.Enabled == nil || *ix.Enabled
}

type nabDoc struct {
	XMLName xml.Name `xml:"rss"`
	Error   *struct {
		Description string `xml:"description,attr"`
	} `xml:"error"`
	Channel *struct {
		Items []nabItem `xml:"item"`
	} `xml:"channel"`
}

type nabItem struct {
	Title     string `xml:"title"`
	PubDate   string `xml:"pubDate"`
	Link      string `xml:"link"`
	GUID      string `xml:"guid"`
	Enclosure *struct {
		URL    string `xml:"url,attr"`
		Length int64  `xml:"length,attr"`
	} `xml:"enclosure"`
	Attrs []struct {
		Name  string `xml:"name,attr"`
		Value string `xml:"value,attr"`
	} `xml:"attr"`
}

func nabBase(raw string) string {
	base := strings.TrimRight(raw, "/")
	if !strings.HasSuffix(base, "/api") {
		base += "/api"
	}
	return base
}

func nab(ctx context.Context, ix Indexer, params map[string]string, priority int) ([]Hit, error) {
	u, err := url.Parse(nabBase(ix.URL))
	if err != nil {
		return nil, fmt.Errorf("%s: %v", ix.Name, err)
	}
	q := u.Query()
	q.Set("apikey", ix.APIKey)
	for k, v := range params {
		q.Set(k, v)
	}
	u.RawQuery = q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", ix.Name, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return nil, fmt.Errorf("%s: %v", ix.Name, err)
	}
	var doc nabDoc
	if err := xml.Unmarshal(body, &doc); err != nil {
		return nil, fmt.Errorf("%s: %v", ix.Name, err)
	}
	if doc.Error != nil {
		desc := doc.Error.Description
		if desc == "" {
			desc = "indexer error"
		}
		return nil, fmt.Errorf("%s: %s", ix.Name, desc)
	}
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("%s: HTTP %d", ix.Name, resp.StatusCode)
	}
	hits := []Hit{}
	if doc.Channel == nil {
		return hits, nil
	}
	for _, i := range doc.Channel.Items {
		var size int64
		nzb := ""
		if i.Enclosure != nil {
			size = i.Enclosure.Length
			nzb = i.Enclosure.URL
		}
		var grabs int64
		var nzbID, infoHash string
		for _, a := range i.Attrs {
			switch a.Name {
			case "size":
				if size == 0 {
					size, _ = strconv.ParseInt(a.Value, 10, 64)
				}
			case "grabs":
				grabs, _ = strconv.ParseInt(a.Value, 10, 64)
			case "nzbid":
				nzbID = a.Value
			case "infohash":
				infoHash = a.Value
			}
		}
		if nzb == "" {
			nzb = i.Link
		}
		if nzb == "" {
			continue
		}
		age := 0
		publish := ""
		if t, perr := parsePubDate(i.PubDate); perr == nil {
			days := float64(time.Since(t)) / float64(24*time.Hour)
			if days < 0 || days != days {
				days = 0
			}
			age = int(days)
			publish = t.Format(time.RFC3339)
		}
		hits = append(hits, Hit{
			Title: i.Title, RawTitle: i.Title, Size: size, SizeBytes: size,
			Indexer: ix.Name, IndexerID: ix.ID, Priority: priority,
			Age: age, PublishDate: publish, Grabs: grabs,
			GUID: i.GUID, NZBID: nzbID, InfoHash: infoHash,
			NZB: nzb, DownloadURL: nzb,
		})
	}
	return hits, nil
}

var pubDateLayouts = []string{time.RFC1123Z, time.RFC1123, time.RFC822Z, time.RFC822, time.RFC3339, "2006-01-02 15:04:05 -0700", "2006-01-02T15:04:05Z07:00"}

func parsePubDate(s string) (time.Time, error) {
	var lastErr error
	for _, layout := range pubDateLayouts {
		t, err := time.Parse(layout, s)
		if err == nil {
			return t, nil
		}
		lastErr = err
	}
	return time.Time{}, lastErr
}

// --- normalization ---

func normalizeTitle(t string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(t) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		} else {
			b.WriteByte(' ')
		}
	}
	return strings.Join(strings.Fields(b.String()), " ")
}

var (
	seasonEpisodeRe = regexp.MustCompile(`\bs(\d{1,2})e(\d{1,3})\b`)
	seasonXRe       = regexp.MustCompile(`\b(\d{1,2})x(\d{1,3})\b`)
	groupRe         = regexp.MustCompile(`-([A-Za-z0-9]+)$`)
)

// parseReleaseAttrs extracts resolution/codec/group/season/episode from a
// raw release title. All best-effort; absent attributes stay zero.
func parseReleaseAttrs(title string) (res int, codec, group string, season, episode int) {
	low := strings.ToLower(title)
	res = ResOf(title)
	if res == 0 && strings.Contains(low, "480p") {
		res = 480
	}
	switch {
	case strings.Contains(low, "x265") || strings.Contains(low, "hevc") || strings.Contains(low, "h.265") || strings.Contains(low, "h265"):
		codec = "x265"
	case strings.Contains(low, "x264") || strings.Contains(low, "avc") || strings.Contains(low, "h.264") || strings.Contains(low, "h264"):
		codec = "x264"
	case strings.Contains(low, "av1"):
		codec = "av1"
	}
	flat := strings.NewReplacer(".", " ", "_", " ", "-", " ").Replace(low)
	if m := seasonEpisodeRe.FindStringSubmatch(flat); m != nil {
		season, _ = strconv.Atoi(m[1])
		episode, _ = strconv.Atoi(m[2])
	} else if m := seasonXRe.FindStringSubmatch(flat); m != nil {
		season, _ = strconv.Atoi(m[1])
		episode, _ = strconv.Atoi(m[2])
	}
	base := title
	if idx := strings.LastIndex(base, "."); idx > 0 {
		if ext := strings.ToLower(base[idx+1:]); len(ext) <= 4 {
			base = base[:idx]
		}
	}
	if m := groupRe.FindStringSubmatch(strings.TrimSpace(base)); m != nil {
		if len(m[1]) >= 2 {
			group = m[1]
		}
	}
	return res, codec, group, season, episode
}

// ensureNormalized fills derived fields when absent (used for hits built
// outside nab, e.g. in tests).
func ensureNormalized(h *Hit) {
	if h.RawTitle == "" {
		h.RawTitle = h.Title
	}
	if h.NormalizedTitle == "" {
		h.NormalizedTitle = normalizeTitle(h.Title)
	}
	if h.Size == 0 && h.SizeBytes != 0 {
		h.Size = h.SizeBytes
	}
	if h.SizeBytes == 0 {
		h.SizeBytes = h.Size
	}
	if h.DownloadURL == "" {
		h.DownloadURL = h.NZB
	}
	if h.NZB == "" {
		h.NZB = h.DownloadURL
	}
	res, codec, group, season, episode := parseReleaseAttrs(h.Title)
	if h.Resolution == 0 {
		h.Resolution = res
	}
	if h.Codec == "" {
		h.Codec = codec
	}
	if h.ReleaseGroup == "" {
		h.ReleaseGroup = group
	}
	if h.Season == 0 && h.Episode == 0 {
		h.Season, h.Episode = season, episode
	}
}

func computeHitID(h *Hit) string {
	sum := sha256.Sum256([]byte(h.NormalizedTitle + "|" + strconv.FormatInt(h.Size, 10) + "|" + h.NZB))
	return hex.EncodeToString(sum[:8])
}

// trustworthyGUIDKey returns a cross-indexer-trustworthy identity key:
// an infohash, or a message-id-like GUID containing "@". Indexer-local
// numeric GUIDs/NZBIDs are deliberately not trusted across indexers.
func trustworthyGUIDKey(h *Hit) string {
	if h.InfoHash != "" {
		return "ih:" + strings.ToLower(h.InfoHash)
	}
	if strings.Contains(h.GUID, "@") {
		return "guid:" + h.GUID
	}
	return ""
}

// --- fetching ---

// searchPerIndexer runs a query on each indexer concurrently with
// per-indexer and global timeouts and optional early exit. Outcomes are
// aligned by indexer index; unfinished indexers are marked cut_off.
func searchPerIndexer(ctx context.Context, indexers []Indexer, params map[string]string, opts SearchOpts) ([][]Hit, []IndexerOutcome) {
	per := make([][]Hit, len(indexers))
	outcomes := make([]IndexerOutcome, len(indexers))
	for i, ix := range indexers {
		outcomes[i] = IndexerOutcome{IndexerID: ix.ID, Indexer: ix.Name, Status: "empty"}
	}
	gctx, cancel := context.WithTimeout(ctx, opts.global())
	defer cancel()
	startAll := time.Now()

	type result struct {
		idx     int
		hits    []Hit
		err     error
		latency time.Duration
	}
	ch := make(chan result, len(indexers))
	active := map[int]bool{}
	for i, ix := range indexers {
		if !indexerEnabled(ix) {
			outcomes[i].Status = "disabled"
			continue
		}
		active[i] = true
		go func(i int, ix Indexer) {
			ictx, icancel := context.WithTimeout(gctx, opts.perIndexer(ix))
			defer icancel()
			start := time.Now()
			hits, err := nab(ictx, ix, params, indexerPriority(ix, i))
			lat := time.Since(start)
			for j := range hits {
				hits[j].FetchLatencyMs = lat.Milliseconds()
			}
			ch <- result{i, hits, err, lat}
		}(i, ix)
	}

	reported := map[int]bool{}
	record := func(r result) {
		reported[r.idx] = true
		outcomes[r.idx].LatencyMs = r.latency.Milliseconds()
		if r.err != nil {
			outcomes[r.idx].Error = scrubURL(r.err.Error())
			if errors.Is(r.err, context.DeadlineExceeded) {
				outcomes[r.idx].Status = "timeout"
			} else {
				outcomes[r.idx].Status = "error"
			}
			return
		}
		per[r.idx] = r.hits
		outcomes[r.idx].Count = len(r.hits)
		if len(r.hits) > 0 {
			outcomes[r.idx].Status = "ok"
		}
	}

	rawHits := 0
	completed := 0
	total := len(active)
loop:
	for completed < total {
		select {
		case r := <-ch:
			record(r)
			completed++
			rawHits += len(r.hits)
			if opts.EarlyExitAt > 0 && rawHits >= opts.EarlyExitAt && completed < total {
				cancel()
				break loop
			}
		case <-gctx.Done():
			break loop
		}
	}
	// Anything still outstanding was cut off by the global budget or the
	// early-exit threshold.
	elapsed := time.Since(startAll).Milliseconds()
	for i := range outcomes {
		if active[i] && !reported[i] {
			outcomes[i].Status = "cut_off"
			outcomes[i].LatencyMs = elapsed
		}
	}
	return per, outcomes
}

func dedupeHits(groups ...[]Hit) []Hit {
	seen := map[string]bool{}
	out := []Hit{}
	for _, g := range groups {
		for _, h := range g {
			k := h.Title + strconv.FormatInt(h.Size, 10)
			if !seen[k] {
				seen[k] = true
				out = append(out, h)
			}
		}
	}
	return out
}

// SearchAllDetailed queries every indexer concurrently, reporting per-indexer
// failures, and returns merged (de-duplicated) hits. Unlike the TS original
// (exact title+size dedupe), duplicates are merged into canonical hits with
// variants retained for failover.
func SearchAllDetailed(ctx context.Context, indexers []Indexer, params map[string]string) ([]Hit, []string) {
	hits, _, errs := SearchAllDetailedOpts(ctx, indexers, params, SearchOpts{})
	return hits, errs
}

// SearchAllDetailedOpts is SearchAllDetailed with timeout/early-exit control
// and per-indexer outcomes.
func SearchAllDetailedOpts(ctx context.Context, indexers []Indexer, params map[string]string, opts SearchOpts) ([]Hit, []IndexerOutcome, []string) {
	per, outcomes := searchPerIndexer(ctx, indexers, params, opts)
	errorsOut := []string{}
	for _, o := range outcomes {
		if o.Status == "error" || o.Status == "timeout" {
			errorsOut = append(errorsOut, o.Error)
		}
	}
	return mergeHits(flatten(per), opts.tolPct()), outcomes, errorsOut
}

// SearchAll is SearchAllDetailed without the error list.
func SearchAll(ctx context.Context, indexers []Indexer, params map[string]string) []Hit {
	hits, _ := SearchAllDetailed(ctx, indexers, params)
	return hits
}

func flatten(per [][]Hit) []Hit {
	out := []Hit{}
	for _, g := range per {
		out = append(out, g...)
	}
	return out
}

// --- merge / dedupe ---

func completeness(h *Hit) int {
	n := 0
	if h.Size > 0 {
		n++
	}
	if h.GUID != "" || h.NZBID != "" || h.InfoHash != "" {
		n++
	}
	if h.PublishDate != "" {
		n++
	}
	if h.Grabs > 0 {
		n++
	}
	return n
}

func hitsMatch(a, b *Hit, tolPct float64) bool {
	if ka, kb := trustworthyGUIDKey(a), trustworthyGUIDKey(b); ka != "" && ka == kb {
		return true
	}
	if a.NormalizedTitle != b.NormalizedTitle {
		return false
	}
	if (a.Season > 0 || a.Episode > 0) && (b.Season > 0 || b.Episode > 0) {
		if a.Season != b.Season || a.Episode != b.Episode {
			return false
		}
	}
	if a.Resolution != 0 && b.Resolution != 0 && a.Resolution != b.Resolution {
		return false
	}
	if a.Codec != "" && b.Codec != "" && a.Codec != b.Codec {
		return false
	}
	if a.Size > 0 && b.Size > 0 {
		bigger := max64(a.Size, b.Size)
		diff := bigger - min64(a.Size, b.Size)
		tolBytes := int64(float64(bigger) * tolPct / 100.0)
		if tolBytes < 2_000_000 {
			tolBytes = 2_000_000
		}
		if diff > tolBytes {
			return false
		}
	}
	return true
}

func min64(a, b int64) int64 {
	if a < b {
		return a
	}
	return b
}

// mergeHits de-duplicates hits into canonical results. Winner selection is
// deterministic: indexer priority, then metadata completeness, then age,
// then normalized title / URL. Losers become Variants (failover sources)
// and any missing winner metadata is filled from them.
func mergeHits(hits []Hit, tolPct float64) []Hit {
	if tolPct <= 0 {
		tolPct = 1.0
	}
	sorted := append([]Hit(nil), hits...)
	for i := range sorted {
		ensureNormalized(&sorted[i])
	}
	sort.SliceStable(sorted, func(i, j int) bool {
		a, b := &sorted[i], &sorted[j]
		if a.Priority != b.Priority {
			return a.Priority < b.Priority
		}
		if ca, cb := completeness(a), completeness(b); ca != cb {
			return ca > cb
		}
		if a.Age != b.Age {
			return a.Age < b.Age
		}
		if a.NormalizedTitle != b.NormalizedTitle {
			return a.NormalizedTitle < b.NormalizedTitle
		}
		return a.NZB < b.NZB
	})

	type group struct {
		winner  Hit
		members []Hit
	}
	var groups []*group
	for _, h := range sorted {
		found := -1
		for gi, g := range groups {
			if hitsMatch(&g.winner, &h, tolPct) {
				found = gi
				break
			}
		}
		if found >= 0 {
			groups[found].members = append(groups[found].members, h)
		} else {
			groups = append(groups, &group{winner: h, members: []Hit{h}})
		}
	}

	out := make([]Hit, 0, len(groups))
	for _, g := range groups {
		w := g.winner
		for _, m := range g.members[1:] {
			if w.Size == 0 && m.Size != 0 {
				w.Size = m.Size
				w.SizeBytes = m.SizeBytes
			}
			if w.GUID == "" {
				w.GUID = m.GUID
			}
			if w.NZBID == "" {
				w.NZBID = m.NZBID
			}
			if w.InfoHash == "" {
				w.InfoHash = m.InfoHash
			}
			if w.Grabs == 0 {
				w.Grabs = m.Grabs
			}
			if w.PublishDate == "" && m.PublishDate != "" {
				w.PublishDate = m.PublishDate
			}
			if w.Age == 0 && m.Age != 0 {
				w.Age = m.Age
			}
			if w.Resolution == 0 {
				w.Resolution = m.Resolution
			}
			if w.Codec == "" {
				w.Codec = m.Codec
			}
			if w.ReleaseGroup == "" {
				w.ReleaseGroup = m.ReleaseGroup
			}
			if w.Season == 0 && w.Episode == 0 {
				w.Season, w.Episode = m.Season, m.Episode
			}
		}
		if len(g.members) > 1 {
			variants := make([]AltSource, 0, len(g.members)-1)
			for _, m := range g.members[1:] {
				variants = append(variants, AltSource{
					Indexer: m.Indexer, IndexerID: m.IndexerID, URL: m.NZB, GUID: m.GUID, Priority: m.Priority,
				})
			}
			sort.SliceStable(variants, func(i, j int) bool {
				if variants[i].Priority != variants[j].Priority {
					return variants[i].Priority < variants[j].Priority
				}
				return variants[i].URL < variants[j].URL
			})
			w.Variants = variants
		}
		if w.ID == "" {
			w.ID = computeHitID(&w)
		}
		if w.DownloadURL == "" {
			w.DownloadURL = w.NZB
		}
		if w.SizeBytes == 0 {
			w.SizeBytes = w.Size
		}
		out = append(out, w)
	}
	return out
}

// --- ranking / balancing ---

func queryTokens(q string) []string {
	return strings.Fields(normalizeTitle(q))
}

func rankScore(h *Hit, tokens []string) int {
	if len(tokens) == 0 {
		return 0
	}
	fields := map[string]bool{}
	for _, f := range strings.Fields(h.NormalizedTitle) {
		fields[f] = true
	}
	score := 0
	for _, tok := range tokens {
		if fields[tok] {
			score++
		}
	}
	return score
}

// rankHits sorts deterministically: query-token match, resolution,
// indexer priority, size, age, normalized title, URL. It does not mutate
// the caller's slice order beyond sorting the copy it returns.
func rankHits(hits []Hit, q string) []Hit {
	out := append([]Hit(nil), hits...)
	for i := range out {
		ensureNormalized(&out[i])
	}
	tokens := queryTokens(q)
	sort.SliceStable(out, func(i, j int) bool {
		a, b := &out[i], &out[j]
		if sa, sb := rankScore(a, tokens), rankScore(b, tokens); sa != sb {
			return sa > sb
		}
		if a.Resolution != b.Resolution {
			return a.Resolution > b.Resolution
		}
		if a.Priority != b.Priority {
			return a.Priority < b.Priority
		}
		if a.Size != b.Size {
			return a.Size > b.Size
		}
		if a.Age != b.Age {
			return a.Age < b.Age
		}
		if a.NormalizedTitle != b.NormalizedTitle {
			return a.NormalizedTitle < b.NormalizedTitle
		}
		return a.NZB < b.NZB
	})
	return out
}

// selectBalanced applies the global limit with a per-indexer cap. The cap
// (when >0, or auto = ceil(limit/distinctIndexers) for multi-indexer sets)
// never hides the top-ranked hit: selection walks ranked order taking hits
// under their indexer cap, then fills any remaining slots in rank order.
func selectBalanced(ranked []Hit, maxResults, maxPerIndexer int) []Hit {
	if maxResults <= 0 && maxPerIndexer <= 0 {
		return ranked
	}
	distinct := map[string]bool{}
	for _, h := range ranked {
		key := h.IndexerID
		if key == "" {
			key = h.Indexer
		}
		distinct[key] = true
	}
	capPer := maxPerIndexer
	if capPer <= 0 {
		if maxResults > 0 && len(distinct) > 1 {
			capPer = (maxResults + len(distinct) - 1) / len(distinct)
		} else {
			capPer = len(ranked)
		}
	}
	counts := map[string]int{}
	out := []Hit{}
	rest := []Hit{}
	for _, h := range ranked {
		key := h.IndexerID
		if key == "" {
			key = h.Indexer
		}
		if counts[key] < capPer && (maxResults <= 0 || len(out) < maxResults) {
			out = append(out, h)
			counts[key]++
		} else {
			rest = append(rest, h)
		}
	}
	for _, h := range rest {
		if maxResults > 0 && len(out) >= maxResults {
			break
		}
		out = append(out, h)
	}
	if maxResults > 0 && len(out) > maxResults {
		out = out[:maxResults]
	}
	return out
}

// TestIndexer mirrors testIndexer: t=caps Newznab probe.
func TestIndexer(ctx context.Context, ix Indexer) (string, error) {
	base := strings.TrimSuffix(strings.TrimRight(ix.URL, "/"), "/api")
	u, err := url.Parse(base + "/api")
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("t", "caps")
	q.Set("apikey", ix.APIKey)
	u.RawQuery = q.Encode()
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("%s", scrubURL(err.Error()))
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	var anyDoc struct {
		XMLName xml.Name
	}
	if err := xml.Unmarshal(body, &anyDoc); err != nil {
		return "", fmt.Errorf("Not a Newznab API (HTTP %d)", resp.StatusCode)
	}
	if anyDoc.XMLName.Local == "error" {
		var edoc struct {
			Error *struct {
				Description string `xml:"description,attr"`
			} `xml:"error"`
		}
		_ = xml.Unmarshal(body, &edoc)
		desc := "rejected"
		if edoc.Error != nil && edoc.Error.Description != "" {
			desc = edoc.Error.Description
		}
		return "", fmt.Errorf("%s", desc)
	}
	if anyDoc.XMLName.Local != "caps" {
		return "", fmt.Errorf("Not a Newznab API (HTTP %d)", resp.StatusCode)
	}
	return "Connected", nil
}

// FindStreams mirrors findStreams: Cinemeta title lookup, then tvsearch /
// movie-by-imdb with per-indexer title-query fallbacks. Results are merged.
func FindStreams(ctx context.Context, indexers []Indexer, streamType, id string) ([]Hit, error) {
	hits, _, err := FindStreamsOpts(ctx, indexers, streamType, id, SearchOpts{})
	return hits, err
}

// FindStreamsOpts is FindStreams with search tuning (timeouts, early exit,
// dedupe tolerance) and per-indexer outcomes for the primary query leg.
func FindStreamsOpts(ctx context.Context, indexers []Indexer, streamType, id string, opts SearchOpts) ([]Hit, []IndexerOutcome, error) {
	parts := strings.Split(id, ":")
	imdb := parts[0]
	seasonStr, episodeStr := "", ""
	if len(parts) > 1 {
		seasonStr = parts[1]
	}
	if len(parts) > 2 {
		episodeStr = parts[2]
	}
	cinemeta := strings.TrimRight(envOr("CINEMETA_URL", "https://v3-cinemeta.strem.io"), "/")
	metaURL := fmt.Sprintf("%s/meta/%s/%s.json", cinemeta, streamType, imdb)
	ctx2, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx2, http.MethodGet, metaURL, nil)
	if err != nil {
		return nil, nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("%s", scrubURL(err.Error()))
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, nil, err
	}
	var m struct {
		Meta *struct {
			Name        string `json:"name"`
			Year        any    `json:"year"`
			ReleaseInfo any    `json:"releaseInfo"`
		} `json:"meta"`
	}
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, nil, err
	}
	if m.Meta == nil || m.Meta.Name == "" {
		return []Hit{}, nil, nil
	}
	name := m.Meta.Name
	if streamType == "series" {
		season, _ := strconv.Atoi(seasonStr)
		episode, _ := strconv.Atoi(episodeStr)
		per, outcomes := searchPerIndexer(ctx, indexers, map[string]string{"t": "tvsearch", "q": name, "season": seasonStr, "ep": episodeStr}, opts)
		var fallback []Indexer
		for i, hits := range per {
			if len(hits) == 0 && outcomes[i].Status != "disabled" {
				fallback = append(fallback, indexers[i])
			}
		}
		all := flatten(per)
		if len(fallback) > 0 {
			perFb, fbOutcomes := searchPerIndexer(ctx, fallback, map[string]string{
				"t": "search", "q": fmt.Sprintf("%s S%02dE%02d", name, season, episode),
			}, opts)
			all = append(all, flatten(perFb)...)
			outcomes = mergeFallbackOutcomes(indexers, outcomes, fallback, fbOutcomes)
		}
		return mergeHits(all, opts.tolPct()), outcomes, nil
	}
	year := ""
	if m.Meta.Year != nil {
		year = fmt.Sprintf("%v", m.Meta.Year)
	} else if m.Meta.ReleaseInfo != nil {
		year = fmt.Sprintf("%v", m.Meta.ReleaseInfo)
	}
	if len(year) > 4 {
		year = year[:4]
	}
	per, outcomes := searchPerIndexer(ctx, indexers, map[string]string{"t": "movie", "imdbid": strings.TrimPrefix(imdb, "tt")}, opts)
	all := flatten(per)
	// Some indexers only support q on movie search (caps: supportedParams="q")
	// and return zero hits for imdbid queries. Fall back to a title query for
	// those indexers specifically, instead of only when every indexer missed.
	var fallback []Indexer
	for i, hits := range per {
		if len(hits) == 0 && outcomes[i].Status != "disabled" {
			fallback = append(fallback, indexers[i])
		}
	}
	if len(fallback) > 0 {
		q := strings.TrimSpace(name + " " + year)
		perFb, fbOutcomes := searchPerIndexer(ctx, fallback, map[string]string{"t": "search", "q": q}, opts)
		all = append(all, flatten(perFb)...)
		outcomes = mergeFallbackOutcomes(indexers, outcomes, fallback, fbOutcomes)
	}
	return mergeHits(all, opts.tolPct()), outcomes, nil
}

// mergeFallbackOutcomes replaces primary outcomes for fallback indexers
// with their fallback outcomes (aligned to the full indexers slice).
func mergeFallbackOutcomes(indexers []Indexer, outcomes []IndexerOutcome, fallback []Indexer, fbOutcomes []IndexerOutcome) []IndexerOutcome {
	byID := map[string]IndexerOutcome{}
	for _, o := range fbOutcomes {
		byID[o.IndexerID] = o
	}
	out := append([]IndexerOutcome(nil), outcomes...)
	for i, ix := range indexers {
		if o, ok := byID[ix.ID]; ok {
			out[i] = o
		}
	}
	return out
}

var (
	res2160 = regexp.MustCompile(`(?i)2160p|\b4k\b`)
	res1080 = regexp.MustCompile(`(?i)1080p`)
	res720  = regexp.MustCompile(`(?i)720p`)
)

// ResOf extracts the resolution score from a release title (2160/1080/720/0).
func ResOf(title string) int {
	switch {
	case res2160.MatchString(title):
		return 2160
	case res1080.MatchString(title):
		return 1080
	case res720.MatchString(title):
		return 720
	default:
		return 0
	}
}

// searchOpts builds SearchOpts from the configured settings.
func (a *App) searchOpts(earlyExitAt int) SearchOpts {
	return SearchOpts{
		GlobalTimeout:     time.Duration(a.cfg.Settings.SearchTimeoutMs) * time.Millisecond,
		PerIndexerTimeout: time.Duration(a.cfg.Settings.IndexerTimeoutMs) * time.Millisecond,
		EarlyExitAt:       earlyExitAt,
		DedupTolPct:       a.cfg.Settings.DedupSizeTolerancePct,
	}
}
