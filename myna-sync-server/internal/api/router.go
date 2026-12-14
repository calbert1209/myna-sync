package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"path"
	"sort"
	"strconv"
	"strings"
	"time"

	"myna-sync-server/internal/auth"
	"myna-sync-server/internal/storage"
)

const (
	defaultListLimit          = 1000
	maxListLimit              = 1000
	maxChunkSizeBytes         = 5 * 1024 * 1024
	maxJSONBodyBytes          = 1 * 1024 * 1024
	uploadTokenTTL            = 24 * time.Hour
	defaultTrashRetentionDays = 30
	defaultMaxVersions        = 10
	historyPrefix             = "_history/"
	trashPrefix               = "_trash/"
)

type contextKey int

const principalContextKey contextKey = iota

type router struct {
	store              storage.BlobStore
	authenticator      auth.Authenticator
	uploadSecret       []byte
	now                func() time.Time
	trashRetentionDays int
	maxVersions        int
}

// NewRouter constructs the /v1 HTTP handler backed by store and authenticator.
func NewRouter(store storage.BlobStore, authenticator auth.Authenticator, uploadSecret []byte, opts ...RouterOption) http.Handler {
	var cfg routerConfig
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}

	trashRetentionDays := defaultTrashRetentionDays
	if cfg.trashRetentionDays != nil {
		trashRetentionDays = *cfg.trashRetentionDays
	}
	maxVersions := defaultMaxVersions
	if cfg.maxVersions != nil {
		maxVersions = *cfg.maxVersions
	}

	rt := &router{
		store:              store,
		authenticator:      authenticator,
		uploadSecret:       bytes.Clone(uploadSecret),
		now:                time.Now,
		trashRetentionDays: trashRetentionDays,
		maxVersions:        maxVersions,
	}
	limiter := newAuthFailureLimiter(cfg.authFailRate, cfg.authFailBurst)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /_health", rt.handleHealth)
	mux.HandleFunc("GET /v1/me", rt.handleMe)
	mux.HandleFunc("GET /v1/vaults", rt.handleListVaults)
	mux.HandleFunc("POST /v1/vaults", rt.handleCreateVault)
	mux.HandleFunc("HEAD /v1/vaults/{vaultId}", rt.handleHeadVault)
	mux.HandleFunc("GET /v1/vaults/{vaultId}/state", rt.handleGetVaultState)
	mux.HandleFunc("GET /v1/vaults/{vaultId}/stats", rt.handleGetVaultStats)
	mux.HandleFunc("POST /v1/vaults/{vaultId}/rename", rt.handleRenameVault)
	mux.HandleFunc("GET /v1/vaults/{vaultId}/versions", rt.handleListVersions)
	mux.HandleFunc("GET /v1/vaults/{vaultId}/versions/content", rt.handleGetVersionContent)
	mux.HandleFunc("GET /v1/vaults/{vaultId}/trash", rt.handleListTrash)
	mux.HandleFunc("POST /v1/vaults/{vaultId}/trash/restore", rt.handleRestoreTrash)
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
		if marker, info, err := rt.readVaultMarker(r.Context(), p.UserID, slug); err == nil {
			if marker.CreatedAt != "" {
				createdAt = marker.CreatedAt
			} else if info != nil && !info.LastModified.IsZero() {
				createdAt = info.LastModified.UTC().Format(time.RFC3339)
			}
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
	nowStr := rt.now().UTC().Format(time.RFC3339Nano)
	marker := vaultMarker{
		Revision:  1,
		CreatedAt: nowStr,
		UpdatedAt: nowStr,
	}
	if existing, _, err := rt.readVaultMarker(r.Context(), p.UserID, req.ID); err == nil && existing != nil {
		marker = *existing
		if marker.Revision < 1 {
			marker.Revision = 1
		}
		if marker.CreatedAt == "" {
			marker.CreatedAt = nowStr
		}
		if marker.UpdatedAt == "" {
			marker.UpdatedAt = nowStr
		}
	}
	markerData, err := json.Marshal(marker)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to encode vault marker")
		return
	}
	info, err := rt.store.Put(r.Context(), markerKey, bytes.NewReader(markerData), int64(len(markerData)), "application/json", nil)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to create vault")
		return
	}

	createdAt := marker.CreatedAt
	if createdAt == "" {
		if info != nil && !info.LastModified.IsZero() {
			createdAt = info.LastModified.UTC().Format(time.RFC3339)
		} else {
			createdAt = rt.now().UTC().Format(time.RFC3339)
		}
	}

	WriteJSON(w, http.StatusCreated, VaultInfo{
		ID:        req.ID,
		CreatedAt: createdAt,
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
		if isInternalVaultKey(relKey) {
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

	if err := rt.archiveExistingObject(r.Context(), p.UserID, vaultID, fullKey, sanitizedKey, historyPrefix); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to archive previous object version")
		return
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

	if err := rt.bumpVaultRevision(r.Context(), p.UserID, vaultID); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to update vault revision")
		return
	}

	WriteJSON(w, http.StatusOK, blobInfoToObjectEntity(sanitizedKey, info))
}

func (rt *router) handleDeleteObject(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	rawKey := r.URL.Query().Get("key")

	fullKey, sanitizedKey, err := resolveTenantKey(p.UserID, vaultID, rawKey)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	if err := rt.archiveExistingObject(r.Context(), p.UserID, vaultID, fullKey, sanitizedKey, trashPrefix); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to archive deleted object")
		return
	}

	if err := rt.store.Delete(r.Context(), fullKey); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to delete object")
		return
	}

	if err := rt.bumpVaultRevision(r.Context(), p.UserID, vaultID); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to update vault revision")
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

	if err := rt.archiveExistingObject(r.Context(), p.UserID, vaultID, fullKey, sanitizedKey, historyPrefix); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to archive previous object version")
		return
	}

	meta := timestampsToMeta(payload.MTimeCli, payload.CTimeCli)
	info, err := rt.store.CompleteChunkedUpload(r.Context(), fullKey, payload.BackendUploadID, chunks, payload.ContentType, meta)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to complete chunked upload")
		return
	}

	if err := rt.bumpVaultRevision(r.Context(), p.UserID, vaultID); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to update vault revision")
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

