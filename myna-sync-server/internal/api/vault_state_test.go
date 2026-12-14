package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"myna-sync-server/internal/api"
	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
)

type staticAuthenticator struct {
	userID string
}

func (a staticAuthenticator) Authenticate(_ context.Context, _ *http.Request) (*auth.Principal, error) {
	return &auth.Principal{UserID: a.userID, MaxFileMB: 50}, nil
}

func TestVaultRevisionPersistsAcrossInstancesAndSupports304(t *testing.T) {
	store, err := storage.NewLocalBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}
	secret := []byte("0123456789abcdef0123456789abcdef")
	rt1 := api.NewRouter(store, staticAuthenticator{userID: "alice"}, secret)
	rt2 := api.NewRouter(store, staticAuthenticator{userID: "alice"}, secret)

	// 1. Create vault -> revision 1
	req := httptest.NewRequest(http.MethodPost, "/v1/vaults", strings.NewReader(`{"id":"notes"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	rt1.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /v1/vaults status = %d, body = %s", rec.Code, rec.Body.String())
	}

	// 2. GET /v1/vaults/notes/state from rt2 -> revision 1
	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/state", nil)
	rec = httptest.NewRecorder()
	rt2.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET state status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var st api.VaultStateResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("unmarshal state: %v", err)
	}
	if st.Revision != 1 || rec.Header().Get("ETag") != `"1"` {
		t.Fatalf("unexpected state: %+v, etag=%q", st, rec.Header().Get("ETag"))
	}

	// 3. If-None-Match -> 304 on both GET state and HEAD vault
	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/state", nil)
	req.Header.Set("If-None-Match", `"1"`)
	rec = httptest.NewRecorder()
	rt2.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 on GET state, got %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodHead, "/v1/vaults/notes", nil)
	req.Header.Set("If-None-Match", `"1"`)
	rec = httptest.NewRecorder()
	rt1.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 on HEAD vault, got %d", rec.Code)
	}

	// 4. PUT object on rt1 -> bumps revision to 2, visible on rt2
	req = httptest.NewRequest(http.MethodPut, "/v1/vaults/notes/objects/content?key=a.md", bytes.NewReader([]byte("hello")))
	rec = httptest.NewRecorder()
	rt1.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT object status = %d, body = %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/state", nil)
	req.Header.Set("If-None-Match", `"1"`)
	rec = httptest.NewRecorder()
	rt2.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 after PUT, got %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("unmarshal state after PUT: %v", err)
	}
	if st.Revision != 2 {
		t.Fatalf("expected revision 2 after PUT, got %d", st.Revision)
	}

	// 5. DELETE object on rt2 -> bumps revision to 3, visible on rt1
	req = httptest.NewRequest(http.MethodDelete, "/v1/vaults/notes/objects?key=a.md", nil)
	rec = httptest.NewRecorder()
	rt2.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE object status = %d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodHead, "/v1/vaults/notes", nil)
	rec = httptest.NewRecorder()
	rt1.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("X-Myna-Vault-Revision") != "3" {
		t.Fatalf("HEAD after DELETE: status=%d rev=%q", rec.Code, rec.Header().Get("X-Myna-Vault-Revision"))
	}
}
