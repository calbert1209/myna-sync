package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestUploadTokenRoundtripTamperAndExpiry(t *testing.T) {
	secret := []byte("super-secret-upload-key")
	now := time.Unix(1733450000, 0)
	payload := UploadPayload{
		UserID:          "alice",
		VaultID:         "work-vault",
		Key:             "attachments/big.pdf",
		BackendUploadID: "gcs-compose-123",
		ContentType:     "application/pdf",
		MTimeCli:        1733450000123,
		CTimeCli:        1733400000456,
		ExpiresAt:       now.Add(15 * time.Minute).Unix(),
	}

	token, err := SealUploadToken(secret, payload)
	if err != nil {
		t.Fatalf("SealUploadToken failed: %v", err)
	}
	if strings.ContainsAny(token, "+/=") {
		t.Fatalf("token is not URL-safe base64: %q", token)
	}

	got, err := UnsealUploadToken(secret, token, now)
	if err != nil {
		t.Fatalf("UnsealUploadToken failed: %v", err)
	}
	if *got != payload {
		t.Fatalf("roundtrip mismatch: got %+v, want %+v", *got, payload)
	}

	// Wrong secret rejected.
	if _, err := UnsealUploadToken([]byte("wrong-secret"), token, now); !errors.Is(err, ErrInvalidUploadToken) {
		t.Fatalf("expected ErrInvalidUploadToken for wrong secret, got %v", err)
	}

	// Tampered payload rejected.
	parts := strings.Split(token, ".")
	if len(parts) != 2 {
		t.Fatalf("expected 2 token parts, got %d", len(parts))
	}
	tamperedChar := "A"
	if parts[0][0] == 'A' {
		tamperedChar = "B"
	}
	tampered := tamperedChar + parts[0][1:] + "." + parts[1]
	if _, err := UnsealUploadToken(secret, tampered, now); !errors.Is(err, ErrInvalidUploadToken) {
		t.Fatalf("expected ErrInvalidUploadToken for tampered payload, got %v", err)
	}

	// Tampered signature rejected.
	tamperedSig := parts[0] + "." + tamperedChar + parts[1][1:]
	if _, err := UnsealUploadToken(secret, tamperedSig, now); !errors.Is(err, ErrInvalidUploadToken) {
		t.Fatalf("expected ErrInvalidUploadToken for tampered signature, got %v", err)
	}

	// Malformed tokens rejected.
	for _, bad := range []string{"", "nodot", "a.b.c", ".sig", "payload."} {
		if _, err := UnsealUploadToken(secret, bad, now); !errors.Is(err, ErrInvalidUploadToken) {
			t.Fatalf("expected ErrInvalidUploadToken for %q, got %v", bad, err)
		}
	}

	// Expired token rejected at and after ExpiresAt.
	if _, err := UnsealUploadToken(secret, token, time.Unix(payload.ExpiresAt, 0)); !errors.Is(err, ErrExpiredUploadToken) {
		t.Fatalf("expected ErrExpiredUploadToken at exact expiry, got %v", err)
	}
	if _, err := UnsealUploadToken(secret, token, now.Add(time.Hour)); !errors.Is(err, ErrExpiredUploadToken) {
		t.Fatalf("expected ErrExpiredUploadToken past expiry, got %v", err)
	}

	// Empty secret rejected.
	if _, err := SealUploadToken(nil, payload); err == nil {
		t.Fatal("expected error for empty secret in SealUploadToken")
	}
	if _, err := UnsealUploadToken(nil, token, now); err == nil {
		t.Fatal("expected error for empty secret in UnsealUploadToken")
	}
}

func TestValidateVaultID(t *testing.T) {
	valid := []string{
		"default",
		"MyVault_01-test",
		"a",
		strings.Repeat("a", 64),
	}
	for _, id := range valid {
		if err := ValidateVaultID(id); err != nil {
			t.Errorf("ValidateVaultID(%q) unexpected error: %v", id, err)
		}
	}

	invalid := []string{
		"",
		strings.Repeat("a", 65),
		"vault/sub",
		"../vault",
		"vault.name",
		"vault space",
		"vault\n",
		"vault$1",
	}
	for _, id := range invalid {
		if err := ValidateVaultID(id); err == nil {
			t.Errorf("ValidateVaultID(%q) expected error, got nil", id)
		}
	}
}

