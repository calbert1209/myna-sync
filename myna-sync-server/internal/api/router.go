package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
)

const (
	defaultListLimit  = 1000
	maxListLimit      = 1000
	maxChunkSizeBytes = 5 * 1024 * 1024
	maxJSONBodyBytes  = 1 * 1024 * 1024
	uploadTokenTTL    = 24 * time.Hour
)

type contextKey int

const principalContextKey contextKey = iota

type router struct {
	store         storage.BlobStore
	authenticator auth.Authenticator
	uploadSecret  []byte
	now           func() time.Time
}

// NewRouter constructs the /v1 HTTP handler backed by store and authenticator.
func NewRouter(store storage.BlobStore, authenticator auth.Authenticator, uploadSecret []byte, opts ...RouterOption) http.Handler {
	var cfg routerConfig
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}

	rt := &router{
		store:         store,
		authenticator: authenticator,
		uploadSecret:  bytes.Clone(uploadSecret),
		now:           time.Now,
	}
	limiter := newAuthFailureLimiter(cfg.authFailRate, cfg.authFailBurst)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /_health", rt.handleHealth)
	mux.HandleFunc("GET /v1/me", rt.handleMe)
	mux.HandleFunc("GET /v1/vaults", rt.handleListVaults)
	mux.HandleFunc("POST /v1/vaults", rt.handleCreateVault)
	mux.HandleFunc("DELETE /v1/vaults/{vaultId}", rt.handleDeleteVault)
	mux.HandleFunc("GET /v1/vaults/{vaultId}/objects", rt.handleListObjects)
	mux.HandleFunc("HEAD /v1/vaults/{vaultId}/objects", rt.handleHeadObject)
	mux.HandleFunc("DELETE /v1/vaults/{vaultId}/objects", rt.handleDeleteObject)
	mux.HandleFunc("GET /v1/vaults/{vaultId}/objects/content", rt.handleGetObjectContent)
	mux.HandleFunc("PUT /v1/vaults/{vaultId}/objects/content", rt.handlePutObjectContent)
	mux.HandleFunc("POST /v1/vaults/{vaultId}/uploads", rt.handleCreateUpload)
	mux.HandleFunc("PUT /v1/vaults/{vaultId}/uploads/{uploadId}/parts/{partNumber}", rt.handleUploadPart)
	mux.HandleFunc("POST /v1/vaults/{vaultId}/uploads/{uploadId}/complete", rt.handleCompleteUpload)
	mux.HandleFunc("DELETE /v1/vaults/{vaultId}/uploads/{uploadId}", rt.handleAbortUpload)

	core := WithCORS(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/") || r.URL.Path == "/v1" {
			clientIP := resolveClientIP(r, cfg.trustProxyHeaders)
			if limiter != nil {
				if allowed, retryAfter := limiter.allow(clientIP, rt.now()); !allowed {
					if meta := requestLogMetaFromContext(r.Context()); meta != nil {
						meta.authErr = "rate_limited"
					}
					secs := int(math.Ceil(retryAfter.Seconds()))
					if secs < 1 {
						secs = 1
					}
					w.Header().Set("Retry-After", strconv.Itoa(secs))
					WriteError(w, http.StatusTooManyRequests, "rate_limited", "too many failed authentication attempts")
					return
				}
			}

			principal, authErrCode, isAuthFailure, ok := rt.authenticateRequest(w, r)
			if !ok {
				if meta := requestLogMetaFromContext(r.Context()); meta != nil {
					meta.authErr = authErrCode
				}
				if limiter != nil && isAuthFailure {
					limiter.recordFailure(clientIP, rt.now())
				}
				return
			}
			if meta := requestLogMetaFromContext(r.Context()); meta != nil {
				meta.userID = principal.UserID
			}
			r = r.WithContext(context.WithValue(r.Context(), principalContextKey, principal))
		}
		mux.ServeHTTP(w, r)
	}))

	return withAccessLogging(cfg.accessLogger, cfg.trustProxyHeaders, cfg.logHealthchecks, rt.now, core)
}

