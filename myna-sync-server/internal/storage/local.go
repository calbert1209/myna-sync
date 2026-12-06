package storage

import (
	"bytes"
	"context"
	"crypto/md5"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type multipartSession struct {
	Key         string
	ContentType string
	Metadata    map[string]string
	Parts       map[int]*partData
}

type partData struct {
	PartNumber int
	ETag       string
	Data       []byte
}

// LocalDriver implements StorageDriver on local disk / memory.
type LocalDriver struct {
	baseDir string
	mu      sync.RWMutex
	uploads map[string]*multipartSession
}

func NewLocalDriver(baseDir string) (*LocalDriver, error) {
	if err := os.MkdirAll(baseDir, 0755); err != nil {
		return nil, fmt.Errorf("failed to create base dir: %w", err)
	}
	return &LocalDriver{
		baseDir: baseDir,
		uploads: make(map[string]*multipartSession),
	}, nil
}

func (d *LocalDriver) HeadBucket(ctx context.Context, bucket string) error {
	bucketDir := filepath.Join(d.baseDir, bucket)
	if _, err := os.Stat(bucketDir); os.IsNotExist(err) {
		return os.MkdirAll(bucketDir, 0755)
	}
	return nil
}

func (d *LocalDriver) ListObjectsV2(ctx context.Context, bucket string, opts ListObjectsOptions) (*ListObjectsResult, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()

	bucketDir := filepath.Join(d.baseDir, bucket)
	if _, err := os.Stat(bucketDir); os.IsNotExist(err) {
		if err := os.MkdirAll(bucketDir, 0755); err != nil {
			return nil, err
		}
	}

	var allObjects []ObjectInfo
	err := filepath.Walk(bucketDir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if strings.HasSuffix(path, ".meta") || strings.HasSuffix(path, ".folder_meta") {
			return nil
		}

		rel, err := filepath.Rel(bucketDir, path)
		if err != nil || rel == "." {
			return nil
		}
		key := filepath.ToSlash(rel)
		if info.IsDir() {
			key = key + "/"
		}

		if opts.Prefix != "" && !strings.HasPrefix(key, opts.Prefix) {
			return nil
		}

		metaPath := path + ".meta"
		if info.IsDir() {
			metaPath = path + ".folder_meta"
		}

		metadata := make(map[string]string)
		if metaDataBytes, err := os.ReadFile(metaPath); err == nil {
			lines := strings.Split(string(metaDataBytes), "\n")
			for _, line := range lines {
				parts := strings.SplitN(line, ":", 2)
				if len(parts) == 2 {
					metadata[strings.TrimSpace(parts[0])] = strings.TrimSpace(parts[1])
				}
			}
		}

		size := info.Size()
		etag := "\"d41d8cd98f00b204e9800998ecf8427e\""
		if !info.IsDir() {
			data, _ := os.ReadFile(path)
			etag = fmt.Sprintf("\"%x\"", md5.Sum(data))
		} else {
			size = 0
		}

		allObjects = append(allObjects, ObjectInfo{
			Key:          key,
			Size:         size,
			ETag:         etag,
			LastModified: info.ModTime(),
			ContentType:  "application/octet-stream",
			Metadata:     metadata,
		})
		return nil
	})
	if err != nil {
		return nil, err
	}

	sort.Slice(allObjects, func(i, j int) bool {
		return allObjects[i].Key < allObjects[j].Key
	})

	startIdx := 0
	if opts.ContinuationToken != "" {
		for i, obj := range allObjects {
			if obj.Key > opts.ContinuationToken {
				startIdx = i
				break
			}
		}
	}

	maxKeys := opts.MaxKeys
	if maxKeys <= 0 {
		maxKeys = 1000
	}

	endIdx := startIdx + maxKeys
	isTruncated := false
	nextToken := ""

	if endIdx < len(allObjects) {
		isTruncated = true
		nextToken = allObjects[endIdx-1].Key
		allObjects = allObjects[startIdx:endIdx]
	} else {
		allObjects = allObjects[startIdx:]
	}

	return &ListObjectsResult{
		Objects:               allObjects,
		IsTruncated:           isTruncated,
		NextContinuationToken: nextToken,
	}, nil
}

func (d *LocalDriver) HeadObject(ctx context.Context, bucket, key string) (*ObjectInfo, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()

	filePath := filepath.Join(d.baseDir, bucket, filepath.FromSlash(key))
	info, err := os.Stat(filePath)
	if err != nil {
		return nil, os.ErrNotExist
	}

	metaPath := filePath + ".meta"
	if info.IsDir() {
		metaPath = filePath + ".folder_meta"
	}
	metadata := make(map[string]string)
	if metaDataBytes, err := os.ReadFile(metaPath); err == nil {
		lines := strings.Split(string(metaDataBytes), "\n")
		for _, line := range lines {
			parts := strings.SplitN(line, ":", 2)
			if len(parts) == 2 {
				metadata[strings.TrimSpace(parts[0])] = strings.TrimSpace(parts[1])
			}
		}
	}

	size := info.Size()
	etag := "\"d41d8cd98f00b204e9800998ecf8427e\""
	if !info.IsDir() {
		data, _ := os.ReadFile(filePath)
		etag = fmt.Sprintf("\"%x\"", md5.Sum(data))
	} else {
		size = 0
	}

	return &ObjectInfo{
		Key:          key,
		Size:         size,
		ETag:         etag,
		LastModified: info.ModTime(),
		ContentType:  "application/octet-stream",
		Metadata:     metadata,
	}, nil
}

