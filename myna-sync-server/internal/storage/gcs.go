package storage

import (
	"context"
	"crypto/md5"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"cloud.google.com/go/storage"
	"google.golang.org/api/googleapi"
	"google.golang.org/api/iterator"
)

const (
	multipartTempPrefix = "_s3_multipart/"
	maxGCSComposeParts  = 32
)

type GCSDriver struct {
	client     *storage.Client
	bucketName string
	mu         sync.RWMutex
	uploads    map[string]*gcsMultipartSession
}

type gcsMultipartSession struct {
	Key         string
	ContentType string
	Metadata    map[string]string
	Parts       map[int]string // partNumber -> temporary GCS object key
}

func NewGCSDriver(ctx context.Context, bucketName string) (*GCSDriver, error) {
	client, err := storage.NewClient(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to create GCS client: %w", err)
	}
	return &GCSDriver{
		client:     client,
		bucketName: bucketName,
		uploads:    make(map[string]*gcsMultipartSession),
	}, nil
}

func (g *GCSDriver) HeadBucket(ctx context.Context, bucket string) error {
	bkt := g.client.Bucket(g.bucketName)
	_, err := bkt.Attrs(ctx)
	if err == nil {
		return nil
	}

	// Service accounts with roles/storage.objectAdmin lack storage.buckets.get
	// (causing Attrs to return 403), but still have storage.objects.list.
	var gErr *googleapi.Error
	if errors.As(err, &gErr) && gErr.Code == http.StatusForbidden {
		it := bkt.Objects(ctx, &storage.Query{})
		_, listErr := it.Next()
		if listErr == nil || errors.Is(listErr, iterator.Done) {
			return nil
		}
		return listErr
	}
	return err
}

func (g *GCSDriver) ListObjectsV2(ctx context.Context, bucket string, opts ListObjectsOptions) (*ListObjectsResult, error) {
	bkt := g.client.Bucket(g.bucketName)
	query := &storage.Query{
		Prefix: opts.Prefix,
	}

	it := bkt.Objects(ctx, query)
	var objects []ObjectInfo

	for {
		attrs, err := it.Next()
		if err == iterator.Done {
			break
		}
		if err != nil {
			return nil, err
		}
		if strings.HasPrefix(attrs.Name, multipartTempPrefix) {
			continue
		}

		metadata := make(map[string]string, len(attrs.Metadata))
		for k, v := range attrs.Metadata {
			metadata[k] = v
		}

		etag := formatMD5ETag(attrs.MD5)
		objects = append(objects, ObjectInfo{
			Key:          attrs.Name,
			Size:         attrs.Size,
			ETag:         etag,
			LastModified: attrs.Updated,
			ContentType:  attrs.ContentType,
			Metadata:     metadata,
		})
	}

	sort.Slice(objects, func(i, j int) bool {
		return objects[i].Key < objects[j].Key
	})

	startIdx := 0
	if opts.ContinuationToken != "" {
		startIdx = len(objects)
		for i, obj := range objects {
			if obj.Key > opts.ContinuationToken {
				startIdx = i
				break
			}
		}
	}

	if startIdx >= len(objects) {
		return &ListObjectsResult{
			Objects:     nil,
			IsTruncated: false,
		}, nil
	}

	maxKeys := opts.MaxKeys
	if maxKeys <= 0 {
		maxKeys = 1000
	}

	endIdx := startIdx + maxKeys
	isTruncated := false
	nextToken := ""

	if endIdx < len(objects) {
		isTruncated = true
		nextToken = objects[endIdx-1].Key
		objects = objects[startIdx:endIdx]
	} else {
		objects = objects[startIdx:]
	}

	return &ListObjectsResult{
		Objects:               objects,
		IsTruncated:           isTruncated,
		NextContinuationToken: nextToken,
	}, nil
}

func (g *GCSDriver) HeadObject(ctx context.Context, bucket, key string) (*ObjectInfo, error) {
	obj := g.client.Bucket(g.bucketName).Object(key)
	attrs, err := obj.Attrs(ctx)
	if err != nil {
		return nil, osErr(err)
	}

	metadata := make(map[string]string, len(attrs.Metadata))
	for k, v := range attrs.Metadata {
		metadata[k] = v
	}

	return &ObjectInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         formatMD5ETag(attrs.MD5),
		LastModified: attrs.Updated,
		ContentType:  attrs.ContentType,
		Metadata:     metadata,
	}, nil
}

