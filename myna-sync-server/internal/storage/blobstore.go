package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"
)

// ErrBlobNotFound is returned when a requested blob does not exist.
var ErrBlobNotFound = errors.New("blob not found")

const (
	defaultListLimit  = 1000
	chunkUploadPrefix = "_uploads/"
)

// BlobInfo describes an object stored in a BlobStore.
// Metadata keys are normalized to lowercase (e.g., "mtime", "ctime").
type BlobInfo struct {
	Key          string            `json:"key"`
	Size         int64             `json:"size"`
	ETag         string            `json:"etag"`
	LastModified time.Time         `json:"last_modified"`
	ContentType  string            `json:"content_type"`
	Metadata     map[string]string `json:"metadata"`
}

// ByteRange represents an inclusive byte range [Start, End] (length = End - Start + 1).
type ByteRange struct {
	Start int64
	End   int64
}

// ListOptions configures a BlobStore.List call.
type ListOptions struct {
	Prefix string
	Cursor string
	Limit  int
}

// ListResult holds a page of blobs returned by BlobStore.List.
type ListResult struct {
	Blobs      []BlobInfo `json:"blobs"`
	NextCursor string     `json:"next_cursor"`
	Truncated  bool       `json:"truncated"`
}

// ChunkInfo describes an uploaded part of a chunked upload.
type ChunkInfo struct {
	PartNumber int    `json:"part_number"`
	ETag       string `json:"etag"`
	Size       int64  `json:"size"`
}

// BlobStore is the bucket-agnostic object storage contract used by myna-sync-server.
// Provider details (bucket name, region, endpoint, credentials) are encapsulated
// in each driver's constructor.
type BlobStore interface {
	List(ctx context.Context, opts ListOptions) (*ListResult, error)
	Stat(ctx context.Context, key string) (*BlobInfo, error)
	Get(ctx context.Context, key string, byteRange *ByteRange) (io.ReadCloser, *BlobInfo, error)
	Put(ctx context.Context, key string, body io.Reader, size int64, contentType string, meta map[string]string) (*BlobInfo, error)
	Delete(ctx context.Context, key string) error

	CreateChunkedUpload(ctx context.Context, key string, contentType string, meta map[string]string) (backendUploadID string, err error)
	UploadChunk(ctx context.Context, key string, backendUploadID string, partNumber int, body io.Reader, size int64) (*ChunkInfo, error)
	CompleteChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo, contentType string, meta map[string]string) (*BlobInfo, error)
	AbortChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo) error

	ListPrefixes(ctx context.Context, prefix string) ([]string, error)
}

func normalizeMetadata(meta map[string]string) map[string]string {
	out := make(map[string]string, len(meta))
	for k, v := range meta {
		out[strings.ToLower(k)] = v
	}
	return out
}

func validateByteRange(r *ByteRange) error {
	if r == nil {
		return nil
	}
	if r.Start < 0 || r.End < r.Start {
		return fmt.Errorf("storage: invalid byte range [%d, %d]", r.Start, r.End)
	}
	return nil
}

func newUploadNonce() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fmt.Errorf("storage: generate upload nonce: %w", err)
	}
	return hex.EncodeToString(b[:]), nil
}

func validateUploadID(id string) error {
	if id == "" || strings.Contains(id, "/") || strings.Contains(id, "\\") || strings.Contains(id, "..") {
		return fmt.Errorf("storage: invalid upload ID %q", id)
	}
	return nil
}
