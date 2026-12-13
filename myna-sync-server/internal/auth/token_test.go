package auth

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var testSecret = []byte("super-secret-signing-key-32bytes!")

func TestMintAndVerifyLongLivedToken(t *testing.T) {
	now := time.Unix(1733450000, 0)
	claims := Claims{
		Sub:       "alice_01-dev",
		Jti:       "tok-long-1",
		Iat:       now.Unix(),
		Exp:       0,
		MaxFileMB: 100,
	}

	tok, err := MintToken(testSecret, claims)
	if err != nil {
		t.Fatalf("MintToken failed: %v", err)
	}
	if !strings.HasPrefix(tok, "ms1.") {
		t.Fatalf("expected ms1. prefix, got %q", tok)
	}

	// Verify far in the future because Exp == 0 means non-expiring.
	got, err := VerifyToken(testSecret, tok, now.Add(10*365*24*time.Hour))
	if err != nil {
		t.Fatalf("VerifyToken failed: %v", err)
	}
	if *got != claims {
		t.Fatalf("claims mismatch: got %+v want %+v", *got, claims)
	}
}

func TestMintAndVerifyTimeLimitedToken(t *testing.T) {
	now := time.Unix(1733450000, 0)
	claims := Claims{
		Sub: "bob",
		Jti: "tok-exp-1",
		Iat: now.Unix(),
		Exp: now.Add(time.Hour).Unix(),
	}

	tok, err := MintToken(testSecret, claims)
	if err != nil {
		t.Fatalf("MintToken failed: %v", err)
	}

	if _, err := VerifyToken(testSecret, tok, now.Add(59*time.Minute)); err != nil {
		t.Fatalf("expected valid token before expiry, got %v", err)
	}

	if _, err := VerifyToken(testSecret, tok, now.Add(time.Hour)); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("expected ErrTokenExpired at exp boundary, got %v", err)
	}
	if _, err := VerifyToken(testSecret, tok, now.Add(2*time.Hour)); !errors.Is(err, ErrTokenExpired) {
		t.Fatalf("expected ErrTokenExpired after exp, got %v", err)
	}
}