func (g *GCSDriver) GetObject(ctx context.Context, bucket, key string) (io.ReadCloser, *ObjectInfo, error) {
	obj := g.client.Bucket(g.bucketName).Object(key)
	attrs, err := obj.Attrs(ctx)
	if err != nil {
		return nil, nil, osErr(err)
	}

	reader, err := obj.NewReader(ctx)
	if err != nil {
		return nil, nil, err
	}

	metadata := make(map[string]string, len(attrs.Metadata))
	for k, v := range attrs.Metadata {
		metadata[k] = v
	}

	meta := &ObjectInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         formatMD5ETag(attrs.MD5),
		LastModified: attrs.Updated,
		ContentType:  attrs.ContentType,
		Metadata:     metadata,
	}

	return reader, meta, nil
}

func (g *GCSDriver) PutObject(ctx context.Context, bucket, key string, body io.Reader, size int64, contentType string, metadata map[string]string) (*ObjectInfo, error) {
	writeCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	obj := g.client.Bucket(g.bucketName).Object(key)
	writer := obj.NewWriter(writeCtx)
	writer.ContentType = contentType
	writer.Metadata = metadata

	hasher := md5.New()
	var written int64
	if body != nil {
		var err error
		written, err = io.Copy(writer, io.TeeReader(body, hasher))
		if err != nil {
			cancel()
			_ = writer.Close()
			return nil, err
		}
	}

	if err := writer.Close(); err != nil {
		return nil, err
	}

	attrs := writer.Attrs()
	if attrs == nil {
		var err error
		attrs, err = obj.Attrs(ctx)
		if err != nil {
			return &ObjectInfo{
				Key:          key,
				Size:         written,
				ETag:         fmt.Sprintf("\"%x\"", hasher.Sum(nil)),
				LastModified: time.Now().UTC(),
				ContentType:  contentType,
				Metadata:     metadata,
			}, nil
		}
	}

	persistedMeta := make(map[string]string, len(attrs.Metadata))
	for k, v := range attrs.Metadata {
		persistedMeta[k] = v
	}

	etag := formatMD5ETag(attrs.MD5)
	if etag == "\"\"" {
		etag = fmt.Sprintf("\"%x\"", hasher.Sum(nil))
	}

	return &ObjectInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         etag,
		LastModified: attrs.Updated,
		ContentType:  attrs.ContentType,
		Metadata:     persistedMeta,
	}, nil
}

func (g *GCSDriver) DeleteObject(ctx context.Context, bucket, key string) error {
	obj := g.client.Bucket(g.bucketName).Object(key)
	err := obj.Delete(ctx)
	if err == storage.ErrObjectNotExist {
		return nil
	}
	return err
}

func (g *GCSDriver) CreateMultipartUpload(ctx context.Context, bucket, key string, contentType string, metadata map[string]string) (string, error) {
	g.mu.Lock()
	defer g.mu.Unlock()

	if contentType == "" {
		contentType = "application/octet-stream"
	}

	uploadID := fmt.Sprintf("gcs-upload-%d", time.Now().UnixNano())
	g.uploads[uploadID] = &gcsMultipartSession{
		Key:         key,
		ContentType: contentType,
		Metadata:    metadata,
		Parts:       make(map[int]string),
	}
	return uploadID, nil
}

func (g *GCSDriver) UploadPart(ctx context.Context, bucket, key, uploadID string, partNumber int, body io.Reader, size int64) (*PartInfo, error) {
	g.mu.RLock()
	_, ok := g.uploads[uploadID]
	g.mu.RUnlock()
	if !ok {
		return nil, fmt.Errorf("invalid upload ID")
	}

	partKey := fmt.Sprintf("%s%s/%d", multipartTempPrefix, uploadID, partNumber)

	writeCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	writer := g.client.Bucket(g.bucketName).Object(partKey).NewWriter(writeCtx)
	hasher := md5.New()
	written, err := io.Copy(writer, io.TeeReader(body, hasher))
	if err != nil {
		cancel()
		_ = writer.Close()
		return nil, err
	}
	if err := writer.Close(); err != nil {
		return nil, err
	}

	etag := fmt.Sprintf("\"%x\"", hasher.Sum(nil))

	g.mu.Lock()
	sess, ok := g.uploads[uploadID]
	if !ok {
		g.mu.Unlock()
		_ = g.client.Bucket(g.bucketName).Object(partKey).Delete(ctx)
		return nil, fmt.Errorf("invalid upload ID")
	}
	sess.Parts[partNumber] = partKey
	g.mu.Unlock()

	return &PartInfo{
		PartNumber: partNumber,
		ETag:       etag,
		Size:       written,
	}, nil
}

