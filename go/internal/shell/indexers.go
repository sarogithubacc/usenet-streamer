package shell

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Hit is one indexer search result, mirroring indexers.ts.
type Hit struct {
	Title   string `json:"title"`
	Size    int64  `json:"size"`
	Indexer string `json:"indexer"`
	Age     int    `json:"age"`
	NZB     string `json:"nzb"`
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

func nab(ctx context.Context, ix Indexer, params map[string]string) ([]Hit, error) {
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
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s: %s", ix.Name, scrubURL(err.Error()))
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
		if size == 0 {
			for _, a := range i.Attrs {
				if a.Name == "size" {
					size, _ = strconv.ParseInt(a.Value, 10, 64)
					break
				}
			}
		}
		if nzb == "" {
			nzb = i.Link
		}
		if nzb == "" {
			continue
		}
		days := 0.0
		if t, perr := parsePubDate(i.PubDate); perr == nil {
			days = float64(time.Since(t)) / float64(24*time.Hour)
			if days < 0 || days != days { // negative or NaN
				days = 0
			}
		}
		hits = append(hits, Hit{Title: i.Title, Size: size, Indexer: ix.Name, Age: int(days), NZB: nzb})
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

// searchPerIndexer runs a query on each indexer concurrently and returns
// hits aligned by indexer index (nil for failed indexers) plus errors.
func searchPerIndexer(ctx context.Context, indexers []Indexer, params map[string]string) ([][]Hit, []error) {
	type result struct {
		idx  int
		hits []Hit
		err  error
	}
	ch := make(chan result, len(indexers))
	for i, ix := range indexers {
		go func(i int, ix Indexer) {
			hits, err := nab(ctx, ix, params)
			ch <- result{i, hits, err}
		}(i, ix)
	}
	per := make([][]Hit, len(indexers))
	errs := make([]error, len(indexers))
	for range indexers {
		r := <-ch
		per[r.idx] = r.hits
		errs[r.idx] = r.err
	}
	return per, errs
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
// failures, and de-duplicates by title+size (first wins), like TS.
func SearchAllDetailed(ctx context.Context, indexers []Indexer, params map[string]string) ([]Hit, []string) {
	per, errs := searchPerIndexer(ctx, indexers, params)
	errorsOut := []string{}
	for _, err := range errs {
		if err != nil {
			errorsOut = append(errorsOut, err.Error())
		}
	}
	return dedupeHits(per...), errorsOut
}

// SearchAll is SearchAllDetailed without the error list.
func SearchAll(ctx context.Context, indexers []Indexer, params map[string]string) []Hit {
	hits, _ := SearchAllDetailed(ctx, indexers, params)
	return hits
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
	var doc struct {
		XMLName xml.Name `xml:"caps"`
		Error   *struct {
			Description string `xml:"description,attr"`
		} `xml:"error"`
	}
	// Probe for a <caps> root or an <error> root.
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
	_ = doc
	return "Connected", nil
}

// FindStreams mirrors findStreams: Cinemeta title lookup, then tvsearch /
// movie-by-imdb with title-query fallbacks.
func FindStreams(ctx context.Context, indexers []Indexer, streamType, id string) ([]Hit, error) {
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
		return nil, err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s", scrubURL(err.Error()))
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	var m struct {
		Meta *struct {
			Name        string `json:"name"`
			Year        any    `json:"year"`
			ReleaseInfo any    `json:"releaseInfo"`
		} `json:"meta"`
	}
	if err := json.Unmarshal(body, &m); err != nil {
		return nil, err
	}
	if m.Meta == nil || m.Meta.Name == "" {
		return []Hit{}, nil
	}
	name := m.Meta.Name
	if streamType == "series" {
		season, _ := strconv.Atoi(seasonStr)
		episode, _ := strconv.Atoi(episodeStr)
		per, _ := searchPerIndexer(ctx, indexers, map[string]string{"t": "tvsearch", "q": name, "season": seasonStr, "ep": episodeStr})
		merged := dedupeHits(per...)
		// Indexers that cannot tvsearch (or returned nothing) get the title
		// query instead — per-indexer fallback, not all-or-nothing like TS.
		var fallback []Indexer
		for i, hits := range per {
			if len(hits) == 0 {
				fallback = append(fallback, indexers[i])
			}
		}
		if len(fallback) > 0 {
			perFb, _ := searchPerIndexer(ctx, fallback, map[string]string{
				"t": "search", "q": fmt.Sprintf("%s S%02dE%02d", name, season, episode),
			})
			merged = dedupeHits(merged, dedupeHits(perFb...))
		}
		return merged, nil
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
	per, _ := searchPerIndexer(ctx, indexers, map[string]string{"t": "movie", "imdbid": strings.TrimPrefix(imdb, "tt")})
	merged := dedupeHits(per...)
	// Some indexers only support q on movie search (caps: supportedParams="q")
	// and return zero hits for imdbid queries. Fall back to a title query for
	// those indexers specifically, instead of only when every indexer missed.
	var fallback []Indexer
	for i, hits := range per {
		if len(hits) == 0 {
			fallback = append(fallback, indexers[i])
		}
	}
	if len(fallback) > 0 {
		q := strings.TrimSpace(name + " " + year)
		perFb, _ := searchPerIndexer(ctx, fallback, map[string]string{"t": "search", "q": q})
		merged = dedupeHits(merged, dedupeHits(perFb...))
	}
	return merged, nil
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
