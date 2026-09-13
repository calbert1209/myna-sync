package server

import "net/http"

func SetupCORS(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if origin == "" {
		origin = "*"
	}
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Set("Access-Control-Allow-Methods", "GET, PUT, POST, DELETE, HEAD, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, Content-Length, x-amz-date, x-amz-content-sha256, x-amz-user-agent, cache-control, x-amz-meta-mtime, x-amz-meta-ctime, x-amz-meta-modification_time")
	w.Header().Set("Access-Control-Expose-Headers", "ETag, Content-Length, Content-Type, Date, x-amz-meta-mtime, x-amz-meta-ctime, x-amz-meta-modification_time, x-amz-request-id")
}