func TestSanitizeObjectKeyAndTenantPaths(t *testing.T) {
	validKeys := []string{
		"note.md",
		"folder/sub/note.md",
		".obsidian/app.json",
		".myna-vault-backup.md",
		"notes/_system/readme.md",
		"_remotely-save-metadata-on-remote.bin",
	}
	for _, key := range validKeys {
		got, err := SanitizeObjectKey(key)
		if err != nil {
			t.Errorf("SanitizeObjectKey(%q) unexpected error: %v", key, err)
		}
		if got != key {
			t.Errorf("SanitizeObjectKey(%q) = %q, want %q", key, got, key)
		}
	}

	rejectedKeys := []string{
		"",
		"/abs/path.md",
		"../secret.md",
		"notes/../secret.md",
		"..",
		".",
		"./note.md",
		"notes/./note.md",
		"notes//note.md",
		"notes/",
		"notes\\note.md",
		"notes\x00.md",
		"_system",
		"_system/revoked.json",
		"_uploads",
		"_uploads/alice/nonce/part-1",
		".myna-vault",
		".myna-vault/extra",
	}
	for _, key := range rejectedKeys {
		if got, err := SanitizeObjectKey(key); err == nil {
			t.Errorf("SanitizeObjectKey(%q) expected error, got %q", key, got)
		}
	}

	if got := TenantUserVaultsPrefix("alice"); got != "tenants/alice/vaults/" {
		t.Errorf("TenantUserVaultsPrefix = %q", got)
	}
	if got := TenantVaultPrefix("alice", "default"); got != "tenants/alice/vaults/default/" {
		t.Errorf("TenantVaultPrefix = %q", got)
	}

	full, err := TenantObjectKey("alice", "default", "notes/hello.md")
	if err != nil {
		t.Fatalf("TenantObjectKey failed: %v", err)
	}
	if full != "tenants/alice/vaults/default/notes/hello.md" {
		t.Errorf("TenantObjectKey = %q", full)
	}

	if _, err := TenantObjectKey("../bob", "default", "notes/hello.md"); err == nil {
		t.Error("expected TenantObjectKey to reject traversal in userID")
	}
	if _, err := TenantObjectKey("alice", "../bob", "notes/hello.md"); err == nil {
		t.Error("expected TenantObjectKey to reject invalid vaultID")
	}
	if _, err := TenantObjectKey("alice", "default", "../secret"); err == nil {
		t.Error("expected TenantObjectKey to reject invalid key")
	}
}

func TestParseRangeHeader(t *testing.T) {
	tests := []struct {
		name      string
		hdr       string
		totalSize int64
		wantStart int64
		wantEnd   int64
		wantOK    bool
		wantErr   bool
	}{
		{name: "empty header", hdr: "", totalSize: 100, wantOK: false},
		{name: "explicit range", hdr: "bytes=0-9", totalSize: 100, wantStart: 0, wantEnd: 9, wantOK: true},
		{name: "single byte", hdr: "bytes=0-0", totalSize: 1, wantStart: 0, wantEnd: 0, wantOK: true},
		{name: "open ended range", hdr: "bytes=25-", totalSize: 100, wantStart: 25, wantEnd: 99, wantOK: true},
		{name: "clamp end to totalSize-1", hdr: "bytes=50-500", totalSize: 100, wantStart: 50, wantEnd: 99, wantOK: true},
		{name: "start equals totalSize", hdr: "bytes=100-150", totalSize: 100, wantErr: true},
		{name: "start exceeds totalSize", hdr: "bytes=200-", totalSize: 100, wantErr: true},
		{name: "zero byte object", hdr: "bytes=0-0", totalSize: 0, wantErr: true},
		{name: "end before start", hdr: "bytes=20-10", totalSize: 100, wantErr: true},
		{name: "negative start", hdr: "bytes=-10-20", totalSize: 100, wantErr: true},
		{name: "suffix range unsupported", hdr: "bytes=-50", totalSize: 100, wantErr: true},
		{name: "multi range unsupported", hdr: "bytes=0-1,2-3", totalSize: 100, wantErr: true},
		{name: "wrong unit", hdr: "items=0-9", totalSize: 100, wantErr: true},
		{name: "non numeric", hdr: "bytes=a-b", totalSize: 100, wantErr: true},
		{name: "missing dash", hdr: "bytes=10", totalSize: 100, wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			start, end, ok, err := ParseRangeHeader(tc.hdr, tc.totalSize)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("expected error, got start=%d end=%d ok=%v", start, end, ok)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if ok != tc.wantOK || start != tc.wantStart || end != tc.wantEnd {
				t.Fatalf("got (%d, %d, %v), want (%d, %d, %v)", start, end, ok, tc.wantStart, tc.wantEnd, tc.wantOK)
			}
		})
	}
}

