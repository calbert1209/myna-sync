package server

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const sigV4MaxClockSkew = 15 * time.Minute

type SigV4Config struct {
	AccessKeyID     string
	SecretAccessKey string
	Region          string
}

func ValidateSigV4(r *http.Request, cfg SigV4Config) error {
	return validateSigV4At(r, cfg, time.Now().UTC())
}

func validateSigV4At(r *http.Request, cfg SigV4Config, now time.Time) error {
	if cfg.AccessKeyID == "" || cfg.SecretAccessKey == "" {
		return nil // Auth bypassed if credentials not set
	}

	// Allow unsigned preflight OPTIONS requests
	if r.Method == http.MethodOptions {
		return nil
	}

	authHeader := r.Header.Get("Authorization")
	if authHeader == "" {
		return fmt.Errorf("missing Authorization header")
	}

	if !strings.HasPrefix(authHeader, "AWS4-HMAC-SHA256") {
		return fmt.Errorf("unsupported auth scheme")
	}

	rest := strings.TrimSpace(strings.TrimPrefix(authHeader, "AWS4-HMAC-SHA256"))
	if rest == "" {
		return fmt.Errorf("malformed Authorization header")
	}

	var credential, signedHeadersStr, signature string
	for _, kv := range strings.Split(rest, ",") {
		kv = strings.TrimSpace(kv)
		switch {
		case strings.HasPrefix(kv, "Credential="):
			credential = strings.TrimPrefix(kv, "Credential=")
		case strings.HasPrefix(kv, "SignedHeaders="):
			signedHeadersStr = strings.TrimPrefix(kv, "SignedHeaders=")
		case strings.HasPrefix(kv, "Signature="):
			signature = strings.TrimPrefix(kv, "Signature=")
		}
	}

	if credential == "" || signedHeadersStr == "" || signature == "" {
		return fmt.Errorf("malformed Authorization header parameters")
	}

	credParts := strings.Split(credential, "/")
	if len(credParts) != 5 || credParts[4] != "aws4_request" {
		return fmt.Errorf("invalid Credential scope")
	}

	accessKey, dateStamp, region, service := credParts[0], credParts[1], credParts[2], credParts[3]
	if accessKey != cfg.AccessKeyID {
		return fmt.Errorf("access key mismatch")
	}
	if cfg.Region != "" && region != cfg.Region {
		return fmt.Errorf("region mismatch")
	}

	amzDate := r.Header.Get("X-Amz-Date")
	if amzDate == "" {
		return fmt.Errorf("missing X-Amz-Date header")
	}
	reqTime, err := time.Parse("20060102T150405Z", amzDate)
	if err != nil {
		return fmt.Errorf("invalid X-Amz-Date format: %w", err)
	}
	if !strings.HasPrefix(amzDate, dateStamp) {
		return fmt.Errorf("Credential date does not match X-Amz-Date")
	}
	if math.Abs(now.Sub(reqTime).Seconds()) > sigV4MaxClockSkew.Seconds() {
		return fmt.Errorf("request timestamp outside allowed clock skew")
	}

	hashedPayload, err := resolveHashedPayload(r)
	if err != nil {
		return err
	}

	canonicalQuery := buildCanonicalQueryString(r.URL.RawQuery)
	canonicalHeaders := buildCanonicalHeaders(r, strings.Split(signedHeadersStr, ";"))
	scope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, service)
	signingKey := getSignatureKey(cfg.SecretAccessKey, dateStamp, region, service)

	uriCandidates := []string{awsURIEncodePath(r.URL.Path)}
	if escaped := r.URL.EscapedPath(); escaped != "" && escaped != uriCandidates[0] {
		uriCandidates = append(uriCandidates, escaped)
	} else if uriCandidates[0] == "" {
		uriCandidates[0] = "/"
	}

	sigLower := []byte(strings.ToLower(signature))
	matched := false
	for _, canonicalURI := range uriCandidates {
		if canonicalURI == "" {
			canonicalURI = "/"
		}
		canonicalRequest := strings.Join([]string{
			r.Method,
			canonicalURI,
			canonicalQuery,
			canonicalHeaders,
			signedHeadersStr,
			hashedPayload,
		}, "\n")

		stringToSign := strings.Join([]string{
			"AWS4-HMAC-SHA256",
			amzDate,
			scope,
			hashSHA256([]byte(canonicalRequest)),
		}, "\n")

		expectedSig := hex.EncodeToString(sign(signingKey, stringToSign))
		if hmac.Equal(sigLower, []byte(expectedSig)) {
			matched = true
			break
		}
	}

	if !matched {
		return fmt.Errorf("signature mismatch")
	}

	return nil
}

func resolveHashedPayload(r *http.Request) (string, error) {
	headerHash := r.Header.Get("X-Amz-Content-Sha256")
	if headerHash == "UNSIGNED-PAYLOAD" || strings.HasPrefix(headerHash, "STREAMING-") {
		return headerHash, nil
	}

	var bodyBytes []byte
	if r.Body != nil {
		var err error
		bodyBytes, err = io.ReadAll(r.Body)
		if err != nil {
			return "", fmt.Errorf("failed to read request body: %w", err)
		}
		_ = r.Body.Close()
		r.Body = io.NopCloser(bytes.NewReader(bodyBytes))
	}

	actualHash := hashSHA256(bodyBytes)
	if headerHash != "" && !strings.EqualFold(headerHash, actualHash) {
		return "", fmt.Errorf("x-amz-content-sha256 mismatch")
	}
	return actualHash, nil
}

func buildCanonicalQueryString(rawQuery string) string {
	if rawQuery == "" {
		return ""
	}

	type kv struct {
		key string
		val string
	}
	var pairs []kv
	for _, part := range strings.Split(rawQuery, "&") {
		if part == "" {
			continue
		}
		k, v, _ := strings.Cut(part, "=")
		dk, err1 := url.QueryUnescape(k)
		dv, err2 := url.QueryUnescape(v)
		if err1 != nil {
			dk = k
		}
		if err2 != nil {
			dv = v
		}
		pairs = append(pairs, kv{
			key: awsURIEncode(dk),
			val: awsURIEncode(dv),
		})
	}

	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].key == pairs[j].key {
			return pairs[i].val < pairs[j].val
		}
		return pairs[i].key < pairs[j].key
	})

	encoded := make([]string, len(pairs))
	for i, p := range pairs {
		encoded[i] = p.key + "=" + p.val
	}
	return strings.Join(encoded, "&")
}

func buildCanonicalHeaders(r *http.Request, signedHeaders []string) string {
	var b strings.Builder
	for _, h := range signedHeaders {
		lh := strings.ToLower(strings.TrimSpace(h))
		var val string
		if lh == "host" {
			val = strings.TrimSpace(r.Host)
		} else if lh == "content-length" && len(r.Header.Values(lh)) == 0 && r.ContentLength >= 0 {
			val = strconv.FormatInt(r.ContentLength, 10)
		} else {
			vals := r.Header.Values(lh)
			trimmed := make([]string, len(vals))
			for i, v := range vals {
				trimmed[i] = normalizeHeaderSpaces(v)
			}
			val = strings.Join(trimmed, ",")
		}
		b.WriteString(lh)
		b.WriteByte(':')
		b.WriteString(val)
		b.WriteByte('\n')
	}
	return b.String()
}

func normalizeHeaderSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func awsURIEncodePath(p string) string {
	if p == "" {
		return "/"
	}
	segments := strings.Split(p, "/")
	for i, seg := range segments {
		segments[i] = awsURIEncode(seg)
	}
	return strings.Join(segments, "/")
}

func awsURIEncode(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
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
