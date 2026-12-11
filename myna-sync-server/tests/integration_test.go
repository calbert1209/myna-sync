package tests

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"myna-sync-server/internal/api"
	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
)

type testEnv struct {
	server      *httptest.Server
	store       *storage.LocalBlobStore
	revocations *auth.RevocationChecker
	authSecret  []byte
	uploadSec   []byte
}

func setupV1TestServer(t *testing.T) *testEnv {
	t.Helper()
	store, err := storage.NewLocalBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalBlobStore failed: %v", err)
	}

	authSecret := []byte("test-auth-secret-123456")
	uploadSecret := []byte("test-upload-secret-789012")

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

	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	return &testEnv{
		server:      ts,
		store:       store,
		revocations: revocations,
		authSecret:  authSecret,
		uploadSec:   uploadSecret,
	}
}

func (e *testEnv) mintToken(t *testing.T, userID, jti string, maxFileMB int64, exp int64) string {
	t.Helper()
	tok, err := auth.MintToken(e.authSecret, auth.Claims{
		Sub:       userID,
		Jti:       jti,
		Iat:       time.Now().Unix(),
		Exp:       exp,
		MaxFileMB: maxFileMB,
	})
	if err != nil {
		t.Fatalf("MintToken failed: %v", err)
	}
	return tok
}

func doV1Request(t *testing.T, method, rawURL, token string, body io.Reader, headers map[string]string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(method, rawURL, body)
	if err != nil {
		t.Fatalf("NewRequest %s %s failed: %v", method, rawURL, err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do %s %s failed: %v", method, rawURL, err)
	}
	return resp
}

func createTestVault(t *testing.T, baseURL, token, vaultID string) {
	t.Helper()
	payload := fmt.Sprintf(`{"id":%q}`, vaultID)
	resp := doV1Request(t, http.MethodPost, baseURL+"/v1/vaults", token, strings.NewReader(payload), map[string]string{
		"Content-Type": "application/json",
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("POST /v1/vaults status = %d, body = %s", resp.StatusCode, b)
	}
}

func TestHealthEndpoint(t *testing.T) {
	env := setupV1TestServer(t)

	resp, err := http.Get(env.server.URL + "/_health")
	if err != nil {
		t.Fatalf("GET /_health failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /_health status = %d, want 200", resp.StatusCode)
	}
	var body map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode /_health failed: %v", err)
	}
	if body["status"] != "ok" {
		t.Fatalf("unexpected /_health body: %+v", body)
	}
}

func TestV1CORSPreflight(t *testing.T) {
	env := setupV1TestServer(t)

	// Allowed Obsidian origin
	resp := doV1Request(t, http.MethodOptions, env.server.URL+"/v1/vaults/default/objects", "", nil, map[string]string{
		"Origin":                         "app://obsidian.md",
		"Access-Control-Request-Method":  "PUT",
		"Access-Control-Request-Headers": "Authorization, Content-Type, X-Myna-Mtime-Cli",
	})
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("OPTIONS status = %d, want 204", resp.StatusCode)
	}
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "app://obsidian.md" {
		t.Fatalf("Access-Control-Allow-Origin = %q, want %q", got, "app://obsidian.md")
	}
	expose := resp.Header.Get("Access-Control-Expose-Headers")
	for _, want := range []string{"ETag", "Content-Range", "X-Myna-Mtime-Cli", "X-Myna-Ctime-Cli"} {
		if !strings.Contains(expose, want) {
			t.Fatalf("Access-Control-Expose-Headers missing %q: %q", want, expose)
		}
	}

	// Disallowed origin does not receive Allow-Origin
	badResp := doV1Request(t, http.MethodOptions, env.server.URL+"/v1/me", "", nil, map[string]string{
		"Origin": "https://evil.example.com",
	})
	defer badResp.Body.Close()
	if badResp.StatusCode != http.StatusNoContent {
		t.Fatalf("OPTIONS disallowed origin status = %d, want 204", badResp.StatusCode)
	}
	if got := badResp.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("expected empty Access-Control-Allow-Origin for disallowed origin, got %q", got)
	}
}

