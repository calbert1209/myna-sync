package api

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

var (
	// ErrInvalidUploadToken indicates the upload token is malformed or fails HMAC verification.
	ErrInvalidUploadToken = errors.New("invalid upload token")
	// ErrExpiredUploadToken indicates the upload token's expiration timestamp has passed.
	ErrExpiredUploadToken = errors.New("expired upload token")
)

// UploadPayload holds the stateless session metadata sealed inside an uploadId token.
type UploadPayload struct {
	UserID          string `json:"userId"`
	VaultID         string `json:"vaultId"`
	Key             string `json:"key"`
	BackendUploadID string `json:"backendUploadId"`
	ContentType     string `json:"contentType"`
	MTimeCli        int64  `json:"mtimeCli"`
	CTimeCli        int64  `json:"ctimeCli"`
	ExpiresAt       int64  `json:"expiresAt"`
}

// SealUploadToken encodes UploadPayload as URL-safe base64 JSON signed with HMAC-SHA256.
func SealUploadToken(secret []byte, p UploadPayload) (string, error) {
	if len(secret) == 0 {
		return "", errors.New("upload token secret must not be empty")
	}

	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}

	payloadB64 := base64.RawURLEncoding.EncodeToString(raw)
	sig := computeUploadMAC(secret, payloadB64)
	sigB64 := base64.RawURLEncoding.EncodeToString(sig)

	return payloadB64 + "." + sigB64, nil
}

// UnsealUploadToken verifies the HMAC-SHA256 signature and expiration of a sealed upload token.
func UnsealUploadToken(secret []byte, token string, now time.Time) (*UploadPayload, error) {
	if len(secret) == 0 {
		return nil, errors.New("upload token secret must not be empty")
	}

	parts := strings.SplitN(token, ".", 3)
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return nil, ErrInvalidUploadToken
	}

	sig, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, ErrInvalidUploadToken
	}

	expectedSig := computeUploadMAC(secret, parts[0])
	if !hmac.Equal(sig, expectedSig) {
		return nil, ErrInvalidUploadToken
	}

	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, ErrInvalidUploadToken
	}

	var payload UploadPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil, ErrInvalidUploadToken
	}

	if payload.ExpiresAt <= 0 || now.Unix() >= payload.ExpiresAt {
		return nil, ErrExpiredUploadToken
	}

	return &payload, nil
}

func computeUploadMAC(secret []byte, payloadB64 string) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(payloadB64))
	return mac.Sum(nil)
}
