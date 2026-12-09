//go:build !localonly

package tests

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"myna-sync-server/internal/api"
	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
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

	// Direct XML/GCS download endpoint: /{bucket}/{object...}
	trimmed := strings.TrimPrefix(path, "/")
	if prefix := m.bucket + "/"; strings.HasPrefix(trimmed, prefix) && r.Method == http.MethodGet {
		objKey, _ := url.PathUnescape(strings.TrimPrefix(trimmed, prefix))
		m.serveMedia(w, r, objKey)
		return
	}

	http.NotFound(w, r)
}

func (m *mockGCSServer) handleList(w http.ResponseWriter, r *http.Request) {
	prefix := r.URL.Query().Get("prefix")
	delimiter := r.URL.Query().Get("delimiter")
	m.mu.RLock()
	defer m.mu.RUnlock()

	var items []map[string]any
	prefixSet := make(map[string]struct{})

	for _, obj := range m.objects {
		if prefix != "" && !strings.HasPrefix(obj.Name, prefix) {
			continue
		}
		if delimiter != "" {
			rest := strings.TrimPrefix(obj.Name, prefix)
			if idx := strings.Index(rest, delimiter); idx >= 0 {
				prefixSet[prefix+rest[:idx+len(delimiter)]] = struct{}{}
				continue
			}
		}
		items = append(items, m.objectJSON(obj))
	}

	sort.Slice(items, func(i, j int) bool {
		return items[i]["name"].(string) < items[j]["name"].(string)
	})

	prefixes := make([]string, 0, len(prefixSet))
	for p := range prefixSet {
		prefixes = append(prefixes, p)
	}
	sort.Strings(prefixes)

	resp := map[string]any{
		"kind":  "storage#objects",
		"items": items,
	}
	if len(prefixes) > 0 {
		resp["prefixes"] = prefixes
	}
	writeJSON(w, http.StatusOK, resp)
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
	m.serveMedia(w, r, key)
}

func (m *mockGCSServer) serveMedia(w http.ResponseWriter, r *http.Request, key string) {
	m.mu.RLock()
	obj, ok := m.objects[key]
	m.mu.RUnlock()
	if !ok {
		http.NotFound(w, r)
		return
	}

	total := int64(len(obj.Data))
	if rangeHdr := r.Header.Get("Range"); rangeHdr != "" && strings.HasPrefix(rangeHdr, "bytes=") {
		spec := strings.TrimPrefix(rangeHdr, "bytes=")
		startStr, endStr, found := strings.Cut(spec, "-")
		if !found || startStr == "" {
			http.Error(w, "invalid range", http.StatusBadRequest)
			return
		}
		start, err := strconv.ParseInt(startStr, 10, 64)
		if err != nil || start < 0 {
			http.Error(w, "invalid range start", http.StatusBadRequest)
			return
		}
		if total == 0 || start >= total {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		end := total - 1
		if endStr != "" {
			parsedEnd, err := strconv.ParseInt(endStr, 10, 64)
			if err != nil || parsedEnd < start {
				http.Error(w, "invalid range end", http.StatusBadRequest)
				return
			}
			if parsedEnd < end {
				end = parsedEnd
			}
		}

		slice := obj.Data[start : end+1]
		w.Header().Set("Content-Type", obj.ContentType)
		w.Header().Set("Accept-Ranges", "bytes")
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, total))
		w.Header().Set("Content-Length", strconv.FormatInt(int64(len(slice)), 10))
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(slice)
		return
	}

	w.Header().Set("Content-Type", obj.ContentType)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Content-Length", strconv.FormatInt(total, 10))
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

