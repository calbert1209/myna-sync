package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"myna-sync-server/internal/api"
	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
)

const defaultRevocationCacheTTL = 30 * time.Second

func main() {
	if len(os.Args) >= 2 && os.Args[1] == "token" {
		if err := runTokenCommand(os.Args[2:]); err != nil {
			fmt.Fprintf(os.Stderr, "error: %v\n", err)
			os.Exit(1)
		}
		return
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

	revocations := auth.NewRevocationChecker(newStoreObjectReader(store), defaultRevocationCacheTTL)
	authenticator := auth.NewHMACAuthenticator([]byte(authSecret), revocations)
	handler := api.NewRouter(store, authenticator, []byte(uploadSecret))

	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}

	httpSrv := &http.Server{
		Addr:              fmt.Sprintf(":%s", port),
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("Myna Sync Server listening on :%s (Backend: %s)", port, backendType)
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

func runTokenCommand(args []string) error {
	if len(args) == 0 {
		return errors.New("usage: myna-sync-server token <mint|revoke> [flags]")
	}

	switch args[0] {
	case "mint":
		secret := os.Getenv("MYNA_AUTH_SECRET")
		if secret == "" {
			return errors.New("MYNA_AUTH_SECRET environment variable is required")
		}
		return auth.RunTokenMint(args[1:], []byte(secret), os.Stdout)

	case "revoke":
		ctx := context.Background()
		store, _, err := initBlobStoreFromEnv(ctx)
		if err != nil {
			return fmt.Errorf("initialize storage backend: %w", err)
		}
		defer closeBlobStore(store)
		return auth.RunTokenRevoke(ctx, args[1:], newStoreObjectReader(store), newStoreObjectWriter(store), os.Stdout)

	default:
		return fmt.Errorf("unknown token subcommand %q (expected mint or revoke)", args[0])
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