type vaultMarker struct {
	Revision  int64  `json:"revision"`
	UpdatedAt string `json:"updatedAt,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
}

func (rt *router) readVaultMarker(ctx context.Context, userID, vaultID string) (*vaultMarker, *storage.BlobInfo, error) {
	markerKey := TenantVaultPrefix(userID, vaultID) + VaultMarkerName
	rc, info, err := rt.store.Get(ctx, markerKey, nil)
	if err != nil {
		return nil, nil, err
	}
	defer rc.Close()

	data, err := io.ReadAll(io.LimitReader(rc, maxJSONBodyBytes))
	if err != nil {
		return nil, nil, err
	}

	var marker vaultMarker
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) > 0 {
		if err := json.Unmarshal(trimmed, &marker); err != nil {
			marker = vaultMarker{}
		}
	}
	if marker.CreatedAt == "" && info != nil && !info.LastModified.IsZero() {
		marker.CreatedAt = info.LastModified.UTC().Format(time.RFC3339)
	}
	if marker.UpdatedAt == "" {
		if info != nil && !info.LastModified.IsZero() {
			marker.UpdatedAt = info.LastModified.UTC().Format(time.RFC3339Nano)
		} else {
			marker.UpdatedAt = marker.CreatedAt
		}
	}
	return &marker, info, nil
}

func (rt *router) bumpVaultRevision(ctx context.Context, userID, vaultID string) error {
	nowStr := rt.now().UTC().Format(time.RFC3339Nano)
	marker := vaultMarker{
		Revision:  0,
		CreatedAt: nowStr,
		UpdatedAt: nowStr,
	}
	if existing, _, err := rt.readVaultMarker(ctx, userID, vaultID); err == nil && existing != nil {
		marker = *existing
	} else if err != nil && !errors.Is(err, storage.ErrBlobNotFound) {
		return err
	}
	marker.Revision++
	marker.UpdatedAt = nowStr
	if marker.CreatedAt == "" {
		marker.CreatedAt = nowStr
	}

	data, err := json.Marshal(marker)
	if err != nil {
		return err
	}
	markerKey := TenantVaultPrefix(userID, vaultID) + VaultMarkerName
	_, err = rt.store.Put(ctx, markerKey, bytes.NewReader(data), int64(len(data)), "application/json", nil)
	return err
}

func vaultRevisionETag(revision int64) string {
	return fmt.Sprintf(`"%d"`, revision)
}

func matchesIfNoneMatch(headerVal, etag string) bool {
	if headerVal == "" || etag == "" {
		return false
	}
	unquotedTarget := strings.Trim(strings.TrimPrefix(strings.TrimSpace(etag), "W/"), `"`)
	for _, part := range strings.Split(headerVal, ",") {
		cand := strings.TrimSpace(part)
		if cand == "*" {
			return true
		}
		candUnquoted := strings.Trim(strings.TrimPrefix(cand, "W/"), `"`)
		if cand == etag || (candUnquoted != "" && candUnquoted == unquotedTarget) {
			return true
		}
	}
	return false
}

