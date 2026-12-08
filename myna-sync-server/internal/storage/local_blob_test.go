package storage

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLocalBlobStoreETagCacheHitAndInvalidation(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	store, err := NewLocalBlobStore(dir)
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}

	key := "tenants/alice/vaults/default/notes/cached.md"
	payload := []byte("hello cached etag")
	putInfo, err := store.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "text/markdown", map[string]string{"mtime": "12345"})
	if err != nil {
		t.Fatalf("Put: %v", err)
	}

	blobPath := filepath.Join(dir, filepath.FromSlash(key))
	metaPath := blobPath + metaSidecarSuffix

	rawMeta, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatalf("ReadFile meta: %v", err)
	}
	var parsed localBlobMeta
	if err := json.Unmarshal(rawMeta, &parsed); err != nil {
		t.Fatalf("Unmarshal meta: %v", err)
	}
	if parsed.ETag != putInfo.ETag || parsed.Size != int64(len(payload)) || parsed.MTimeUnixNano == 0 {
		t.Fatalf("expected cached fingerprint in meta, got %+v", parsed)
	}

	// Overwrite only the cached ETag with a sentinel while keeping Size and MTimeUnixNano matching.
	// Stat, List, and Get should all return the sentinel without recomputing MD5.
	const sentinelETag = `"sentinel-cached-etag"`
	parsed.ETag = sentinelETag
	if err := writeLocalMeta(metaPath, parsed); err != nil {
		t.Fatalf("writeLocalMeta sentinel: %v", err)
	}

	statInfo, err := store.Stat(ctx, key)
	if err != nil {
		t.Fatalf("Stat cached: %v", err)
	}
	if statInfo.ETag != sentinelETag {
		t.Fatalf("Stat ETag = %q, want %q (cache hit)", statInfo.ETag, sentinelETag)
	}

	listRes, err := store.List(ctx, ListOptions{Prefix: "tenants/alice/"})
	if err != nil {
		t.Fatalf("List cached: %v", err)
	}
	if len(listRes.Blobs) != 1 || listRes.Blobs[0].ETag != sentinelETag {
		t.Fatalf("List ETag = %+v, want %q (cache hit)", listRes.Blobs, sentinelETag)
	}

	rc, getInfo, err := store.Get(ctx, key, nil)
	if err != nil {
		t.Fatalf("Get cached: %v", err)
	}
	gotBody, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil || !bytes.Equal(gotBody, payload) {
		t.Fatalf("Get body mismatch: %q, err=%v", gotBody, err)
	}
	if getInfo.ETag != sentinelETag {
		t.Fatalf("Get ETag = %q, want %q (cache hit)", getInfo.ETag, sentinelETag)
	}

	// Out-of-band modification on disk changes size/mtime and must invalidate cached ETag.
	updated := []byte("modified out-of-band on disk with different size")
	if err := os.WriteFile(blobPath, updated, 0644); err != nil {
		t.Fatalf("WriteFile out-of-band: %v", err)
	}
	newTime := time.Unix(0, parsed.MTimeUnixNano).Add(5 * time.Second)
	if err := os.Chtimes(blobPath, newTime, newTime); err != nil {
		t.Fatalf("Chtimes: %v", err)
	}
	sum := md5.Sum(updated)
	wantETag := fmt.Sprintf("\"%x\"", sum)

	statAfter, err := store.Stat(ctx, key)
	if err != nil {
		t.Fatalf("Stat after out-of-band edit: %v", err)
	}
	if statAfter.ETag != wantETag {
		t.Fatalf("Stat after edit ETag = %q, want %q", statAfter.ETag, wantETag)
	}

	rc2, getAfter, err := store.Get(ctx, key, nil)
	if err != nil {
		t.Fatalf("Get after out-of-band edit: %v", err)
	}
	_ = rc2.Close()
	if getAfter.ETag != wantETag {
		t.Fatalf("Get after edit ETag = %q, want %q", getAfter.ETag, wantETag)
	}
}