func setupGCSV1Server(t *testing.T) (*httptest.Server, *mockGCSServer, []byte) {
	t.Helper()
	const bucket = "myna-gcs-bucket"
	mockGCS := newMockGCSServer(bucket)
	gcsTS := httptest.NewServer(mockGCS)
	t.Cleanup(gcsTS.Close)

	t.Setenv("STORAGE_EMULATOR_HOST", gcsTS.URL)

	store, err := storage.NewGCSBlobStore(context.Background(), bucket)
	if err != nil {
		t.Fatalf("NewGCSBlobStore failed: %v", err)
	}
	t.Cleanup(func() {
		_ = store.Close()
	})

	authSecret := []byte("gcs-test-auth-secret")
	uploadSecret := []byte("gcs-test-upload-secret")
	reader := func(ctx context.Context, key string) ([]byte, error) {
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

	revocations := auth.NewRevocationChecker(reader, 30*time.Second)
	authenticator := auth.NewHMACAuthenticator(authSecret, revocations)
	handler := api.NewRouter(store, authenticator, uploadSecret)

	apiTS := httptest.NewServer(handler)
	t.Cleanup(apiTS.Close)
	return apiTS, mockGCS, authSecret
}

func TestGCSBlobStoreV1RouterFlow(t *testing.T) {
	apiTS, mockGCS, authSecret := setupGCSV1Server(t)

	tok, err := auth.MintToken(authSecret, auth.Claims{
		Sub: "alice",
		Jti: "gcs-jti-1",
		Iat: time.Now().Unix(),
	})
	if err != nil {
		t.Fatalf("MintToken failed: %v", err)
	}

	// 1. Create vaults and list via delimiter="/" prefixes
	createTestVault(t, apiTS.URL, tok, "default")
	createTestVault(t, apiTS.URL, tok, "personal")

	vaultResp := doV1Request(t, http.MethodGet, apiTS.URL+"/v1/vaults", tok, nil, nil)
	var vaults api.ListVaultsResponse
	if err := json.NewDecoder(vaultResp.Body).Decode(&vaults); err != nil {
		vaultResp.Body.Close()
		t.Fatalf("decode /v1/vaults failed: %v", err)
	}
	vaultResp.Body.Close()
	if len(vaults.Vaults) != 2 || vaults.Vaults[0].ID != "default" || vaults.Vaults[1].ID != "personal" {
		t.Fatalf("unexpected GCS vaults: %+v", vaults.Vaults)
	}

	// 2. Single-PUT with metadata, HEAD, GET, Range (206), List, Delete
	payload := []byte("# GCS Vault Note\n0123456789ABCDEF")
	putResp := doV1Request(t, http.MethodPut, apiTS.URL+"/v1/vaults/default/objects/content?key="+url.QueryEscape("notes/hello.md"),
		tok, bytes.NewReader(payload), map[string]string{
			"Content-Type":     "text/markdown",
			"X-Myna-Mtime-Cli": "1733450000123",
			"X-Myna-Ctime-Cli": "1733400000456",
		})
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("GCS PUT status = %d, want 200", putResp.StatusCode)
	}

	// Verify tenant prefix isolation inside mockGCS
	mockGCS.mu.RLock()
	if _, ok := mockGCS.objects["tenants/alice/vaults/default/notes/hello.md"]; !ok {
		mockGCS.mu.RUnlock()
		t.Fatalf("expected object under tenants/alice/vaults/default/notes/hello.md")
	}
	mockGCS.mu.RUnlock()

	headResp := doV1Request(t, http.MethodHead, apiTS.URL+"/v1/vaults/default/objects?key="+url.QueryEscape("notes/hello.md"), tok, nil, nil)
	headResp.Body.Close()
	if headResp.StatusCode != http.StatusOK || headResp.Header.Get("X-Myna-Mtime-Cli") != "1733450000123" {
		t.Fatalf("GCS HEAD failed: status=%d mtime=%q", headResp.StatusCode, headResp.Header.Get("X-Myna-Mtime-Cli"))
	}

	// Range download -> 206 Partial Content
	rangeResp := doV1Request(t, http.MethodGet, apiTS.URL+"/v1/vaults/default/objects/content?key="+url.QueryEscape("notes/hello.md"),
		tok, nil, map[string]string{"Range": "bytes=17-26"})
	rangeBody, _ := io.ReadAll(rangeResp.Body)
	rangeResp.Body.Close()
	if rangeResp.StatusCode != http.StatusPartialContent {
		t.Fatalf("GCS Range GET status = %d, want 206", rangeResp.StatusCode)
	}
	if string(rangeBody) != "0123456789" {
		t.Fatalf("GCS Range GET body = %q, want %q", rangeBody, "0123456789")
	}
	expectedCR := fmt.Sprintf("bytes 17-26/%d", len(payload))
	if got := rangeResp.Header.Get("Content-Range"); got != expectedCR {
		t.Fatalf("GCS Content-Range = %q, want %q", got, expectedCR)
	}

	// List objects excludes .myna-vault and strips tenant/vault prefix
	listResp := doV1Request(t, http.MethodGet, apiTS.URL+"/v1/vaults/default/objects", tok, nil, nil)
	var objs api.ListObjectsResponse
	_ = json.NewDecoder(listResp.Body).Decode(&objs)
	listResp.Body.Close()
	if len(objs.Objects) != 1 || objs.Objects[0].Key != "notes/hello.md" || objs.Objects[0].MTimeCli != 1733450000123 {
		t.Fatalf("unexpected GCS list objects: %+v", objs.Objects)
	}

	// 3. Chunked upload -> GCS Compose + temp cleanup
	upInit := doV1Request(t, http.MethodPost, apiTS.URL+"/v1/vaults/default/uploads", tok,
		strings.NewReader(`{"key":"big.bin","contentType":"application/octet-stream","mtimeCli":1733450000999}`),
		map[string]string{"Content-Type": "application/json"})
	if upInit.StatusCode != http.StatusCreated {
		upInit.Body.Close()
		t.Fatalf("GCS POST /uploads status = %d", upInit.StatusCode)
	}
	var upRes api.CreateUploadResponse
	_ = json.NewDecoder(upInit.Body).Decode(&upRes)
	upInit.Body.Close()

	p1 := make([]byte, 5*1024*1024)
	p2 := make([]byte, 512*1024)
	_, _ = rand.Read(p1)
	_, _ = rand.Read(p2)

	parts := make([]api.PartInfo, 2)
	for i, data := range [][]byte{p1, p2} {
		pr := doV1Request(t, http.MethodPut, fmt.Sprintf("%s/v1/vaults/default/uploads/%s/parts/%d", apiTS.URL, upRes.UploadID, i+1),
			tok, bytes.NewReader(data), nil)
		if pr.StatusCode != http.StatusOK {
			pr.Body.Close()
			t.Fatalf("GCS part %d status = %d", i+1, pr.StatusCode)
		}
		_ = json.NewDecoder(pr.Body).Decode(&parts[i])
		pr.Body.Close()
	}

	compBytes, _ := json.Marshal(api.CompleteUploadRequest{Parts: parts})
	compResp := doV1Request(t, http.MethodPost, fmt.Sprintf("%s/v1/vaults/default/uploads/%s/complete", apiTS.URL, upRes.UploadID),
		tok, bytes.NewReader(compBytes), map[string]string{"Content-Type": "application/json"})
	var compEntity api.ObjectEntity
	_ = json.NewDecoder(compResp.Body).Decode(&compEntity)
	compResp.Body.Close()
	if compResp.StatusCode != http.StatusOK || compEntity.Key != "big.bin" || compEntity.MTimeCli != 1733450000999 {
		t.Fatalf("GCS complete upload failed: status=%d entity=%+v", compResp.StatusCode, compEntity)
	}

	getBig := doV1Request(t, http.MethodGet, apiTS.URL+"/v1/vaults/default/objects/content?key=big.bin", tok, nil, nil)
	bigData, _ := io.ReadAll(getBig.Body)
	getBig.Body.Close()
	if !bytes.Equal(bigData, append(p1, p2...)) {
		t.Fatalf("GCS composed data mismatch: got %d bytes", len(bigData))
	}

	// Verify temp staged chunks under _uploads/ were cleaned up
	mockGCS.mu.RLock()
	for k := range mockGCS.objects {
		if strings.HasPrefix(k, "_uploads/") {
			mockGCS.mu.RUnlock()
			t.Fatalf("staged GCS upload chunk was not cleaned up: %s", k)
		}
	}
	mockGCS.mu.RUnlock()

	// 4. Abort chunked upload cleans up staged chunks
	abortInit := doV1Request(t, http.MethodPost, apiTS.URL+"/v1/vaults/default/uploads", tok,
		strings.NewReader(`{"key":"aborted.bin"}`), map[string]string{"Content-Type": "application/json"})
	var abortRes api.CreateUploadResponse
	_ = json.NewDecoder(abortInit.Body).Decode(&abortRes)
	abortInit.Body.Close()

	ap := doV1Request(t, http.MethodPut, fmt.Sprintf("%s/v1/vaults/default/uploads/%s/parts/1", apiTS.URL, abortRes.UploadID),
		tok, strings.NewReader("abort-chunk"), nil)
	ap.Body.Close()
	if ap.StatusCode != http.StatusOK {
		t.Fatalf("GCS abort part status = %d", ap.StatusCode)
	}

	abortDel := doV1Request(t, http.MethodDelete, fmt.Sprintf("%s/v1/vaults/default/uploads/%s", apiTS.URL, abortRes.UploadID), tok, nil, nil)
	abortDel.Body.Close()
	if abortDel.StatusCode != http.StatusNoContent {
		t.Fatalf("GCS abort delete status = %d", abortDel.StatusCode)
	}

	mockGCS.mu.RLock()
	for k := range mockGCS.objects {
		if strings.HasPrefix(k, "_uploads/") {
			mockGCS.mu.RUnlock()
			t.Fatalf("aborted GCS upload chunk was not cleaned up: %s", k)
		}
	}
	mockGCS.mu.RUnlock()

	// 5. Idempotent DELETE
	d1 := doV1Request(t, http.MethodDelete, apiTS.URL+"/v1/vaults/default/objects?key="+url.QueryEscape("notes/hello.md"), tok, nil, nil)
	d1.Body.Close()
	d2 := doV1Request(t, http.MethodDelete, apiTS.URL+"/v1/vaults/default/objects?key="+url.QueryEscape("notes/hello.md"), tok, nil, nil)
	d2.Body.Close()
	if d1.StatusCode != http.StatusNoContent || d2.StatusCode != http.StatusNoContent {
		t.Fatalf("GCS delete statuses = (%d, %d), want (204, 204)", d1.StatusCode, d2.StatusCode)
	}
}
