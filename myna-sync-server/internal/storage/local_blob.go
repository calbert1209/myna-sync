package storage

import (
	"context"
	"crypto/md5"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

const metaSidecarSuffix = ".meta.json"

var _ BlobStore = (*LocalBlobStore)(nil)

type localBlobMeta struct {
	ContentType   string            `json:"content_type"`
	Metadata      map[string]string `json:"metadata,omitempty"`
	ETag          string            `json:"etag,omitempty"`
	Size          int64             `json:"size,omitempty"`
	MTimeUnixNano int64             `json:"mtime_unix_nano,omitempty"`
}

// LocalBlobStore implements BlobStore on the local filesystem with JSON metadata sidecars.
type LocalBlobStore struct {
	baseDir string
	mu      sync.RWMutex
}

// NewLocalBlobStore initializes a LocalBlobStore rooted at baseDir.
func NewLocalBlobStore(baseDir string) (*LocalBlobStore, error) {
	if baseDir == "" {
		return nil, errors.New("storage: local base directory is required")
	}
	absDir, err := filepath.Abs(baseDir)
	if err != nil {
		return nil, fmt.Errorf("storage: resolve base dir: %w", err)
	}
	if err := os.MkdirAll(absDir, 0755); err != nil {
		return nil, fmt.Errorf("storage: create base dir: %w", err)
	}
	return &LocalBlobStore{baseDir: absDir}, nil
}

func (l *LocalBlobStore) List(ctx context.Context, opts ListOptions) (*ListResult, error) {
	l.mu.RLock()
	defer l.mu.RUnlock()

	blobs := make([]BlobInfo, 0)
	err := filepath.WalkDir(l.baseDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		rel, err := filepath.Rel(l.baseDir, path)
		if err != nil || rel == "." {
			return nil
		}
		key := filepath.ToSlash(rel)

		if d.IsDir() {
			if key == "_uploads" || strings.HasPrefix(key, chunkUploadPrefix) {
				return filepath.SkipDir
			}
			return nil
		}

		if strings.HasPrefix(key, chunkUploadPrefix) ||
			strings.HasSuffix(key, metaSidecarSuffix) ||
			strings.HasPrefix(d.Name(), ".tmp-") {
			return nil
		}

		if opts.Prefix != "" && !strings.HasPrefix(key, opts.Prefix) {
			return nil
		}

		info, err := d.Info()
		if err != nil {
			return err
		}

		blobInfo, err := l.buildBlobInfo(key, path, info)
		if err != nil {
			return err
		}
		blobs = append(blobs, *blobInfo)
		return nil
	})
	if err != nil {
		return nil, err
	}

	sort.Slice(blobs, func(i, j int) bool {
		return blobs[i].Key < blobs[j].Key
	})

	startIdx := 0
	if opts.Cursor != "" {
		startIdx = sort.Search(len(blobs), func(i int) bool {
			return blobs[i].Key > opts.Cursor
		})
	}

	if startIdx >= len(blobs) {
		return &ListResult{
			Blobs:     []BlobInfo{},
			Truncated: false,
		}, nil
	}

	limit := opts.Limit
	if limit <= 0 {
		limit = defaultListLimit
	}

	endIdx := startIdx + limit
	truncated := false
	nextCursor := ""
	if endIdx < len(blobs) {
		truncated = true
		nextCursor = blobs[endIdx-1].Key
		blobs = blobs[startIdx:endIdx]
	} else {
		blobs = blobs[startIdx:]
	}

	return &ListResult{
		Blobs:      blobs,
		NextCursor: nextCursor,
		Truncated:  truncated,
	}, nil
}

func (l *LocalBlobStore) Stat(ctx context.Context, key string) (*BlobInfo, error) {
	filePath, err := l.keyToPath(key)
	if err != nil {
		return nil, err
	}

	l.mu.RLock()
	defer l.mu.RUnlock()

	info, err := os.Stat(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, ErrBlobNotFound
		}
		return nil, err
	}
	if info.IsDir() {
		return nil, ErrBlobNotFound
	}

	return l.buildBlobInfo(key, filePath, info)
}

