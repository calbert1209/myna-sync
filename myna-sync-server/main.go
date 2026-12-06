package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"s3-gateway/internal/server"
	"s3-gateway/internal/storage"
)

func main() {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}

	backendType := os.Getenv("STORAGE_BACKEND")
	bucketName := os.Getenv("GCS_BUCKET_NAME")
	localStorageDir := os.Getenv("LOCAL_STORAGE_DIR")
	if localStorageDir == "" {
		localStorageDir = "./data"
	}

	var driver storage.StorageDriver
	var err error

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if backendType == "gcs" {
		if bucketName == "" {
			log.Fatalf("GCS_BUCKET_NAME environment variable is required when STORAGE_BACKEND=gcs")
		}
		log.Printf("Initializing GCS storage backend for bucket %s...", bucketName)
		driver, err = storage.NewGCSDriver(ctx, bucketName)
	} else {
		if backendType == "" {
			backendType = "local"
		}
		log.Printf("Initializing Local storage backend at %s...", localStorageDir)
		driver, err = storage.NewLocalDriver(localStorageDir)
	}

	if err != nil {
		log.Fatalf("Failed to initialize storage driver: %v", err)
	}

	authCfg := server.SigV4Config{
		AccessKeyID:     os.Getenv("S3_ACCESS_KEY_ID"),
		SecretAccessKey: os.Getenv("S3_SECRET_ACCESS_KEY"),
		Region:          os.Getenv("AWS_REGION"),
	}

	s3Server := server.NewServer(driver, authCfg)
	httpSrv := &http.Server{
		Addr:              fmt.Sprintf(":%s", port),
		Handler:           s3Server,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("S3 Gateway listening on :%s (Backend: %s)", port, backendType)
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
	log.Printf("S3 Gateway stopped cleanly")
}
