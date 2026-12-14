package api

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// VaultMarkerName is the hidden sentinel object written at a vault's prefix root.
const VaultMarkerName = ".myna-vault"

var (
	// ErrInvalidVaultID indicates a vault identifier failed slug validation.
	ErrInvalidVaultID = errors.New("invalid vault id")
	// ErrInvalidObjectKey indicates an object key violated path isolation or safety rules.
	ErrInvalidObjectKey = errors.New("invalid object key")
	// ErrInvalidRange indicates a malformed or unsupported HTTP Range header.
	ErrInvalidRange = errors.New("invalid range header")
	// ErrRangeNotSatisfiable indicates a syntactically valid Range header falls outside object bounds.
	ErrRangeNotSatisfiable = errors.New("range not satisfiable")
)

// ValidateVaultID enforces a strict [a-zA-Z0-9_-]{1,64} vault slug.
func ValidateVaultID(vaultID string) error {
	if len(vaultID) == 0 || len(vaultID) > 64 {
		return ErrInvalidVaultID
	}
	for i := 0; i < len(vaultID); i++ {
		c := vaultID[i]
		isValid := (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') ||
			c == '_' || c == '-'
		if !isValid {
			return ErrInvalidVaultID
		}
	}
	return nil
}

// SanitizeObjectKey validates a vault-relative object key, rejecting traversal,
// leading slashes, empty segments, null bytes, backslashes, and reserved prefixes.
func SanitizeObjectKey(raw string) (string, error) {
	if raw == "" {
		return "", ErrInvalidObjectKey
	}
	if strings.ContainsRune(raw, '\x00') || strings.ContainsRune(raw, '\\') {
		return "", ErrInvalidObjectKey
	}
	if strings.HasPrefix(raw, "/") || strings.Contains(raw, "//") {
		return "", ErrInvalidObjectKey
	}

	segments := strings.Split(raw, "/")
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." {
			return "", ErrInvalidObjectKey
		}
	}

	first := segments[0]
	if first == "_system" || first == "_uploads" || first == "_history" || first == "_trash" || first == VaultMarkerName {
		return "", ErrInvalidObjectKey
	}

	return raw, nil
}

// TenantUserVaultsPrefix returns the storage prefix containing all vaults for userID.
func TenantUserVaultsPrefix(userID string) string {
	return fmt.Sprintf("tenants/%s/vaults/", userID)
}

// TenantVaultPrefix returns the storage prefix for a specific user vault.
func TenantVaultPrefix(userID, vaultID string) string {
	return fmt.Sprintf("tenants/%s/vaults/%s/", userID, vaultID)
}

// TenantObjectKey validates userID, vaultID, and key and returns the full tenant-isolated storage key.
func TenantObjectKey(userID, vaultID, key string) (string, error) {
	if userID == "" || strings.ContainsAny(userID, "/\\\x00") || userID == "." || userID == ".." {
		return "", errors.New("invalid user id")
	}
	if err := ValidateVaultID(vaultID); err != nil {
		return "", err
	}
	sanitized, err := SanitizeObjectKey(key)
	if err != nil {
		return "", err
	}
	return TenantVaultPrefix(userID, vaultID) + sanitized, nil
}

// ParseRangeHeader parses an HTTP Range header (bytes=start-end or bytes=start-) against totalSize.
// When hdr is empty, it returns ok=false, err=nil.
func ParseRangeHeader(hdr string, totalSize int64) (start, end int64, ok bool, err error) {
	if hdr == "" {
		return 0, 0, false, nil
	}

	hdr = strings.TrimSpace(hdr)
	if !strings.HasPrefix(hdr, "bytes=") {
		return 0, 0, false, ErrInvalidRange
	}

	spec := strings.TrimPrefix(hdr, "bytes=")
	if spec == "" || strings.Contains(spec, ",") {
		return 0, 0, false, ErrInvalidRange
	}

	dashIdx := strings.IndexByte(spec, '-')
	if dashIdx < 0 || strings.IndexByte(spec[dashIdx+1:], '-') >= 0 {
		return 0, 0, false, ErrInvalidRange
	}

	startStr := spec[:dashIdx]
	endStr := spec[dashIdx+1:]
	if startStr == "" {
		// Suffix byte ranges (e.g. bytes=-500) are not supported.
		return 0, 0, false, ErrInvalidRange
	}

	start, err = strconv.ParseInt(startStr, 10, 64)
	if err != nil || start < 0 {
		return 0, 0, false, ErrInvalidRange
	}

	if totalSize <= 0 || start >= totalSize {
		return 0, 0, false, ErrRangeNotSatisfiable
	}

	if endStr == "" {
		end = totalSize - 1
		return start, end, true, nil
	}

	end, err = strconv.ParseInt(endStr, 10, 64)
	if err != nil || end < 0 || end < start {
		return 0, 0, false, ErrInvalidRange
	}

	if end >= totalSize {
		end = totalSize - 1
	}

	return start, end, true, nil
}
