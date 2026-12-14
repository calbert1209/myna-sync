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

func TestVersionHistoryAndSoftDeleteTrash(t *testing.T) {
	store, err := storage.NewLocalBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}
	secret := []byte("0123456789abcdef0123456789abcdef")
	rt := api.NewRouter(
		store,
		staticAuthenticator{userID: "alice"},
		secret,
		api.WithMaxVersions(2),
		api.WithTrashRetentionDays(30),
	)

	// Create vault
	req := httptest.NewRequest(http.MethodPost, "/v1/vaults", strings.NewReader(`{"id":"notes"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create vault: %d", rec.Code)
	}

	// Put v1, v2, v3, v4 -> maxVersions=2 should keep v2 and v3 in _history
	for _, body := range []string{"v1", "v2", "v3", "v4"} {
		req = httptest.NewRequest(http.MethodPut, "/v1/vaults/notes/objects/content?key=notes/roadmap.md", bytes.NewReader([]byte(body)))
		rec = httptest.NewRecorder()
		rt.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("PUT %s: %d %s", body, rec.Code, rec.Body.String())
		}
	}

	// List objects must only show live object (never _history/ or _trash/)
	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/objects", nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list objects: %d", rec.Code)
	}
	var objs api.ListObjectsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &objs); err != nil {
		t.Fatalf("unmarshal objects: %v", err)
	}
	if len(objs.Objects) != 1 || objs.Objects[0].Key != "notes/roadmap.md" {
		t.Fatalf("unexpected objects listing: %+v", objs.Objects)
	}

	// List versions -> 2 versions (v3, v2)
	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/versions?key=notes/roadmap.md", nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list versions: %d %s", rec.Code, rec.Body.String())
	}
	var vers api.ListVersionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &vers); err != nil {
		t.Fatalf("unmarshal versions: %v", err)
	}
	if len(vers.Versions) != 2 {
		t.Fatalf("expected 2 pruned versions, got %d: %+v", len(vers.Versions), vers.Versions)
	}

	// Download content of newest archived version (v3)
	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/versions/content?key=notes/roadmap.md&versionId="+vers.Versions[0].VersionID, nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "v3" {
		t.Fatalf("get version content: status=%d body=%q", rec.Code, rec.Body.String())
	}

	// Delete object -> moves to _trash/
	req = httptest.NewRequest(http.MethodDelete, "/v1/vaults/notes/objects?key=notes/roadmap.md", nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete object: %d", rec.Code)
	}

	// List trash -> 1 item
	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/trash", nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("list trash: %d", rec.Code)
	}
	var trash api.ListTrashResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &trash); err != nil {
		t.Fatalf("unmarshal trash: %v", err)
	}
	if len(trash.Items) != 1 || trash.Items[0].Key != "notes/roadmap.md" {
		t.Fatalf("unexpected trash items: %+v", trash.Items)
	}

	// Restore from trash -> live object returns with "v4" and trash is empty
	req = httptest.NewRequest(http.MethodPost, "/v1/vaults/notes/trash/restore", strings.NewReader(`{"key":"notes/roadmap.md","trashId":"`+trash.Items[0].TrashID+`"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("restore trash: %d %s", rec.Code, rec.Body.String())
	}

	req = httptest.NewRequest(http.MethodGet, "/v1/vaults/notes/objects/content?key=notes/roadmap.md", nil)
	rec = httptest.NewRecorder()
	rt.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || rec.Body.String() != "v4" {
		t.Fatalf("get restored object: status=%d body=%q", rec.Code, rec.Body.String())
	}
}
