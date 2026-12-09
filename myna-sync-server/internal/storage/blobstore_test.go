package storage

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLocalBlobStore(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()

	store, err := NewLocalBlobStore(dir)
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}

	// Missing key Stat/Get/Delete
	if _, err := store.Stat(ctx, "missing.txt"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Stat missing = %v, want ErrBlobNotFound", err)
	}
	if _, _, err := store.Get(ctx, "missing.txt", nil); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Get missing = %v, want ErrBlobNotFound", err)
	}
	if err := store.Delete(ctx, "missing.txt"); err != nil {
		t.Fatalf("Delete missing = %v, want nil", err)
	}

	// Path traversal & invalid key checks
	badKeys := []string{"", "/abs.txt", "../escape.txt", "a/../b.txt", "dir/", "_uploads/x", "a.meta.json"}
	for _, k := range badKeys {
		if _, err := store.Put(ctx, k, strings.NewReader("x"), 1, "text/plain", nil); err == nil {
			t.Fatalf("Put(%q) expected error, got nil", k)
		}
		if _, err := store.Stat(ctx, k); err == nil {
			t.Fatalf("Stat(%q) expected error, got nil", k)
		}
	}

	// Put & metadata normalization
	payload := []byte("0123456789abcdef")
	putInfo, err := store.Put(ctx, "tenants/alice/vaults/default/notes/hello.md",
		bytes.NewReader(payload), int64(len(payload)), "text/markdown",
		map[string]string{"MTime": "1733450000123", "CTime": "1733400000456"})
	if err != nil {
		t.Fatalf("Put failed: %v", err)
	}
	if putInfo.Size != int64(len(payload)) {
		t.Fatalf("Put Size = %d, want %d", putInfo.Size, len(payload))
	}
	if putInfo.Metadata["mtime"] != "1733450000123" || putInfo.Metadata["ctime"] != "1733400000456" {
		t.Fatalf("normalized metadata mismatch: %+v", putInfo.Metadata)
	}

	// Re-open fresh instance to prove persistence on disk
	store2, err := NewLocalBlobStore(dir)
	if err != nil {
		t.Fatalf("NewLocalBlobStore reload: %v", err)
	}

	statInfo, err := store2.Stat(ctx, "tenants/alice/vaults/default/notes/hello.md")
	if err != nil {
		t.Fatalf("Stat failed: %v", err)
	}
	if statInfo.ContentType != "text/markdown" || statInfo.Metadata["mtime"] != "1733450000123" {
		t.Fatalf("Stat info mismatch: %+v", statInfo)
	}

	// Full Get
	rc, getInfo, err := store2.Get(ctx, "tenants/alice/vaults/default/notes/hello.md", nil)
	if err != nil {
		t.Fatalf("Get full failed: %v", err)
	}
	gotAll, _ := io.ReadAll(rc)
	_ = rc.Close()
	if !bytes.Equal(gotAll, payload) || getInfo.Size != int64(len(payload)) {
		t.Fatalf("Get full mismatch: got=%q info=%+v", gotAll, getInfo)
	}

	// ByteRange Get (inclusive [Start, End])
	rcRange, rangeInfo, err := store2.Get(ctx, "tenants/alice/vaults/default/notes/hello.md", &ByteRange{Start: 4, End: 9})
	if err != nil {
		t.Fatalf("Get range failed: %v", err)
	}
	gotSlice, _ := io.ReadAll(rcRange)
	_ = rcRange.Close()
	if string(gotSlice) != "456789" {
		t.Fatalf("Get range = %q, want %q", string(gotSlice), "456789")
	}
	if rangeInfo.Size != int64(len(payload)) {
		t.Fatalf("Get range info.Size = %d, want %d", rangeInfo.Size, len(payload))
	}

	// Invalid / out-of-bounds ByteRange
	if _, _, err := store2.Get(ctx, "tenants/alice/vaults/default/notes/hello.md", &ByteRange{Start: 5, End: 3}); err == nil {
		t.Fatalf("expected invalid byte range error")
	}
	if _, _, err := store2.Get(ctx, "tenants/alice/vaults/default/notes/hello.md", &ByteRange{Start: 100, End: 105}); err == nil {
		t.Fatalf("expected out-of-bounds byte range error")
	}

	// Additional objects for List + ListPrefixes
	for _, k := range []string{
		"tenants/alice/vaults/default/a.md",
		"tenants/alice/vaults/work/.myna-vault",
		"tenants/bob/vaults/personal/b.md",
	} {
		if _, err := store2.Put(ctx, k, strings.NewReader("data-"+k), int64(len("data-"+k)), "text/plain", map[string]string{"mtime": "1"}); err != nil {
			t.Fatalf("Put(%s): %v", k, err)
		}
	}

	// ListPrefixes
	aliceVaults, err := store2.ListPrefixes(ctx, "tenants/alice/vaults/")
	if err != nil {
		t.Fatalf("ListPrefixes failed: %v", err)
	}
	wantPrefixes := []string{"tenants/alice/vaults/default/", "tenants/alice/vaults/work/"}
	if fmt.Sprint(aliceVaults) != fmt.Sprint(wantPrefixes) {
		t.Fatalf("ListPrefixes = %v, want %v", aliceVaults, wantPrefixes)
	}

	// Paginated List
	p1, err := store2.List(ctx, ListOptions{Prefix: "tenants/alice/vaults/", Limit: 2})
	if err != nil || !p1.Truncated || len(p1.Blobs) != 2 {
		t.Fatalf("List page 1 = %+v, err=%v", p1, err)
	}
	if p1.Blobs[0].Key != "tenants/alice/vaults/default/a.md" || p1.Blobs[1].Key != "tenants/alice/vaults/default/notes/hello.md" {
		t.Fatalf("List page 1 keys unexpected: %+v", p1.Blobs)
	}
	p2, err := store2.List(ctx, ListOptions{Prefix: "tenants/alice/vaults/", Cursor: p1.NextCursor, Limit: 2})
	if err != nil || p2.Truncated || len(p2.Blobs) != 1 || p2.Blobs[0].Key != "tenants/alice/vaults/work/.myna-vault" {
		t.Fatalf("List page 2 = %+v, err=%v", p2, err)
	}

	// Stateless chunked upload (>32 parts, uploaded out of order, completed via fresh LocalBlobStore)
	uploadID, err := store.CreateChunkedUpload(ctx, "tenants/alice/vaults/default/big.bin", "application/octet-stream", map[string]string{"mtime": "999"})
	if err != nil {
		t.Fatalf("CreateChunkedUpload: %v", err)
	}
	var chunks []ChunkInfo
	var expectedBig bytes.Buffer
	for i := 1; i <= 35; i++ {
		partBytes := []byte(fmt.Sprintf("[part-%02d]", i))
		expectedBig.Write(partBytes)
	}
	// Upload in reverse order to test sorting
	for i := 35; i >= 1; i-- {
		partBytes := []byte(fmt.Sprintf("[part-%02d]", i))
		ci, err := store.UploadChunk(ctx, "tenants/alice/vaults/default/big.bin", uploadID, i, bytes.NewReader(partBytes), int64(len(partBytes)))
		if err != nil {
			t.Fatalf("UploadChunk %d: %v", i, err)
		}
		chunks = append(chunks, *ci)
	}

	// Ensure _uploads/ is skipped during List while upload is in progress
	duringList, err := store.List(ctx, ListOptions{})
	if err != nil {
		t.Fatalf("List during upload: %v", err)
	}
	for _, b := range duringList.Blobs {
		if strings.HasPrefix(b.Key, "_uploads/") || strings.HasSuffix(b.Key, ".meta.json") {
			t.Fatalf("List leaked internal file: %s", b.Key)
		}
	}

	// Complete using store2 (stateless across instances)
	compInfo, err := store2.CompleteChunkedUpload(ctx, "tenants/alice/vaults/default/big.bin", uploadID, chunks, "application/octet-stream", map[string]string{"mtime": "999"})
	if err != nil {
		t.Fatalf("CompleteChunkedUpload: %v", err)
	}
	if compInfo.Size != int64(expectedBig.Len()) {
		t.Fatalf("composed size = %d, want %d", compInfo.Size, expectedBig.Len())
	}

	rcBig, _, err := store2.Get(ctx, "tenants/alice/vaults/default/big.bin", nil)
	if err != nil {
		t.Fatalf("Get composed: %v", err)
	}
	gotBig, _ := io.ReadAll(rcBig)
	_ = rcBig.Close()
	if !bytes.Equal(gotBig, expectedBig.Bytes()) {
		t.Fatalf("composed data mismatch")
	}

	// Verify chunk staging directory was cleaned up
	if _, err := os.Stat(filepath.Join(dir, "_uploads", "chunks", uploadID)); !os.IsNotExist(err) {
		t.Fatalf("expected staged chunks dir to be removed, stat err = %v", err)
	}

	// AbortChunkedUpload cleanup
	abortID, err := store.CreateChunkedUpload(ctx, "tenants/alice/vaults/default/aborted.bin", "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("CreateChunkedUpload abort: %v", err)
	}
	if _, err := store.UploadChunk(ctx, "tenants/alice/vaults/default/aborted.bin", abortID, 1, strings.NewReader("abc"), 3); err != nil {
		t.Fatalf("UploadChunk abort: %v", err)
	}
	if err := store.AbortChunkedUpload(ctx, "tenants/alice/vaults/default/aborted.bin", abortID, nil); err != nil {
		t.Fatalf("AbortChunkedUpload: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "_uploads", "chunks", abortID)); !os.IsNotExist(err) {
		t.Fatalf("expected aborted chunks dir to be removed, stat err = %v", err)
	}

	// Delete removes blob and empty vault prefix disappears from ListPrefixes
	if err := store2.Delete(ctx, "tenants/alice/vaults/work/.myna-vault"); err != nil {
		t.Fatalf("Delete failed: %v", err)
	}
	afterDelPrefixes, err := store2.ListPrefixes(ctx, "tenants/alice/vaults/")
	if err != nil {
		t.Fatalf("ListPrefixes after delete: %v", err)
	}
	if fmt.Sprint(afterDelPrefixes) != "[tenants/alice/vaults/default/]" {
		t.Fatalf("ListPrefixes after delete = %v, want [tenants/alice/vaults/default/]", afterDelPrefixes)
	}
}

