package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"strings"
)

type SigV4Config struct {
	AccessKeyID     string
	SecretAccessKey string
	Region          string
}

func ValidateSigV4(r *http.Request, cfg SigV4Config) error {
	if cfg.AccessKeyID == "" || cfg.SecretAccessKey == "" {
		return nil // Auth bypassed if credentials not set
	}

	authHeader := r.Header.Get("Authorization")
	if authHeader == "" {
		// Allow unsigned preflight OPTIONS requests
		if r.Method == http.MethodOptions {
			return nil
		}
		return fmt.Errorf("missing Authorization header")
	}

	if !strings.HasPrefix(authHeader, "AWS4-HMAC-SHA256") {
		return fmt.Errorf("unsupported auth scheme")
	}

	// Extract Credential
	parts := strings.Split(authHeader, " ")
	if len(parts) < 2 {
		return fmt.Errorf("malformed Authorization header")
	}

	kvParts := strings.Split(parts[1], ",")
	var credential string
	for _, kv := range kvParts {
		kv = strings.TrimSpace(kv)
		if strings.HasPrefix(kv, "Credential=") {
			credential = strings.TrimPrefix(kv, "Credential=")
		}
	}

	credParts := strings.Split(credential, "/")
	if len(credParts) < 5 {
		return fmt.Errorf("invalid Credential parameter")
	}

	accessKey := credParts[0]
	if accessKey != cfg.AccessKeyID {
		return fmt.Errorf("access key mismatch")
	}

	return nil
}

func sign(key []byte, data string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(data))
	return h.Sum(nil)
}

func getSignatureKey(secret, date, region, service string) []byte {
	kDate := sign([]byte("AWS4"+secret), date)
	kRegion := sign(kDate, region)
	kService := sign(kRegion, service)
	return sign(kService, "aws4_request")
}

func hashSHA256(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

