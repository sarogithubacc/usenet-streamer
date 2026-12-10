// Command server is the Go shell replacing src/server.ts (milestone 1:
// config, NZB fetch/cache, blocklist, engine-backed /play + streaming proxy,
// addon manifest, static UI). It is not production default yet — the TS
// shell remains in charge until endpoint parity (dashboard/stats/indexer
// search/precheck) lands. See go/README.md.
package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/sarogithubacc/usenet-streamer/go/internal/engineclient"
	"github.com/sarogithubacc/usenet-streamer/go/internal/shell"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "go shell stopped:", err)
		os.Exit(1)
	}
}

func run() error {
	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = "./data"
	}
	cacheDir := os.Getenv("CACHE_DIR")
	if cacheDir == "" {
		cacheDir = filepath.Join(dataDir, "cache")
	}
	cfg, err := shell.LoadConfig(dataDir)
	if err != nil {
		return err
	}
	engineBin := os.Getenv("NUVIO_ENGINE_BIN")
	if engineBin == "" {
		engineBin = "/usr/local/bin/nuvio-usenet"
	}
	memoryMiB := 256
	if v := os.Getenv("NUVIO_ENGINE_MEMORY_MIB"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			memoryMiB = n
		}
	}
	engine := engineclient.NewClient(engineBin, memoryMiB, filepath.Join(dataDir, "nzb-cache"))
	app := shell.NewApp(cfg, dataDir, cacheDir, engine)

	port := 8787
	if v := os.Getenv("PORT"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			port = n
		}
	}
	srv := &http.Server{
		Addr:              fmt.Sprintf(":%d", port),
		Handler:           app,
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	go func() {
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				app.ReapExpired()
			}
		}
	}()
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				app.MaybeSnapshot(true)
			}
		}
	}()
	go func() {
		<-ctx.Done()
		app.DropAllSessions()
		engine.Stop()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
		app.Close()
	}()

	fmt.Fprintf(os.Stderr, "[info] shell: go shell listening port=%d\n", port)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
