//go:build localonly

package storage

import (
	"context"
	"strings"
	"testing"
)

func TestCloudStubsReturnLocalOnlyError(t *testing.T) {
	ctx := context.Background()

	if _, err := NewGCSBlobStore(ctx, "test-bucket"); err == nil || !strings.Contains(err.Error(), "localonly") {
		t.Fatalf("NewGCSBlobStore err = %v, want error containing 'localonly'", err)
	}
	if _, err := NewS3BlobStore(ctx, S3Config{Bucket: "test-bucket"}); err == nil || !strings.Contains(err.Error(), "localonly") {
		t.Fatalf("NewS3BlobStore err = %v, want error containing 'localonly'", err)
	}
}