func TestS3BlobStore(t *testing.T) {
	if !cloudBackendsEnabled {
		t.Skip("cloud storage backends disabled in localonly build")
	}
	ctx := context.Background()
	mock := newMockS3Server("test-bucket")
	ts := httptest.NewServer(mock)
	defer ts.Close()

	store, err := NewS3BlobStore(ctx, S3Config{
		Bucket:          "test-bucket",
		Region:          "us-east-1",
		Endpoint:        ts.URL,
		AccessKeyID:     "test-access-key",
		SecretAccessKey: "test-secret-key",
		ForcePathStyle:  true,
		HeadWorkers:     4,
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}

	// Missing Stat/Get/Delete
	if _, err := store.Stat(ctx, "does-not-exist"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Stat missing = %v, want ErrBlobNotFound", err)
	}
	if _, _, err := store.Get(ctx, "does-not-exist", nil); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Get missing = %v, want ErrBlobNotFound", err)
	}
	if err := store.Delete(ctx, "does-not-exist"); err != nil {
		t.Fatalf("Delete missing = %v, want nil", err)
	}

	// Put several objects including _uploads/ object that List must skip,
	// using an unseekable reader to verify streaming Put works.
	items := []struct {
		key  string
		body string
		meta map[string]string
	}{
		{"tenants/alice/vaults/default/a.md", "alpha-0123456789", map[string]string{"mtime": "1001", "ctime": "900"}},
		{"tenants/alice/vaults/default/b.md", "bravo", map[string]string{"mtime": "1002", "ctime": "901"}},
		{"tenants/alice/vaults/work/c.md", "charlie", map[string]string{"mtime": "1003", "ctime": "902"}},
		{"_uploads/stale/1", "temp", nil},
	}
	for _, it := range items {
		if _, err := store.Put(ctx, it.key, io.NopCloser(strings.NewReader(it.body)), int64(len(it.body)), "text/plain", it.meta); err != nil {
			t.Fatalf("Put(%s): %v", it.key, err)
		}
	}

	// Stat
	st, err := store.Stat(ctx, "tenants/alice/vaults/default/a.md")
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if st.Metadata["mtime"] != "1001" || st.Metadata["ctime"] != "900" || st.Size != 16 {
		t.Fatalf("Stat mismatch: %+v", st)
	}

	// Get with inclusive ByteRange
	rc, rngInfo, err := store.Get(ctx, "tenants/alice/vaults/default/a.md", &ByteRange{Start: 6, End: 10})
	if err != nil {
		t.Fatalf("Get range: %v", err)
	}
	gotBytes, _ := io.ReadAll(rc)
	_ = rc.Close()
	if string(gotBytes) != "01234" {
		t.Fatalf("Get range = %q, want %q", string(gotBytes), "01234")
	}
	if rngInfo.Size != 16 {
		t.Fatalf("Get range total Size = %d, want 16", rngInfo.Size)
	}

	// List with pagination + HeadObject fan-out verification
	mock.resetHeadCount()
	p1, err := store.List(ctx, ListOptions{Prefix: "tenants/alice/vaults/", Limit: 2})
	if err != nil {
		t.Fatalf("List page 1: %v", err)
	}
	if !p1.Truncated || len(p1.Blobs) != 2 || p1.NextCursor == "" {
		t.Fatalf("List page 1 unexpected: %+v", p1)
	}
	if p1.Blobs[0].Metadata["mtime"] != "1001" || p1.Blobs[1].Metadata["mtime"] != "1002" {
		t.Fatalf("List HeadObject fan-out metadata missing: %+v", p1.Blobs)
	}
	if gotHeads := mock.headCount.Load(); gotHeads != 2 {
		t.Fatalf("expected 2 HeadObject calls for page 1, got %d", gotHeads)
	}

	p2, err := store.List(ctx, ListOptions{Prefix: "tenants/alice/vaults/", Cursor: p1.NextCursor, Limit: 2})
	if err != nil {
		t.Fatalf("List page 2: %v", err)
	}
	if p2.Truncated || len(p2.Blobs) != 1 || p2.Blobs[0].Key != "tenants/alice/vaults/work/c.md" {
		t.Fatalf("List page 2 unexpected: %+v", p2)
	}
	if p2.Blobs[0].Metadata["mtime"] != "1003" {
		t.Fatalf("List page 2 metadata missing: %+v", p2.Blobs[0].Metadata)
	}

	// List skipping _uploads/ when prefix is empty
	allList, err := store.List(ctx, ListOptions{})
	if err != nil {
		t.Fatalf("List all: %v", err)
	}
	if len(allList.Blobs) != 3 {
		t.Fatalf("List all count = %d, want 3 (should skip _uploads/)", len(allList.Blobs))
	}

	// ListPrefixes
	prefixes, err := store.ListPrefixes(ctx, "tenants/alice/vaults/")
	if err != nil {
		t.Fatalf("ListPrefixes: %v", err)
	}
	wantPrefixes := []string{"tenants/alice/vaults/default/", "tenants/alice/vaults/work/"}
	if fmt.Sprint(prefixes) != fmt.Sprint(wantPrefixes) {
		t.Fatalf("ListPrefixes = %v, want %v", prefixes, wantPrefixes)
	}

	// Multipart upload flow
	uploadID, err := store.CreateChunkedUpload(ctx, "tenants/alice/vaults/default/mp.bin", "application/octet-stream", map[string]string{"mtime": "2000"})
	if err != nil {
		t.Fatalf("CreateChunkedUpload: %v", err)
	}
	c1, err := store.UploadChunk(ctx, "tenants/alice/vaults/default/mp.bin", uploadID, 1, strings.NewReader("hello-"), 6)
	if err != nil {
		t.Fatalf("UploadChunk 1: %v", err)
	}
	c2, err := store.UploadChunk(ctx, "tenants/alice/vaults/default/mp.bin", uploadID, 2, strings.NewReader("world"), 5)
	if err != nil {
		t.Fatalf("UploadChunk 2: %v", err)
	}
	mpInfo, err := store.CompleteChunkedUpload(ctx, "tenants/alice/vaults/default/mp.bin", uploadID, []ChunkInfo{*c2, *c1}, "application/octet-stream", map[string]string{"mtime": "2000"})
	if err != nil {
		t.Fatalf("CompleteChunkedUpload: %v", err)
	}
	if mpInfo.Size != 11 {
		t.Fatalf("CompleteChunkedUpload size = %d, want 11", mpInfo.Size)
	}

	rcMP, _, err := store.Get(ctx, "tenants/alice/vaults/default/mp.bin", nil)
	if err != nil {
		t.Fatalf("Get multipart result: %v", err)
	}
	mpBytes, _ := io.ReadAll(rcMP)
	_ = rcMP.Close()
	if string(mpBytes) != "hello-world" {
		t.Fatalf("multipart content = %q, want %q", string(mpBytes), "hello-world")
	}

	// Abort multipart upload
	abortID, err := store.CreateChunkedUpload(ctx, "tenants/alice/vaults/default/abort.bin", "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("CreateChunkedUpload abort: %v", err)
	}
	if _, err := store.UploadChunk(ctx, "tenants/alice/vaults/default/abort.bin", abortID, 1, strings.NewReader("tmp"), 3); err != nil {
		t.Fatalf("UploadChunk abort: %v", err)
	}
	if err := store.AbortChunkedUpload(ctx, "tenants/alice/vaults/default/abort.bin", abortID, nil); err != nil {
		t.Fatalf("AbortChunkedUpload: %v", err)
	}

	// Delete idempotency
	if err := store.Delete(ctx, "tenants/alice/vaults/default/mp.bin"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := store.Stat(ctx, "tenants/alice/vaults/default/mp.bin"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Stat after delete = %v, want ErrBlobNotFound", err)
	}
	if err := store.Delete(ctx, "tenants/alice/vaults/default/mp.bin"); err != nil {
		t.Fatalf("idempotent Delete: %v", err)
	}
}

func TestGCSBlobStore(t *testing.T) {
	if !cloudBackendsEnabled {
		t.Skip("cloud storage backends disabled in localonly build")
	}
	ctx := context.Background()
	const bucket = "myna-test-bucket"
	mock := newMockGCSBlobServer(bucket)
	ts := httptest.NewServer(mock)
	defer ts.Close()

	t.Setenv("STORAGE_EMULATOR_HOST", ts.URL)

	store, err := NewGCSBlobStore(ctx, bucket)
	if err != nil {
		t.Fatalf("NewGCSBlobStore: %v", err)
	}
	defer store.Close()

	// Missing Stat/Get/Delete
	if _, err := store.Stat(ctx, "missing.md"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Stat missing = %v, want ErrBlobNotFound", err)
	}
	if _, _, err := store.Get(ctx, "missing.md", nil); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Get missing = %v, want ErrBlobNotFound", err)
	}
	if err := store.Delete(ctx, "missing.md"); err != nil {
		t.Fatalf("Delete missing = %v, want nil", err)
	}

	// Put + Stat + Range Get
	data := []byte("abcdefghij")
	if _, err := store.Put(ctx, "tenants/alice/vaults/default/note.md", bytes.NewReader(data), int64(len(data)), "text/markdown", map[string]string{"MTime": "555", "CTime": "444"}); err != nil {
		t.Fatalf("Put: %v", err)
	}
	if _, err := store.Put(ctx, "tenants/alice/vaults/work/.myna-vault", bytes.NewReader(nil), 0, "application/octet-stream", nil); err != nil {
		t.Fatalf("Put marker: %v", err)
	}

	st, err := store.Stat(ctx, "tenants/alice/vaults/default/note.md")
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if st.Metadata["mtime"] != "555" || st.Metadata["ctime"] != "444" {
		t.Fatalf("Stat metadata = %+v", st.Metadata)
	}

	rc, info, err := store.Get(ctx, "tenants/alice/vaults/default/note.md", &ByteRange{Start: 2, End: 5})
	if err != nil {
		t.Fatalf("Get range: %v", err)
	}
	got, _ := io.ReadAll(rc)
	_ = rc.Close()
	if string(got) != "cdef" || info.Size != 10 {
		t.Fatalf("Get range = %q, size=%d", string(got), info.Size)
	}

	// ListPrefixes
	prefixes, err := store.ListPrefixes(ctx, "tenants/alice/vaults/")
	if err != nil {
		t.Fatalf("ListPrefixes: %v", err)
	}
	wantPrefixes := []string{"tenants/alice/vaults/default/", "tenants/alice/vaults/work/"}
	if fmt.Sprint(prefixes) != fmt.Sprint(wantPrefixes) {
		t.Fatalf("ListPrefixes = %v, want %v", prefixes, wantPrefixes)
	}

	// Paginated List
	p1, err := store.List(ctx, ListOptions{Prefix: "tenants/alice/vaults/", Limit: 1})
	if err != nil || !p1.Truncated || len(p1.Blobs) != 1 || p1.Blobs[0].Key != "tenants/alice/vaults/default/note.md" {
		t.Fatalf("List p1 = %+v, err=%v", p1, err)
	}
	p2, err := store.List(ctx, ListOptions{Prefix: "tenants/alice/vaults/", Cursor: p1.NextCursor, Limit: 1})
	if err != nil || p2.Truncated || len(p2.Blobs) != 1 || p2.Blobs[0].Key != "tenants/alice/vaults/work/.myna-vault" {
		t.Fatalf("List p2 = %+v, err=%v", p2, err)
	}

	// Stateless hierarchical Compose (>32 parts) across fresh GCSBlobStore instance
	store2, err := NewGCSBlobStore(ctx, bucket)
	if err != nil {
		t.Fatalf("NewGCSBlobStore 2: %v", err)
	}
	defer store2.Close()

	uploadID, err := store.CreateChunkedUpload(ctx, "tenants/alice/vaults/default/large.bin", "application/octet-stream", map[string]string{"mtime": "777"})
	if err != nil {
		t.Fatalf("CreateChunkedUpload: %v", err)
	}
	var chunks []ChunkInfo
	var expected bytes.Buffer
	for i := 1; i <= 35; i++ {
		part := []byte(fmt.Sprintf("P%02d-", i))
		expected.Write(part)
		ci, err := store.UploadChunk(ctx, "tenants/alice/vaults/default/large.bin", uploadID, i, bytes.NewReader(part), int64(len(part)))
		if err != nil {
			t.Fatalf("UploadChunk %d: %v", i, err)
		}
		chunks = append(chunks, *ci)
	}

	compInfo, err := store2.CompleteChunkedUpload(ctx, "tenants/alice/vaults/default/large.bin", uploadID, chunks, "application/octet-stream", map[string]string{"mtime": "777"})
	if err != nil {
		t.Fatalf("CompleteChunkedUpload: %v", err)
	}
	if compInfo.Size != int64(expected.Len()) || compInfo.Metadata["mtime"] != "777" {
		t.Fatalf("CompleteChunkedUpload info mismatch: %+v", compInfo)
	}

	rcComp, _, err := store2.Get(ctx, "tenants/alice/vaults/default/large.bin", nil)
	if err != nil {
		t.Fatalf("Get composed: %v", err)
	}
	gotComp, _ := io.ReadAll(rcComp)
	_ = rcComp.Close()
	if !bytes.Equal(gotComp, expected.Bytes()) {
		t.Fatalf("composed bytes mismatch")
	}

	// Temp chunks & intermediates must be cleaned up
	mock.mu.RLock()
	for k := range mock.objects {
		if strings.HasPrefix(k, "_uploads/") {
			mock.mu.RUnlock()
			t.Fatalf("temp object leaked: %s", k)
		}
	}
	mock.mu.RUnlock()
}

