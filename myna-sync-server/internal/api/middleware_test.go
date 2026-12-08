package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
)

func TestResolveClientIP(t *testing.T) {
	makeReq := func(remoteAddr string, headers map[string]string) *http.Request {
		r := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
		r.RemoteAddr = remoteAddr
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		return r
	}

	// Untrusted proxy mode ignores forwarded headers.
	req := makeReq("127.0.0.1:54321", map[string]string{
		"CF-Connecting-IP": "198.51.100.10",
		"X-Forwarded-For":  "203.0.113.1, 10.0.0.1",
		"X-Real-IP":        "192.0.2.5",
	})
	if got := resolveClientIP(req, false); got != "127.0.0.1" {
		t.Fatalf("untrusted resolveClientIP = %q, want 127.0.0.1", got)
	}

	// Trusted proxy mode priority: CF-Connecting-IP > X-Forwarded-For > X-Real-IP > RemoteAddr.
	if got := resolveClientIP(req, true); got != "198.51.100.10" {
		t.Fatalf("trusted CF-Connecting-IP = %q, want 198.51.100.10", got)
	}

	reqXFF := makeReq("127.0.0.1:54321", map[string]string{
		"CF-Connecting-IP": "not-an-ip",
		"X-Forwarded-For":  "invalid, 203.0.113.7, 10.0.0.1",
		"X-Real-IP":        "192.0.2.5",
	})
	if got := resolveClientIP(reqXFF, true); got != "203.0.113.7" {
		t.Fatalf("trusted X-Forwarded-For = %q, want 203.0.113.7", got)
	}

	reqRealIP := makeReq("127.0.0.1:54321", map[string]string{
		"X-Real-IP": "192.0.2.5",
	})
	if got := resolveClientIP(reqRealIP, true); got != "192.0.2.5" {
		t.Fatalf("trusted X-Real-IP = %q, want 192.0.2.5", got)
	}

	reqFallback := makeReq("[::1]:12345", nil)
	if got := resolveClientIP(reqFallback, true); got != "::1" {
		t.Fatalf("trusted RemoteAddr fallback = %q, want ::1", got)
	}
}

func newTestRouterWithOpts(t *testing.T, opts ...RouterOption) (http.Handler, string) {
	t.Helper()
	store, err := storage.NewLocalBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalBlobStore: %v", err)
	}
	secret := []byte("middleware-test-auth-secret")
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
	authenticator := auth.NewHMACAuthenticator(secret, revocations)
	validToken, err := auth.MintToken(secret, auth.Claims{
		Sub: "alice",
		Jti: "jti-1",
		Iat: time.Now().Unix(),
	})
	if err != nil {
		t.Fatalf("MintToken: %v", err)
	}

	handler := NewRouter(store, authenticator, []byte("upload-sec"), opts...)
	return handler, validToken
}

func TestAuthFailureRateLimiter(t *testing.T) {
	handler, validToken := newTestRouterWithOpts(t,
		WithTrustProxyHeaders(true),
		WithAuthFailureRateLimit(60, 2),
	)

	doReq := func(ip, token string, method string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/v1/me", nil)
		r.RemoteAddr = "127.0.0.1:9000"
		if ip != "" {
			r.Header.Set("CF-Connecting-IP", ip)
		}
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}

	// Valid requests from IP1 must never be throttled, even repeated many times.
	for i := 0; i < 10; i++ {
		w := doReq("198.51.100.1", validToken, http.MethodGet)
		if w.Code != http.StatusOK {
			t.Fatalf("valid req %d status = %d, want 200", i, w.Code)
		}
	}

	// Two failed attempts from IP1 exhaust burst=2; third triggers 429 with Retry-After.
	if w := doReq("198.51.100.1", "bad-token", http.MethodGet); w.Code != http.StatusUnauthorized {
		t.Fatalf("fail 1 status = %d, want 401", w.Code)
	}
	if w := doReq("198.51.100.1", "bad-token", http.MethodGet); w.Code != http.StatusUnauthorized {
		t.Fatalf("fail 2 status = %d, want 401", w.Code)
	}
	wBlocked := doReq("198.51.100.1", "bad-token", http.MethodGet)
	if wBlocked.Code != http.StatusTooManyRequests {
		t.Fatalf("fail 3 status = %d, want 429", wBlocked.Code)
	}
	if wBlocked.Header().Get("Retry-After") == "" {
		t.Fatalf("expected Retry-After header on 429 response")
	}

	// OPTIONS preflight is never rate-limited or authenticated.
	wOpt := doReq("198.51.100.1", "", http.MethodOptions)
	if wOpt.Code != http.StatusNoContent {
		t.Fatalf("OPTIONS status = %d, want 204", wOpt.Code)
	}

	// Distinct IP behind the same proxy RemoteAddr is isolated and remains unblocked.
	if w := doReq("198.51.100.2", validToken, http.MethodGet); w.Code != http.StatusOK {
		t.Fatalf("other IP valid status = %d, want 200", w.Code)
	}
}

