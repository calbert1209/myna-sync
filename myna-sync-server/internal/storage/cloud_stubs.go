//go:build localonly

package storage

import (
	"context"
	"errors"
)

const cloudBackendsEnabled = false

// S3Config configures an S3BlobStore (compatible with AWS S3, Cloudflare R2, Backblaze B2, MinIO).
type S3Config struct {
	Bucket          string
	Region          string
	Endpoint        string
	AccessKeyID     string
	SecretAccessKey string
	ForcePathStyle  bool
	HeadWorkers     int
}

// GCSBlobStore is a stub when built with -tags localonly.
type GCSBlobStore struct {
	BlobStore
}

// Close satisfies io.Closer for the disabled GCS stub.
func (g *GCSBlobStore) Close() error {
	return nil
}

// NewGCSBlobStore returns an error because GCS support is disabled in localonly builds.
func NewGCSBlobStore(ctx context.Context, bucketName string) (*GCSBlobStore, error) {
	return nil, errors.New("storage: gcs backend is disabled in localonly build (rebuild without -tags localonly)")
}

// S3BlobStore is a stub when built with -tags localonly.
type S3BlobStore struct {
	BlobStore
}

// NewS3BlobStore returns an error because S3 support is disabled in localonly builds.
func NewS3BlobStore(ctx context.Context, cfg S3Config) (*S3BlobStore, error) {
	return nil, errors.New("storage: s3 backend is disabled in localonly build (rebuild without -tags localonly)")
}
