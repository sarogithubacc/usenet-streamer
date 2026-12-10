package nntp_test

import (
	"testing"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/mocknntp"
	"github.com/sarogithubacc/usenet-streamer/go/internal/nntp"
)

func TestStat(t *testing.T) {
	payload := make([]byte, 1000)
	for i := range payload {
		payload[i] = byte(i)
	}
	srv, err := mocknntp.Serve(map[string][]byte{
		"seg1@test": mocknntp.BuildArticle(payload, "x.mkv", 0, 1000),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()
	c, err := nntp.Dial(srv.Addr(), "u", "p", 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	if ok, err := c.Stat("seg1@test"); err != nil || !ok {
		t.Fatalf("existing: ok=%v err=%v", ok, err)
	}
	if ok, err := c.Stat("missing@test"); err != nil || ok {
		t.Fatalf("missing: ok=%v err=%v", ok, err)
	}
}
