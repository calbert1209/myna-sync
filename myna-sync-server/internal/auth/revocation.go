package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"
)

// RevokedListKey is the object key where revoked token IDs are stored.
const RevokedListKey = "_system/revoked.json"

const defaultRevocationTTL = 30 * time.Second

// ObjectReader reads an object's bytes by key without coupling auth to a storage driver.
type ObjectReader func(ctx context.Context, key string) ([]byte, error)

// ObjectWriter writes an object's bytes by key without coupling auth to a storage driver.
type ObjectWriter func(ctx context.Context, key string, data []byte) error

// RevokedEntry records a single revoked token identifier and revocation timestamp.
type RevokedEntry struct {
	JTI       string `json:"jti"`
	RevokedAt string `json:"revokedAt"`
}

// RevokedList is the JSON schema stored at RevokedListKey.
type RevokedList struct {
	Revoked []RevokedEntry `json:"revoked"`
}

// RevocationChecker checks whether a token jti is revoked using a TTL-cached set.
type RevocationChecker struct {
	read ObjectReader
	ttl  time.Duration
	now  func() time.Time

	refreshMu sync.Mutex
	mu        sync.RWMutex
	hasCache  bool
	expiresAt time.Time
	revoked   map[string]struct{}
}

// NewRevocationChecker constructs a RevocationChecker with a default 30s TTL when ttl <= 0.
func NewRevocationChecker(read ObjectReader, ttl time.Duration) *RevocationChecker {
	if ttl <= 0 {
		ttl = defaultRevocationTTL
	}
	return &RevocationChecker{
		read: read,
		ttl:  ttl,
		now:  time.Now,
	}
}

// Invalidate clears the cached revocation set so the next check fetches fresh data.
func (c *RevocationChecker) Invalidate() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.hasCache = false
	c.expiresAt = time.Time{}
	c.revoked = nil
}

// IsRevoked reports whether jti appears in the revocation list.
func (c *RevocationChecker) IsRevoked(ctx context.Context, jti string) (bool, error) {
	if jti == "" {
		return false, nil
	}

	now := c.now()
	c.mu.RLock()
	if c.hasCache && now.Before(c.expiresAt) {
		_, ok := c.revoked[jti]
		c.mu.RUnlock()
		return ok, nil
	}
	c.mu.RUnlock()

	c.refreshMu.Lock()
	defer c.refreshMu.Unlock()

	// Double-check after acquiring refreshMu in case another goroutine refreshed it.
	now = c.now()
	c.mu.RLock()
	if c.hasCache && now.Before(c.expiresAt) {
		_, ok := c.revoked[jti]
		c.mu.RUnlock()
		return ok, nil
	}
	c.mu.RUnlock()

	if c.read == nil {
		return false, errors.New("revocation reader is nil")
	}

	data, err := c.read(ctx, RevokedListKey)
	nextSet := make(map[string]struct{})
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) && !errors.Is(err, ErrNotFound) {
			return false, err
		}
	} else if len(bytes.TrimSpace(data)) > 0 {
		var list RevokedList
		if err := json.Unmarshal(data, &list); err != nil {
			return false, fmt.Errorf("parse %s: %w", RevokedListKey, err)
		}
		for _, entry := range list.Revoked {
			if entry.JTI != "" {
				nextSet[entry.JTI] = struct{}{}
			}
		}
	}

	fetchedAt := c.now()
	c.mu.Lock()
	c.revoked = nextSet
	c.expiresAt = fetchedAt.Add(c.ttl)
	c.hasCache = true
	_, ok := c.revoked[jti]
	c.mu.Unlock()

	return ok, nil
}