func (rt *router) authenticateRequest(w http.ResponseWriter, r *http.Request) (*auth.Principal, string, bool, bool) {
	if rt.authenticator == nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "authenticator not configured")
		return nil, "internal_error", false, false
	}

	principal, err := rt.authenticator.Authenticate(r.Context(), r)
	if err != nil {
		switch {
		case errors.Is(err, auth.ErrMissingAuth):
			WriteError(w, http.StatusUnauthorized, "unauthorized", "missing authorization")
			return nil, "unauthorized", true, false
		case errors.Is(err, auth.ErrInvalidToken):
			WriteError(w, http.StatusUnauthorized, "invalid_token", "invalid token")
			return nil, "invalid_token", true, false
		case errors.Is(err, auth.ErrTokenExpired):
			WriteError(w, http.StatusUnauthorized, "token_expired", "token expired")
			return nil, "token_expired", true, false
		case errors.Is(err, auth.ErrTokenRevoked):
			WriteError(w, http.StatusUnauthorized, "token_revoked", "token revoked")
			return nil, "token_revoked", true, false
		default:
			WriteError(w, http.StatusInternalServerError, "internal_error", "authentication failed")
			return nil, "internal_error", false, false
		}
	}
	if principal == nil {
		WriteError(w, http.StatusUnauthorized, "unauthorized", "missing principal")
		return nil, "unauthorized", true, false
	}
	return principal, "", false, true
}

func principalFromContext(ctx context.Context) *auth.Principal {
	p, _ := ctx.Value(principalContextKey).(*auth.Principal)
	return p
}

func (rt *router) handleHealth(w http.ResponseWriter, _ *http.Request) {
	WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (rt *router) handleMe(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	WriteJSON(w, http.StatusOK, MeResponse{
		UserID:    p.UserID,
		MaxFileMB: p.MaxFileMB,
	})
}

func (rt *router) handleListVaults(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	userPrefix := TenantUserVaultsPrefix(p.UserID)

	prefixes, err := rt.store.ListPrefixes(r.Context(), userPrefix)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to list vaults")
		return
	}

	vaults := make([]VaultInfo, 0, len(prefixes))
	fallbackTime := rt.now().UTC().Format(time.RFC3339)

	for _, prefix := range prefixes {
		slug := strings.TrimSuffix(strings.TrimPrefix(prefix, userPrefix), "/")
		if err := ValidateVaultID(slug); err != nil {
			continue
		}

		createdAt := fallbackTime
		markerKey := TenantVaultPrefix(p.UserID, slug) + VaultMarkerName
		if info, err := rt.store.Stat(r.Context(), markerKey); err == nil && !info.LastModified.IsZero() {
			createdAt = info.LastModified.UTC().Format(time.RFC3339)
		}

		vaults = append(vaults, VaultInfo{
			ID:        slug,
			CreatedAt: createdAt,
		})
	}

	WriteJSON(w, http.StatusOK, ListVaultsResponse{Vaults: vaults})
}

func (rt *router) handleCreateVault(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())

	var req CreateVaultRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		WriteError(w, http.StatusBadRequest, "bad_request", "invalid JSON request body")
		return
	}

	if err := ValidateVaultID(req.ID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	markerKey := TenantVaultPrefix(p.UserID, req.ID) + VaultMarkerName
	info, err := rt.store.Put(r.Context(), markerKey, strings.NewReader("{}"), 2, "application/json", nil)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to create vault")
		return
	}

	createdAt := rt.now().UTC()
	if info != nil && !info.LastModified.IsZero() {
		createdAt = info.LastModified.UTC()
	}

	WriteJSON(w, http.StatusCreated, VaultInfo{
		ID:        req.ID,
		CreatedAt: createdAt.Format(time.RFC3339),
	})
}