func TestV1AuthRejectionExpiryAndRevocation(t *testing.T) {
	env := setupV1TestServer(t)

	// 1. Missing Authorization header
	resp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/me", "", nil, nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing auth status = %d, want 401", resp.StatusCode)
	}

	// 2. Wrong secret / invalid token
	badTok, _ := auth.MintToken([]byte("wrong-secret"), auth.Claims{Sub: "alice", Jti: "bad-1", Iat: time.Now().Unix()})
	resp = doV1Request(t, http.MethodGet, env.server.URL+"/v1/me", badTok, nil, nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid token status = %d, want 401", resp.StatusCode)
	}

	// 3. Expired token
	expiredTok := env.mintToken(t, "alice", "exp-1", 0, time.Now().Add(-time.Minute).Unix())
	resp = doV1Request(t, http.MethodGet, env.server.URL+"/v1/me", expiredTok, nil, nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expired token status = %d, want 401", resp.StatusCode)
	}

	// 4. Valid token -> 200, then revoke via _system/revoked.json -> 401
	aliceTok := env.mintToken(t, "alice", "jti-revoke-1", 25, 0)
	resp = doV1Request(t, http.MethodGet, env.server.URL+"/v1/me", aliceTok, nil, nil)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("valid GET /v1/me status = %d, want 200", resp.StatusCode)
	}
	var me api.MeResponse
	if err := json.NewDecoder(resp.Body).Decode(&me); err != nil {
		resp.Body.Close()
		t.Fatalf("decode /v1/me failed: %v", err)
	}
	resp.Body.Close()
	if me.UserID != "alice" || me.MaxFileMB != 25 {
		t.Fatalf("unexpected /v1/me response: %+v", me)
	}

	// Revoke via auth.RunTokenRevoke wired to LocalBlobStore
	reader := func(ctx context.Context, key string) ([]byte, error) {
		rc, _, err := env.store.Get(ctx, key, nil)
		if err != nil {
			if errors.Is(err, storage.ErrBlobNotFound) {
				return nil, auth.ErrNotFound
			}
			return nil, err
		}
		defer rc.Close()
		return io.ReadAll(rc)
	}
	writer := func(ctx context.Context, key string, data []byte) error {
		_, err := env.store.Put(ctx, key, bytes.NewReader(data), int64(len(data)), "application/json", nil)
		return err
	}
	var out bytes.Buffer
	if err := auth.RunTokenRevoke(context.Background(), []string{"--jti", "jti-revoke-1"}, reader, writer, &out); err != nil {
		t.Fatalf("RunTokenRevoke failed: %v", err)
	}
	env.revocations.Invalidate()

	resp = doV1Request(t, http.MethodGet, env.server.URL+"/v1/me", aliceTok, nil, nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked token status = %d, want 401", resp.StatusCode)
	}
	var errEnv api.ErrorResponse
	_ = json.NewDecoder(resp.Body).Decode(&errEnv)
	if errEnv.Code != "token_revoked" {
		t.Fatalf("revoked error code = %q, want %q", errEnv.Code, "token_revoked")
	}
}

func TestV1VaultLifecycleAndHiddenMarker(t *testing.T) {
	env := setupV1TestServer(t)
	tok := env.mintToken(t, "alice", "alice-1", 0, 0)

	// Empty list returns non-nil JSON array []
	resp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults", tok, nil, nil)
	raw, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/vaults status = %d, want 200", resp.StatusCode)
	}
	if !strings.Contains(string(raw), `"vaults":[]`) {
		t.Fatalf("expected non-nil empty vaults array, got: %s", raw)
	}

	// Invalid vault IDs rejected
	for _, badID := range []string{"", "../bad", "a/b", "bad.vault", strings.Repeat("a", 65)} {
		r := doV1Request(t, http.MethodPost, env.server.URL+"/v1/vaults", tok, strings.NewReader(fmt.Sprintf(`{"id":%q}`, badID)), map[string]string{
			"Content-Type": "application/json",
		})
		r.Body.Close()
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("POST /v1/vaults with %q status = %d, want 400", badID, r.StatusCode)
		}
	}

	// Create two vaults
	createTestVault(t, env.server.URL, tok, "default")
	createTestVault(t, env.server.URL, tok, "work_notes-2")

	resp = doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults", tok, nil, nil)
	defer resp.Body.Close()
	var listResp api.ListVaultsResponse
	if err := json.NewDecoder(resp.Body).Decode(&listResp); err != nil {
		t.Fatalf("decode /v1/vaults failed: %v", err)
	}
	if len(listResp.Vaults) != 2 || listResp.Vaults[0].ID != "default" || listResp.Vaults[1].ID != "work_notes-2" {
		t.Fatalf("unexpected vaults: %+v", listResp.Vaults)
	}
	if _, err := time.Parse(time.RFC3339, listResp.Vaults[0].CreatedAt); err != nil {
		t.Fatalf("invalid CreatedAt timestamp %q: %v", listResp.Vaults[0].CreatedAt, err)
	}

	// .myna-vault marker must not appear in GET /v1/vaults/{vaultId}/objects
	objResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/default/objects", tok, nil, nil)
	defer objResp.Body.Close()
	var objs api.ListObjectsResponse
	if err := json.NewDecoder(objResp.Body).Decode(&objs); err != nil {
		t.Fatalf("decode objects failed: %v", err)
	}
	if len(objs.Objects) != 0 {
		t.Fatalf("expected 0 objects (hidden .myna-vault marker), got %+v", objs.Objects)
	}
}

