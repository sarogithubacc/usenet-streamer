package shell

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestComputeNZBHashVector(t *testing.T) {
	// SHA-1 of "a@x\nb@x\n" (sorted, de-duplicated) — same as TS computeNzbHash.
	got := ComputeNZBHash([]string{"b@x", "a@x", "a@x"})
	want := "2210a3dc98c6cc361ef9c6bb5dbb0665bd9de334"
	if got != want {
		t.Fatalf("hash = %s, want %s", got, want)
	}
}

func TestParseNZBIDs(t *testing.T) {
	xml := `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">` +
		`<file poster="a@b" date="1" subject="x"><groups><group>g</group></groups><segments>` +
		`<segment bytes="10" number="1">b@test</segment><segment bytes="10" number="2">a@test</segment>` +
		`</segments></file></nzb>`
	ids, files, err := ParseNZBIDs([]byte(xml))
	if err != nil {
		t.Fatal(err)
	}
	if files != 1 || len(ids) != 2 || ids[0] != "b@test" {
		t.Fatalf("ids=%v files=%d", ids, files)
	}
}

func TestConfigEnvSeedAndKeyPersist(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("NNTP_HOST", "127.0.0.1")
	t.Setenv("NNTP_PORT", "11931")
	t.Setenv("NNTP_TLS", "0")
	t.Setenv("NNTP_USER", "u")
	t.Setenv("NNTP_PASS", "p")
	t.Setenv("NNTP_CONNS", "2")
	t.Setenv("KEY", "")
	cfg, err := LoadConfig(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Providers) != 1 || cfg.Providers[0].Host != "127.0.0.1" || cfg.Providers[0].TLS {
		t.Fatalf("providers=%+v", cfg.Providers)
	}
	if cfg.Key == "" || cfg.Settings.MaxResults != 20 {
		t.Fatalf("key/settings wrong: %+v", cfg.Settings)
	}
	if _, err := os.Stat(filepath.Join(dir, "config.json")); err != nil {
		t.Fatalf("config not persisted: %v", err)
	}
}

func TestBlocklistRoundTrip(t *testing.T) {
	dir := t.TempDir()
	b := NewBlocklist(dir)
	if b.IsBlocked("http://x/y.nzb?k=1") {
		t.Fatal("unexpectedly blocked")
	}
	b.Mark("http://x/y.nzb?k=1", "dead")
	if !b.IsBlocked("http://x/y.nzb?k=1") {
		t.Fatal("not blocked after mark")
	}
	b2 := NewBlocklist(dir)
	deadline := time.Now().Add(2 * time.Second)
	for !b2.IsBlocked("http://x/y.nzb?k=1") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !b2.IsBlocked("http://x/y.nzb?k=1") {
		t.Fatal("block did not persist to disk for a fresh instance")
	}
	if n := b.Clear(); n != 1 {
		t.Fatalf("clear=%d", n)
	}
}