func (rt *router) handleDeleteVault(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	vaultPrefix := TenantVaultPrefix(p.UserID, vaultID)
	cursor := ""
	for {
		res, err := rt.store.List(r.Context(), storage.ListOptions{
			Prefix: vaultPrefix,
			Cursor: cursor,
			Limit:  defaultListLimit,
		})
		if err != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to list vault objects")
			return
		}
		for _, blob := range res.Blobs {
			if !strings.HasPrefix(blob.Key, vaultPrefix) {
				continue
			}
			if err := rt.store.Delete(r.Context(), blob.Key); err != nil {
				WriteError(w, http.StatusInternalServerError, "internal_error", "failed to delete vault object")
				return
			}
		}
		if !res.Truncated || res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}

	w.WriteHeader(http.StatusNoContent)
}

func (rt *router) handleListObjects(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	q := r.URL.Query()
	cursor := q.Get("cursor")

	limit := defaultListLimit
	if limitStr := q.Get("limit"); limitStr != "" {
		parsed, err := strconv.Atoi(limitStr)
		if err != nil || parsed <= 0 {
			WriteError(w, http.StatusBadRequest, "bad_request", "limit must be a positive integer")
			return
		}
		if parsed > maxListLimit {
			parsed = maxListLimit
		}
		limit = parsed
	}

	subPrefix := q.Get("prefix")
	if subPrefix != "" {
		if err := validateListPrefix(subPrefix); err != nil {
			WriteError(w, http.StatusBadRequest, "invalid_object_key", "invalid prefix")
			return
		}
	}

	vaultPrefix := TenantVaultPrefix(p.UserID, vaultID)
	res, err := rt.store.List(r.Context(), storage.ListOptions{
		Prefix: vaultPrefix + subPrefix,
		Cursor: cursor,
		Limit:  limit,
	})
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to list objects")
		return
	}

	objects := make([]ObjectEntity, 0, len(res.Blobs))
	for _, blob := range res.Blobs {
		if !strings.HasPrefix(blob.Key, vaultPrefix) {
			continue
		}
		relKey := strings.TrimPrefix(blob.Key, vaultPrefix)
		if relKey == VaultMarkerName || strings.HasSuffix(relKey, "/"+VaultMarkerName) {
			continue
		}
		objects = append(objects, blobInfoToObjectEntity(relKey, &blob))
	}

	WriteJSON(w, http.StatusOK, ListObjectsResponse{
		Objects:    objects,
		NextCursor: res.NextCursor,
		Truncated:  res.Truncated,
	})
}

func (rt *router) handleHeadObject(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	rawKey := r.URL.Query().Get("key")

	fullKey, _, err := resolveTenantKey(p.UserID, vaultID, rawKey)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	info, err := rt.store.Stat(r.Context(), fullKey)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		return
	}

	setObjectResponseHeaders(w, info)
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size, 10))
	w.WriteHeader(http.StatusOK)
}

func (rt *router) handleGetObjectContent(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	rawKey := r.URL.Query().Get("key")

	fullKey, _, err := resolveTenantKey(p.UserID, vaultID, rawKey)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	var byteRange *storage.ByteRange
	if rangeHdr := r.Header.Get("Range"); rangeHdr != "" {
		statInfo, err := rt.store.Stat(r.Context(), fullKey)
		if err != nil {
			if errors.Is(err, storage.ErrBlobNotFound) {
				WriteError(w, http.StatusNotFound, "not_found", "object not found")
				return
			}
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to stat object")
			return
		}

		start, end, ok, err := ParseRangeHeader(rangeHdr, statInfo.Size)
		if err != nil {
			if errors.Is(err, ErrRangeNotSatisfiable) {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", statInfo.Size))
				WriteError(w, http.StatusRequestedRangeNotSatisfiable, "range_not_satisfiable", "requested range not satisfiable")
				return
			}
			WriteError(w, http.StatusBadRequest, "invalid_range", "invalid range header")
			return
		}
		if ok {
			byteRange = &storage.ByteRange{Start: start, End: end}
		}
	}

	rc, info, err := rt.store.Get(r.Context(), fullKey, byteRange)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			WriteError(w, http.StatusNotFound, "not_found", "object not found")
			return
		}
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to get object")
		return
	}
	defer rc.Close()

	setObjectResponseHeaders(w, info)
	if byteRange != nil {
		partLen := byteRange.End - byteRange.Start + 1
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", byteRange.Start, byteRange.End, info.Size))
		w.Header().Set("Content-Length", strconv.FormatInt(partLen, 10))
		w.WriteHeader(http.StatusPartialContent)
	} else {
		w.Header().Set("Content-Length", strconv.FormatInt(info.Size, 10))
		w.WriteHeader(http.StatusOK)
	}

	_, _ = io.Copy(w, rc)
}

