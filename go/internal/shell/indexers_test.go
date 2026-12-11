package shell

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const nabXML = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/schema/2010/feed/">
<channel>
<item><title>Some.Movie.2024.2160p.WEB-DL</title><pubDate>Wed, 04 Dec 2024 00:00:00 +0000</pubDate><link>http://idx.example/dl/1</link><enclosure url="http://idx.example/a.nzb" length="2000000000" type="application/x-nzb"/></item>
<item><title>Some.Movie.2024.2160p.WEB-DL</title><pubDate>Wed, 04 Dec 2024 00:00:00 +0000</pubDate><link>http://idx.example/dl/2</link><enclosure url="http://idx.example/b.nzb" length="2000000000" type="application/x-nzb"/></item>
<item><title>Some.Movie.2024.1080p.WEB-DL</title><pubDate>Wed, 04 Dec 2024 00:00:00 +0000</pubDate><link>http://idx.example/dl/3</link><newznab:attr name="size" value="900000000"/></item>
</channel></rss>`

func TestSearchAllDedupe(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("t") == "caps" {
			_, _ = w.Write([]byte(`<?xml version="1.0"?><caps><server/></caps>`))
			return
		}
		_, _ = w.Write([]byte(nabXML))
	}))
	defer srv.Close()
	ix := []Indexer{{ID: "a", Name: "IdxA", URL: srv.URL, APIKey: "k"}, {ID: "b", Name: "IdxB", URL: srv.URL, APIKey: "k"}}
	hits, errs := SearchAllDetailed(context.Background(), ix, map[string]string{"t": "movie", "imdbid": "123"})
	if len(errs) != 0 {
		t.Fatalf("errors: %v", errs)
	}
	if len(hits) != 2 {
		t.Fatalf("hits=%d, want 2 after title+size dedupe: %+v", len(hits), hits)
	}
	var big, small *Hit
	for i := range hits {
		if hits[i].Size == 2_000_000_000 {
			big = &hits[i]
		}
		if hits[i].Size == 900_000_000 {
			small = &hits[i]
		}
	}
	if big == nil || big.Indexer != "IdxA" || len(big.Variants) != 3 {
		t.Fatalf("2160p merged hit = %+v", big)
	}
	if small == nil || small.NZB != "http://idx.example/dl/3" {
		t.Fatalf("attr-size hit = %+v", small)
	}
	ok, err := TestIndexer(context.Background(), ix[0])
	if err != nil || ok != "Connected" {
		t.Fatalf("caps: %q err=%v", ok, err)
	}
}

func TestFindStreamsMovie(t *testing.T) {
	var gotImdb string
	idxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotImdb = r.URL.Query().Get("imdbid")
		_, _ = w.Write([]byte(nabXML))
	}))
	defer idxSrv.Close()
	cine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"meta":{"name":"Some Movie","year":"2024"}}`))
	}))
	defer cine.Close()
	t.Setenv("CINEMETA_URL", cine.URL)
	hits, err := FindStreams(context.Background(), []Indexer{{ID: "a", Name: "IdxA", URL: idxSrv.URL, APIKey: "k"}}, "movie", "tt01234567")
	if err != nil {
		t.Fatal(err)
	}
	if gotImdb != "01234567" {
		t.Fatalf("imdbid param = %q", gotImdb)
	}
	if len(hits) != 2 {
		t.Fatalf("hits=%d", len(hits))
	}
}

func TestResOf(t *testing.T) {
	cases := map[string]int{"Movie 2160p": 2160, "Movie 4K": 2160, "Movie 1080p": 1080, "Movie 720P": 720, "Movie": 0}
	for title, want := range cases {
		if got := ResOf(title); got != want {
			t.Errorf("ResOf(%q)=%d want %d", title, got, want)
		}
	}
}

// Indexer A answers imdb movie search; indexer B only answers title search
// (caps supportedParams="q", like Scloud). FindStreams must merge both via
// the per-indexer fallback instead of dropping B entirely.
func TestFindStreamsPerIndexerFallback(t *testing.T) {
	mkServer := func(movieXML, searchXML string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Query().Get("t") == "movie" {
				_, _ = w.Write([]byte(movieXML))
				return
			}
			_, _ = w.Write([]byte(searchXML))
		}))
	}
	empty := `<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>`
	movieXML := `<?xml version="1.0"?><rss version="2.0"><channel><item><title>Film.2024.2160p.IMDB</title><enclosure url="http://i.example/a.nzb" length="111"/></item></channel></rss>`
	searchXML := `<?xml version="1.0"?><rss version="2.0"><channel><item><title>Film.2024.1080p.TITLE</title><enclosure url="http://i.example/b.nzb" length="222"/></item></channel></rss>`
	srvA := mkServer(movieXML, empty)
	defer srvA.Close()
	srvB := mkServer(empty, searchXML)
	defer srvB.Close()
	cine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"meta":{"name":"Film","year":"2024"}}`))
	}))
	defer cine.Close()
	t.Setenv("CINEMETA_URL", cine.URL)
	hits, err := FindStreams(context.Background(), []Indexer{
		{ID: "a", Name: "IdxA", URL: srvA.URL, APIKey: "k"},
		{ID: "b", Name: "IdxB", URL: srvB.URL, APIKey: "k"},
	}, "movie", "tt01234567")
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) != 2 {
		t.Fatalf("hits=%d, want movie hit + title-fallback hit: %+v", len(hits), hits)
	}
	byIndexer := map[string]string{}
	for _, h := range hits {
		byIndexer[h.Indexer] = h.Title
	}
	if !strings.Contains(byIndexer["IdxA"], "IMDB") || !strings.Contains(byIndexer["IdxB"], "TITLE") {
		t.Fatalf("byIndexer=%v", byIndexer)
	}
}