func TestV1SinglePutHeadGetListDeleteAndMetadata(t *testing.T) {
	env := setupV1TestServer(t)
	tok := env.mintToken(t, "alice", "alice-2", 0, 0)
	createTestVault(t, env.server.URL, tok, "default")

	key := "notes/daily note.md"
	escapedKey := url.QueryEscape(key)
	payload := []byte("# Daily Note\nHello Myna Sync!")

	putResp := doV1Request(t, http.MethodPut,
		env.server.URL+"/v1/vaults/default/objects/content?key="+escapedKey,
		tok,
		bytes.NewReader(payload),
		map[string]string{
			"Content-Type":     "text/markdown",
			"X-Myna-Mtime-Cli": "1733450000123",
			"X-Myna-Ctime-Cli": "1733400000456",
		},
	)
	defer putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(putResp.Body)
		t.Fatalf("PUT status = %d, body = %s", putResp.StatusCode, b)
	}
	var putEntity api.ObjectEntity
	if err := json.NewDecoder(putResp.Body).Decode(&putEntity); err != nil {
		t.Fatalf("decode PUT response failed: %v", err)
	}
	if putEntity.Key != key || putEntity.Size != int64(len(payload)) || putEntity.MTimeCli != 1733450000123 || putEntity.CTimeCli != 1733400000456 || putEntity.ETag == "" || putEntity.MTimeSvr == 0 {
		t.Fatalf("unexpected PUT entity: %+v", putEntity)
	}

	// HEAD verification
	headResp := doV1Request(t, http.MethodHead, env.server.URL+"/v1/vaults/default/objects?key="+escapedKey, tok, nil, nil)
	headResp.Body.Close()
	if headResp.StatusCode != http.StatusOK {
		t.Fatalf("HEAD status = %d, want 200", headResp.StatusCode)
	}
	if got := headResp.Header.Get("X-Myna-Mtime-Cli"); got != "1733450000123" {
		t.Fatalf("HEAD X-Myna-Mtime-Cli = %q, want 1733450000123", got)
	}
	if got := headResp.Header.Get("X-Myna-Ctime-Cli"); got != "1733400000456" {
		t.Fatalf("HEAD X-Myna-Ctime-Cli = %q, want 1733400000456", got)
	}
	if got := headResp.Header.Get("ETag"); got != putEntity.ETag {
		t.Fatalf("HEAD ETag = %q, want %q", got, putEntity.ETag)
	}
	if got := headResp.Header.Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("HEAD Accept-Ranges = %q, want bytes", got)
	}

	// GET content verification
	getResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/default/objects/content?key="+escapedKey, tok, nil, nil)
	gotBody, _ := io.ReadAll(getResp.Body)
	getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET content status = %d, want 200", getResp.StatusCode)
	}
	if !bytes.Equal(gotBody, payload) {
		t.Fatalf("GET body = %q, want %q", gotBody, payload)
	}
	if got := getResp.Header.Get("X-Myna-Mtime-Cli"); got != "1733450000123" {
		t.Fatalf("GET X-Myna-Mtime-Cli = %q, want 1733450000123", got)
	}

	// List pagination & prefix filtering
	for _, extraKey := range []string{"notes/a.md", "notes/b.md", "other/c.md"} {
		r := doV1Request(t, http.MethodPut,
			env.server.URL+"/v1/vaults/default/objects/content?key="+url.QueryEscape(extraKey),
			tok, strings.NewReader("data-"+extraKey), nil)
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("PUT %s status = %d", extraKey, r.StatusCode)
		}
	}

	var pagedKeys []string
	cursor := ""
	pages := 0
	for {
		pages++
		u := env.server.URL + "/v1/vaults/default/objects?prefix=notes/&limit=2"
		if cursor != "" {
			u += "&cursor=" + url.QueryEscape(cursor)
		}
		lr := doV1Request(t, http.MethodGet, u, tok, nil, nil)
		var listRes api.ListObjectsResponse
		if err := json.NewDecoder(lr.Body).Decode(&listRes); err != nil {
			lr.Body.Close()
			t.Fatalf("decode list page failed: %v", err)
		}
		lr.Body.Close()
		for _, o := range listRes.Objects {
			pagedKeys = append(pagedKeys, o.Key)
		}
		if !listRes.Truncated {
			break
		}
		cursor = listRes.NextCursor
	}
	if pages != 2 || strings.Join(pagedKeys, ",") != "notes/a.md,notes/b.md,notes/daily note.md" {
		t.Fatalf("unexpected paginated notes/: pages=%d keys=%v", pages, pagedKeys)
	}

	// DELETE & idempotent DELETE
	delResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/default/objects?key="+escapedKey, tok, nil, nil)
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE status = %d, want 204", delResp.StatusCode)
	}
	delResp2 := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/default/objects?key="+escapedKey, tok, nil, nil)
	delResp2.Body.Close()
	if delResp2.StatusCode != http.StatusNoContent {
		t.Fatalf("idempotent DELETE status = %d, want 204", delResp2.StatusCode)
	}

	headAfter := doV1Request(t, http.MethodHead, env.server.URL+"/v1/vaults/default/objects?key="+escapedKey, tok, nil, nil)
	headAfter.Body.Close()
	if headAfter.StatusCode != http.StatusNotFound {
		t.Fatalf("HEAD after delete status = %d, want 404", headAfter.StatusCode)
	}
}

