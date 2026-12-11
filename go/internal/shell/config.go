// Package shell is the Go replacement for the TypeScript server shell
// (src/server.ts et al.). It reads and writes the same config.json format
// and on-disk caches the TS app uses, so DATA_DIR can be shared during the
// transition. Milestone 1: config, NZB fetch/parse/cache, blocklist,
// engine-backed /play + streaming proxy, addon manifest, static UI.
// Dashboard/stats/indexer-search/precheck endpoints follow in later
// milestones (see go/README.md); until parity the TS shell stays production.
package shell

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
)

type Provider struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	Host           string `json:"host"`
	Port           int    `json:"port"`
	TLS            bool   `json:"tls"`
	Username       string `json:"username,omitempty"`
	Password       string `json:"password,omitempty"`
	MaxConnections int    `json:"maxConnections"`
	IsBackup       bool   `json:"isBackup,omitempty"`
	Enabled        *bool  `json:"enabled,omitempty"`
	TLSSkipVerify  *bool  `json:"tlsSkipVerify,omitempty"`
}

type Indexer struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	URL    string `json:"url"`
	APIKey string `json:"apiKey"`
	// Optional advanced settings (zero values fall back to Settings/defaults).
	TimeoutMs int   `json:"timeoutMs,omitempty"`
	Priority  *int  `json:"priority,omitempty"`
	Enabled   *bool `json:"enabled,omitempty"`
}

type Settings struct {
	MaxSizeGB  float64 `json:"maxSizeGB"`
	MaxResults int     `json:"maxResults"`
	// Advanced search tuning (0 = built-in defaults, see LoadConfig).
	SearchTimeoutMs       int     `json:"searchTimeoutMs,omitempty"`
	IndexerTimeoutMs      int     `json:"indexerTimeoutMs,omitempty"`
	MaxPerIndexer         int     `json:"maxPerIndexer,omitempty"`
	DedupSizeTolerancePct float64 `json:"dedupSizeTolerancePct,omitempty"`
}

type Config struct {
	Key       string     `json:"key"`
	Providers []Provider `json:"providers"`
	Indexers  []Indexer  `json:"indexers"`
	Settings  Settings   `json:"settings"`
}

// LoadConfig mirrors src/config.ts load(): env KEY wins, env NNTP_* seeds a
// provider when none is configured, and a missing/invalid on-disk key is
// generated and persisted (0600).
func LoadConfig(dataDir string) (*Config, error) {
	file := filepath.Join(dataDir, "config.json")
	var cfg Config
	if raw, err := os.ReadFile(file); err == nil {
		_ = json.Unmarshal(raw, &cfg)
	}
	if cfg.Settings.MaxResults == 0 {
		cfg.Settings.MaxResults = 20
	}
	// Advanced search defaults (0 in an existing config means unset).
	if cfg.Settings.SearchTimeoutMs == 0 {
		cfg.Settings.SearchTimeoutMs = 25000
	}
	if cfg.Settings.IndexerTimeoutMs == 0 {
		cfg.Settings.IndexerTimeoutMs = 20000
	}
	if cfg.Settings.DedupSizeTolerancePct == 0 {
		cfg.Settings.DedupSizeTolerancePct = 1.0
	}
	if cfg.Providers == nil {
		cfg.Providers = []Provider{}
	}
	if cfg.Indexers == nil {
		cfg.Indexers = []Indexer{}
	}
	if envKey := os.Getenv("KEY"); envKey != "" {
		cfg.Key = envKey
	}
	if len(cfg.Providers) == 0 && os.Getenv("NNTP_HOST") != "" {
		port, _ := strconv.Atoi(envOr("NNTP_PORT", "563"))
		conns, _ := strconv.Atoi(envOr("NNTP_CONNS", "20"))
		cfg.Providers = append(cfg.Providers, Provider{
			ID: "env", Name: os.Getenv("NNTP_HOST"), Host: os.Getenv("NNTP_HOST"),
			Port: port, TLS: envOr("NNTP_TLS", "1") == "1",
			Username: os.Getenv("NNTP_USER"), Password: os.Getenv("NNTP_PASS"),
			MaxConnections: conns,
		})
	}
	if cfg.Key == "" {
		var b [12]byte
		_, _ = rand.Read(b[:])
		cfg.Key = hex.EncodeToString(b[:])
	}
	// Mirror TS: persist when the on-disk record has no usable key.
	needsSave := false
	var onDisk Config
	if raw, err := os.ReadFile(file); err != nil {
		needsSave = true
	} else if json.Unmarshal(raw, &onDisk) != nil || onDisk.Key == "" {
		needsSave = true
	}
	if needsSave {
		if err := saveConfig(file, &cfg); err != nil {
			// Best-effort, like TS: a read-only DATA_DIR still serves with the
			// in-memory key for this boot.
			fmt.Fprintf(os.Stderr, "[warn] shell: config persist failed: %v\n", err)
		}
	}
	return &cfg, nil
}

func saveConfig(file string, cfg *Config) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(file, raw, 0o600)
}

// Save persists cfg to dataDir/config.json (0600), like TS save().
func (c *Config) Save(dataDir string) error {
	return saveConfig(filepath.Join(dataDir, "config.json"), c)
}

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}