func TestVerifyTokenRejectsTamperingAndInvalidFormat(t *testing.T) {
	now := time.Unix(1733450000, 0)
	tok, err := MintToken(testSecret, Claims{
		Sub: "alice",
		Jti: "tok-1",
		Iat: now.Unix(),
	})
	if err != nil {
		t.Fatalf("MintToken failed: %v", err)
	}
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		t.Fatalf("unexpected token parts: %d", len(parts))
	}

	// Tamper payload (change sub from alice to mallory).
	tamperedPayload := base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"mallory","jti":"tok-1","iat":1733450000}`))
	tamperedPayloadTok := parts[0] + "." + tamperedPayload + "." + parts[2]
	if _, err := VerifyToken(testSecret, tamperedPayloadTok, now); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("expected ErrInvalidToken for tampered payload, got %v", err)
	}

	// Tamper signature.
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode sig: %v", err)
	}
	sigBytes[0] ^= 0xff
	tamperedSigTok := parts[0] + "." + parts[1] + "." + base64.RawURLEncoding.EncodeToString(sigBytes)
	if _, err := VerifyToken(testSecret, tamperedSigTok, now); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("expected ErrInvalidToken for tampered sig, got %v", err)
	}

	// Wrong secret.
	if _, err := VerifyToken([]byte("different-secret"), tok, now); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("expected ErrInvalidToken for wrong secret, got %v", err)
	}

	// Malformed formats.
	badTokens := []string{
		"",
		"ms1",
		"ms1.abc",
		"ms2." + parts[1] + "." + parts[2],
		"ms1.." + parts[2],
		"ms1." + parts[1] + ".",
		"ms1." + parts[1] + "." + parts[2] + ".extra",
		"ms1.not-valid-base64!.abc",
	}
	for _, bad := range badTokens {
		if _, err := VerifyToken(testSecret, bad, now); !errors.Is(err, ErrInvalidToken) {
			t.Fatalf("token %q: expected ErrInvalidToken, got %v", bad, err)
		}
	}
}

func TestSubAndJtiValidation(t *testing.T) {
	invalidSubs := []string{
		"",
		"alice/bob",
		"../admin",
		"alice bob",
		"alice@example.com",
		"alice\n",
		strings.Repeat("a", 65),
	}
	for _, sub := range invalidSubs {
		_, err := MintToken(testSecret, Claims{Sub: sub, Jti: "jti-1", Iat: 100})
		if !errors.Is(err, ErrInvalidToken) {
			t.Fatalf("sub %q: expected ErrInvalidToken, got %v", sub, err)
		}
	}

	if _, err := MintToken(testSecret, Claims{Sub: strings.Repeat("a", 64), Jti: "jti-1", Iat: 100}); err != nil {
		t.Fatalf("64-char sub should be valid, got %v", err)
	}

	if _, err := MintToken(testSecret, Claims{Sub: "alice", Jti: "", Iat: 100}); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("empty jti should fail with ErrInvalidToken, got %v", err)
	}

	// VerifyToken also enforces sub/jti even if signed directly.
	badClaimsJSON := []byte(`{"sub":"bad/sub","jti":"j1","iat":100}`)
	encPayload := base64.RawURLEncoding.EncodeToString(badClaimsJSON)
	signingInput := "ms1." + encPayload
	badSig := base64.RawURLEncoding.EncodeToString(computeMAC(testSecret, signingInput))
	if _, err := VerifyToken(testSecret, signingInput+"."+badSig, time.Unix(100, 0)); !errors.Is(err, ErrInvalidToken) {
		t.Fatalf("VerifyToken should reject invalid sub even with valid MAC, got %v", err)
	}
}

func TestHMACAuthenticatorHeaderAndRevocation(t *testing.T) {
	now := time.Unix(1733450000, 0)
	tok, err := MintToken(testSecret, Claims{
		Sub:       "alice",
		Jti:       "tok-auth-1",
		Iat:       now.Unix(),
		MaxFileMB: 50,
	})
	if err != nil {
		t.Fatalf("MintToken: %v", err)
	}

	// Without revocation checker.
	authNoRev := NewHMACAuthenticator(testSecret, nil)
	authNoRev.now = func() time.Time { return now }

	// Missing Authorization header.
	reqMissing := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
	if _, err := authNoRev.Authenticate(context.Background(), reqMissing); !errors.Is(err, ErrMissingAuth) {
		t.Fatalf("expected ErrMissingAuth, got %v", err)
	}

	// Non-Bearer headers.
	for _, hdr := range []string{"Basic dXNlcjpwYXNz", "Bearer", "Bearer   ", "Token " + tok, "Bearer " + tok + " extra"} {
		req := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
		req.Header.Set("Authorization", hdr)
		if _, err := authNoRev.Authenticate(context.Background(), req); !errors.Is(err, ErrInvalidToken) {
			t.Fatalf("header %q: expected ErrInvalidToken, got %v", hdr, err)
		}
	}

	// Case-insensitive Bearer scheme.
	reqOK := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
	reqOK.Header.Set("Authorization", "bearer "+tok)
	p, err := authNoRev.Authenticate(context.Background(), reqOK)
	if err != nil {
		t.Fatalf("expected valid auth, got %v", err)
	}
	if p.UserID != "alice" || p.TokenID != "tok-auth-1" || p.MaxFileMB != 50 {
		t.Fatalf("unexpected principal: %+v", p)
	}

	// With revocation checker.
	reader := func(_ context.Context, key string) ([]byte, error) {
		if key != RevokedListKey {
			return nil, fmt.Errorf("unexpected key: %s", key)
		}
		return []byte(`{"revoked":[{"jti":"tok-auth-1","revokedAt":"2026-12-06T00:00:00Z"}]}`), nil
	}
	rc := NewRevocationChecker(reader, 30*time.Second)
	authWithRev := NewHMACAuthenticator(testSecret, rc)
	authWithRev.now = func() time.Time { return now }

	reqRevoked := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
	reqRevoked.Header.Set("Authorization", "Bearer "+tok)
	if _, err := authWithRev.Authenticate(context.Background(), reqRevoked); !errors.Is(err, ErrTokenRevoked) {
		t.Fatalf("expected ErrTokenRevoked, got %v", err)
	}
}

func TestRevocationCheckerMissingFileAndCachingTTL(t *testing.T) {
	ctx := context.Background()

	// Missing file via os.ErrNotExist or ErrNotFound is treated as empty revoked set.
	for _, missingErr := range []error{os.ErrNotExist, ErrNotFound} {
		var calls atomic.Int32
		rc := NewRevocationChecker(func(context.Context, string) ([]byte, error) {
			calls.Add(1)
			return nil, missingErr
		}, 10*time.Second)

		revoked, err := rc.IsRevoked(ctx, "tok-1")
		if err != nil {
			t.Fatalf("missingErr %v: unexpected err %v", missingErr, err)
		}
		if revoked {
			t.Fatalf("missingErr %v: expected false", missingErr)
		}
		// Second call within TTL hits cache.
		revoked, err = rc.IsRevoked(ctx, "tok-2")
		if err != nil || revoked {
			t.Fatalf("cached check failed: revoked=%v err=%v", revoked, err)
		}
		if calls.Load() != 1 {
			t.Fatalf("expected 1 reader call due to cache, got %d", calls.Load())
		}
	}

	// Controlled clock for TTL expiry and refresh.
	current := time.Unix(1733450000, 0)
	var mu sync.Mutex
	payload := []byte(`{"revoked":[{"jti":"tok-a","revokedAt":"2026-12-06T00:00:00Z"}]}`)
	var readCount atomic.Int32

	rc := NewRevocationChecker(func(context.Context, string) ([]byte, error) {
		readCount.Add(1)
		mu.Lock()
		defer mu.Unlock()
		return bytes.Clone(payload), nil
	}, 30*time.Second)
	rc.now = func() time.Time { return current }

	// First lookup populates cache.
	if rev, err := rc.IsRevoked(ctx, "tok-a"); err != nil || !rev {
		t.Fatalf("expected tok-a revoked, got rev=%v err=%v", rev, err)
	}
	if rev, err := rc.IsRevoked(ctx, "tok-b"); err != nil || rev {
		t.Fatalf("expected tok-b not revoked, got rev=%v err=%v", rev, err)
	}
	if readCount.Load() != 1 {
		t.Fatalf("expected 1 read within TTL, got %d", readCount.Load())
	}

	// Update backing object while still within TTL -> cache should still be served.
	mu.Lock()
	payload = []byte(`{"revoked":[{"jti":"tok-a","revokedAt":"2026-12-06T00:00:00Z"},{"jti":"tok-b","revokedAt":"2026-12-06T00:00:10Z"}]}`)
	mu.Unlock()

	current = current.Add(29 * time.Second)
	if rev, err := rc.IsRevoked(ctx, "tok-b"); err != nil || rev {
		t.Fatalf("expected cached tok-b=false before TTL expiry, got rev=%v err=%v", rev, err)
	}
	if readCount.Load() != 1 {
		t.Fatalf("expected still 1 read before TTL expiry, got %d", readCount.Load())
	}

	// Advance past TTL -> refresh picks up tok-b.
	current = current.Add(2 * time.Second)
	if rev, err := rc.IsRevoked(ctx, "tok-b"); err != nil || !rev {
		t.Fatalf("expected tok-b=true after TTL expiry, got rev=%v err=%v", rev, err)
	}
	if readCount.Load() != 2 {
		t.Fatalf("expected 2 reads after TTL expiry, got %d", readCount.Load())
	}

	// Invalidate forces immediate refresh on next call.
	mu.Lock()
	payload = []byte(`{"revoked":[{"jti":"tok-c","revokedAt":"2026-12-06T00:01:00Z"}]}`)
	mu.Unlock()
	rc.Invalidate()
	if rev, err := rc.IsRevoked(ctx, "tok-c"); err != nil || !rev {
		t.Fatalf("expected tok-c=true after Invalidate, got rev=%v err=%v", rev, err)
	}
	if readCount.Load() != 3 {
		t.Fatalf("expected 3 reads after Invalidate, got %d", readCount.Load())
	}
}

func TestRevocationCheckerDefaultTTLAndConcurrency(t *testing.T) {
	rcDefault := NewRevocationChecker(nil, 0)
	if rcDefault.ttl != 30*time.Second {
		t.Fatalf("expected default 30s TTL, got %v", rcDefault.ttl)
	}

	var readCount atomic.Int32
	rc := NewRevocationChecker(func(context.Context, string) ([]byte, error) {
		readCount.Add(1)
		time.Sleep(15 * time.Millisecond)
		return []byte(`{"revoked":[{"jti":"tok-x","revokedAt":"2026-12-06T00:00:00Z"}]}`), nil
	}, 5*time.Second)

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rev, err := rc.IsRevoked(context.Background(), "tok-x")
			if err != nil || !rev {
				t.Errorf("concurrent IsRevoked failed: rev=%v err=%v", rev, err)
			}
		}()
	}
	wg.Wait()

	if readCount.Load() != 1 {
		t.Fatalf("expected single serialized refresh across concurrent callers, got %d", readCount.Load())
	}
}

func TestRunTokenMint(t *testing.T) {
	var stdout bytes.Buffer
	err := RunTokenMint([]string{"--user", "dev-test", "--max-file-mb", "25", "--ttl", "720h"}, testSecret, &stdout)
	if err != nil {
		t.Fatalf("RunTokenMint failed: %v", err)
	}

	out := stdout.String()
	if !strings.HasSuffix(out, "\n") {
		t.Fatalf("expected trailing newline, got %q", out)
	}
	lines := strings.Split(strings.TrimSuffix(out, "\n"), "\n")
	if len(lines) != 1 {
		t.Fatalf("expected exactly one line on stdout, got %d (%q)", len(lines), out)
	}
	token := lines[0]

	claims, err := VerifyToken(testSecret, token, time.Now())
	if err != nil {
		t.Fatalf("VerifyToken on minted token failed: %v", err)
	}
	if claims.Sub != "dev-test" {
		t.Fatalf("sub = %q, want dev-test", claims.Sub)
	}
	if claims.MaxFileMB != 25 {
		t.Fatalf("maxFileMB = %d, want 25", claims.MaxFileMB)
	}
	if claims.Jti == "" {
		t.Fatal("expected non-empty jti")
	}
	if claims.Exp == 0 {
		t.Fatal("expected non-zero exp when --ttl=720h")
	}

	// Default ttl=0 produces non-expiring token.
	stdout.Reset()
	if err := RunTokenMint([]string{"--user", "dev-long"}, testSecret, &stdout); err != nil {
		t.Fatalf("RunTokenMint long-lived failed: %v", err)
	}
	longTok := strings.TrimSuffix(stdout.String(), "\n")
	longClaims, err := VerifyToken(testSecret, longTok, time.Now().Add(100*365*24*time.Hour))
	if err != nil {
		t.Fatalf("VerifyToken long-lived failed: %v", err)
	}
	if longClaims.Exp != 0 {
		t.Fatalf("expected Exp == 0 for default ttl, got %d", longClaims.Exp)
	}
	if longClaims.Jti == claims.Jti {
		t.Fatalf("expected unique jti per invocation, got %q", longClaims.Jti)
	}

	// Error cases.
	stdout.Reset()
	if err := RunTokenMint([]string{}, testSecret, &stdout); err == nil {
		t.Fatal("expected error when --user missing")
	}
	if err := RunTokenMint([]string{"--user", "dev-test", "--ttl", "-1h"}, testSecret, &stdout); err == nil {
		t.Fatal("expected error for negative --ttl")
	}
}

func TestRunTokenRevoke(t *testing.T) {
	ctx := context.Background()
	store := make(map[string][]byte)

	read := func(_ context.Context, key string) ([]byte, error) {
		data, ok := store[key]
		if !ok {
			return nil, ErrNotFound
		}
		return bytes.Clone(data), nil
	}
	writeCalls := 0
	write := func(_ context.Context, key string, data []byte) error {
		writeCalls++
		store[key] = bytes.Clone(data)
		return nil
	}

	// First revoke when _system/revoked.json does not exist yet.
	var stdout bytes.Buffer
	if err := RunTokenRevoke(ctx, []string{"--jti", "jti-1"}, read, write, &stdout); err != nil {
		t.Fatalf("first RunTokenRevoke failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "jti-1") {
		t.Fatalf("expected confirmation mentioning jti-1, got %q", stdout.String())
	}
	if writeCalls != 1 {
		t.Fatalf("expected 1 write, got %d", writeCalls)
	}

	// Revoke same jti again (idempotent).
	stdout.Reset()
	if err := RunTokenRevoke(ctx, []string{"--jti", "jti-1"}, read, write, &stdout); err != nil {
		t.Fatalf("idempotent RunTokenRevoke failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "jti-1") {
		t.Fatalf("expected confirmation on idempotent revoke, got %q", stdout.String())
	}

	// Revoke a second jti.
	stdout.Reset()
	if err := RunTokenRevoke(ctx, []string{"--jti", "jti-2"}, read, write, &stdout); err != nil {
		t.Fatalf("second RunTokenRevoke failed: %v", err)
	}

	var list RevokedList
	if err := json.Unmarshal(store[RevokedListKey], &list); err != nil {
		t.Fatalf("unmarshal stored revoked list: %v", err)
	}
	if len(list.Revoked) != 2 {
		t.Fatalf("expected 2 entries, got %d: %+v", len(list.Revoked), list.Revoked)
	}
	if list.Revoked[0].JTI != "jti-1" || list.Revoked[1].JTI != "jti-2" {
		t.Fatalf("unexpected entries: %+v", list.Revoked)
	}
	for _, entry := range list.Revoked {
		if _, err := time.Parse(time.RFC3339, entry.RevokedAt); err != nil {
			t.Fatalf("expected RFC3339 revokedAt for %q, got %q (%v)", entry.JTI, entry.RevokedAt, err)
		}
	}

	// Missing --jti and --token fails.
	stdout.Reset()
	if err := RunTokenRevoke(ctx, []string{}, read, write, &stdout); err == nil {
		t.Fatal("expected error when both --jti and --token are missing")
	}

	// Mutual exclusivity of --jti and --token.
	stdout.Reset()
	if err := RunTokenRevoke(ctx, []string{"--jti", "jti-1", "--token", "ms1.abc.def"}, read, write, &stdout); err == nil {
		t.Fatal("expected error when both --jti and --token are provided")
	}

	// Revoke an expired token by --token without requiring MYNA_AUTH_SECRET.
	secret := []byte("super-secret-signing-key-32bytes!!")
	expiredTok, err := MintToken(secret, Claims{
		Sub:       "bob",
		Jti:       "jti-expired-tok",
		Iat:       time.Now().Add(-2 * time.Hour).Unix(),
		Exp:       time.Now().Add(-1 * time.Hour).Unix(),
		MaxFileMB: 25,
	})
	if err != nil {
		t.Fatalf("MintToken expired: %v", err)
	}
	stdout.Reset()
	if err := RunTokenRevoke(ctx, []string{"--token", expiredTok}, read, write, &stdout); err != nil {
		t.Fatalf("RunTokenRevoke --token failed: %v", err)
	}
	if !strings.Contains(stdout.String(), "jti-expired-tok") {
		t.Fatalf("expected confirmation mentioning jti-expired-tok, got %q", stdout.String())
	}
	if err := json.Unmarshal(store[RevokedListKey], &list); err != nil {
		t.Fatalf("unmarshal stored revoked list: %v", err)
	}
	if len(list.Revoked) != 3 || list.Revoked[2].JTI != "jti-expired-tok" {
		t.Fatalf("expected jti-expired-tok in revoked list, got %+v", list.Revoked)
	}
}

func TestRunTokenInspect(t *testing.T) {
	secret := []byte("super-secret-signing-key-32bytes!!")
	otherSecret := []byte("different-secret-key-32bytes-long!")

	tok, err := MintToken(secret, Claims{
		Sub:       "alice",
		Jti:       "jti-inspect-1",
		Iat:       1700000000,
		MaxFileMB: 50,
	})
	if err != nil {
		t.Fatalf("MintToken: %v", err)
	}

	// Valid signature with --token.
	var stdout bytes.Buffer
	if err := RunTokenInspect([]string{"--token", tok}, secret, &stdout); err != nil {
		t.Fatalf("RunTokenInspect valid failed: %v", err)
	}
	var out TokenInspectOutput
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal inspect output: %v", err)
	}
	if out.UserID != "alice" || out.JTI != "jti-inspect-1" || out.ExpiresAt != "never" || out.Expired || out.MaxFileMB != 50 {
		t.Fatalf("unexpected inspect output: %+v", out)
	}
	if out.SignatureValid == nil || !*out.SignatureValid || out.SignatureStatus != "valid" {
		t.Fatalf("expected valid signature status, got %+v", out)
	}

	// Invalid signature with wrong secret.
	stdout.Reset()
	if err := RunTokenInspect([]string{tok}, otherSecret, &stdout); err != nil {
		t.Fatalf("RunTokenInspect wrong secret failed: %v", err)
	}
	out = TokenInspectOutput{}
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal inspect output: %v", err)
	}
	if out.SignatureValid == nil || *out.SignatureValid || out.SignatureStatus != "invalid" {
		t.Fatalf("expected invalid signature status, got %+v", out)
	}

	// Unset secret warns/marks unverified without failing.
	stdout.Reset()
	if err := RunTokenInspect([]string{tok}, nil, &stdout); err != nil {
		t.Fatalf("RunTokenInspect unset secret failed: %v", err)
	}
	out = TokenInspectOutput{}
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal inspect output: %v", err)
	}
	if out.SignatureValid != nil || !strings.Contains(out.SignatureStatus, "unverified") {
		t.Fatalf("expected unverified signature status, got %+v", out)
	}

	// --no-verify skips verification even when secret is provided.
	stdout.Reset()
	if err := RunTokenInspect([]string{"--no-verify", tok}, otherSecret, &stdout); err != nil {
		t.Fatalf("RunTokenInspect --no-verify failed: %v", err)
	}
	out = TokenInspectOutput{}
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil {
		t.Fatalf("unmarshal inspect output: %v", err)
	}
	if out.SignatureValid != nil || out.SignatureStatus != "unverified" {
		t.Fatalf("expected unverified status with --no-verify, got %+v", out)
	}
}
