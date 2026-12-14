package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"myna-sync-server/internal/api"
	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
)

const (
	defaultRevocationCacheTTL  = 30 * time.Second
	defaultAuthFailRatePerMin  = 20
	defaultAuthFailBurst       = 30
	defaultUploadCleanupTTL    = 24 * time.Hour
	defaultUploadCleanupPeriod = 1 * time.Hour
)

func main() {
	if len(os.Args) >= 2 {
		switch os.Args[1] {
		case "token":
			if err := runTokenCommand(os.Args[2:]); err != nil {
				fmt.Fprintf(os.Stderr, "error: %v\n", err)
				os.Exit(1)
			}
			return
		case "healthcheck":
			targetURL := healthcheckTargetURL(os.Getenv("BIND_HOST"), os.Getenv("PORT"))
			if err := runHealthcheck(targetURL); err != nil {
				fmt.Fprintf(os.Stderr, "healthcheck failed: %v\n", err)
				os.Exit(1)
			}
			return
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	authSecret := os.Getenv("MYNA_AUTH_SECRET")
	if authSecret == "" {
		log.Fatalf("MYNA_AUTH_SECRET environment variable is required")
	}

	uploadSecret := os.Getenv("MYNA_UPLOAD_SECRET")
	if uploadSecret == "" {
		log.Printf("WARNING: MYNA_UPLOAD_SECRET is unset; falling back to MYNA_AUTH_SECRET")
		uploadSecret = authSecret
	}

	store, backendType, err := initBlobStoreFromEnv(ctx)
	if err != nil {
		log.Fatalf("Failed to initialize storage backend: %v", err)
	}
	defer closeBlobStore(store)

	if localStore, ok := store.(*storage.LocalBlobStore); ok {
		uploadTTL := envDuration("LOCAL_UPLOAD_CLEANUP_TTL", defaultUploadCleanupTTL)
		if uploadTTL > 0 {
			go runLocalUploadReaper(ctx, localStore, uploadTTL, defaultUploadCleanupPeriod)
		}
	}

	trustProxy := envBool("TRUST_PROXY_HEADERS", false)
	authFailRate := envInt("AUTH_FAIL_RATE_PER_MIN", defaultAuthFailRatePerMin)
	authFailBurst := envInt("AUTH_FAIL_BURST", defaultAuthFailBurst)
	logHealthchecks := envBool("LOG_HEALTHCHECKS", false)
	trashRetentionDays := envInt("VAULT_TRASH_RETENTION_DAYS", 30)
	maxVersions := envInt("VAULT_MAX_VERSIONS", 10)

	revocations := auth.NewRevocationChecker(newStoreObjectReader(store), defaultRevocationCacheTTL)
	authenticator := auth.NewHMACAuthenticator([]byte(authSecret), revocations)
	handler := api.NewRouter(
		store,
		authenticator,
		[]byte(uploadSecret),
		api.WithTrustProxyHeaders(trustProxy),
		api.WithAuthFailureRateLimit(authFailRate, authFailBurst),
		api.WithAccessLogger(log.Default()),
		api.WithLogHealthchecks(logHealthchecks),
		api.WithTrashRetentionDays(trashRetentionDays),
		api.WithMaxVersions(maxVersions),
	)

	listenAddr := serverListenAddr(os.Getenv("BIND_HOST"), os.Getenv("PORT"))

	httpSrv := &http.Server{
		Addr:              listenAddr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       5 * time.Minute,
		WriteTimeout:      5 * time.Minute,
		IdleTimeout:       120 * time.Second,
	}

	go func() {
		log.Printf("Myna Sync Server listening on %s (Backend: %s, TrustProxy: %t)", listenAddr, backendType, trustProxy)
		if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("Server exited with error: %v", err)
		}
	}()

	<-ctx.Done()
	log.Printf("Shutdown signal received, draining connections...")

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		log.Fatalf("Graceful shutdown failed: %v", err)
	}
	log.Printf("Myna Sync Server stopped cleanly")
}

func serverListenAddr(bindHost, port string) string {
	h := strings.TrimSpace(bindHost)
	p := strings.TrimSpace(port)
	if p == "" {
		p = "8080"
	}
	return net.JoinHostPort(h, p)
}

func healthcheckTargetURL(bindHost, port string) string {
	h := strings.TrimSpace(bindHost)
	if h == "" || h == "0.0.0.0" || h == "::" {
		h = "127.0.0.1"
	}
	p := strings.TrimSpace(port)
	if p == "" {
		p = "8080"
	}
	return fmt.Sprintf("http://%s/_health", net.JoinHostPort(h, p))
}

func runHealthcheck(targetURL string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status %d", resp.StatusCode)
	}
	return nil
}

func runLocalUploadReaper(ctx context.Context, store *storage.LocalBlobStore, maxAge, interval time.Duration) {
	sweep := func() {
		removed, err := store.CleanupStaleUploads(ctx, maxAge)
		if err != nil {
			if !errors.Is(err, context.Canceled) {
				log.Printf("Local stale upload cleanup error: %v", err)
			}
			return
		}
		if removed > 0 {
			log.Printf("Cleaned up %d stale chunked upload directorie(s)", removed)
		}
	}

	sweep()

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			sweep()
		}
	}
}