func (rt *router) handleHeadVault(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	marker, _, err := rt.readVaultMarker(r.Context(), p.UserID, vaultID)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusInternalServerError)
		return
	}

	etag := vaultRevisionETag(marker.Revision)
	w.Header().Set("ETag", etag)
	w.Header().Set("X-Myna-Vault-Revision", strconv.FormatInt(marker.Revision, 10))
	if matchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	w.WriteHeader(http.StatusOK)
}

func (rt *router) handleGetVaultState(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	marker, _, err := rt.readVaultMarker(r.Context(), p.UserID, vaultID)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			WriteError(w, http.StatusNotFound, "not_found", "vault not found")
			return
		}
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to read vault state")
		return
	}

	etag := vaultRevisionETag(marker.Revision)
	w.Header().Set("ETag", etag)
	w.Header().Set("X-Myna-Vault-Revision", strconv.FormatInt(marker.Revision, 10))
	if matchesIfNoneMatch(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	WriteJSON(w, http.StatusOK, VaultStateResponse{
		VaultID:   vaultID,
		Revision:  marker.Revision,
		UpdatedAt: marker.UpdatedAt,
		CreatedAt: marker.CreatedAt,
	})
}

func (rt *router) handleGetVaultStats(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	marker, markerInfo, markerErr := rt.readVaultMarker(r.Context(), p.UserID, vaultID)
	if markerErr != nil && !errors.Is(markerErr, storage.ErrBlobNotFound) {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to inspect vault")
		return
	}

	vaultPrefix := TenantVaultPrefix(p.UserID, vaultID)
	var objectCount int64
	var totalBytes int64
	var lastModified time.Time
	hasAnyBlob := markerErr == nil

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
			hasAnyBlob = true
			relKey := strings.TrimPrefix(blob.Key, vaultPrefix)
			if isInternalVaultKey(relKey) {
				continue
			}
			objectCount++
			totalBytes += blob.Size
			if blob.LastModified.After(lastModified) {
				lastModified = blob.LastModified
			}
		}
		if !res.Truncated || res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}

	if !hasAnyBlob {
		WriteError(w, http.StatusNotFound, "not_found", "vault not found")
		return
	}

	lastModifiedStr := ""
	if !lastModified.IsZero() {
		lastModifiedStr = lastModified.UTC().Format(time.RFC3339)
	} else if marker != nil && marker.UpdatedAt != "" {
		lastModifiedStr = marker.UpdatedAt
	} else if markerInfo != nil && !markerInfo.LastModified.IsZero() {
		lastModifiedStr = markerInfo.LastModified.UTC().Format(time.RFC3339)
	} else {
		lastModifiedStr = rt.now().UTC().Format(time.RFC3339)
	}

	WriteJSON(w, http.StatusOK, VaultStatsResponse{
		ID:           vaultID,
		ObjectCount:  objectCount,
		TotalBytes:   totalBytes,
		LastModified: lastModifiedStr,
	})
}