func (g *GCSDriver) CompleteMultipartUpload(ctx context.Context, bucket, key, uploadID string, parts []PartInfo) (*ObjectInfo, error) {
	g.mu.Lock()
	sess, ok := g.uploads[uploadID]
	if !ok {
		g.mu.Unlock()
		return nil, fmt.Errorf("invalid upload ID")
	}
	delete(g.uploads, uploadID)
	g.mu.Unlock()

	sort.Slice(parts, func(i, j int) bool {
		return parts[i].PartNumber < parts[j].PartNumber
	})

	partKeys := make([]string, 0, len(parts))
	for _, p := range parts {
		partKey, exists := sess.Parts[p.PartNumber]
		if !exists {
			g.cleanupTempParts(ctx, sess.Parts)
			return nil, fmt.Errorf("missing part %d", p.PartNumber)
		}
		partKeys = append(partKeys, partKey)
	}

	defer g.cleanupTempParts(context.Background(), sess.Parts)

	attrs, err := g.composeObjects(ctx, key, uploadID, partKeys, sess.ContentType, sess.Metadata)
	if err != nil {
		return nil, err
	}

	persistedMeta := make(map[string]string, len(attrs.Metadata))
	for k, v := range attrs.Metadata {
		persistedMeta[k] = v
	}

	return &ObjectInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         formatMD5ETag(attrs.MD5),
		LastModified: attrs.Updated,
		ContentType:  attrs.ContentType,
		Metadata:     persistedMeta,
	}, nil
}

func (g *GCSDriver) AbortMultipartUpload(ctx context.Context, bucket, key, uploadID string) error {
	g.mu.Lock()
	sess, ok := g.uploads[uploadID]
	if ok {
		delete(g.uploads, uploadID)
	}
	g.mu.Unlock()

	if ok {
		g.cleanupTempParts(ctx, sess.Parts)
	}
	return nil
}

func (g *GCSDriver) composeObjects(ctx context.Context, dstKey, uploadID string, srcKeys []string, contentType string, metadata map[string]string) (*storage.ObjectAttrs, error) {
	bkt := g.client.Bucket(g.bucketName)
	if len(srcKeys) == 0 {
		info, err := g.PutObject(ctx, g.bucketName, dstKey, nil, 0, contentType, metadata)
		if err != nil {
			return nil, err
		}
		return &storage.ObjectAttrs{
			Name:        info.Key,
			Size:        info.Size,
			ContentType: info.ContentType,
			Metadata:    info.Metadata,
			Updated:     info.LastModified,
		}, nil
	}

	current := srcKeys
	round := 0
	var intermediates []string
	defer func() {
		for _, k := range intermediates {
			_ = bkt.Object(k).Delete(context.Background())
		}
	}()

	for len(current) > maxGCSComposeParts {
		round++
		var next []string
		for i := 0; i < len(current); i += maxGCSComposeParts {
			end := i + maxGCSComposeParts
			if end > len(current) {
				end = len(current)
			}
			chunk := current[i:end]
			if len(chunk) == 1 {
				next = append(next, chunk[0])
				continue
			}
			tmpKey := fmt.Sprintf("%s%s/compose-%d-%d", multipartTempPrefix, uploadID, round, i)
			intermediates = append(intermediates, tmpKey)
			srcs := make([]*storage.ObjectHandle, len(chunk))
			for j, k := range chunk {
				srcs[j] = bkt.Object(k)
			}
			if _, err := bkt.Object(tmpKey).ComposerFrom(srcs...).Run(ctx); err != nil {
				return nil, err
			}
			next = append(next, tmpKey)
		}
		current = next
	}

	srcs := make([]*storage.ObjectHandle, len(current))
	for i, k := range current {
		srcs[i] = bkt.Object(k)
	}
	composer := bkt.Object(dstKey).ComposerFrom(srcs...)
	composer.ContentType = contentType
	composer.Metadata = metadata
	return composer.Run(ctx)
}

func (g *GCSDriver) cleanupTempParts(ctx context.Context, parts map[int]string) {
	bkt := g.client.Bucket(g.bucketName)
	for _, partKey := range parts {
		_ = bkt.Object(partKey).Delete(ctx)
	}
}

func formatMD5ETag(sum []byte) string {
	if len(sum) == 0 {
		return "\"\""
	}
	return fmt.Sprintf("\"%x\"", sum)
}

func osErr(err error) error {
	if err == storage.ErrObjectNotExist {
		return storage.ErrObjectNotExist
	}
	return err
}