func envBool(key string, defaultVal bool) bool {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return defaultVal
	}
	v, err := strconv.ParseBool(raw)
	if err != nil {
		log.Printf("WARNING: invalid boolean for %s=%q; using default %t", key, raw, defaultVal)
		return defaultVal
	}
	return v
}

func envInt(key string, defaultVal int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return defaultVal
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		log.Printf("WARNING: invalid integer for %s=%q; using default %d", key, raw, defaultVal)
		return defaultVal
	}
	return v
}

func envDuration(key string, defaultVal time.Duration) time.Duration {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return defaultVal
	}
	v, err := time.ParseDuration(raw)
	if err != nil {
		log.Printf("WARNING: invalid duration for %s=%q; using default %s", key, raw, defaultVal)
		return defaultVal
	}
	return v
}

func runTokenCommand(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: myna-sync-server token <mint|inspect|revoke> [flags]")
	}

	switch args[0] {
	case "mint":
		secret := os.Getenv("MYNA_AUTH_SECRET")
		if secret == "" {
			return errors.New("MYNA_AUTH_SECRET environment variable is required")
		}
		return auth.RunTokenMint(args[1:], []byte(secret), os.Stdout)

	case "inspect":
		return auth.RunTokenInspect(args[1:], []byte(os.Getenv("MYNA_AUTH_SECRET")), os.Stdout)

	case "revoke":
		ctx := context.Background()
		store, _, err := initBlobStoreFromEnv(ctx)
		if err != nil {
			return fmt.Errorf("initialize storage backend: %w", err)
		}
		defer closeBlobStore(store)
		return auth.RunTokenRevoke(ctx, args[1:], newStoreObjectReader(store), newStoreObjectWriter(store), os.Stdout)

	default:
		return fmt.Errorf("unknown token subcommand %q (expected mint, inspect, or revoke)", args[0])
	}
}

func initBlobStoreFromEnv(ctx context.Context) (storage.BlobStore, string, error) {
	backendType := strings.ToLower(strings.TrimSpace(os.Getenv("STORAGE_BACKEND")))
	if backendType == "" {
		backendType = "local"
	}

	switch backendType {
	case "gcs":
		bucket := os.Getenv("GCS_BUCKET_NAME")
		if bucket == "" {
			return nil, "", errors.New("GCS_BUCKET_NAME environment variable is required when STORAGE_BACKEND=gcs")
		}
		log.Printf("Initializing GCS storage backend for bucket %s...", bucket)
		store, err := storage.NewGCSBlobStore(ctx, bucket)
		return store, backendType, err

	case "s3":
		bucket := os.Getenv("S3_BUCKET")
		if bucket == "" {
			return nil, "", errors.New("S3_BUCKET environment variable is required when STORAGE_BACKEND=s3")
		}
		region := os.Getenv("S3_REGION")
		if region == "" {
			region = os.Getenv("AWS_REGION")
		}
		accessKey := os.Getenv("S3_ACCESS_KEY_ID")
		if accessKey == "" {
			accessKey = os.Getenv("AWS_ACCESS_KEY_ID")
		}
		secretKey := os.Getenv("S3_SECRET_ACCESS_KEY")
		if secretKey == "" {
			secretKey = os.Getenv("AWS_SECRET_ACCESS_KEY")
		}
		forcePathStyle := strings.EqualFold(os.Getenv("S3_FORCE_PATH_STYLE"), "true") || os.Getenv("S3_FORCE_PATH_STYLE") == "1"

		log.Printf("Initializing S3 storage backend for bucket %s...", bucket)
		store, err := storage.NewS3BlobStore(ctx, storage.S3Config{
			Bucket:          bucket,
			Region:          region,
			Endpoint:        os.Getenv("S3_ENDPOINT"),
			AccessKeyID:     accessKey,
			SecretAccessKey: secretKey,
			ForcePathStyle:  forcePathStyle,
		})
		return store, backendType, err

	case "local":
		localDir := os.Getenv("LOCAL_STORAGE_DIR")
		if localDir == "" {
			localDir = "./data"
		}
		log.Printf("Initializing Local storage backend at %s...", localDir)
		store, err := storage.NewLocalBlobStore(localDir)
		return store, backendType, err

	default:
		return nil, "", fmt.Errorf("unsupported STORAGE_BACKEND %q (expected gcs, s3, or local)", backendType)
	}
}

func closeBlobStore(store storage.BlobStore) {
	if closer, ok := store.(io.Closer); ok {
		_ = closer.Close()
	}
}

func newStoreObjectReader(store storage.BlobStore) auth.ObjectReader {
	return func(ctx context.Context, key string) ([]byte, error) {
		rc, _, err := store.Get(ctx, key, nil)
		if err != nil {
			if errors.Is(err, storage.ErrBlobNotFound) {
				return nil, auth.ErrNotFound
			}
			return nil, err
		}
		defer rc.Close()
		return io.ReadAll(rc)
	}
}

func newStoreObjectWriter(store storage.BlobStore) auth.ObjectWriter {
	return func(ctx context.Context, key string, data []byte) error {
		_, err := store.Put(ctx, key, bytes.NewReader(data), int64(len(data)), "application/json", nil)
		return err
	}
}