// --- Mock S3 Server ---

type mockS3Object struct {
	Key         string
	Data        []byte
	ContentType string
	Metadata    map[string]string
	ETag        string
	Updated     time.Time
}

type mockS3Multipart struct {
	Key         string
	ContentType string
	Metadata    map[string]string
	Parts       map[int][]byte
}

type mockS3Server struct {
	mu        sync.RWMutex
	bucket    string
	objects   map[string]*mockS3Object
	uploads   map[string]*mockS3Multipart
	seq       atomic.Int64
	headCount atomic.Int64
}

func newMockS3Server(bucket string) *mockS3Server {
	return &mockS3Server{
		bucket:  bucket,
		objects: make(map[string]*mockS3Object),
		uploads: make(map[string]*mockS3Multipart),
	}
}

func (m *mockS3Server) resetHeadCount() {
	m.headCount.Store(0)
}

func (m *mockS3Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	prefix := "/" + m.bucket
	if !strings.HasPrefix(r.URL.Path, prefix) {
		http.NotFound(w, r)
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, prefix)
	rest = strings.TrimPrefix(rest, "/")
	key, _ := url.PathUnescape(rest)

	q := r.URL.Query()
	if key == "" && r.Method == http.MethodGet && q.Get("list-type") == "2" {
		m.handleListV2(w, r)
		return
	}

	if q.Has("uploads") && r.Method == http.MethodPost {
		m.handleCreateMultipart(w, r, key)
		return
	}
	if uploadID := q.Get("uploadId"); uploadID != "" {
		switch r.Method {
		case http.MethodPut:
			m.handleUploadPart(w, r, uploadID, q.Get("partNumber"))
		case http.MethodPost:
			m.handleCompleteMultipart(w, r, uploadID)
		case http.MethodDelete:
			m.handleAbortMultipart(w, uploadID)
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
		return
	}

	switch r.Method {
	case http.MethodHead:
		m.handleHead(w, key)
	case http.MethodGet:
		m.handleGet(w, r, key)
	case http.MethodPut:
		m.handlePut(w, r, key)
	case http.MethodDelete:
		m.handleDelete(w, key)
	default:
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (m *mockS3Server) handleListV2(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	prefix := q.Get("prefix")
	delim := q.Get("delimiter")
	token := q.Get("continuation-token")
	maxKeys := 1000
	if mk := q.Get("max-keys"); mk != "" {
		if parsed, err := strconv.Atoi(mk); err == nil && parsed > 0 {
			maxKeys = parsed
		}
	}

	m.mu.RLock()
	var keys []string
	for k := range m.objects {
		if prefix != "" && !strings.HasPrefix(k, prefix) {
			continue
		}
		keys = append(keys, k)
	}
	sort.Strings(keys)

	type xmlContent struct {
		Key          string `xml:"Key"`
		LastModified string `xml:"LastModified"`
		ETag         string `xml:"ETag"`
		Size         int64  `xml:"Size"`
	}
	type xmlPrefix struct {
		Prefix string `xml:"Prefix"`
	}
	type xmlListResp struct {
		XMLName               xml.Name     `xml:"ListBucketResult"`
		Name                  string       `xml:"Name"`
		Prefix                string       `xml:"Prefix"`
		MaxKeys               int          `xml:"MaxKeys"`
		IsTruncated           bool         `xml:"IsTruncated"`
		NextContinuationToken string       `xml:"NextContinuationToken,omitempty"`
		Contents              []xmlContent `xml:"Contents"`
		CommonPrefixes        []xmlPrefix  `xml:"CommonPrefixes"`
	}

	resp := xmlListResp{
		Name:    m.bucket,
		Prefix:  prefix,
		MaxKeys: maxKeys,
	}

	if delim != "" {
		seen := make(map[string]struct{})
		for _, k := range keys {
			rest := strings.TrimPrefix(k, prefix)
			if idx := strings.Index(rest, delim); idx >= 0 {
				cp := prefix + rest[:idx+len(delim)]
				if _, ok := seen[cp]; !ok {
					seen[cp] = struct{}{}
					resp.CommonPrefixes = append(resp.CommonPrefixes, xmlPrefix{Prefix: cp})
				}
			} else {
				obj := m.objects[k]
				resp.Contents = append(resp.Contents, xmlContent{
					Key:          obj.Key,
					LastModified: obj.Updated.UTC().Format(time.RFC3339),
					ETag:         obj.ETag,
					Size:         int64(len(obj.Data)),
				})
			}
		}
		m.mu.RUnlock()
		writeXML(w, http.StatusOK, resp)
		return
	}

	start := 0
	if token != "" {
		start = sort.Search(len(keys), func(i int) bool { return keys[i] > token })
	}
	end := start + maxKeys
	if end < len(keys) {
		resp.IsTruncated = true
		resp.NextContinuationToken = keys[end-1]
	} else {
		end = len(keys)
	}
	for _, k := range keys[start:end] {
		obj := m.objects[k]
		resp.Contents = append(resp.Contents, xmlContent{
			Key:          obj.Key,
			LastModified: obj.Updated.UTC().Format(time.RFC3339),
			ETag:         obj.ETag,
			Size:         int64(len(obj.Data)),
		})
	}
	m.mu.RUnlock()
	writeXML(w, http.StatusOK, resp)
}

func (m *mockS3Server) handleHead(w http.ResponseWriter, key string) {
	m.headCount.Add(1)
	m.mu.RLock()
	obj, ok := m.objects[key]
	m.mu.RUnlock()
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	setS3ObjectHeaders(w, obj, int64(len(obj.Data)))
	w.WriteHeader(http.StatusOK)
}

func (m *mockS3Server) handleGet(w http.ResponseWriter, r *http.Request, key string) {
	m.mu.RLock()
	obj, ok := m.objects[key]
	m.mu.RUnlock()
	if !ok {
		writeXML(w, http.StatusNotFound, struct {
			XMLName xml.Name `xml:"Error"`
			Code    string   `xml:"Code"`
			Message string   `xml:"Message"`
		}{Code: "NoSuchKey", Message: "not found"})
		return
	}

	if rng := r.Header.Get("Range"); rng != "" && strings.HasPrefix(rng, "bytes=") {
		parts := strings.SplitN(strings.TrimPrefix(rng, "bytes="), "-", 2)
		start, _ := strconv.ParseInt(parts[0], 10, 64)
		end, _ := strconv.ParseInt(parts[1], 10, 64)
		if end >= int64(len(obj.Data)) {
			end = int64(len(obj.Data)) - 1
		}
		slice := obj.Data[start : end+1]
		setS3ObjectHeaders(w, obj, int64(len(slice)))
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(obj.Data)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(slice)
		return
	}

	setS3ObjectHeaders(w, obj, int64(len(obj.Data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(obj.Data)
}

func (m *mockS3Server) handlePut(w http.ResponseWriter, r *http.Request, key string) {
	data, _ := io.ReadAll(r.Body)
	sum := md5.Sum(data)
	etag := fmt.Sprintf("\"%x\"", sum)
	obj := &mockS3Object{
		Key:         key,
		Data:        data,
		ContentType: r.Header.Get("Content-Type"),
		Metadata:    extractAmzMeta(r.Header),
		ETag:        etag,
		Updated:     time.Now().UTC(),
	}
	m.mu.Lock()
	m.objects[key] = obj
	m.mu.Unlock()
	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
}

func (m *mockS3Server) handleDelete(w http.ResponseWriter, key string) {
	m.mu.Lock()
	delete(m.objects, key)
	m.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (m *mockS3Server) handleCreateMultipart(w http.ResponseWriter, r *http.Request, key string) {
	id := fmt.Sprintf("mp-%d", m.seq.Add(1))
	m.mu.Lock()
	m.uploads[id] = &mockS3Multipart{
		Key:         key,
		ContentType: r.Header.Get("Content-Type"),
		Metadata:    extractAmzMeta(r.Header),
		Parts:       make(map[int][]byte),
	}
	m.mu.Unlock()

	writeXML(w, http.StatusOK, struct {
		XMLName  xml.Name `xml:"InitiateMultipartUploadResult"`
		Bucket   string   `xml:"Bucket"`
		Key      string   `xml:"Key"`
		UploadID string   `xml:"UploadId"`
	}{Bucket: m.bucket, Key: key, UploadID: id})
}

func (m *mockS3Server) handleUploadPart(w http.ResponseWriter, r *http.Request, uploadID, partStr string) {
	pn, _ := strconv.Atoi(partStr)
	data, _ := io.ReadAll(r.Body)
	sum := md5.Sum(data)
	etag := fmt.Sprintf("\"%x\"", sum)

	m.mu.Lock()
	up, ok := m.uploads[uploadID]
	if ok {
		up.Parts[pn] = data
	}
	m.mu.Unlock()
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}
	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
}

func (m *mockS3Server) handleCompleteMultipart(w http.ResponseWriter, r *http.Request, uploadID string) {
	var req struct {
		Parts []struct {
			PartNumber int    `xml:"PartNumber"`
			ETag       string `xml:"ETag"`
		} `xml:"Part"`
	}
	_ = xml.NewDecoder(r.Body).Decode(&req)

	m.mu.Lock()
	up, ok := m.uploads[uploadID]
	if ok {
		delete(m.uploads, uploadID)
	}
	m.mu.Unlock()
	if !ok {
		w.WriteHeader(http.StatusNotFound)
		return
	}

	var buf bytes.Buffer
	for _, p := range req.Parts {
		buf.Write(up.Parts[p.PartNumber])
	}
	data := buf.Bytes()
	sum := md5.Sum(data)
	etag := fmt.Sprintf("\"%x\"", sum)

	m.mu.Lock()
	m.objects[up.Key] = &mockS3Object{
		Key:         up.Key,
		Data:        data,
		ContentType: up.ContentType,
		Metadata:    up.Metadata,
		ETag:        etag,
		Updated:     time.Now().UTC(),
	}
	m.mu.Unlock()

	writeXML(w, http.StatusOK, struct {
		XMLName xml.Name `xml:"CompleteMultipartUploadResult"`
		Bucket  string   `xml:"Bucket"`
		Key     string   `xml:"Key"`
		ETag    string   `xml:"ETag"`
	}{Bucket: m.bucket, Key: up.Key, ETag: etag})
}

func (m *mockS3Server) handleAbortMultipart(w http.ResponseWriter, uploadID string) {
	m.mu.Lock()
	delete(m.uploads, uploadID)
	m.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func extractAmzMeta(h http.Header) map[string]string {
	out := make(map[string]string)
	for k, vals := range h {
		lk := strings.ToLower(k)
		if strings.HasPrefix(lk, "x-amz-meta-") && len(vals) > 0 {
			out[strings.TrimPrefix(lk, "x-amz-meta-")] = vals[0]
		}
	}
	return out
}

func setS3ObjectHeaders(w http.ResponseWriter, obj *mockS3Object, contentLen int64) {
	if obj.ContentType != "" {
		w.Header().Set("Content-Type", obj.ContentType)
	}
	w.Header().Set("Content-Length", strconv.FormatInt(contentLen, 10))
	w.Header().Set("ETag", obj.ETag)
	w.Header().Set("Last-Modified", obj.Updated.UTC().Format(http.TimeFormat))
	for k, v := range obj.Metadata {
		w.Header().Set("x-amz-meta-"+k, v)
	}
}

func writeXML(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(xml.Header))
	_ = xml.NewEncoder(w).Encode(v)
}

// --- Mock GCS Server (with Delimiter & Range support) ---

type mockGCSBlobObj struct {
	Name        string
	ContentType string
	Metadata    map[string]string
	Data        []byte
	Updated     time.Time
}

type mockGCSBlobServer struct {
	mu      sync.RWMutex
	bucket  string
	objects map[string]*mockGCSBlobObj
}

func newMockGCSBlobServer(bucket string) *mockGCSBlobServer {
	return &mockGCSBlobServer{
		bucket:  bucket,
		objects: make(map[string]*mockGCSBlobObj),
	}
}

func (m *mockGCSBlobServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	if strings.HasPrefix(path, "/upload/storage/v1/b/") {
		m.handleUpload(w, r)
		return
	}
	if strings.HasPrefix(path, "/download/storage/v1/b/") {
		rest := strings.TrimPrefix(path, "/download/storage/v1/b/")
		parts := strings.SplitN(rest, "/", 3)
		if len(parts) < 3 {
			http.NotFound(w, r)
			return
		}
		key, _ := url.PathUnescape(parts[2])
		m.serveMedia(w, r, key)
		return
	}
	if strings.HasPrefix(path, "/storage/v1/b/") {
		rest := strings.TrimPrefix(path, "/storage/v1/b/")
		parts := strings.SplitN(rest, "/", 3)
		if len(parts) == 2 && parts[1] == "o" && r.Method == http.MethodGet {
			m.handleList(w, r)
			return
		}
		if len(parts) == 3 && parts[1] == "o" {
			if strings.HasSuffix(parts[2], "/compose") && r.Method == http.MethodPost {
				dstKey, _ := url.PathUnescape(strings.TrimSuffix(parts[2], "/compose"))
				m.handleCompose(w, r, dstKey)
				return
			}
			objKey, _ := url.PathUnescape(parts[2])
			switch r.Method {
			case http.MethodGet:
				if r.URL.Query().Get("alt") == "media" {
					m.serveMedia(w, r, objKey)
					return
				}
				m.handleGetMeta(w, objKey)
			case http.MethodDelete:
				m.handleDelete(w, objKey)
			default:
				http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			}
			return
		}
	}
	trimmed := strings.TrimPrefix(path, "/")
	if p := m.bucket + "/"; strings.HasPrefix(trimmed, p) && r.Method == http.MethodGet {
		objKey, _ := url.PathUnescape(strings.TrimPrefix(trimmed, p))
		m.serveMedia(w, r, objKey)
		return
	}
	http.NotFound(w, r)
}

func (m *mockGCSBlobServer) handleList(w http.ResponseWriter, r *http.Request) {
	prefix := r.URL.Query().Get("prefix")
	delim := r.URL.Query().Get("delimiter")
	m.mu.RLock()
	defer m.mu.RUnlock()

	var items []map[string]any
	prefixSet := make(map[string]struct{})
	for _, obj := range m.objects {
		if prefix != "" && !strings.HasPrefix(obj.Name, prefix) {
			continue
		}
		if delim != "" {
			rest := strings.TrimPrefix(obj.Name, prefix)
			if idx := strings.Index(rest, delim); idx >= 0 {
				prefixSet[prefix+rest[:idx+len(delim)]] = struct{}{}
				continue
			}
		}
		items = append(items, m.objectJSON(obj))
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i]["name"].(string) < items[j]["name"].(string)
	})
	var prefixes []string
	for p := range prefixSet {
		prefixes = append(prefixes, p)
	}
	sort.Strings(prefixes)

	writeMockGCSJSON(w, http.StatusOK, map[string]any{
		"kind":     "storage#objects",
		"items":    items,
		"prefixes": prefixes,
	})
}

func (m *mockGCSBlobServer) handleGetMeta(w http.ResponseWriter, key string) {
	m.mu.RLock()
	obj, ok := m.objects[key]
	m.mu.RUnlock()
	if !ok {
		writeMockGCSJSON(w, http.StatusNotFound, map[string]any{"error": map[string]any{"code": 404, "message": "not found"}})
		return
	}
	writeMockGCSJSON(w, http.StatusOK, m.objectJSON(obj))
}

func (m *mockGCSBlobServer) serveMedia(w http.ResponseWriter, r *http.Request, key string) {
	m.mu.RLock()
	obj, ok := m.objects[key]
	m.mu.RUnlock()
	if !ok {
		http.NotFound(w, r)
		return
	}
	if rng := r.Header.Get("Range"); rng != "" && strings.HasPrefix(rng, "bytes=") {
		parts := strings.SplitN(strings.TrimPrefix(rng, "bytes="), "-", 2)
		start, _ := strconv.ParseInt(parts[0], 10, 64)
		end, _ := strconv.ParseInt(parts[1], 10, 64)
		if end >= int64(len(obj.Data)) {
			end = int64(len(obj.Data)) - 1
		}
		w.Header().Set("Content-Type", obj.ContentType)
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(obj.Data)))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(obj.Data[start : end+1])
		return
	}
	w.Header().Set("Content-Type", obj.ContentType)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(obj.Data)
}

func (m *mockGCSBlobServer) handleDelete(w http.ResponseWriter, key string) {
	m.mu.Lock()
	_, ok := m.objects[key]
	delete(m.objects, key)
	m.mu.Unlock()
	if !ok {
		writeMockGCSJSON(w, http.StatusNotFound, map[string]any{"error": map[string]any{"code": 404, "message": "not found"}})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (m *mockGCSBlobServer) handleUpload(w http.ResponseWriter, r *http.Request) {
	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || !strings.HasPrefix(mediaType, "multipart/") {
		http.Error(w, "invalid multipart", http.StatusBadRequest)
		return
	}
	mr := multipart.NewReader(r.Body, params["boundary"])
	var meta struct {
		Name        string            `json:"name"`
		ContentType string            `json:"contentType"`
		Metadata    map[string]string `json:"metadata"`
	}
	var data []byte
	for idx := 0; ; idx++ {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		b, _ := io.ReadAll(part)
		if idx == 0 {
			_ = json.Unmarshal(b, &meta)
		} else {
			data = b
		}
	}
	obj := &mockGCSBlobObj{
		Name:        meta.Name,
		ContentType: meta.ContentType,
		Metadata:    meta.Metadata,
		Data:        data,
		Updated:     time.Now().UTC(),
	}
	m.mu.Lock()
	m.objects[meta.Name] = obj
	m.mu.Unlock()
	writeMockGCSJSON(w, http.StatusOK, m.objectJSON(obj))
}

func (m *mockGCSBlobServer) handleCompose(w http.ResponseWriter, r *http.Request, dstKey string) {
	var req struct {
		SourceObjects []struct {
			Name string `json:"name"`
		} `json:"sourceObjects"`
		Destination struct {
			ContentType string            `json:"contentType"`
			Metadata    map[string]string `json:"metadata"`
		} `json:"destination"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	var buf bytes.Buffer
	for _, s := range req.SourceObjects {
		obj, ok := m.objects[s.Name]
		if !ok {
			http.Error(w, "missing src "+s.Name, http.StatusNotFound)
			return
		}
		buf.Write(obj.Data)
	}
	ct := req.Destination.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	dst := &mockGCSBlobObj{
		Name:        dstKey,
		ContentType: ct,
		Metadata:    req.Destination.Metadata,
		Data:        buf.Bytes(),
		Updated:     time.Now().UTC(),
	}
	m.objects[dstKey] = dst
	writeMockGCSJSON(w, http.StatusOK, m.objectJSON(dst))
}

func (m *mockGCSBlobServer) objectJSON(obj *mockGCSBlobObj) map[string]any {
	sum := md5.Sum(obj.Data)
	return map[string]any{
		"kind":        "storage#object",
		"name":        obj.Name,
		"bucket":      m.bucket,
		"size":        fmt.Sprintf("%d", len(obj.Data)),
		"contentType": obj.ContentType,
		"md5Hash":     base64.StdEncoding.EncodeToString(sum[:]),
		"updated":     obj.Updated.Format(time.RFC3339Nano),
		"metadata":    obj.Metadata,
	}
}

func writeMockGCSJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
