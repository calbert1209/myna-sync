package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestServerListenAddrAndHealthcheckTargetURL(t *testing.T) {
	if got := serverListenAddr("", ""); got != ":8080" {
		t.Fatalf("serverListenAddr(\"\", \"\") = %q, want :8080", got)
	}
	if got := serverListenAddr("127.0.0.1", "9090"); got != "127.0.0.1:9090" {
		t.Fatalf("serverListenAddr(\"127.0.0.1\", \"9090\") = %q, want 127.0.0.1:9090", got)
	}
	if got := serverListenAddr("::1", "8081"); got != "[::1]:8081" {
		t.Fatalf("serverListenAddr(\"::1\", \"8081\") = %q, want [::1]:8081", got)
	}

	cases := []struct {
		bind string
		port string
		want string
	}{
		{"", "", "http://127.0.0.1:8080/_health"},
		{"0.0.0.0", "8080", "http://127.0.0.1:8080/_health"},
		{"::", "8085", "http://127.0.0.1:8085/_health"},
		{"127.0.0.1", "9000", "http://127.0.0.1:9000/_health"},
		{"192.168.1.50", "8080", "http://192.168.1.50:8080/_health"},
		{"::1", "8080", "http://[::1]:8080/_health"},
	}
	for _, tc := range cases {
		if got := healthcheckTargetURL(tc.bind, tc.port); got != tc.want {
			t.Fatalf("healthcheckTargetURL(%q, %q) = %q, want %q", tc.bind, tc.port, got, tc.want)
		}
	}
}

func TestEnvParsers(t *testing.T) {
	t.Setenv("TEST_BOOL_TRUE", "true")
	t.Setenv("TEST_BOOL_BAD", "notabool")
	if !envBool("TEST_BOOL_TRUE", false) {
		t.Fatalf("expected TEST_BOOL_TRUE=true")
	}
	if !envBool("TEST_BOOL_MISSING", true) {
		t.Fatalf("expected default true when missing")
	}
	if envBool("TEST_BOOL_BAD", false) {
		t.Fatalf("expected default false on invalid bool")
	}

	t.Setenv("TEST_INT_ZERO", "0")
	t.Setenv("TEST_INT_BAD", "abc")
	if got := envInt("TEST_INT_ZERO", 20); got != 0 {
		t.Fatalf("envInt zero = %d, want 0", got)
	}
	if got := envInt("TEST_INT_MISSING", 30); got != 30 {
		t.Fatalf("envInt missing = %d, want 30", got)
	}
	if got := envInt("TEST_INT_BAD", 20); got != 20 {
		t.Fatalf("envInt bad = %d, want 20", got)
	}

	t.Setenv("TEST_DUR_VAL", "12h")
	t.Setenv("TEST_DUR_BAD", "forever")
	if got := envDuration("TEST_DUR_VAL", 24*time.Hour); got != 12*time.Hour {
		t.Fatalf("envDuration = %s, want 12h", got)
	}
	if got := envDuration("TEST_DUR_MISSING", 24*time.Hour); got != 24*time.Hour {
		t.Fatalf("envDuration missing = %s, want 24h", got)
	}
	if got := envDuration("TEST_DUR_BAD", 24*time.Hour); got != 24*time.Hour {
		t.Fatalf("envDuration bad = %s, want 24h", got)
	}
}

func TestRunHealthcheck(t *testing.T) {
	okSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	}))
	defer okSrv.Close()

	if err := runHealthcheck(okSrv.URL); err != nil {
		t.Fatalf("runHealthcheck healthy server returned error: %v", err)
	}

	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer badSrv.Close()

	if err := runHealthcheck(badSrv.URL); err == nil {
		t.Fatalf("expected error on 503 response")
	}

	badSrv.Close()
	if err := runHealthcheck(badSrv.URL); err == nil {
		t.Fatalf("expected error on closed/unreachable server")
	}
}
