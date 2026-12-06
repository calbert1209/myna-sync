package storage

import (
	"context"
	"io"
	"time"
)

// ObjectInfo represents S3 object metadata.
type ObjectInfo struct {
	Key          string            `json:"key"`
	Size         int64             `json:"size"`
	ETag         string            `json:"etag"`
	LastModified time.Time         `json:"last_modified"`
	ContentType  string            `json:"content_type"`
	Metadata     map[string]string `json:"metadata"`
}

// ListObjectsResult holds pagination results for ListObjectsV2.
type ListObjectsResult struct {
	Objects               []ObjectInfo `json:"objects"`
	CommonPrefixes        []string     `json:"common_prefixes"`
	IsTruncated           bool         `json:"is_truncated"`
	NextContinuationToken string       `json:"next_continuation_token"`
}

// ListObjectsOptions filters ListObjectsV2 calls.
type ListObjectsOptions struct {
	Prefix            string
	ContinuationToken string
	MaxKeys           int
}

// PartInfo represents a single part uploaded during a multipart upload.
type PartInfo struct {
	PartNumber int    `xml:"PartNumber" json:"part_number"`
	ETag       string `xml:"ETag" json:"etag"`
	Size       int64  `json:"size"`
}

// StorageDriver defines the backend storage contract for S3 operations.
type StorageDriver interface {
	HeadBucket(ctx context.Context, bucket string) error
	ListObjectsV2(ctx context.Context, bucket string, opts ListObjectsOptions) (*ListObjectsResult, error)
	GetObject(ctx context.Context, bucket, key string) (io.ReadCloser, *ObjectInfo, error)
	HeadObject(ctx context.Context, bucket, key string) (*ObjectInfo, error)
	PutObject(ctx context.Context, bucket, key string, body io.Reader, size int64, contentType string, metadata map[string]string) (*ObjectInfo, error)
	DeleteObject(ctx context.Context, bucket, key string) error

	CreateMultipartUpload(ctx context.Context, bucket, key string, contentType string, metadata map[string]string) (string, error)
	UploadPart(ctx context.Context, bucket, key, uploadID string, partNumber int, body io.Reader, size int64) (*PartInfo, error)
	CompleteMultipartUpload(ctx context.Context, bucket, key, uploadID string, parts []PartInfo) (*ObjectInfo, error)
	AbortMultipartUpload(ctx context.Context, bucket, key, uploadID string) error
}