func TestV1RangeDownloads(t *testing.T) {
	env := setupV1TestServer(t)
	tok := env.mintToken(t, "alice", "alice-range", 0, 0)
	createTestVault(t, env.server.URL, tok, "default")

	data := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
	putResp := doV1Request(t, http.MethodPut, env.server.URL+"/v1/vaults/default/objects/content?key=range.bin", tok, bytes.NewReader(data), nil)
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("PUT status = %d", putResp.StatusCode)
	}

	// Closed range
	r1 := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/default/objects/content?key=range.bin", tok, nil, map[string]string{
		"Range": "bytes=5-14",
	})
	b1, _ := io.ReadAll(r1.Body)
	r1.Body.Close()
	if r1.StatusCode != http.StatusPartialContent {
		t.Fatalf("closed range status = %d, want 206", r1.StatusCode)
	}
	if got := r1.Header.Get("Content-Range"); got != "bytes 5-14/36" {
		t.Fatalf("Content-Range = %q, want %q", got, "bytes 5-14/36")
	}
	if string(b1) != "56789ABCDE" {
		t.Fatalf("range body = %q, want %q", b1, "56789ABCDE")
	}

	// Open-ended range
	r2 := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/default/objects/content?key=range.bin", tok, nil, map[string]string{
		"Range": "bytes=30-",
	})
	b2, _ := io.ReadAll(r2.Body)
	r2.Body.Close()
	if r2.StatusCode != http.StatusPartialContent || string(b2) != "UVWXYZ" {
		t.Fatalf("open-ended range status=%d body=%q", r2.StatusCode, b2)
	}

	// Unsatisfiable range -> 416
	r3 := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/default/objects/content?key=range.bin", tok, nil, map[string]string{
		"Range": "bytes=100-200",
	})
	r3.Body.Close()
	if r3.StatusCode != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("unsatisfiable range status = %d, want 416", r3.StatusCode)
	}
	if got := r3.Header.Get("Content-Range"); got != "bytes */36" {
		t.Fatalf("416 Content-Range = %q, want %q", got, "bytes */36")
	}

	// Malformed range -> 400
	r4 := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/default/objects/content?key=range.bin", tok, nil, map[string]string{
		"Range": "items=0-5",
	})
	r4.Body.Close()
	if r4.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed range status = %d, want 400", r4.StatusCode)
	}
}

