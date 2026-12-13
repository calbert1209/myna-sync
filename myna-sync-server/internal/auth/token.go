package auth

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const tokenVersion = "ms1"

var (
	// ErrMissingAuth indicates the request lacks an Authorization header.
	ErrMissingAuth = errors.New("missing authorization")
	// ErrInvalidToken indicates the token format, signature, or claims are invalid.
	ErrInvalidToken = errors.New("invalid token")
	// ErrTokenExpired indicates the token's exp claim has elapsed.
	ErrTokenExpired = errors.New("token expired")
	// ErrTokenRevoked indicates the token's jti is listed as revoked.
	ErrTokenRevoked = errors.New("token revoked")
	// ErrNotFound indicates a backing object (such as the revocation list) does not exist.
	ErrNotFound = errors.New("not found")
)

var subPattern = regexp.MustCompile(`\A[a-zA-Z0-9_-]{1,64}\z`)

// Principal represents an authenticated caller extracted from a verified token.
type Principal struct {
	UserID    string
	TokenID   string
	MaxFileMB int64
}

// Claims represents the signed payload of an ms1 Bearer access token.
type Claims struct {
	Sub       string `json:"sub"`
	Jti       string `json:"jti"`
	Iat       int64  `json:"iat"`
	Exp       int64  `json:"exp,omitempty"`
	MaxFileMB int64  `json:"maxFileMB,omitempty"`
}

// Authenticator validates incoming HTTP requests and returns the caller Principal.
type Authenticator interface {
	Authenticate(ctx context.Context, r *http.Request) (*Principal, error)
}

func validateClaims(claims Claims) error {
	if !subPattern.MatchString(claims.Sub) {
		return fmt.Errorf("%w: invalid sub", ErrInvalidToken)
	}
	if claims.Jti == "" {
		return fmt.Errorf("%w: empty jti", ErrInvalidToken)
	}
	if claims.Exp < 0 {
		return fmt.Errorf("%w: negative exp", ErrInvalidToken)
	}
	if claims.MaxFileMB < 0 {
		return fmt.Errorf("%w: negative maxFileMB", ErrInvalidToken)
	}
	return nil
}

func computeMAC(secret []byte, signingInput string) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(signingInput))
	return mac.Sum(nil)
}

// MintToken serializes and HMAC-SHA256 signs claims in the ms1 wire format.
func MintToken(secret []byte, claims Claims) (string, error) {
	if len(secret) == 0 {
		return "", fmt.Errorf("%w: empty signing secret", ErrInvalidToken)
	}
	if err := validateClaims(claims); err != nil {
		return "", err
	}

	payloadJSON, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal claims: %w", err)
	}

	encodedPayload := base64.RawURLEncoding.EncodeToString(payloadJSON)
	signingInput := tokenVersion + "." + encodedPayload
	sig := computeMAC(secret, signingInput)
	encodedSig := base64.RawURLEncoding.EncodeToString(sig)

	return signingInput + "." + encodedSig, nil
}

// ParseTokenUnverified decodes and validates the structure and claims of an ms1 token
// without checking its HMAC signature or expiration time.
func ParseTokenUnverified(token string) (*Claims, string, []byte, error) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 3 || parts[0] != tokenVersion || parts[1] == "" || parts[2] == "" {
		return nil, "", nil, ErrInvalidToken
	}

	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sig) != sha256.Size {
		return nil, "", nil, ErrInvalidToken
	}

	payloadJSON, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, "", nil, ErrInvalidToken
	}

	var claims Claims
	if err := json.Unmarshal(payloadJSON, &claims); err != nil {
		return nil, "", nil, ErrInvalidToken
	}

	if err := validateClaims(claims); err != nil {
		return nil, "", nil, err
	}

	return &claims, parts[0] + "." + parts[1], sig, nil
}

// VerifyToken parses, verifies the HMAC-SHA256 signature, and validates claims at now.
func VerifyToken(secret []byte, token string, now time.Time) (*Claims, error) {
	if len(secret) == 0 {
		return nil, fmt.Errorf("%w: empty signing secret", ErrInvalidToken)
	}

	claims, signingInput, sig, err := ParseTokenUnverified(token)
	if err != nil {
		return nil, err
	}

	expectedSig := computeMAC(secret, signingInput)
	if !hmac.Equal(sig, expectedSig) {
		return nil, ErrInvalidToken
	}

	if claims.Exp > 0 && now.Unix() >= claims.Exp {
		return nil, ErrTokenExpired
	}

	return claims, nil
}

// HMACAuthenticator verifies Authorization: Bearer ms1 tokens and checks optional revocations.
type HMACAuthenticator struct {
	secret      []byte
	revocations *RevocationChecker
	now         func() time.Time
}

// NewHMACAuthenticator creates an HMACAuthenticator with an optional RevocationChecker.
func NewHMACAuthenticator(secret []byte, revocations *RevocationChecker) *HMACAuthenticator {
	return &HMACAuthenticator{
		secret:      bytes.Clone(secret),
		revocations: revocations,
		now:         time.Now,
	}
}

// Authenticate validates the Bearer token on r and returns the authenticated Principal.
func (a *HMACAuthenticator) Authenticate(ctx context.Context, r *http.Request) (*Principal, error) {
	if r == nil {
		return nil, ErrMissingAuth
	}

	authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if authHeader == "" {
		return nil, ErrMissingAuth
	}

	scheme, rest, ok := strings.Cut(authHeader, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return nil, ErrInvalidToken
	}

	token := strings.TrimSpace(rest)
	if token == "" || strings.ContainsAny(token, " \t\r\n") {
		return nil, ErrInvalidToken
	}

	claims, err := VerifyToken(a.secret, token, a.now())
	if err != nil {
		return nil, err
	}

	if a.revocations != nil {
		revoked, err := a.revocations.IsRevoked(ctx, claims.Jti)
		if err != nil {
			return nil, err
		}
		if revoked {
			return nil, ErrTokenRevoked
		}
	}

	return &Principal{
		UserID:    claims.Sub,
		TokenID:   claims.Jti,
		MaxFileMB: claims.MaxFileMB,
	}, nil
}