func (rt *router) handlePutObjectContent(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	rawKey := r.URL.Query().Get("key")

	fullKey, sanitizedKey, err := resolveTenantKey(p.UserID, vaultID, rawKey)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	meta, err := parseTimestampHeaders(r)
	if err != nil {
		WriteError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}

	var body io.Reader = r.Body
	contentLength := r.ContentLength
	if p.MaxFileMB > 0 {
		maxBytes := p.MaxFileMB * 1024 * 1024
		if contentLength > maxBytes {
			WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "object exceeds maxFileMB limit")
			return
		}
		body = http.MaxBytesReader(w, r.Body, maxBytes)
	}

	contentType := r.Header.Get("Content-Type")
	if contentType == "" {
		contentType = "application/octet-stream"
	}

	info, err := rt.store.Put(r.Context(), fullKey, body, contentLength, contentType, meta)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "object exceeds maxFileMB limit")
			return
		}
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to store object")
		return
	}

	WriteJSON(w, http.StatusOK, blobInfoToObjectEntity(sanitizedKey, info))
}

func (rt *router) handleDeleteObject(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	rawKey := r.URL.Query().Get("key")

	fullKey, _, err := resolveTenantKey(p.UserID, vaultID, rawKey)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	if err := rt.store.Delete(r.Context(), fullKey); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to delete object")
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

func (rt *router) handleCreateUpload(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	var req CreateUploadRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		WriteError(w, http.StatusBadRequest, "bad_request", "invalid JSON request body")
		return
	}

	fullKey, sanitizedKey, err := resolveTenantKey(p.UserID, vaultID, req.Key)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	contentType := req.ContentType
	if contentType == "" {
		contentType = "application/octet-stream"
	}

	meta := timestampsToMeta(req.MTimeCli, req.CTimeCli)
	backendUploadID, err := rt.store.CreateChunkedUpload(r.Context(), fullKey, contentType, meta)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to initialize chunked upload")
		return
	}

	sealed, err := SealUploadToken(rt.uploadSecret, UploadPayload{
		UserID:          p.UserID,
		VaultID:         vaultID,
		Key:             sanitizedKey,
		BackendUploadID: backendUploadID,
		ContentType:     contentType,
		MTimeCli:        req.MTimeCli,
		CTimeCli:        req.CTimeCli,
		ExpiresAt:       rt.now().Add(uploadTokenTTL).Unix(),
	})
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to seal upload token")
		return
	}

	WriteJSON(w, http.StatusCreated, CreateUploadResponse{UploadID: sealed})
}