func TestV1CrossTenantIsolationAndPathTraversal(t *testing.T) {
	env := setupV1TestServer(t)
	aliceTok := env.mintToken(t, "alice", "alice-iso", 0, 0)
	bobTok := env.mintToken(t, "bob", "bob-iso", 0, 0)

	createTestVault(t, env.server.URL, aliceTok, "work")
	putResp := doV1Request(t, http.MethodPut, env.server.URL+"/v1/vaults/work/objects/content?key=secret.md", aliceTok, strings.NewReader("alice-secret"), nil)
	putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		t.Fatalf("alice PUT status = %d", putResp.StatusCode)
	}

	// Bob cannot see Alice's vault
	vResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults", bobTok, nil, nil)
	var vaults api.ListVaultsResponse
	_ = json.NewDecoder(vResp.Body).Decode(&vaults)
	vResp.Body.Close()
	if len(vaults.Vaults) != 0 {
		t.Fatalf("bob saw vaults %+v, want empty", vaults.Vaults)
	}

	// Bob cannot list, head, read, or delete Alice's object
	lResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/work/objects", bobTok, nil, nil)
	var bobObjs api.ListObjectsResponse
	_ = json.NewDecoder(lResp.Body).Decode(&bobObjs)
	lResp.Body.Close()
	if len(bobObjs.Objects) != 0 {
		t.Fatalf("bob saw alice objects: %+v", bobObjs.Objects)
	}

	hResp := doV1Request(t, http.MethodHead, env.server.URL+"/v1/vaults/work/objects?key=secret.md", bobTok, nil, nil)
	hResp.Body.Close()
	if hResp.StatusCode != http.StatusNotFound {
		t.Fatalf("bob HEAD status = %d, want 404", hResp.StatusCode)
	}

	gResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/work/objects/content?key=secret.md", bobTok, nil, nil)
	gResp.Body.Close()
	if gResp.StatusCode != http.StatusNotFound {
		t.Fatalf("bob GET status = %d, want 404", gResp.StatusCode)
	}

	dResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/work/objects?key=secret.md", bobTok, nil, nil)
	dResp.Body.Close()

	// Alice's object is still intact
	aliceGet := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/work/objects/content?key=secret.md", aliceTok, nil, nil)
	aliceBody, _ := io.ReadAll(aliceGet.Body)
	aliceGet.Body.Close()
	if aliceGet.StatusCode != http.StatusOK || string(aliceBody) != "alice-secret" {
		t.Fatalf("alice object corrupted after bob delete: status=%d body=%q", aliceGet.StatusCode, aliceBody)
	}

	// Bob cannot use Alice's uploadId
	upInit := doV1Request(t, http.MethodPost, env.server.URL+"/v1/vaults/work/uploads", aliceTok, strings.NewReader(`{"key":"big.bin"}`), map[string]string{
		"Content-Type": "application/json",
	})
	var createUp api.CreateUploadResponse
	_ = json.NewDecoder(upInit.Body).Decode(&createUp)
	upInit.Body.Close()

	bobPart := doV1Request(t, http.MethodPut, fmt.Sprintf("%s/v1/vaults/work/uploads/%s/parts/1", env.server.URL, createUp.UploadID), bobTok, strings.NewReader("hack"), nil)
	bobPart.Body.Close()
	if bobPart.StatusCode != http.StatusForbidden {
		t.Fatalf("bob using alice uploadId status = %d, want 403", bobPart.StatusCode)
	}

	// Path traversal and reserved key rejections
	badKeys := []string{
		"",
		"../etc/passwd",
		"notes/../../secret",
		"/leading/slash.md",
		"a//b.md",
		"a\\b.md",
		"_system/revoked.json",
		"_uploads/x",
		".myna-vault",
	}
	for _, k := range badKeys {
		u := env.server.URL + "/v1/vaults/work/objects/content?key=" + url.QueryEscape(k)
		r := doV1Request(t, http.MethodPut, u, aliceTok, strings.NewReader("x"), nil)
		r.Body.Close()
		if r.StatusCode != http.StatusBadRequest {
			t.Fatalf("PUT bad key %q status = %d, want 400", k, r.StatusCode)
		}
	}

	badPrefix := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/work/objects?prefix="+url.QueryEscape("../other"), aliceTok, nil, nil)
	badPrefix.Body.Close()
	if badPrefix.StatusCode != http.StatusBadRequest {
		t.Fatalf("GET objects bad prefix status = %d, want 400", badPrefix.StatusCode)
	}
}