func (l *LocalBlobStore) Get(ctx context.Context, key string, byteRange *ByteRange) (io.ReadCloser, *BlobInfo, error) {
	if err := validateByteRange(byteRange); err != nil {
		return nil, nil, err
	}
	filePath, err := l.keyToPath(key)
	if err != nil {
		return nil, nil, err
	}

	l.mu.RLock()
	defer l.mu.RUnlock()

	f, err := os.Open(filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil, ErrBlobNotFound
		}
		return nil, nil, err
	}

	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if info.IsDir() {
		_ = f.Close()
		return nil, nil, ErrBlobNotFound
	}

	meta := readLocalMeta(filePath + metaSidecarSuffix)
	etag, ok := cachedETagIfValid(meta, info)
	if !ok {
		etag, err = computeFileMD5ETag(f)
		if err != nil {
			_ = f.Close()
			return nil, nil, err
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			_ = f.Close()
			return nil, nil, err
		}
	}

	blobInfo := &BlobInfo{
		Key:          key,
		Size:         info.Size(),
		ETag:         etag,
		LastModified: info.ModTime().UTC(),
		ContentType:  meta.ContentType,
		Metadata:     normalizeMetadata(meta.Metadata),
	}

	if byteRange != nil {
		if byteRange.Start >= info.Size() {
			_ = f.Close()
			return nil, nil, fmt.Errorf("storage: byte range [%d, %d] out of bounds for size %d", byteRange.Start, byteRange.End, info.Size())
		}
		length := byteRange.End - byteRange.Start + 1
		sr := io.NewSectionReader(f, byteRange.Start, length)
		return &sectionReadCloser{Reader: sr, Closer: f}, blobInfo, nil
	}

	return f, blobInfo, nil
}

func (l *LocalBlobStore) Put(ctx context.Context, key string, body io.Reader, size int64, contentType string, meta map[string]string) (*BlobInfo, error) {
	filePath, err := l.keyToPath(key)
	if err != nil {
		return nil, err
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	normMeta := normalizeMetadata(meta)

	l.mu.Lock()
	defer l.mu.Unlock()

	dir := filepath.Dir(filePath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, err
	}

	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := md5.New()
	var written int64
	if body != nil {
		written, err = io.Copy(tmp, io.TeeReader(body, hasher))
		if err != nil {
			_ = tmp.Close()
			return nil, err
		}
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}

	if err := os.Rename(tmpPath, filePath); err != nil {
		return nil, err
	}
	cleanupTmp = false

	statInfo, err := os.Stat(filePath)
	if err != nil {
		return nil, err
	}

	etag := fmt.Sprintf("\"%x\"", hasher.Sum(nil))
	if err := writeLocalMeta(filePath+metaSidecarSuffix, localBlobMeta{
		ContentType:   contentType,
		Metadata:      normMeta,
		ETag:          etag,
		Size:          statInfo.Size(),
		MTimeUnixNano: statInfo.ModTime().UnixNano(),
	}); err != nil {
		return nil, err
	}

	return &BlobInfo{
		Key:          key,
		Size:         written,
		ETag:         etag,
		LastModified: statInfo.ModTime().UTC(),
		ContentType:  contentType,
		Metadata:     normMeta,
	}, nil
}

func (l *LocalBlobStore) Delete(ctx context.Context, key string) error {
	filePath, err := l.keyToPath(key)
	if err != nil {
		return err
	}

	l.mu.Lock()
	defer l.mu.Unlock()

	if err := os.Remove(filePath); err != nil && !os.IsNotExist(err) {
		return err
	}
	if err := os.Remove(filePath + metaSidecarSuffix); err != nil && !os.IsNotExist(err) {
		return err
	}

	l.cleanupEmptyParentDirs(filepath.Dir(filePath))
	return nil
}

func (l *LocalBlobStore) CreateChunkedUpload(ctx context.Context, key string, contentType string, meta map[string]string) (string, error) {
	if _, err := l.keyToPath(key); err != nil {
		return "", err
	}
	return newUploadNonce()
}

func (l *LocalBlobStore) UploadChunk(ctx context.Context, key string, backendUploadID string, partNumber int, body io.Reader, size int64) (*ChunkInfo, error) {
	if _, err := l.keyToPath(key); err != nil {
		return nil, err
	}
	if err := validateUploadID(backendUploadID); err != nil {
		return nil, err
	}
	if partNumber < 1 {
		return nil, fmt.Errorf("storage: invalid part number %d", partNumber)
	}

	chunkDir := l.chunkUploadDir(backendUploadID)
	chunkPath := filepath.Join(chunkDir, strconv.Itoa(partNumber))

	l.mu.RLock()
	defer l.mu.RUnlock()

	if err := os.MkdirAll(chunkDir, 0755); err != nil {
		return nil, err
	}

	tmp, err := os.CreateTemp(chunkDir, ".tmp-*")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := md5.New()
	var written int64
	if body != nil {
		written, err = io.Copy(tmp, io.TeeReader(body, hasher))
		if err != nil {
			_ = tmp.Close()
			return nil, err
		}
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}

	if err := os.Rename(tmpPath, chunkPath); err != nil {
		return nil, err
	}
	cleanupTmp = false

	return &ChunkInfo{
		PartNumber: partNumber,
		ETag:       fmt.Sprintf("\"%x\"", hasher.Sum(nil)),
		Size:       written,
	}, nil
}

func (l *LocalBlobStore) CompleteChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo, contentType string, meta map[string]string) (*BlobInfo, error) {
	filePath, err := l.keyToPath(key)
	if err != nil {
		return nil, err
	}
	if err := validateUploadID(backendUploadID); err != nil {
		return nil, err
	}
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	normMeta := normalizeMetadata(meta)

	sorted := make([]ChunkInfo, len(chunks))
	copy(sorted, chunks)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].PartNumber < sorted[j].PartNumber
	})

	chunkDir := l.chunkUploadDir(backendUploadID)

	l.mu.Lock()
	defer l.mu.Unlock()

	dstDir := filepath.Dir(filePath)
	if err := os.MkdirAll(dstDir, 0755); err != nil {
		return nil, err
	}

	tmp, err := os.CreateTemp(dstDir, ".tmp-*")
	if err != nil {
		return nil, err
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := md5.New()
	mw := io.MultiWriter(tmp, hasher)
	var totalSize int64

	for _, c := range sorted {
		if c.PartNumber < 1 {
			_ = tmp.Close()
			return nil, fmt.Errorf("storage: invalid part number %d", c.PartNumber)
		}
		partPath := filepath.Join(chunkDir, strconv.Itoa(c.PartNumber))
		pf, err := os.Open(partPath)
		if err != nil {
			_ = tmp.Close()
			return nil, fmt.Errorf("storage: missing chunk %d: %w", c.PartNumber, err)
		}
		n, copyErr := io.Copy(mw, pf)
		_ = pf.Close()
		if copyErr != nil {
			_ = tmp.Close()
			return nil, copyErr
		}
		totalSize += n
	}

	if err := tmp.Close(); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpPath, filePath); err != nil {
		return nil, err
	}
	cleanupTmp = false

	statInfo, err := os.Stat(filePath)
	if err != nil {
		return nil, err
	}

	etag := fmt.Sprintf("\"%x\"", hasher.Sum(nil))
	if err := writeLocalMeta(filePath+metaSidecarSuffix, localBlobMeta{
		ContentType:   contentType,
		Metadata:      normMeta,
		ETag:          etag,
		Size:          statInfo.Size(),
		MTimeUnixNano: statInfo.ModTime().UnixNano(),
	}); err != nil {
		return nil, err
	}

	_ = os.RemoveAll(chunkDir)

	return &BlobInfo{
		Key:          key,
		Size:         totalSize,
		ETag:         etag,
		LastModified: statInfo.ModTime().UTC(),
		ContentType:  contentType,
		Metadata:     normMeta,
	}, nil
}