func (rt *router) handleRenameVault(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	var req RenameVaultRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		WriteError(w, http.StatusBadRequest, "bad_request", "invalid JSON request body")
		return
	}
	newID := strings.TrimSpace(req.NewID)
	if err := ValidateVaultID(newID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid target vault id")
		return
	}
	if newID == vaultID {
		WriteError(w, http.StatusBadRequest, "bad_request", "new vault id must differ from current vault id")
		return
	}

	// Check if target vault already exists before touching anything.
	targetPrefix := TenantVaultPrefix(p.UserID, newID)
	if _, _, err := rt.readVaultMarker(r.Context(), p.UserID, newID); err == nil {
		WriteError(w, http.StatusConflict, "vault_already_exists", "target vault already exists")
		return
	} else if !errors.Is(err, storage.ErrBlobNotFound) {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to check target vault")
		return
	}
	if targetList, err := rt.store.List(r.Context(), storage.ListOptions{Prefix: targetPrefix, Limit: 1}); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to check target vault")
		return
	} else if len(targetList.Blobs) > 0 {
		WriteError(w, http.StatusConflict, "vault_already_exists", "target vault already exists")
		return
	}

	// Collect all source blobs.
	srcPrefix := TenantVaultPrefix(p.UserID, vaultID)
	srcMarker, _, markerErr := rt.readVaultMarker(r.Context(), p.UserID, vaultID)
	if markerErr != nil && !errors.Is(markerErr, storage.ErrBlobNotFound) {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to read source vault")
		return
	}

	var srcKeys []string
	cursor := ""
	for {
		res, err := rt.store.List(r.Context(), storage.ListOptions{
			Prefix: srcPrefix,
			Cursor: cursor,
			Limit:  defaultListLimit,
		})
		if err != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to list source vault objects")
			return
		}
		for _, blob := range res.Blobs {
			if strings.HasPrefix(blob.Key, srcPrefix) {
				srcKeys = append(srcKeys, blob.Key)
			}
		}
		if !res.Truncated || res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}

	if markerErr != nil && len(srcKeys) == 0 {
		WriteError(w, http.StatusNotFound, "not_found", "source vault not found")
		return
	}

	// Phase 1: Copy all non-marker objects to target prefix. Never delete source on partial failure.
	for _, srcKey := range srcKeys {
		relKey := strings.TrimPrefix(srcKey, srcPrefix)
		if relKey == VaultMarkerName || strings.HasSuffix(relKey, "/"+VaultMarkerName) {
			continue
		}
		rc, info, err := rt.store.Get(r.Context(), srcKey, nil)
		if err != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to read source object during rename")
			return
		}
		ct := "application/octet-stream"
		var size int64 = -1
		var meta map[string]string
		if info != nil {
			if info.ContentType != "" {
				ct = info.ContentType
			}
			size = info.Size
			meta = info.Metadata
		}
		_, putErr := rt.store.Put(r.Context(), targetPrefix+relKey, rc, size, ct, meta)
		_ = rc.Close()
		if putErr != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to copy object to target vault during rename")
			return
		}
	}

	// Phase 2: Write target vault marker.
	nowStr := rt.now().UTC().Format(time.RFC3339Nano)
	newMarker := vaultMarker{
		Revision:  1,
		CreatedAt: nowStr,
		UpdatedAt: nowStr,
	}
	if srcMarker != nil {
		if srcMarker.Revision > 0 {
			newMarker.Revision = srcMarker.Revision
		}
		if srcMarker.CreatedAt != "" {
			newMarker.CreatedAt = srcMarker.CreatedAt
		}
	}
	markerData, err := json.Marshal(newMarker)
	if err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to encode target vault marker")
		return
	}
	if _, err := rt.store.Put(r.Context(), targetPrefix+VaultMarkerName, bytes.NewReader(markerData), int64(len(markerData)), "application/json", nil); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to create target vault marker")
		return
	}

	// Phase 3: Delete source blobs now that target is complete.
	for _, srcKey := range srcKeys {
		if err := rt.store.Delete(r.Context(), srcKey); err != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to clean up source vault objects")
			return
		}
	}

	WriteJSON(w, http.StatusOK, VaultInfo{
		ID:        newID,
		CreatedAt: newMarker.CreatedAt,
	})
}