func TestV1ChunkedUploadAndMaxFileMB(t *testing.T) {
	env := setupV1TestServer(t)
	tok := env.mintToken(t, "alice", "alice-chunk", 0, 0)
	createTestVault(t, env.server.URL, tok, "default")

	// 1. Concurrent chunked upload > 5 MB
	createResp := doV1Request(t, http.MethodPost, env.server.URL+"/v1/vaults/default/uploads", tok,
		strings.NewReader(`{"key":"attachments/large.bin","contentType":"application/octet-stream","mtimeCli":1733450000111,"ctimeCli":1733400000222}`),
		map[string]string{"Content-Type": "application/json"},
	)
	if createResp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(createResp.Body)
		createResp.Body.Close()
		t.Fatalf("POST /uploads status = %d, body = %s", createResp.StatusCode, b)
	}
	var upRes api.CreateUploadResponse
	_ = json.NewDecoder(createResp.Body).Decode(&upRes)
	createResp.Body.Close()

	part1 := make([]byte, 5*1024*1024)
	part2 := make([]byte, 1*1024*1024)
	_, _ = rand.Read(part1)
	_, _ = rand.Read(part2)

	chunks := [][]byte{part1, part2}
	partsOut := make([]api.PartInfo, len(chunks))
	errs := make([]error, len(chunks))

	var wg sync.WaitGroup
	for i, chunk := range chunks {
		wg.Add(1)
		go func(idx int, data []byte) {
			defer wg.Done()
			partNum := idx + 1
			u := fmt.Sprintf("%s/v1/vaults/default/uploads/%s/parts/%d", env.server.URL, upRes.UploadID, partNum)
			resp := doV1Request(t, http.MethodPut, u, tok, bytes.NewReader(data), nil)
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				b, _ := io.ReadAll(resp.Body)
				errs[idx] = fmt.Errorf("part %d status %d: %s", partNum, resp.StatusCode, b)
				return
			}
			var pi api.PartInfo
			if err := json.NewDecoder(resp.Body).Decode(&pi); err != nil {
				errs[idx] = err
				return
			}
			partsOut[idx] = pi
		}(i, chunk)
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatalf("chunk upload failed: %v", err)
		}
	}

	completeBody, _ := json.Marshal(api.CompleteUploadRequest{Parts: partsOut})
	compResp := doV1Request(t, http.MethodPost, fmt.Sprintf("%s/v1/vaults/default/uploads/%s/complete", env.server.URL, upRes.UploadID), tok, bytes.NewReader(completeBody), map[string]string{
		"Content-Type": "application/json",
	})
	defer compResp.Body.Close()
	if compResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(compResp.Body)
		t.Fatalf("POST /complete status = %d, body = %s", compResp.StatusCode, b)
	}
	var entity api.ObjectEntity
	if err := json.NewDecoder(compResp.Body).Decode(&entity); err != nil {
		t.Fatalf("decode complete response failed: %v", err)
	}
	if entity.Key != "attachments/large.bin" || entity.Size != int64(len(part1)+len(part2)) || entity.MTimeCli != 1733450000111 || entity.CTimeCli != 1733400000222 {
		t.Fatalf("unexpected completed entity: %+v", entity)
	}

	// Verify assembled bytes
	getResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/default/objects/content?key="+url.QueryEscape("attachments/large.bin"), tok, nil, nil)
	gotData, _ := io.ReadAll(getResp.Body)
	getResp.Body.Close()
	expected := append(part1, part2...)
	if !bytes.Equal(gotData, expected) {
		t.Fatalf("assembled payload mismatch: got %d bytes, want %d bytes", len(gotData), len(expected))
	}

	// 2. Abort chunked upload
	abortInit := doV1Request(t, http.MethodPost, env.server.URL+"/v1/vaults/default/uploads", tok,
		strings.NewReader(`{"key":"aborted.bin"}`), map[string]string{"Content-Type": "application/json"})
	var abortRes api.CreateUploadResponse
	_ = json.NewDecoder(abortInit.Body).Decode(&abortRes)
	abortInit.Body.Close()

	pResp := doV1Request(t, http.MethodPut, fmt.Sprintf("%s/v1/vaults/default/uploads/%s/parts/1", env.server.URL, abortRes.UploadID), tok, strings.NewReader("temp"), nil)
	pResp.Body.Close()
	if pResp.StatusCode != http.StatusOK {
		t.Fatalf("abort test part upload status = %d", pResp.StatusCode)
	}

	delUp := doV1Request(t, http.MethodDelete, fmt.Sprintf("%s/v1/vaults/default/uploads/%s", env.server.URL, abortRes.UploadID), tok, nil, nil)
	delUp.Body.Close()
	if delUp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE /uploads status = %d, want 204", delUp.StatusCode)
	}

	// 3. MaxFileMB enforcement -> 413
	limitedTok := env.mintToken(t, "alice", "alice-limit", 1, 0)
	tooBig := make([]byte, 1*1024*1024+1)
	overResp := doV1Request(t, http.MethodPut, env.server.URL+"/v1/vaults/default/objects/content?key=too-big.bin", limitedTok, bytes.NewReader(tooBig), nil)
	overResp.Body.Close()
	if overResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("PUT exceeding MaxFileMB status = %d, want 413", overResp.StatusCode)
	}
}

