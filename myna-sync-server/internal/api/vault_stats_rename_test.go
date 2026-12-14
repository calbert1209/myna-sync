package api_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"myna-sync-server/internal/api"
	"myna-sync-server/internal/storage"
)

func TestVaultStatsAndRename(t *testing.T) {
	store, err := storage.NewLocalBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}
	secret := []byte("0123456789abcdef0123456789abcdef")
	rt := api.NewRouter(store, staticAuthenticator{userID: "alice"}, secret)

	// Create two vaults: "work" and "existing"
	for _, id := range []string{"work", "existing"} {
		req := httptest.NewRequest(http.MethodPost, "/v1/vaults", strings.NewReader(`{"id":"`+id+`"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, req)
		if rec.Code != http.StatusCreated {
			t.Fatalf("create %s: status=%d", id, rec.Code)
		}
	}

	// Upload 2 files to "work"
	files := map[string]string{
		"a.md":       "hello",       // 5 bytes
		"sub/b.md":   "world123456", // 11 bytes
	}
	for k, v := range files {
		req := httptest.NewRequest(http.MethodPut, "/v1/vaults/work/objects/content?key="+k, bytes.NewReader([]byte(v)))
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("PUT %s: status=%d body=%s", k, rec.Code, rec.Body.String())
		}
	}

	// GET /v1/vaults/work/stats -> 2 objects, 16 bytes (excluding .myna-vault)
	req := httptest.NewRequest(http.MethodGet, "/v1/vaults/work/stats", nil)
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET stats: status=%d body=%s", rec.Code, rec.Body.String())
	}
	var stats api.VaultStatsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &stats); err != nil {
		t.Fatalf("unmarshal stats: %v", err)
	}
	if stats.ID != "work" || stats.ObjectCount != 2 || stats.TotalBytes != 16 || stats.LastModified == "" {
		t.Fatalf("unexpected stats: %+v", stats)
	}

	// Rename to existing vault -> 409 Conflict, source intact
	req = httptest.NewRequest(http.MethodPost, "/v1/vaults/work/rename", strings.NewReader(`{"newId":"existing"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 on rename to existing, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Rename to "work-renamed" -> 200 OK
	req = httptest.NewRequest(http.MethodPost, "/v1/vaults/work/rename", strings.NewReader(`{"newId":"work-renamed"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on rename, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Old vault should 404 on stats, new vault should have 2 objects & 16 bytes
	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/work/stats", nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for old vault stats, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/work-renamed/stats", nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for renamed vault stats, got %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &stats); err != nil {
		t.Fatalf("unmarshal renamed stats: %v", err)
	}
	if stats.ID != "work-renamed" || stats.ObjectCount != 2 || stats.TotalBytes != 16 {
		t.Fatalf("unexpected renamed stats: %+v", stats)
	}
}