func TestAccessLoggerPrivacyAndFiltering(t *testing.T) {
	var buf bytes.Buffer
	logger := log.New(&buf, "", 0)

	handler, validToken := newTestRouterWithOpts(t,
		WithTrustProxyHeaders(true),
		WithAuthFailureRateLimit(60, 1),
		WithAccessLogger(logger),
	)

	// 1. GET /_health 200 should be suppressed by default.
	rHealth := httptest.NewRequest(http.MethodGet, "/_health", nil)
	rHealth.RemoteAddr = "127.0.0.1:1111"
	wHealth := httptest.NewRecorder()
	handler.ServeHTTP(wHealth, rHealth)
	if wHealth.Code != http.StatusOK {
		t.Fatalf("health status = %d, want 200", wHealth.Code)
	}
	if buf.Len() != 0 {
		t.Fatalf("expected /_health 200 log suppressed, got %q", buf.String())
	}

	// 2. Authenticated request with sensitive ?key= must NOT log the query string.
	rAuth := httptest.NewRequest(http.MethodHead, "/v1/vaults/default/objects?key=PrivateJournal%2FSecretNote.md", nil)
	rAuth.RemoteAddr = "127.0.0.1:1111"
	rAuth.Header.Set("CF-Connecting-IP", "203.0.113.42")
	rAuth.Header.Set("Authorization", "Bearer "+validToken)
	wAuth := httptest.NewRecorder()
	handler.ServeHTTP(wAuth, rAuth)
	if wAuth.Code != http.StatusNotFound {
		t.Fatalf("HEAD missing object status = %d, want 404", wAuth.Code)
	}

	logOut := buf.String()
	if strings.Contains(logOut, "SecretNote") || strings.Contains(logOut, "PrivateJournal") {
		t.Fatalf("access log leaked query key: %q", logOut)
	}
	if !strings.Contains(logOut, "method=HEAD") ||
		!strings.Contains(logOut, "path=/v1/vaults/default/objects") ||
		!strings.Contains(logOut, "status=404") ||
		!strings.Contains(logOut, "ip=203.0.113.42") ||
		!strings.Contains(logOut, "user=alice") {
		t.Fatalf("access log missing expected fields: %q", logOut)
	}

	// 3. Failed auth logs auth_err=invalid_token, and subsequent 429 logs auth_err=rate_limited.
	buf.Reset()
	rBad := httptest.NewRequest(http.MethodGet, "/v1/me", nil)
	rBad.RemoteAddr = "127.0.0.1:1111"
	rBad.Header.Set("CF-Connecting-IP", "203.0.113.99")
	rBad.Header.Set("Authorization", "Bearer wrong")
	handler.ServeHTTP(httptest.NewRecorder(), rBad)
	if !strings.Contains(buf.String(), "auth_err=invalid_token") {
		t.Fatalf("expected auth_err=invalid_token in log, got %q", buf.String())
	}

	buf.Reset()
	handler.ServeHTTP(httptest.NewRecorder(), rBad)
	if !strings.Contains(buf.String(), "status=429") || !strings.Contains(buf.String(), "auth_err=rate_limited") {
		t.Fatalf("expected status=429 and auth_err=rate_limited in log, got %q", buf.String())
	}
}