func TestV1DeleteVaultLifecycleAndValidation(t *testing.T) {
	env := setupV1TestServer(t)
	tok := env.mintToken(t, "alice", "alice-del-1", 0, 0)

	// Unauthenticated request -> 401
	unauthResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/work", "", nil, nil)
	unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated DELETE /v1/vaults/work status = %d, want 401", unauthResp.StatusCode)
	}

	// Invalid vault ID -> 400
	badResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/bad.vault", tok, nil, nil)
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("DELETE invalid vaultId status = %d, want 400", badResp.StatusCode)
	}

	// Idempotent on non-existent vault -> 204
	missingResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/nonexistent", tok, nil, nil)
	missingResp.Body.Close()
	if missingResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE non-existent vault status = %d, want 204", missingResp.StatusCode)
	}

	// Create vault and populate objects
	createTestVault(t, env.server.URL, tok, "work")
	for _, key := range []string{"note.md", "dir/sub.md"} {
		putResp := doV1Request(t, http.MethodPut, env.server.URL+"/v1/vaults/work/objects/content?key="+url.QueryEscape(key), tok, strings.NewReader("hello "+key), nil)
		putResp.Body.Close()
		if putResp.StatusCode != http.StatusOK && putResp.StatusCode != http.StatusCreated {
			t.Fatalf("PUT %s status = %d", key, putResp.StatusCode)
		}
	}

	// Delete vault -> 204
	delResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/work", tok, nil, nil)
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE /v1/vaults/work status = %d, want 204", delResp.StatusCode)
	}

	// GET /v1/vaults no longer lists deleted vault
	listVaultsResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults", tok, nil, nil)
	defer listVaultsResp.Body.Close()
	var vaultsRes api.ListVaultsResponse
	if err := json.NewDecoder(listVaultsResp.Body).Decode(&vaultsRes); err != nil {
		t.Fatalf("decode /v1/vaults failed: %v", err)
	}
	if len(vaultsRes.Vaults) != 0 {
		t.Fatalf("expected 0 vaults after deletion, got %+v", vaultsRes.Vaults)
	}

	// GET /v1/vaults/work/objects returns 0 objects
	objResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/work/objects", tok, nil, nil)
	defer objResp.Body.Close()
	var objs api.ListObjectsResponse
	if err := json.NewDecoder(objResp.Body).Decode(&objs); err != nil {
		t.Fatalf("decode /objects failed: %v", err)
	}
	if len(objs.Objects) != 0 {
		t.Fatalf("expected 0 objects after vault deletion, got %+v", objs.Objects)
	}

	// Second delete is idempotent -> 204
	delAgainResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/work", tok, nil, nil)
	delAgainResp.Body.Close()
	if delAgainResp.StatusCode != http.StatusNoContent {
		t.Fatalf("second DELETE /v1/vaults/work status = %d, want 204", delAgainResp.StatusCode)
	}
}