func (l *LocalBlobStore) AbortChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo) error {
	if err := validateUploadID(backendUploadID); err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	_ = os.RemoveAll(l.chunkUploadDir(backendUploadID))
	return nil
}

// CleanupStaleUploads removes abandoned chunked-upload staging directories older than maxAge.
func (l *LocalBlobStore) CleanupStaleUploads(ctx context.Context, maxAge time.Duration) (int, error) {
	if maxAge <= 0 {
		return 0, nil
	}

	chunksRoot := filepath.Join(l.baseDir, "_uploads", "chunks")
	entries, err := os.ReadDir(chunksRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	now := time.Now()
	removed := 0
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return removed, err
		}
		if !entry.IsDir() {
			continue
		}

		uploadDir := filepath.Join(chunksRoot, entry.Name())
		latest, err := latestDirActivity(uploadDir)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return removed, err
		}
		if now.Sub(latest) <= maxAge {
			continue
		}

		l.mu.Lock()
		latest, err = latestDirActivity(uploadDir)
		if err == nil && time.Since(latest) > maxAge {
			if rmErr := os.RemoveAll(uploadDir); rmErr != nil {
				l.mu.Unlock()
				return removed, rmErr
			}
			removed++
		}
		l.mu.Unlock()
	}

	return removed, nil
}

func latestDirActivity(dir string) (time.Time, error) {
	dirInfo, err := os.Stat(dir)
	if err != nil {
		return time.Time{}, err
	}
	latest := dirInfo.ModTime()

	children, err := os.ReadDir(dir)
	if err != nil {
		return time.Time{}, err
	}
	for _, child := range children {
		info, err := child.Info()
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return time.Time{}, err
		}
		if info.ModTime().After(latest) {
			latest = info.ModTime()
		}
	}
	return latest, nil
}