func (rt *router) handleUploadPart(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	uploadID := r.PathValue("uploadId")
	partStr := r.PathValue("partNumber")

	payload, ok := rt.unsealAuthorizedUpload(w, p, vaultID, uploadID)
	if !ok {
		return
	}

	partNumber, err := strconv.Atoi(partStr)
	if err != nil || partNumber < 1 {
		WriteError(w, http.StatusBadRequest, "invalid_part_number", "partNumber must be >= 1")
		return
	}

	fullKey, _, err := resolveTenantKey(p.UserID, vaultID, payload.Key)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	limit := int64(maxChunkSizeBytes)
	if p.MaxFileMB > 0 {
		maxFileBytes := p.MaxFileMB * 1024 * 1024
		if maxFileBytes < limit {
			limit = maxFileBytes
		}
	}

	if r.ContentLength > limit {
		WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "upload chunk exceeds maximum allowed size")
		return
	}
	body := http.MaxBytesReader(w, r.Body, limit)

	chunk, err := rt.store.UploadChunk(r.Context(), fullKey, payload.BackendUploadID, partNumber, body, r.ContentLength)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "upload chunk exceeds maximum allowed size")
			return
		}
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to upload chunk")
		return
	}

	WriteJSON(w, http.StatusOK, PartInfo{
		PartNumber: chunk.PartNumber,
		ETag:       chunk.ETag,
		Size:       chunk.Size,
	})
}

func (rt *router) handleCompleteUpload(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	uploadID := r.PathValue("uploadId")

	payload, ok := rt.unsealAuthorizedUpload(w, p, vaultID, uploadID)
	if !ok {
		return
	}

	var req CompleteUploadRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		WriteError(w, http.StatusBadRequest, "bad_request", "invalid JSON request body")
		return
	}

	chunks := make([]storage.ChunkInfo, len(req.Parts))
	var declaredTotal int64
	for i, part := range req.Parts {
		if part.PartNumber < 1 {
			WriteError(w, http.StatusBadRequest, "invalid_part_number", "partNumber must be >= 1")
			return
		}
		if part.Size > 0 {
			declaredTotal += part.Size
		}
		chunks[i] = storage.ChunkInfo{
			PartNumber: part.PartNumber,
			ETag:       part.ETag,
			Size:       part.Size,
		}
	}

	if p.MaxFileMB > 0 && declaredTotal > p.MaxFileMB*1024*1024 {
		WriteError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "assembled upload exceeds maxFileMB limit")
		return
	}

	fullKey, sanitizedKey, err := resolveTenantKey(p.UserID, vaultID, payload.Key)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	meta := timestampsToMeta(payload.MTimeCli, payload.CTimeCli)
	info, err := rt.store.CompleteChunkedUpload(r.Context(), fullKey, payload.BackendUploadID, chunks, payload.ContentType, meta)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to complete chunked upload")
		return
	}

	WriteJSON(w, http.StatusOK, blobInfoToObjectEntity(sanitizedKey, info))
}

func (rt *router) handleAbortUpload(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	uploadID := r.PathValue("uploadId")

	payload, ok := rt.unsealAuthorizedUpload(w, p, vaultID, uploadID)
	if !ok {
		return
	}

	fullKey, _, err := resolveTenantKey(p.UserID, vaultID, payload.Key)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	_ = rt.store.AbortChunkedUpload(r.Context(), fullKey, payload.BackendUploadID, nil)
	w.WriteHeader(http.StatusNoContent)
}

func (rt *router) unsealAuthorizedUpload(w http.ResponseWriter, p *auth.Principal, vaultID, uploadID string) (*UploadPayload, bool) {
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return nil, false
	}

	payload, err := UnsealUploadToken(rt.uploadSecret, uploadID, rt.now())
	if err != nil {
		if errors.Is(err, ErrExpiredUploadToken) {
			WriteError(w, http.StatusBadRequest, "expired_upload_token", "upload token expired")
			return nil, false
		}
		WriteError(w, http.StatusBadRequest, "invalid_upload_token", "invalid upload token")
		return nil, false
	}

	if payload.UserID != p.UserID || payload.VaultID != vaultID {
		WriteError(w, http.StatusForbidden, "forbidden", "upload token does not match caller or vault")
		return nil, false
	}

	return payload, true
}

func resolveTenantKey(userID, vaultID, rawKey string) (fullKey string, sanitizedKey string, err error) {
	if err := ValidateVaultID(vaultID); err != nil {
		return "", "", err
	}
	sanitizedKey, err = SanitizeObjectKey(rawKey)
	if err != nil {
		return "", "", err
	}
	fullKey, err = TenantObjectKey(userID, vaultID, sanitizedKey)
	if err != nil {
		return "", "", err
	}
	return fullKey, sanitizedKey, nil
}

