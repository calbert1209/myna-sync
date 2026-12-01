package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
)

func signTestRequest(t *testing.T, req *http.Request, payload []byte, accessKey, secretKey, region string, signTime time.Time) {
	t.Helper()
	signer := v4.NewSigner(func(o *v4.SignerOptions) {
		o.DisableURIPathEscaping = true
	})
	creds := aws.Credentials{
		AccessKeyID:     accessKey,
		SecretAccessKey: secretKey,
	}
	payloadHash := hashSHA256(payload)
	if err := signer.SignHTTP(context.Background(), creds, req, payloadHash, "s3", region, signTime); err != nil {
		t.Fatalf("failed to sign request: %v", err)
	}
}

func TestValidateSigV4(t *testing.T) {
	cfg := SigV4Config{
		AccessKeyID:     "test-ak",
		SecretAccessKey: "test-sk",
		Region:          "us-east-1",
	}
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	t.Run("valid signed request", func(t *testing.T) {
		payload := []byte("hello obsidian")
		req := httptest.NewRequest(http.MethodPut, "http://localhost:8080/vault/note%201.md?partNumber=1&uploadId=u1", bytes.NewReader(payload))
		req.URL.RawPath = "/vault/note%201.md"
		req.Header.Set("x-amz-meta-mtime", "1700000000")
		signTestRequest(t, req, payload, cfg.AccessKeyID, cfg.SecretAccessKey, cfg.Region, now)

		if err := validateSigV4At(req, cfg, now); err != nil {
			t.Fatalf("expected valid signature, got: %v", err)
		}
	})

	t.Run("wrong secret key rejected", func(t *testing.T) {
		payload := []byte("hello")
		req := httptest.NewRequest(http.MethodPut, "http://localhost:8080/vault/note.md", bytes.NewReader(payload))
		signTestRequest(t, req, payload, cfg.AccessKeyID, "wrong-secret", cfg.Region, now)

		if err := validateSigV4At(req, cfg, now); err == nil {
			t.Fatalf("expected signature mismatch error")
		}
	})

	t.Run("tampered header rejected", func(t *testing.T) {
		payload := []byte("hello")
		req := httptest.NewRequest(http.MethodPut, "http://localhost:8080/vault/note.md", bytes.NewReader(payload))
		req.Header.Set("x-amz-meta-mtime", "100")
		signTestRequest(t, req, payload, cfg.AccessKeyID, cfg.SecretAccessKey, cfg.Region, now)
		req.Header.Set("x-amz-meta-mtime", "999")

		if err := validateSigV4At(req, cfg, now); err == nil {
			t.Fatalf("expected signature mismatch on tampered header")
		}
	})

	t.Run("clock skew beyond 15m rejected", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "http://localhost:8080/vault?list-type=2", nil)
		signTestRequest(t, req, nil, cfg.AccessKeyID, cfg.SecretAccessKey, cfg.Region, now.Add(-20*time.Minute))

		if err := validateSigV4At(req, cfg, now); err == nil {
			t.Fatalf("expected clock skew error")
		}
	})

	t.Run("special chars in key encoded per AWS SigV4 spec", func(t *testing.T) {
		payload := []byte("# Notes")
		// Simulate JS @aws-sdk/signature-v4 which encodes commas, apostrophes, parens, ampersands
		rawPath := "/vault/docs/Issues%2C%20Risks%2C%20Assumptions%20%26%20Constraints%20%28RAM%29%27s.md"
		req := httptest.NewRequest(http.MethodPut, "http://localhost:8080"+rawPath, bytes.NewReader(payload))
		req.URL.RawPath = rawPath
		signTestRequest(t, req, payload, cfg.AccessKeyID, cfg.SecretAccessKey, cfg.Region, now)
		// Clear RawPath as net/http server does when sub-delims are decoded
		req.URL.RawPath = ""

		if err := validateSigV4At(req, cfg, now); err != nil {
			t.Fatalf("expected valid signature for special chars, got: %v", err)
		}
	})

	t.Run("options preflight allowed without auth", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodOptions, "http://localhost:8080/vault/note.md", nil)
		if err := validateSigV4At(req, cfg, now); err != nil {
			t.Fatalf("expected OPTIONS preflight to be allowed, got: %v", err)
		}
	})
}