func (d *LocalDriver) GetObject(ctx context.Context, bucket, key string) (io.ReadCloser, *ObjectInfo, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()

	filePath := filepath.Join(d.baseDir, bucket, filepath.FromSlash(key))
	file, err := os.Open(filePath)
	if err != nil {
		return nil, nil, os.ErrNotExist
	}

	meta, err := d.HeadObject(ctx, bucket, key)
	if err != nil {
		file.Close()
		return nil, nil, err
	}

	return file, meta, nil
}

func (d *LocalDriver) PutObject(ctx context.Context, bucket, key string, body io.Reader, size int64, contentType string, metadata map[string]string) (*ObjectInfo, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	filePath := filepath.Join(d.baseDir, bucket, filepath.FromSlash(key))

	if strings.HasSuffix(key, "/") {
		// Folder marker object
		// If a file exists with this name, remove it
		if fi, err := os.Stat(filePath); err == nil && !fi.IsDir() {
			os.Remove(filePath)
		}
		if err := os.MkdirAll(filePath, 0755); err != nil {
			return nil, err
		}
		metaPath := filePath + ".folder_meta"
		var metaLines []string
		for k, v := range metadata {
			metaLines = append(metaLines, fmt.Sprintf("%s:%s", k, v))
		}
		os.WriteFile(metaPath, []byte(strings.Join(metaLines, "\n")), 0644)

		return &ObjectInfo{
			Key:          key,
			Size:         0,
			ETag:         "\"d41d8cd98f00b204e9800998ecf8427e\"",
			LastModified: time.Now(),
			ContentType:  contentType,
			Metadata:     metadata,
		}, nil
	}

	// Normal object upload
	dir := filepath.Dir(filePath)
	if fi, err := os.Stat(dir); err == nil && !fi.IsDir() {
		os.Remove(dir)
	}
	if err := os.MkdirAll(dir, 0755); err != nil {
		return nil, err
	}

	data, err := io.ReadAll(body)
	if err != nil {
		return nil, err
	}

	if err := os.WriteFile(filePath, data, 0644); err != nil {
		return nil, err
	}

	metaPath := filePath + ".meta"
	var metaLines []string
	for k, v := range metadata {
		metaLines = append(metaLines, fmt.Sprintf("%s:%s", k, v))
	}
	os.WriteFile(metaPath, []byte(strings.Join(metaLines, "\n")), 0644)

	etag := fmt.Sprintf("\"%x\"", md5.Sum(data))
	return &ObjectInfo{
		Key:          key,
		Size:         int64(len(data)),
		ETag:         etag,
		LastModified: time.Now(),
		ContentType:  contentType,
		Metadata:     metadata,
	}, nil
}

func (d *LocalDriver) DeleteObject(ctx context.Context, bucket, key string) error {
	d.mu.Lock()
	defer d.mu.Unlock()

	filePath := filepath.Join(d.baseDir, bucket, filepath.FromSlash(key))
	os.RemoveAll(filePath)
	os.Remove(filePath + ".meta")
	os.Remove(filePath + ".folder_meta")
	return nil
}

func (d *LocalDriver) CreateMultipartUpload(ctx context.Context, bucket, key string, contentType string, metadata map[string]string) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	uploadID := fmt.Sprintf("upload-%d", time.Now().UnixNano())
	d.uploads[uploadID] = &multipartSession{
		Key:         key,
		ContentType: contentType,
		Metadata:    metadata,
		Parts:       make(map[int]*partData),
	}
	return uploadID, nil
}

func (d *LocalDriver) UploadPart(ctx context.Context, bucket, key, uploadID string, partNumber int, body io.Reader, size int64) (*PartInfo, error) {
	d.mu.Lock()
	defer d.mu.Unlock()

	sess, ok := d.uploads[uploadID]
	if !ok {
		return nil, fmt.Errorf("invalid upload ID")
	}

	data, err := io.ReadAll(body)
	if err != nil {
		return nil, err
	}

	etag := fmt.Sprintf("\"%x\"", md5.Sum(data))
	sess.Parts[partNumber] = &partData{
		PartNumber: partNumber,
		ETag:       etag,
		Data:       data,
	}

	return &PartInfo{
		PartNumber: partNumber,
		ETag:       etag,
		Size:       int64(len(data)),
	}, nil
}

func (d *LocalDriver) CompleteMultipartUpload(ctx context.Context, bucket, key, uploadID string, parts []PartInfo) (*ObjectInfo, error) {
	d.mu.Lock()
	sess, ok := d.uploads[uploadID]
	if !ok {
		d.mu.Unlock()
		return nil, fmt.Errorf("invalid upload ID")
	}
	delete(d.uploads, uploadID)
	d.mu.Unlock()

	var buf bytes.Buffer
	sort.Slice(parts, func(i, j int) bool {
		return parts[i].PartNumber < parts[j].PartNumber
	})

	for _, p := range parts {
		pd, ok := sess.Parts[p.PartNumber]
		if !ok {
			return nil, fmt.Errorf("missing part %d", p.PartNumber)
		}
		buf.Write(pd.Data)
	}

	return d.PutObject(ctx, bucket, key, &buf, int64(buf.Len()), sess.ContentType, sess.Metadata)
}

func (d *LocalDriver) AbortMultipartUpload(ctx context.Context, bucket, key, uploadID string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.uploads, uploadID)
	return nil
}
