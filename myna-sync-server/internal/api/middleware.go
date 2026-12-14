package api

import (
	"context"
	"log"
	"math"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

type logMetaContextKeyType int

const logMetaContextKey logMetaContextKeyType = 0

type requestLogMeta struct {
	userID  string
	authErr string
}

func requestLogMetaFromContext(ctx context.Context) *requestLogMeta {
	m, _ := ctx.Value(logMetaContextKey).(*requestLogMeta)
	return m
}

type routerConfig struct {
	trustProxyHeaders  bool
	authFailRate       int
	authFailBurst      int
	accessLogger       *log.Logger
	logHealthchecks    bool
	trashRetentionDays *int
	maxVersions        *int
}

// RouterOption configures optional HTTP hardening and observability behavior on NewRouter.
type RouterOption func(*routerConfig)

// WithTrustProxyHeaders enables extracting client IPs from CF-Connecting-IP, X-Forwarded-For, and X-Real-IP.
func WithTrustProxyHeaders(enabled bool) RouterOption {
	return func(c *routerConfig) {
		c.trustProxyHeaders = enabled
	}
}

// WithAuthFailureRateLimit limits repeated failed authentication attempts per client IP.
// Setting ratePerMin <= 0 or burst <= 0 disables rate limiting.
func WithAuthFailureRateLimit(ratePerMin int, burst int) RouterOption {
	return func(c *routerConfig) {
		c.authFailRate = ratePerMin
		c.authFailBurst = burst
	}
}

// WithAccessLogger enables privacy-preserving structured request and auth-failure logging.
func WithAccessLogger(logger *log.Logger) RouterOption {
	return func(c *routerConfig) {
		c.accessLogger = logger
	}
}

// WithLogHealthchecks controls whether successful 200 OK GET /_health probes are logged.
func WithLogHealthchecks(enabled bool) RouterOption {
	return func(c *routerConfig) {
		c.logHealthchecks = enabled
	}
}

// WithTrashRetentionDays sets the retention period (in days) for _trash/ objects.
func WithTrashRetentionDays(days int) RouterOption {
	return func(c *routerConfig) {
		c.trashRetentionDays = &days
	}
}

// WithMaxVersions sets the maximum number of _history/ snapshots retained per object key.
func WithMaxVersions(max int) RouterOption {
	return func(c *routerConfig) {
		c.maxVersions = &max
	}
}

// resolveClientIP determines the caller IP, optionally trusting reverse-proxy / tunnel headers.
func resolveClientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if ip := parseIPHeader(r.Header.Get("CF-Connecting-IP")); ip != "" {
			return ip
		}
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			for _, part := range strings.Split(xff, ",") {
				if ip := parseIPHeader(part); ip != "" {
					return ip
				}
			}
		}
		if ip := parseIPHeader(r.Header.Get("X-Real-IP")); ip != "" {
			return ip
		}
	}

	raw := strings.TrimSpace(r.RemoteAddr)
	if raw == "" {
		return "unknown"
	}
	if host, _, err := net.SplitHostPort(raw); err == nil {
		if ip := parseIPHeader(host); ip != "" {
			return ip
		}
		if host != "" {
			return host
		}
	}
	if ip := parseIPHeader(raw); ip != "" {
		return ip
	}
	return raw
}

func parseIPHeader(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	addr, err := netip.ParseAddr(trimmed)
	if err != nil {
		return ""
	}
	return addr.Unmap().String()
}

type failBucket struct {
	tokens     float64
	lastRefill time.Time
	lastSeen   time.Time
}

type authFailureLimiter struct {
	mu          sync.Mutex
	ratePerMin  int
	burst       int
	entries     map[string]*failBucket
	checkCount  uint64
	staleMaxAge time.Duration
}

func newAuthFailureLimiter(ratePerMin, burst int) *authFailureLimiter {
	if ratePerMin <= 0 || burst <= 0 {
		return nil
	}
	return &authFailureLimiter{
		ratePerMin:  ratePerMin,
		burst:       burst,
		entries:     make(map[string]*failBucket),
		staleMaxAge: 15 * time.Minute,
	}
}

func (l *authFailureLimiter) allow(ip string, now time.Time) (bool, time.Duration) {
	if l == nil {
		return true, 0
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	l.maybeEvictLocked(now)

	entry, ok := l.entries[ip]
	if !ok {
		return true, 0
	}

	l.refillLocked(entry, now)
	entry.lastSeen = now

	if entry.tokens >= 1.0 {
		return true, 0
	}

	needed := 1.0 - entry.tokens
	tokensPerSec := float64(l.ratePerMin) / 60.0
	seconds := math.Ceil(needed / tokensPerSec)
	if seconds < 1 {
		seconds = 1
	}
	return false, time.Duration(seconds) * time.Second
}

func (l *authFailureLimiter) recordFailure(ip string, now time.Time) {
	if l == nil {
		return
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	l.maybeEvictLocked(now)

	entry, ok := l.entries[ip]
	if !ok {
		entry = &failBucket{
			tokens:     float64(l.burst),
			lastRefill: now,
			lastSeen:   now,
		}
		l.entries[ip] = entry
	} else {
		l.refillLocked(entry, now)
		entry.lastSeen = now
	}

	entry.tokens -= 1.0
	if entry.tokens < 0 {
		entry.tokens = 0
	}
}

func (l *authFailureLimiter) refillLocked(entry *failBucket, now time.Time) {
	elapsed := now.Sub(entry.lastRefill)
	if elapsed <= 0 {
		return
	}
	added := elapsed.Minutes() * float64(l.ratePerMin)
	entry.tokens += added
	if entry.tokens > float64(l.burst) {
		entry.tokens = float64(l.burst)
	}
	entry.lastRefill = now
}

func (l *authFailureLimiter) maybeEvictLocked(now time.Time) {
	l.checkCount++
	if l.checkCount%256 != 0 && len(l.entries) <= 1024 {
		return
	}
	for ip, entry := range l.entries {
		if now.Sub(entry.lastSeen) > l.staleMaxAge {
			delete(l.entries, ip)
		}
	}
}

type statusResponseWriter struct {
	http.ResponseWriter
	status int
	bytes  int64
}

func (w *statusResponseWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusResponseWriter) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	n, err := w.ResponseWriter.Write(p)
	w.bytes += int64(n)
	return n, err
}

func (w *statusResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func withAccessLogging(logger *log.Logger, trustProxy, logHealthchecks bool, now func() time.Time, next http.Handler) http.Handler {
	if logger == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := now()
		meta := &requestLogMeta{}
		r = r.WithContext(context.WithValue(r.Context(), logMetaContextKey, meta))

		rec := &statusResponseWriter{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)

		if r.URL.Path == "/_health" && rec.status == http.StatusOK && !logHealthchecks {
			return
		}

		clientIP := resolveClientIP(r, trustProxy)
		dur := now().Sub(start).Round(time.Microsecond)

		// Log only r.URL.Path (never RawQuery / ?key=...) to avoid leaking private note paths.
		var extra string
		switch {
		case meta.userID != "":
			extra = " user=" + meta.userID
		case meta.authErr != "":
			extra = " auth_err=" + meta.authErr
		}

		logger.Printf("http_request method=%s path=%s status=%d bytes=%d dur=%s ip=%s%s",
			r.Method, r.URL.Path, rec.status, rec.bytes, dur, clientIP, extra)
	})
}