func isInternalVaultKey(relKey string) bool {
	if relKey == VaultMarkerName || strings.HasSuffix(relKey, "/"+VaultMarkerName) {
		return true
	}
	return strings.HasPrefix(relKey, "_uploads/") ||
		strings.HasPrefix(relKey, "_system/") ||
		strings.HasPrefix(relKey, historyPrefix) ||
		strings.HasPrefix(relKey, trashPrefix)
}

func newArchiveSnapshotID(now time.Time) string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%016d-%s", now.UTC().UnixMilli(), hex.EncodeToString(b[:]))
}

func (rt *router) archiveExistingObject(ctx context.Context, userID, vaultID, fullKey, sanitizedKey, archiveKind string) error {
	if archiveKind == historyPrefix && rt.maxVersions <= 0 {
		return nil
	}
	rc, info, err := rt.store.Get(ctx, fullKey, nil)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			return nil
		}
		return err
	}
	defer rc.Close()

	ct := "application/octet-stream"
	var size int64 = -1
	meta := map[string]string{}
	if info != nil {
		if info.ContentType != "" {
			ct = info.ContentType
		}
		size = info.Size
		for k, v := range info.Metadata {
			meta[k] = v
		}
	}

	snapID := newArchiveSnapshotID(rt.now())
	archiveKey := TenantVaultPrefix(userID, vaultID) + archiveKind + sanitizedKey + "/" + snapID
	if _, err := rt.store.Put(ctx, archiveKey, rc, size, ct, meta); err != nil {
		return err
	}

	if archiveKind == historyPrefix && rt.maxVersions > 0 {
		_ = rt.pruneHistoryVersions(ctx, userID, vaultID, sanitizedKey)
	}
	return nil
}

func (rt *router) pruneHistoryVersions(ctx context.Context, userID, vaultID, sanitizedKey string) error {
	prefix := TenantVaultPrefix(userID, vaultID) + historyPrefix + sanitizedKey + "/"
	var blobs []storage.BlobInfo
	cursor := ""
	for {
		res, err := rt.store.List(ctx, storage.ListOptions{
			Prefix: prefix,
			Cursor: cursor,
			Limit:  defaultListLimit,
		})
		if err != nil {
			return err
		}
		blobs = append(blobs, res.Blobs...)
		if !res.Truncated || res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}
	if len(blobs) <= rt.maxVersions {
		return nil
	}
	sort.Slice(blobs, func(i, j int) bool {
		return blobs[i].Key < blobs[j].Key
	})
	excess := len(blobs) - rt.maxVersions
	for i := 0; i < excess; i++ {
		_ = rt.store.Delete(ctx, blobs[i].Key)
	}
	return nil
}

func extractArchiveTimestamps(info storage.BlobInfo) (mtimeCli, ctimeCli int64, tsStr string) {
	if info.Metadata != nil {
		if v, err := strconv.ParseInt(strings.TrimSpace(info.Metadata["mtime"]), 10, 64); err == nil {
			mtimeCli = v
		}
		if v, err := strconv.ParseInt(strings.TrimSpace(info.Metadata["ctime"]), 10, 64); err == nil {
			ctimeCli = v
		}
	}
	if !info.LastModified.IsZero() {
		tsStr = info.LastModified.UTC().Format(time.RFC3339)
	}
	return mtimeCli, ctimeCli, tsStr
}

