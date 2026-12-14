package api

import (
	"net/http"
	"strings"
)

const (
	corsAllowedMethods = "GET, PUT, POST, DELETE, HEAD, OPTIONS"
	corsAllowedHeaders = "Authorization, Content-Type, Content-Length, Range, Cache-Control, If-None-Match, X-Myna-Mtime-Cli, X-Myna-Ctime-Cli"
	corsExposeHeaders  = "ETag, Content-Length, Content-Type, Content-Range, Accept-Ranges, Last-Modified, X-Myna-Mtime-Cli, X-Myna-Ctime-Cli, X-Myna-Vault-Revision"
	corsMaxAge         = "86400"
)

// WithCORS wraps next with Obsidian-compatible CORS headers and handles OPTIONS preflight requests.
func WithCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Vary", "Origin")

		origin := r.Header.Get("Origin")
		if origin == "" {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			setCommonCORSHeaders(w)
		} else if isAllowedOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			setCommonCORSHeaders(w)
		}

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next.ServeHTTP(w, r)
	})
}

func setCommonCORSHeaders(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Methods", corsAllowedMethods)
	w.Header().Set("Access-Control-Allow-Headers", corsAllowedHeaders)
	w.Header().Set("Access-Control-Expose-Headers", corsExposeHeaders)
	w.Header().Set("Access-Control-Max-Age", corsMaxAge)
}

func isAllowedOrigin(origin string) bool {
	switch origin {
	case "app://obsidian.md", "capacitor://localhost", "http://localhost", "http://127.0.0.1":
		return true
	}
	if port, ok := strings.CutPrefix(origin, "http://localhost:"); ok {
		return isValidPort(port)
	}
	if port, ok := strings.CutPrefix(origin, "http://127.0.0.1:"); ok {
		return isValidPort(port)
	}
	return false
}

func isValidPort(port string) bool {
	if len(port) == 0 || len(port) > 5 {
		return false
	}
	for i := 0; i < len(port); i++ {
		if port[i] < '0' || port[i] > '9' {
			return false
		}
	}
	return true
}
