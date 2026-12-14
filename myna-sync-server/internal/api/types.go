package api

import (
	"encoding/json"
	"net/http"
)

// MeResponse represents the authenticated user profile and upload limits returned by GET /v1/me.
type MeResponse struct {
	UserID    string `json:"userId"`
	MaxFileMB int64  `json:"maxFileMB"`
}

// VaultInfo describes a single vault owned by the authenticated user.
type VaultInfo struct {
	ID        string `json:"id"`
	CreatedAt string `json:"createdAt"`
}

// ListVaultsResponse is the payload returned by GET /v1/vaults.
type ListVaultsResponse struct {
	Vaults []VaultInfo `json:"vaults"`
}

// CreateVaultRequest is the JSON body accepted by POST /v1/vaults.
type CreateVaultRequest struct {
	ID string `json:"id"`
}

// VaultStateResponse describes the lightweight revision state of a vault.
type VaultStateResponse struct {
	VaultID   string `json:"vaultId"`
	Revision  int64  `json:"revision"`
	UpdatedAt string `json:"updatedAt"`
	CreatedAt string `json:"createdAt,omitempty"`
}

// VaultStatsResponse describes object count and storage usage for a vault.
type VaultStatsResponse struct {
	ID           string `json:"id"`
	ObjectCount  int64  `json:"objectCount"`
	TotalBytes   int64  `json:"totalBytes"`
	LastModified string `json:"lastModified"`
}

// RenameVaultRequest is the JSON body accepted by POST /v1/vaults/{vaultId}/rename.
type RenameVaultRequest struct {
	NewID string `json:"newId"`
}

// VersionInfo describes a single archived historical snapshot of an object.
type VersionInfo struct {
	VersionID string `json:"versionId"`
	Key       string `json:"key"`
	Size      int64  `json:"size"`
	ETag      string `json:"etag"`
	CreatedAt string `json:"createdAt"`
	MTimeCli  int64  `json:"mtimeCli"`
	CTimeCli  int64  `json:"ctimeCli"`
}

// ListVersionsResponse is returned by GET /v1/vaults/{vaultId}/versions.
type ListVersionsResponse struct {
	Key      string        `json:"key"`
	Versions []VersionInfo `json:"versions"`
}

// TrashItem describes a soft-deleted object in the vault's _trash/ prefix.
type TrashItem struct {
	TrashID   string `json:"trashId"`
	Key       string `json:"key"`
	Size      int64  `json:"size"`
	ETag      string `json:"etag"`
	DeletedAt string `json:"deletedAt"`
	MTimeCli  int64  `json:"mtimeCli"`
	CTimeCli  int64  `json:"ctimeCli"`
}

// ListTrashResponse is returned by GET /v1/vaults/{vaultId}/trash.
type ListTrashResponse struct {
	Items []TrashItem `json:"items"`
}

// RestoreTrashRequest is the JSON body accepted by POST /v1/vaults/{vaultId}/trash/restore.
type RestoreTrashRequest struct {
	Key     string `json:"key"`
	TrashID string `json:"trashId,omitempty"`
}

// ObjectEntity describes a stored vault object and its client/server timestamps.
type ObjectEntity struct {
	Key      string `json:"key"`
	Size     int64  `json:"size"`
	ETag     string `json:"etag"`
	MTimeCli int64  `json:"mtimeCli"`
	CTimeCli int64  `json:"ctimeCli"`
	MTimeSvr int64  `json:"mtimeSvr"`
}

// ListObjectsResponse is the paginated listing returned by GET /v1/vaults/{vaultId}/objects.
type ListObjectsResponse struct {
	Objects    []ObjectEntity `json:"objects"`
	NextCursor string         `json:"nextCursor"`
	Truncated  bool           `json:"truncated"`
}

// CreateUploadRequest initiates a chunked upload via POST /v1/vaults/{vaultId}/uploads.
type CreateUploadRequest struct {
	Key         string `json:"key"`
	ContentType string `json:"contentType"`
	MTimeCli    int64  `json:"mtimeCli"`
	CTimeCli    int64  `json:"ctimeCli"`
}

// CreateUploadResponse returns the stateless HMAC-sealed upload session token.
type CreateUploadResponse struct {
	UploadID string `json:"uploadId"`
}

// PartInfo identifies a single uploaded chunk for completing a chunked upload.
type PartInfo struct {
	PartNumber int    `json:"partNumber"`
	ETag       string `json:"etag"`
	Size       int64  `json:"size,omitempty"`
}

// CompleteUploadRequest submits ordered part descriptors to finalize a chunked upload.
type CompleteUploadRequest struct {
	Parts []PartInfo `json:"parts"`
}

// ErrorResponse is the standard JSON error envelope returned by /v1 endpoints.
type ErrorResponse struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// WriteJSON serializes payload as JSON and writes the HTTP status code and response body.
func WriteJSON(w http.ResponseWriter, status int, payload any) {
	data, err := json.Marshal(payload)
	if err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"code":"internal_error","message":"failed to encode response"}`))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

// WriteError writes a structured JSON ErrorResponse with the given HTTP status, code, and message.
func WriteError(w http.ResponseWriter, status int, code, message string) {
	WriteJSON(w, status, ErrorResponse{
		Code:    code,
		Message: message,
	})
}