func (rt *router) handleListVersions(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	rawKey := r.URL.Query().Get("key")

	_, sanitizedKey, err := resolveTenantKey(p.UserID, vaultID, rawKey)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	prefix := TenantVaultPrefix(p.UserID, vaultID) + historyPrefix + sanitizedKey + "/"
	var versions []VersionInfo
	cursor := ""
	for {
		res, err := rt.store.List(r.Context(), storage.ListOptions{
			Prefix: prefix,
			Cursor: cursor,
			Limit:  defaultListLimit,
		})
		if err != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to list object versions")
			return
		}
		for _, blob := range res.Blobs {
			if !strings.HasPrefix(blob.Key, prefix) {
				continue
			}
			versionID := strings.TrimPrefix(blob.Key, prefix)
			if versionID == "" || strings.Contains(versionID, "/") {
				continue
			}
			mtimeCli, ctimeCli, createdAt := extractArchiveTimestamps(blob)
			versions = append(versions, VersionInfo{
				VersionID: versionID,
				Key:       sanitizedKey,
				Size:      blob.Size,
				ETag:      blob.ETag,
				CreatedAt: createdAt,
				MTimeCli:  mtimeCli,
				CTimeCli:  ctimeCli,
			})
		}
		if !res.Truncated || res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}

	sort.Slice(versions, func(i, j int) bool {
		return versions[i].VersionID > versions[j].VersionID
	})
	if versions == nil {
		versions = []VersionInfo{}
	}

	WriteJSON(w, http.StatusOK, ListVersionsResponse{
		Key:      sanitizedKey,
		Versions: versions,
	})
}

func (rt *router) handleGetVersionContent(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	rawKey := r.URL.Query().Get("key")
	versionID := strings.TrimSpace(r.URL.Query().Get("versionId"))

	_, sanitizedKey, err := resolveTenantKey(p.UserID, vaultID, rawKey)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}
	if versionID == "" || strings.ContainsAny(versionID, "/\\\x00") || versionID == "." || versionID == ".." {
		WriteError(w, http.StatusBadRequest, "bad_request", "invalid versionId")
		return
	}

	archiveKey := TenantVaultPrefix(p.UserID, vaultID) + historyPrefix + sanitizedKey + "/" + versionID
	rc, info, err := rt.store.Get(r.Context(), archiveKey, nil)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			WriteError(w, http.StatusNotFound, "not_found", "version not found")
			return
		}
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to get version content")
		return
	}
	defer rc.Close()

	setObjectResponseHeaders(w, info)
	w.Header().Set("Content-Length", strconv.FormatInt(info.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, rc)
}

func (rt *router) handleListTrash(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	prefix := TenantVaultPrefix(p.UserID, vaultID) + trashPrefix
	now := rt.now().UTC()
	var items []TrashItem
	cursor := ""
	for {
		res, err := rt.store.List(r.Context(), storage.ListOptions{
			Prefix: prefix,
			Cursor: cursor,
			Limit:  defaultListLimit,
		})
		if err != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to list trash")
			return
		}
		for _, blob := range res.Blobs {
			if !strings.HasPrefix(blob.Key, prefix) {
				continue
			}
			rel := strings.TrimPrefix(blob.Key, prefix)
			trashID := path.Base(rel)
			origKey := strings.TrimSuffix(rel, "/"+trashID)
			if origKey == "" || origKey == rel || trashID == "" {
				continue
			}
			if rt.trashRetentionDays > 0 && !blob.LastModified.IsZero() {
				if now.Sub(blob.LastModified) > time.Duration(rt.trashRetentionDays)*24*time.Hour {
					_ = rt.store.Delete(r.Context(), blob.Key)
					continue
				}
			}
			mtimeCli, ctimeCli, deletedAt := extractArchiveTimestamps(blob)
			items = append(items, TrashItem{
				TrashID:   trashID,
				Key:       origKey,
				Size:      blob.Size,
				ETag:      blob.ETag,
				DeletedAt: deletedAt,
				MTimeCli:  mtimeCli,
				CTimeCli:  ctimeCli,
			})
		}
		if !res.Truncated || res.NextCursor == "" {
			break
		}
		cursor = res.NextCursor
	}

	sort.Slice(items, func(i, j int) bool {
		return items[i].TrashID > items[j].TrashID
	})
	if items == nil {
		items = []TrashItem{}
	}

	WriteJSON(w, http.StatusOK, ListTrashResponse{Items: items})
}