func (l *LocalBlobStore) ListPrefixes(ctx context.Context, prefix string) ([]string, error) {
	l.mu.RLock()
	defer l.mu.RUnlock()

	seen := make(map[string]struct{})
	err := filepath.WalkDir(l.baseDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		rel, err := filepath.Rel(l.baseDir, path)
		if err != nil || rel == "." {
			return nil
		}
		key := filepath.ToSlash(rel)

		if d.IsDir() {
			if key == "_uploads" || strings.HasPrefix(key, chunkUploadPrefix) {
				return filepath.SkipDir
			}
			return nil
		}

		if strings.HasPrefix(key, chunkUploadPrefix) ||
			strings.HasSuffix(key, metaSidecarSuffix) ||
			strings.HasPrefix(d.Name(), ".tmp-") {
			return nil
		}

		if prefix != "" && !strings.HasPrefix(key, prefix) {
			return nil
		}
		rest := strings.TrimPrefix(key, prefix)
		if idx := strings.IndexByte(rest, '/'); idx >= 0 {
			seen[prefix+rest[:idx+1]] = struct{}{}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	prefixes := make([]string, 0, len(seen))
	for p := range seen {
		prefixes = append(prefixes, p)
	}
	sort.Strings(prefixes)
	return prefixes, nil
}

func (l *LocalBlobStore) keyToPath(key string) (string, error) {
	if key == "" {
		return "", errors.New("storage: empty key")
	}
	if strings.HasPrefix(key, "/") || strings.HasSuffix(key, "/") ||
		strings.Contains(key, "\\") || strings.ContainsRune(key, 0) {
		return "", fmt.Errorf("storage: invalid key %q", key)
	}
	if strings.HasPrefix(key, chunkUploadPrefix) || strings.HasSuffix(key, metaSidecarSuffix) {
		return "", fmt.Errorf("storage: reserved key %q", key)
	}
	parts := strings.Split(key, "/")
	for _, seg := range parts {
		if seg == "" || seg == "." || seg == ".." || strings.HasPrefix(seg, ".tmp-") {
			return "", fmt.Errorf("storage: invalid key segment in %q", key)
		}
	}

	joined := filepath.Join(l.baseDir, filepath.FromSlash(key))
	absPath, err := filepath.Abs(joined)
	if err != nil {
		return "", err
	}
	rel, err := filepath.Rel(l.baseDir, absPath)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("storage: key escapes base directory: %q", key)
	}
	return absPath, nil
}

func (l *LocalBlobStore) chunkUploadDir(uploadID string) string {
	return filepath.Join(l.baseDir, "_uploads", "chunks", uploadID)
}

func (l *LocalBlobStore) buildBlobInfo(key, filePath string, info fs.FileInfo) (*BlobInfo, error) {
	meta := readLocalMeta(filePath + metaSidecarSuffix)
	etag, ok := cachedETagIfValid(meta, info)
	if !ok {
		f, err := os.Open(filePath)
		if err != nil {
			return nil, err
		}
		defer f.Close()

		etag, err = computeFileMD5ETag(f)
		if err != nil {
			return nil, err
		}
	}

	return &BlobInfo{
		Key:          key,
		Size:         info.Size(),
		ETag:         etag,
		LastModified: info.ModTime().UTC(),
		ContentType:  meta.ContentType,
		Metadata:     normalizeMetadata(meta.Metadata),
	}, nil
}

func cachedETagIfValid(meta localBlobMeta, info fs.FileInfo) (string, bool) {
	if meta.ETag != "" && meta.Size == info.Size() && meta.MTimeUnixNano == info.ModTime().UnixNano() {
		return meta.ETag, true
	}
	return "", false
}

func (l *LocalBlobStore) cleanupEmptyParentDirs(dir string) {
	for dir != l.baseDir && strings.HasPrefix(dir, l.baseDir+string(filepath.Separator)) {
		if err := os.Remove(dir); err != nil {
			break
		}
		dir = filepath.Dir(dir)
	}
}

func computeFileMD5ETag(r io.Reader) (string, error) {
	hasher := md5.New()
	if _, err := io.Copy(hasher, r); err != nil {
		return "", err
	}
	return fmt.Sprintf("\"%x\"", hasher.Sum(nil)), nil
}

func readLocalMeta(metaPath string) localBlobMeta {
	meta := localBlobMeta{
		ContentType: "application/octet-stream",
		Metadata:    map[string]string{},
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return meta
	}
	var parsed localBlobMeta
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return meta
	}
	if parsed.ContentType != "" {
		meta.ContentType = parsed.ContentType
	}
	if parsed.Metadata != nil {
		meta.Metadata = parsed.Metadata
	}
	meta.ETag = parsed.ETag
	meta.Size = parsed.Size
	meta.MTimeUnixNano = parsed.MTimeUnixNano
	return meta
}

func writeLocalMeta(metaPath string, meta localBlobMeta) error {
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(metaPath), ".tmp-meta-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, metaPath); err != nil {
		return err
	}
	cleanupTmp = false
	return nil
}

type sectionReadCloser struct {
	io.Reader
	io.Closer
}
