package shell

import (
	"context"
	"net/http"
	"net/http/httptest"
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
	if hits[0].Size != 2_000_000_000 || hits[0].Indexer != "IdxA" {
		t.Fatalf("first hit = %+v", hits[0])
	}
	if hits[1].Size != 900_000_000 || hits[1].NZB != "http://idx.example/dl/3" {
		t.Fatalf("attr-size hit = %+v", hits[1])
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