func (rt *router) handleRestoreTrash(w http.ResponseWriter, r *http.Request) {
	p := principalFromContext(r.Context())
	vaultID := r.PathValue("vaultId")
	if err := ValidateVaultID(vaultID); err != nil {
		WriteError(w, http.StatusBadRequest, "invalid_vault_id", "invalid vault id")
		return
	}

	var req RestoreTrashRequest
	if err := decodeJSONBody(w, r, &req); err != nil {
		WriteError(w, http.StatusBadRequest, "bad_request", "invalid JSON request body")
		return
	}

	fullKey, sanitizedKey, err := resolveTenantKey(p.UserID, vaultID, req.Key)
	if err != nil {
		writeKeyResolutionError(w, err)
		return
	}

	trashID := strings.TrimSpace(req.TrashID)
	itemPrefix := TenantVaultPrefix(p.UserID, vaultID) + trashPrefix + sanitizedKey + "/"
	if trashID == "" {
		res, err := rt.store.List(r.Context(), storage.ListOptions{
			Prefix: itemPrefix,
			Limit:  defaultListLimit,
		})
		if err != nil {
			WriteError(w, http.StatusInternalServerError, "internal_error", "failed to inspect trash")
			return
		}
		var newest string
		for _, blob := range res.Blobs {
			id := strings.TrimPrefix(blob.Key, itemPrefix)
			if id != "" && !strings.Contains(id, "/") && id > newest {
				newest = id
			}
		}
		if newest == "" {
			WriteError(w, http.StatusNotFound, "not_found", "trashed object not found")
			return
		}
		trashID = newest
	} else if strings.ContainsAny(trashID, "/\\\x00") || trashID == "." || trashID == ".." {
		WriteError(w, http.StatusBadRequest, "bad_request", "invalid trashId")
		return
	}

	trashKey := itemPrefix + trashID
	rc, info, err := rt.store.Get(r.Context(), trashKey, nil)
	if err != nil {
		if errors.Is(err, storage.ErrBlobNotFound) {
			WriteError(w, http.StatusNotFound, "not_found", "trashed object not found")
			return
		}
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to read trashed object")
		return
	}

	if err := rt.archiveExistingObject(r.Context(), p.UserID, vaultID, fullKey, sanitizedKey, historyPrefix); err != nil {
		_ = rc.Close()
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to archive existing object before restore")
		return
	}

	ct := "application/octet-stream"
	var size int64 = -1
	var meta map[string]string
	if info != nil {
		if info.ContentType != "" {
			ct = info.ContentType
		}
		size = info.Size
		meta = info.Metadata
	}
	restoredInfo, putErr := rt.store.Put(r.Context(), fullKey, rc, size, ct, meta)
	_ = rc.Close()
	if putErr != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to restore object")
		return
	}

	_ = rt.store.Delete(r.Context(), trashKey)
	if err := rt.bumpVaultRevision(r.Context(), p.UserID, vaultID); err != nil {
		WriteError(w, http.StatusInternalServerError, "internal_error", "failed to update vault revision")
		return
	}

	WriteJSON(w, http.StatusOK, blobInfoToObjectEntity(sanitizedKey, restoredInfo))
}
