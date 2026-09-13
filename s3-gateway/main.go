package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"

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

	ctx := context.Background()
	if backendType == "gcs" {
		if bucketName == "" {
			log.Fatalf("GCS_BUCKET_NAME environment variable is required when STORAGE_BACKEND=gcs")
		}
		log.Printf("Initializing GCS storage backend for bucket %s...", bucketName)
		driver, err = storage.NewGCSDriver(ctx, bucketName)
	} else {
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

	log.Printf("S3 Gateway listening on :%s (Backend: %s)", port, backendType)
	if err := http.ListenAndServe(fmt.Sprintf(":%s", port), s3Server); err != nil {
		log.Fatalf("Server exited with error: %v", err)
	}
}