func writeKeyResolutionError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrInvalidVaultID):
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
	case errors.Is(err, ErrInvalidObjectKey):
		WriteError(w, http.StatusBadRequest, "invalid_object_key", "invalid object key")
	default:
		WriteError(w, http.StatusBadRequest, "bad_request", err.Error())
	}
}

func validateListPrefix(prefix string) error {
	if strings.ContainsRune(prefix, '\x00') || strings.ContainsRune(prefix, '\\') {
		return ErrInvalidObjectKey
	}
	if strings.HasPrefix(prefix, "/") || strings.Contains(prefix, "//") {
		return ErrInvalidObjectKey
	}
	for _, seg := range strings.Split(prefix, "/") {
		if seg == "." || seg == ".." {
			return ErrInvalidObjectKey
		}
	}
	return nil
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any) error {
	limited := http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	dec := json.NewDecoder(limited)
	return dec.Decode(dst)
}

func parseTimestampHeaders(r *http.Request) (map[string]string, error) {
	meta := make(map[string]string)
	if raw := strings.TrimSpace(r.Header.Get("X-Myna-Mtime-Cli")); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return nil, errors.New("invalid X-Myna-Mtime-Cli header")
		}
		meta["mtime"] = strconv.FormatInt(v, 10)
	}
	if raw := strings.TrimSpace(r.Header.Get("X-Myna-Ctime-Cli")); raw != "" {
		v, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return nil, errors.New("invalid X-Myna-Ctime-Cli header")
		}
		meta["ctime"] = strconv.FormatInt(v, 10)
	}
	return meta, nil
}

func timestampsToMeta(mtimeCli, ctimeCli int64) map[string]string {
	meta := make(map[string]string)
	if mtimeCli != 0 {
		meta["mtime"] = strconv.FormatInt(mtimeCli, 10)
	}
	if ctimeCli != 0 {
		meta["ctime"] = strconv.FormatInt(ctimeCli, 10)
	}
	return meta
}

func setObjectResponseHeaders(w http.ResponseWriter, info *storage.BlobInfo) {
	ct := info.ContentType
	if ct == "" {
		ct = "application/octet-stream"
	}
	w.Header().Set("Content-Type", ct)
	if info.ETag != "" {
		w.Header().Set("ETag", info.ETag)
	}
	w.Header().Set("Accept-Ranges", "bytes")
	if !info.LastModified.IsZero() {
		w.Header().Set("Last-Modified", info.LastModified.UTC().Format(http.TimeFormat))
	}
	if mtime := info.Metadata["mtime"]; mtime != "" {
		w.Header().Set("X-Myna-Mtime-Cli", mtime)
	}
	if ctime := info.Metadata["ctime"]; ctime != "" {
		w.Header().Set("X-Myna-Ctime-Cli", ctime)
	}
}

func blobInfoToObjectEntity(relKey string, info *storage.BlobInfo) ObjectEntity {
	var mtimeCli, ctimeCli int64
	if info.Metadata != nil {
		if v, err := strconv.ParseInt(strings.TrimSpace(info.Metadata["mtime"]), 10, 64); err == nil {
			mtimeCli = v
		}
		if v, err := strconv.ParseInt(strings.TrimSpace(info.Metadata["ctime"]), 10, 64); err == nil {
			ctimeCli = v
		}
	}
	var mtimeSvr int64
	if !info.LastModified.IsZero() {
		mtimeSvr = info.LastModified.UnixMilli()
	}
	return ObjectEntity{
		Key:      relKey,
		Size:     info.Size,
		ETag:     info.ETag,
		MTimeCli: mtimeCli,
		CTimeCli: ctimeCli,
		MTimeSvr: mtimeSvr,
	}
}