func TestV1DeleteVaultSiblingAndTenantIsolation(t *testing.T) {
	env := setupV1TestServer(t)
	aliceTok := env.mintToken(t, "alice", "alice-iso", 0, 0)
	bobTok := env.mintToken(t, "bob", "bob-iso", 0, 0)

	for _, vault := range []string{"work", "work-2", "work_archive"} {
		createTestVault(t, env.server.URL, aliceTok, vault)
		putResp := doV1Request(t, http.MethodPut, env.server.URL+"/v1/vaults/"+vault+"/objects/content?key=file.md", aliceTok, strings.NewReader("alice-"+vault), nil)
		putResp.Body.Close()
		if putResp.StatusCode != http.StatusOK && putResp.StatusCode != http.StatusCreated {
			t.Fatalf("alice PUT %s status = %d", vault, putResp.StatusCode)
		}
	}

	createTestVault(t, env.server.URL, bobTok, "work")
	bobPut := doV1Request(t, http.MethodPut, env.server.URL+"/v1/vaults/work/objects/content?key=file.md", bobTok, strings.NewReader("bob-work"), nil)
	bobPut.Body.Close()
	if bobPut.StatusCode != http.StatusOK && bobPut.StatusCode != http.StatusCreated {
		t.Fatalf("bob PUT work status = %d", bobPut.StatusCode)
	}

	// Alice deletes only "work"
	delResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/work", aliceTok, nil, nil)
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE /v1/vaults/work status = %d, want 204", delResp.StatusCode)
	}

	// Alice's sibling vaults remain intact
	aliceVaultsResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults", aliceTok, nil, nil)
	defer aliceVaultsResp.Body.Close()
	var aliceVaults api.ListVaultsResponse
	if err := json.NewDecoder(aliceVaultsResp.Body).Decode(&aliceVaults); err != nil {
		t.Fatalf("decode alice vaults failed: %v", err)
	}
	if len(aliceVaults.Vaults) != 2 || aliceVaults.Vaults[0].ID != "work-2" || aliceVaults.Vaults[1].ID != "work_archive" {
		t.Fatalf("expected alice vaults [work-2, work_archive], got %+v", aliceVaults.Vaults)
	}
	for _, sibling := range []string{"work-2", "work_archive"} {
		getResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/"+sibling+"/objects/content?key=file.md", aliceTok, nil, nil)
		body, _ := io.ReadAll(getResp.Body)
		getResp.Body.Close()
		if getResp.StatusCode != http.StatusOK || string(body) != "alice-"+sibling {
			t.Fatalf("sibling %s corrupted: status=%d body=%q", sibling, getResp.StatusCode, body)
		}
	}

	// Bob's "work" vault remains intact
	bobGet := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults/work/objects/content?key=file.md", bobTok, nil, nil)
	bobBody, _ := io.ReadAll(bobGet.Body)
	bobGet.Body.Close()
	if bobGet.StatusCode != http.StatusOK || string(bobBody) != "bob-work" {
		t.Fatalf("bob work vault corrupted: status=%d body=%q", bobGet.StatusCode, bobBody)
	}
}

func TestV1DeleteVaultPaginationBeyondLimit(t *testing.T) {
	env := setupV1TestServer(t)
	tok := env.mintToken(t, "alice", "alice-bulk", 0, 0)

	createTestVault(t, env.server.URL, tok, "bulk")
	prefix := api.TenantVaultPrefix("alice", "bulk")
	ctx := context.Background()
	const totalObjects = 1050
	for i := 0; i < totalObjects; i++ {
		key := fmt.Sprintf("%snotes/item-%04d.md", prefix, i)
		if _, err := env.store.Put(ctx, key, strings.NewReader("x"), 1, "text/markdown", nil); err != nil {
			t.Fatalf("seed object %d failed: %v", i, err)
		}
	}

	delResp := doV1Request(t, http.MethodDelete, env.server.URL+"/v1/vaults/bulk", tok, nil, nil)
	delResp.Body.Close()
	if delResp.StatusCode != http.StatusNoContent {
		t.Fatalf("DELETE /v1/vaults/bulk status = %d, want 204", delResp.StatusCode)
	}

	listRes, err := env.store.List(ctx, storage.ListOptions{Prefix: prefix, Limit: 100})
	if err != nil {
		t.Fatalf("store.List failed: %v", err)
	}
	if len(listRes.Blobs) != 0 {
		t.Fatalf("expected 0 remaining blobs under %q, got %d", prefix, len(listRes.Blobs))
	}

	vaultsResp := doV1Request(t, http.MethodGet, env.server.URL+"/v1/vaults", tok, nil, nil)
	defer vaultsResp.Body.Close()
	var vaults api.ListVaultsResponse
	if err := json.NewDecoder(vaultsResp.Body).Decode(&vaults); err != nil {
		t.Fatalf("decode /v1/vaults failed: %v", err)
	}
	if len(vaults.Vaults) != 0 {
		t.Fatalf("expected 0 vaults after bulk delete, got %+v", vaults.Vaults)
	}
}