func TestWithCORS(t *testing.T) {
	nextCalled := false
	handler := WithCORS(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nextCalled = true
		WriteJSON(w, http.StatusOK, MeResponse{UserID: "alice", MaxFileMB: 100})
	}))

	// Allowed Obsidian origin preflight.
	req := httptest.NewRequest(http.MethodOptions, "/v1/me", nil)
	req.Header.Set("Origin", "app://obsidian.md")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if nextCalled {
		t.Fatal("next handler should not be called on OPTIONS preflight")
	}
	if rec.Code != http.StatusNoContent {
		t.Fatalf("preflight status = %d, want %d", rec.Code, http.StatusNoContent)
	}
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "app://obsidian.md" {
		t.Fatalf("Allow-Origin = %q, want app://obsidian.md", got)
	}
	if got := rec.Header().Get("Vary"); got != "Origin" {
		t.Fatalf("Vary = %q, want Origin", got)
	}
	if got := rec.Header().Get("Access-Control-Max-Age"); got != "86400" {
		t.Fatalf("Max-Age = %q, want 86400", got)
	}
	for _, hdr := range []string{"X-Myna-Mtime-Cli", "X-Myna-Ctime-Cli", "Authorization", "Range"} {
		if !strings.Contains(rec.Header().Get("Access-Control-Allow-Headers"), hdr) {
			t.Errorf("Allow-Headers missing %q", hdr)
		}
	}
	for _, hdr := range []string{"ETag", "Content-Range", "Accept-Ranges", "X-Myna-Mtime-Cli", "X-Myna-Ctime-Cli"} {
		if !strings.Contains(rec.Header().Get("Access-Control-Expose-Headers"), hdr) {
			t.Errorf("Expose-Headers missing %q", hdr)
		}
	}

	// Localhost with port, 127.0.0.1 with port, capacitor, and empty origin.
	originTests := []struct {
		origin string
		want   string
	}{
		{origin: "capacitor://localhost", want: "capacitor://localhost"},
		{origin: "http://localhost", want: "http://localhost"},
		{origin: "http://localhost:5173", want: "http://localhost:5173"},
		{origin: "http://127.0.0.1", want: "http://127.0.0.1"},
		{origin: "http://127.0.0.1:8080", want: "http://127.0.0.1:8080"},
		{origin: "", want: "*"},
		{origin: "https://evil.example.com", want: ""},
		{origin: "http://localhost:evil.com", want: ""},
		{origin: "http://127.0.0.1.evil.com", want: ""},
	}

	for _, tc := range originTests {
		nextCalled = false
		req := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
		if tc.origin != "" {
			req.Header.Set("Origin", tc.origin)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if !nextCalled {
			t.Fatalf("origin %q: expected next handler to run", tc.origin)
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != tc.want {
			t.Errorf("origin %q: Allow-Origin = %q, want %q", tc.origin, got, tc.want)
		}
	}
}

func TestWriteJSONAndWriteError(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteError(rec, http.StatusBadRequest, "bad_request", "invalid vault id")

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusBadRequest)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}

	var got ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("failed to unmarshal ErrorResponse: %v", err)
	}
	if got.Code != "bad_request" || got.Message != "invalid vault id" {
		t.Fatalf("got %+v, want bad_request / invalid vault id", got)
	}
}
