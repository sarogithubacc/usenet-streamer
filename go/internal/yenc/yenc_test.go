package yenc

import (
	"bytes"
	"encoding/binary"
	"math/rand/v2"
	"testing"
)

func fillRandom(rng *rand.Rand, dst []byte) {
	n := len(dst) &^ 7
	for i := 0; i < n; i += 8 {
		binary.LittleEndian.PutUint64(dst[i:i+8], rng.Uint64())
	}
	for i := n; i < len(dst); i++ {
		dst[i] = byte(rng.Uint64())
	}
}

// dotStuff applies NNTP line dot-stuffing the same way test/e2e.mjs does.
func dotStuff(s []byte) []byte {
	lines := bytes.Split(s, []byte("\r\n"))
	for i, l := range lines {
		if bytes.HasPrefix(l, []byte(".")) {
			lines[i] = append([]byte("."), l...)
		}
	}
	return bytes.Join(lines, []byte("\r\n"))
}

func TestRoundTrip(t *testing.T) {
	rng := rand.New(rand.NewPCG(1, 2))
	// All byte values (covers every critical/escaped plain byte), then random.
	payload := make([]byte, 0, 1<<20+256)
	for rep := 0; rep < 4; rep++ {
		for b := 0; b < 256; b++ {
			payload = append(payload, byte(b))
		}
	}
	rnd := make([]byte, 1<<20)
	fillRandom(rng, rnd)
	payload = append(payload, rnd...)

	for _, stuffed := range []bool{false, true} {
		enc := Encode(payload, 128)
		var wire []byte
		if stuffed {
			wire = dotStuff(enc)
		} else {
			wire = enc
		}
		dst := make([]byte, len(wire))
		n, err := Decode(dst, wire)
		if err != nil {
			t.Fatalf("stuffed=%v: %v", stuffed, err)
		}
		if !bytes.Equal(dst[:n], payload) {
			t.Fatalf("stuffed=%v: decoded mismatch (got %d bytes, want %d)", stuffed, n, len(payload))
		}
	}
}

func TestDecodeRejectsTruncatedEscape(t *testing.T) {
	dst := make([]byte, 16)
	if _, err := Decode(dst, []byte("ab=")); err == nil {
		t.Fatal("expected error for trailing escape")
	}
}

var benchPayload, benchEncoded []byte

func init() {
	rng := rand.New(rand.NewPCG(7, 8))
	benchPayload = make([]byte, 8<<20)
	fillRandom(rng, benchPayload)
	benchEncoded = Encode(benchPayload, 128)
}

// BenchmarkDecode measures single-threaded decode of one 8 MiB article's raw
// slice (dot-unstuffing included). Compare against node-yencode decodeTo on
// the same bytes (see cmd/bench -write-encoded).
func BenchmarkDecode(b *testing.B) {
	dst := make([]byte, len(benchEncoded))
	b.SetBytes(int64(len(benchPayload)))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		n, err := Decode(dst, benchEncoded)
		if err != nil {
			b.Fatal(err)
		}
		if n != len(benchPayload) {
			b.Fatalf("decoded %d bytes, want %d", n, len(benchPayload))
		}
	}
}
