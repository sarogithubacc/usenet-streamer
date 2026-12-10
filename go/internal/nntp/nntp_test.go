package nntp_test

import (
	"bytes"
	"encoding/binary"
	"errors"
	"math/rand/v2"
	"testing"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/mocknntp"
	"github.com/sarogithubacc/usenet-streamer/go/internal/nntp"
	"github.com/sarogithubacc/usenet-streamer/go/internal/yenc"
)

func TestBodyDecodeRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewPCG(3, 4))
	const payloadSize = 300_000
	const partSize = 100_000
	payload := make([]byte, payloadSize)
	for i := 0; i < len(payload); i += 8 {
		binary.LittleEndian.PutUint64(payload[i:min(i+8, len(payload))], rng.Uint64())
	}
	articles := map[string][]byte{}
	n := (payloadSize + partSize - 1) / partSize
	for i := 0; i < n; i++ {
		id := "seg" + string(rune('1'+i)) + "@test"
		articles[id] = mocknntp.BuildArticle(payload, "Show.mkv", i, partSize)
	}
	srv, err := mocknntp.Serve(articles)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	c, err := nntp.Dial(srv.Addr(), "u", "p", 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()

	dst := make([]byte, partSize*2)
	for i := 0; i < n; i++ {
		id := "seg" + string(rune('1'+i)) + "@test"
		raw, err := c.Body(id)
		if err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		art, err := yenc.DecodeArticle(raw, dst)
		if err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		want := payload[i*partSize : min((i+1)*partSize, payloadSize)]
		if !bytes.Equal(art.Body, want) {
			t.Fatalf("%s: decoded %d bytes mismatch", id, len(art.Body))
		}
		if art.Begin != int64(i*partSize) || art.End != art.Begin+int64(len(want)) {
			t.Fatalf("%s: bad range %d-%d", id, art.Begin, art.End)
		}
	}
	if _, err := c.Body("missing@test"); !errors.Is(err, nntp.ErrNotFound) {
		t.Fatalf("missing article: got %v, want ErrNotFound", err)
	}
}
