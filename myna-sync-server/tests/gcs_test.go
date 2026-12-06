package tests

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"s3-gateway/internal/storage"
)

type mockGCSObject struct {
	Name        string
	ContentType string
	Metadata    map[string]string
	Data        []byte
	Updated     time.Time
}

type mockGCSServer struct {
	mu      sync.RWMutex
	bucket  string
	objects map[string]*mockGCSObject
}

func newMockGCSServer(bucket string) *mockGCSServer {
	return &mockGCSServer{
		bucket:  bucket,
		objects: make(map[string]*mockGCSObject),
	}
}

func (m *mockGCSServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path

	// Upload endpoint: /upload/storage/v1/b/{bucket}/o
	if strings.HasPrefix(path, "/upload/storage/v1/b/") {
		m.handleUpload(w, r)
		return
	}

	// Download endpoint: /download/storage/v1/b/{bucket}/o/{object}
	if strings.HasPrefix(path, "/download/storage/v1/b/") {
		m.handleDownload(w, r)
		return
	}

	// JSON API: /storage/v1/b/{bucket}...
	if strings.HasPrefix(path, "/storage/v1/b/") {
		rest := strings.TrimPrefix(path, "/storage/v1/b/")
		parts := strings.SplitN(rest, "/", 3)
		bucket := parts[0]
		if bucket != m.bucket {
			http.Error(w, `{"error":{"code":404,"message":"bucket not found"}}`, http.StatusNotFound)
			return
		}

		// GET /storage/v1/b/{bucket}
		if len(parts) == 1 && r.Method == http.MethodGet {
			writeJSON(w, http.StatusOK, map[string]any{
				"kind": "storage#bucket",
				"name": m.bucket,
			})
			return
		}

		// GET /storage/v1/b/{bucket}/o (List)
		if len(parts) == 2 && parts[1] == "o" && r.Method == http.MethodGet {
			m.handleList(w, r)
			return
		}

		// Object ops: /storage/v1/b/{bucket}/o/{object...}
		if len(parts) == 3 && parts[1] == "o" {
			// Compose endpoint: .../o/{dst}/compose
			if strings.HasSuffix(parts[2], "/compose") && r.Method == http.MethodPost {
				dstRaw := strings.TrimSuffix(parts[2], "/compose")
				dstKey, _ := url.PathUnescape(dstRaw)
				m.handleCompose(w, r, dstKey)
				return
			}

			objKey, _ := url.PathUnescape(parts[2])
			switch r.Method {
			case http.MethodGet:
				if r.URL.Query().Get("alt") == "media" {
					m.serveMedia(w, objKey)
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

	// Direct XML/GCS download endpoint: /{bucket}/{object...}
	trimmed := strings.TrimPrefix(path, "/")
	if prefix := m.bucket + "/"; strings.HasPrefix(trimmed, prefix) && r.Method == http.MethodGet {
		objKey, _ := url.PathUnescape(strings.TrimPrefix(trimmed, prefix))
		m.serveMedia(w, objKey)
		return
	}

	http.NotFound(w, r)
}

func (m *mockGCSServer) handleList(w http.ResponseWriter, r *http.Request) {
	prefix := r.URL.Query().Get("prefix")
	m.mu.RLock()
	defer m.mu.RUnlock()

	var items []map[string]any
	for _, obj := range m.objects {
		if prefix != "" && !strings.HasPrefix(obj.Name, prefix) {
			continue
		}
		items = append(items, m.objectJSON(obj))
	}
	sort.Slice(items, func(i, j int) bool {
		return items[i]["name"].(string) < items[j]["name"].(string)
	})
	writeJSON(w, http.StatusOK, map[string]any{
		"kind":  "storage#objects",
		"items": items,
	})
}

func (m *mockGCSServer) handleGetMeta(w http.ResponseWriter, key string) {
	m.mu.RLock()
	obj, ok := m.objects[key]
	m.mu.RUnlock()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": map[string]any{"code": 404, "message": "not found"}})
		return
	}
	writeJSON(w, http.StatusOK, m.objectJSON(obj))
}

func (m *mockGCSServer) handleDownload(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/download/storage/v1/b/")
	parts := strings.SplitN(rest, "/", 3)
	if len(parts) < 3 {
		http.NotFound(w, r)
		return
	}
	key, _ := url.PathUnescape(parts[2])
	m.serveMedia(w, key)
}

func (m *mockGCSServer) serveMedia(w http.ResponseWriter, key string) {
	m.mu.RLock()
	obj, ok := m.objects[key]
	m.mu.RUnlock()
	if !ok {
		http.NotFound(w, nil)
		return
	}
	w.Header().Set("Content-Type", obj.ContentType)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(obj.Data)
}

func (m *mockGCSServer) handleDelete(w http.ResponseWriter, key string) {
	m.mu.Lock()
	_, ok := m.objects[key]
	delete(m.objects, key)
	m.mu.Unlock()
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": map[string]any{"code": 404, "message": "not found"}})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (m *mockGCSServer) handleUpload(w http.ResponseWriter, r *http.Request) {
	uploadType := r.URL.Query().Get("uploadType")
	if uploadType == "multipart" {
		mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || !strings.HasPrefix(mediaType, "multipart/") {
			http.Error(w, "invalid multipart content-type", http.StatusBadRequest)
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

		obj := &mockGCSObject{
			Name:        meta.Name,
			ContentType: meta.ContentType,
			Metadata:    meta.Metadata,
			Data:        data,
			Updated:     time.Now().UTC(),
		}
		m.mu.Lock()
		m.objects[meta.Name] = obj
		m.mu.Unlock()

		writeJSON(w, http.StatusOK, m.objectJSON(obj))
		return
	}

	http.Error(w, "unsupported uploadType: "+uploadType, http.StatusBadRequest)
}

func (m *mockGCSServer) handleCompose(w http.ResponseWriter, r *http.Request, dstKey string) {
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

	var combined bytes.Buffer
	for _, src := range req.SourceObjects {
		obj, ok := m.objects[src.Name]
		if !ok {
			http.Error(w, "missing source object: "+src.Name, http.StatusNotFound)
			return
		}
		combined.Write(obj.Data)
	}

	ct := req.Destination.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	dst := &mockGCSObject{
		Name:        dstKey,
		ContentType: ct,
		Metadata:    req.Destination.Metadata,
		Data:        combined.Bytes(),
		Updated:     time.Now().UTC(),
	}
	m.objects[dstKey] = dst
	writeJSON(w, http.StatusOK, m.objectJSON(dst))
}

func (m *mockGCSServer) objectJSON(obj *mockGCSObject) map[string]any {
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

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func setupGCSDriverTest(t *testing.T) (*storage.GCSDriver, *mockGCSServer) {
	t.Helper()
	const bucket = "obsidian-gcs-bucket"
	mock := newMockGCSServer(bucket)
	ts := httptest.NewServer(mock)
	t.Cleanup(ts.Close)

	t.Setenv("STORAGE_EMULATOR_HOST", ts.URL)

	driver, err := storage.NewGCSDriver(context.Background(), bucket)
	if err != nil {
		t.Fatalf("NewGCSDriver failed: %v", err)
	}
	return driver, mock
}

func TestGCSDriverOperations(t *testing.T) {
	driver, mock := setupGCSDriverTest(t)
	ctx := context.Background()
	const bucket = "obsidian-gcs-bucket"

	// 1. HeadBucket
	if err := driver.HeadBucket(ctx, bucket); err != nil {
		t.Fatalf("HeadBucket failed: %v", err)
	}

	// 2. 0-byte folder marker
	if _, err := driver.PutObject(ctx, bucket, "notes/", bytes.NewReader(nil), 0, "application/octet-stream", nil); err != nil {
		t.Fatalf("PutObject folder marker failed: %v", err)
	}

	// 3. PutObject with x-amz-meta-* metadata
	meta := map[string]string{
		"mtime":             "1700000000.123",
		"ctime":             "1699999000.456",
		"modification_time": "1700000000123",
	}
	payload := []byte("# Vault Note\nHello GCS")
	if _, err := driver.PutObject(ctx, bucket, "notes/hello.md", bytes.NewReader(payload), int64(len(payload)), "text/markdown", meta); err != nil {
		t.Fatalf("PutObject failed: %v", err)
	}

	// 4. HeadObject & GetObject metadata round-trip
	headInfo, err := driver.HeadObject(ctx, bucket, "notes/hello.md")
	if err != nil {
		t.Fatalf("HeadObject failed: %v", err)
	}
	for k, want := range meta {
		if got := headInfo.Metadata[k]; got != want {
			t.Fatalf("HeadObject metadata[%q] = %q, want %q", k, got, want)
		}
	}

	rc, getInfo, err := driver.GetObject(ctx, bucket, "notes/hello.md")
	if err != nil {
		t.Fatalf("GetObject failed: %v", err)
	}
	gotBody, _ := io.ReadAll(rc)
	_ = rc.Close()
	if !bytes.Equal(gotBody, payload) {
		t.Fatalf("GetObject body mismatch: got %q, want %q", gotBody, payload)
	}
	if getInfo.Metadata["mtime"] != meta["mtime"] {
		t.Fatalf("GetObject mtime = %q, want %q", getInfo.Metadata["mtime"], meta["mtime"])
	}

	// 5. ListObjectsV2 pagination & ContinuationToken past end
	page1, err := driver.ListObjectsV2(ctx, bucket, storage.ListObjectsOptions{MaxKeys: 1})
	if err != nil || !page1.IsTruncated || len(page1.Objects) != 1 || page1.Objects[0].Key != "notes/" {
		t.Fatalf("unexpected page1: %+v, err=%v", page1, err)
	}
	page2, err := driver.ListObjectsV2(ctx, bucket, storage.ListObjectsOptions{MaxKeys: 1, ContinuationToken: page1.NextContinuationToken})
	if err != nil || page2.IsTruncated || len(page2.Objects) != 1 || page2.Objects[0].Key != "notes/hello.md" {
		t.Fatalf("unexpected page2: %+v, err=%v", page2, err)
	}
	pastEnd, err := driver.ListObjectsV2(ctx, bucket, storage.ListObjectsOptions{MaxKeys: 10, ContinuationToken: "zzzz"})
	if err != nil || len(pastEnd.Objects) != 0 || pastEnd.IsTruncated {
		t.Fatalf("expected empty result past last key, got: %+v, err=%v", pastEnd, err)
	}

	// 6. Multipart upload + Compose + temp part cleanup
	uploadID, err := driver.CreateMultipartUpload(ctx, bucket, "big.bin", "application/octet-stream", map[string]string{"mtime": "12345"})
	if err != nil {
		t.Fatalf("CreateMultipartUpload failed: %v", err)
	}
	p1 := bytes.Repeat([]byte("X"), 1024)
	p2 := bytes.Repeat([]byte("Y"), 512)
	part1, err := driver.UploadPart(ctx, bucket, "big.bin", uploadID, 1, bytes.NewReader(p1), int64(len(p1)))
	if err != nil {
		t.Fatalf("UploadPart 1 failed: %v", err)
	}
	part2, err := driver.UploadPart(ctx, bucket, "big.bin", uploadID, 2, bytes.NewReader(p2), int64(len(p2)))
	if err != nil {
		t.Fatalf("UploadPart 2 failed: %v", err)
	}
	if _, err := driver.CompleteMultipartUpload(ctx, bucket, "big.bin", uploadID, []storage.PartInfo{*part2, *part1}); err != nil {
		t.Fatalf("CompleteMultipartUpload failed: %v", err)
	}

	rc2, mpInfo, err := driver.GetObject(ctx, bucket, "big.bin")
	if err != nil {
		t.Fatalf("GetObject after compose failed: %v", err)
	}
	mpData, _ := io.ReadAll(rc2)
	_ = rc2.Close()
	if !bytes.Equal(mpData, append(p1, p2...)) {
		t.Fatalf("composed multipart data mismatch")
	}
	if mpInfo.Metadata["mtime"] != "12345" {
		t.Fatalf("composed metadata mismatch: %+v", mpInfo.Metadata)
	}

	// Verify temp parts were cleaned up
	mock.mu.RLock()
	for k := range mock.objects {
		if strings.HasPrefix(k, "_s3_multipart/") {
			mock.mu.RUnlock()
			t.Fatalf("temp multipart object not cleaned up: %s", k)
		}
	}
	mock.mu.RUnlock()

	// 7. AbortMultipartUpload cleanup & idempotent DeleteObject
	abortID, err := driver.CreateMultipartUpload(ctx, bucket, "aborted.bin", "application/octet-stream", nil)
	if err != nil {
		t.Fatalf("CreateMultipartUpload abort failed: %v", err)
	}
	if _, err := driver.UploadPart(ctx, bucket, "aborted.bin", abortID, 1, bytes.NewReader([]byte("tmp")), 3); err != nil {
		t.Fatalf("UploadPart abort failed: %v", err)
	}
	if err := driver.AbortMultipartUpload(ctx, bucket, "aborted.bin", abortID); err != nil {
		t.Fatalf("AbortMultipartUpload failed: %v", err)
	}
	if err := driver.DeleteObject(ctx, bucket, "notes/hello.md"); err != nil {
		t.Fatalf("DeleteObject failed: %v", err)
	}
	if err := driver.DeleteObject(ctx, bucket, "notes/hello.md"); err != nil {
		t.Fatalf("idempotent DeleteObject failed: %v", err)
	}
}