func TestLocalBlobStoreLegacyMetaAndChunkedETagCache(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	store, err := NewLocalBlobStore(dir)
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}

	// Legacy sidecar without etag/size/mtime_unix_nano still computes MD5 cleanly.
	legacyKey := "tenants/alice/vaults/default/legacy.txt"
	legacyPath := filepath.Join(dir, filepath.FromSlash(legacyKey))
	if err := os.MkdirAll(filepath.Dir(legacyPath), 0755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	legacyBytes := []byte("legacy content")
	if err := os.WriteFile(legacyPath, legacyBytes, 0644); err != nil {
		t.Fatalf("WriteFile legacy: %v", err)
	}
	if err := os.WriteFile(legacyPath+metaSidecarSuffix, []byte(`{"content_type":"text/plain"}`), 0644); err != nil {
		t.Fatalf("WriteFile legacy meta: %v", err)
	}
	sum := md5.Sum(legacyBytes)
	wantLegacyETag := fmt.Sprintf("\"%x\"", sum)

	legacyStat, err := store.Stat(ctx, legacyKey)
	if err != nil {
		t.Fatalf("Stat legacy: %v", err)
	}
	if legacyStat.ETag != wantLegacyETag {
		t.Fatalf("legacy Stat ETag = %q, want %q", legacyStat.ETag, wantLegacyETag)
	}

	// Chunked upload also writes cached ETag fingerprint.
	chunkKey := "tenants/alice/vaults/default/chunked.bin"
	uploadID, err := store.CreateChunkedUpload(ctx, chunkKey, "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("CreateChunkedUpload: %v", err)
	}
	p1, err := store.UploadChunk(ctx, chunkKey, uploadID, 1, strings.NewReader("part1-"), 6)
	if err != nil {
		t.Fatalf("UploadChunk 1: %v", err)
	}
	p2, err := store.UploadChunk(ctx, chunkKey, uploadID, 2, strings.NewReader("part2"), 5)
	if err != nil {
		t.Fatalf("UploadChunk 2: %v", err)
	}
	completed, err := store.CompleteChunkedUpload(ctx, chunkKey, uploadID, []ChunkInfo{*p1, *p2}, "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("CompleteChunkedUpload: %v", err)
	}

	chunkMetaRaw, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(chunkKey))+metaSidecarSuffix)
	if err != nil {
		t.Fatalf("ReadFile chunk meta: %v", err)
	}
	var chunkMeta localBlobMeta
	if err := json.Unmarshal(chunkMetaRaw, &chunkMeta); err != nil {
		t.Fatalf("Unmarshal chunk meta: %v", err)
	}
	if chunkMeta.ETag != completed.ETag || chunkMeta.Size != 11 || chunkMeta.MTimeUnixNano == 0 {
		t.Fatalf("chunked meta missing cached fingerprint: %+v", chunkMeta)
	}
}

func TestLocalBlobStoreCleanupStaleUploads(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	store, err := NewLocalBlobStore(dir)
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}

	// Normal vault blob must remain untouched.
	vaultKey := "tenants/alice/vaults/default/keep.md"
	if _, err := store.Put(ctx, vaultKey, strings.NewReader("keep"), 4, "text/markdown", nil); err != nil {
		t.Fatalf("Put: %v", err)
	}

	// Empty _uploads/chunks should be a no-op.
	removed, err := store.CleanupStaleUploads(ctx, time.Hour)
	if err != nil || removed != 0 {
		t.Fatalf("CleanupStaleUploads empty = (%d, %v), want (0, nil)", removed, err)
	}

	// 1. Stale upload (dir and part older than maxAge).
	staleID, err := store.CreateChunkedUpload(ctx, vaultKey, "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("CreateChunkedUpload stale: %v", err)
	}
	if _, err := store.UploadChunk(ctx, vaultKey, staleID, 1, strings.NewReader("old"), 3); err != nil {
		t.Fatalf("UploadChunk stale: %v", err)
	}
	staleDir := store.chunkUploadDir(staleID)
	oldTime := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(filepath.Join(staleDir, "1"), oldTime, oldTime); err != nil {
		t.Fatalf("Chtimes stale part: %v", err)
	}
	if err := os.Chtimes(staleDir, oldTime, oldTime); err != nil {
		t.Fatalf("Chtimes stale dir: %v", err)
	}

	// 2. Old upload dir that received a recent part file (must NOT be evicted).
	activeID, err := store.CreateChunkedUpload(ctx, vaultKey, "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("CreateChunkedUpload active: %v", err)
	}
	if _, err := store.UploadChunk(ctx, vaultKey, activeID, 1, strings.NewReader("fresh"), 5); err != nil {
		t.Fatalf("UploadChunk active: %v", err)
	}
	activeDir := store.chunkUploadDir(activeID)
	if err := os.Chtimes(activeDir, oldTime, oldTime); err != nil {
		t.Fatalf("Chtimes active dir: %v", err)
	}

	removed, err = store.CleanupStaleUploads(ctx, 24*time.Hour)
	if err != nil {
		t.Fatalf("CleanupStaleUploads: %v", err)
	}
	if removed != 1 {
		t.Fatalf("CleanupStaleUploads removed = %d, want 1", removed)
	}

	if _, err := os.Stat(staleDir); !os.IsNotExist(err) {
		t.Fatalf("expected stale dir %s to be deleted, stat err=%v", staleDir, err)
	}
	if _, err := os.Stat(activeDir); err != nil {
		t.Fatalf("expected active dir %s to remain, stat err=%v", activeDir, err)
	}
	if _, err := store.Stat(ctx, vaultKey); err != nil {
		t.Fatalf("expected vault blob to remain, err=%v", err)
	}
}
