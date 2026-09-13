package storage

import (
	"bytes"
	"context"
	"crypto/md5"
	"fmt"
	"io"
	"sort"
	"sync"
	"time"

	"cloud.google.com/go/storage"
	"google.golang.org/api/iterator"
)

type GCSDriver struct {
	client    *storage.Client
	bucketName string
	mu        sync.RWMutex
	uploads   map[string]*gcsMultipartSession
}

type gcsMultipartSession struct {
	Key         string
	ContentType string
	Metadata    map[string]string
	Parts       map[int][]byte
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

		metadata := make(map[string]string)
		for k, v := range attrs.Metadata {
			metadata[k] = v
		}

		etag := fmt.Sprintf("\"%x\"", attrs.MD5)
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
		for i, obj := range objects {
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

	metadata := make(map[string]string)
	for k, v := range attrs.Metadata {
		metadata[k] = v
	}

	etag := fmt.Sprintf("\"%x\"", attrs.MD5)
	return &ObjectInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         etag,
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

	metadata := make(map[string]string)
	for k, v := range attrs.Metadata {
		metadata[k] = v
	}

	etag := fmt.Sprintf("\"%x\"", attrs.MD5)
	meta := &ObjectInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         etag,
		LastModified: attrs.Updated,
		ContentType:  attrs.ContentType,
		Metadata:     metadata,
	}

	return reader, meta, nil
}

func (g *GCSDriver) PutObject(ctx context.Context, bucket, key string, body io.Reader, size int64, contentType string, metadata map[string]string) (*ObjectInfo, error) {
	obj := g.client.Bucket(g.bucketName).Object(key)
	writer := obj.NewWriter(ctx)
	writer.ContentType = contentType
	writer.Metadata = metadata

	data, err := io.ReadAll(body)
	if err != nil {
		return nil, err
	}

	if _, err := writer.Write(data); err != nil {
		return nil, err
	}

	if err := writer.Close(); err != nil {
		return nil, err
	}

	attrs, err := obj.Attrs(ctx)
	if err != nil {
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

	etag := fmt.Sprintf("\"%x\"", attrs.MD5)
	return &ObjectInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         etag,
		LastModified: attrs.Updated,
		ContentType:  attrs.ContentType,
		Metadata:     metadata,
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

	uploadID := fmt.Sprintf("gcs-upload-%d", time.Now().UnixNano())
	g.uploads[uploadID] = &gcsMultipartSession{
		Key:         key,
		ContentType: contentType,
		Metadata:    metadata,
		Parts:       make(map[int][]byte),
	}
	return uploadID, nil
}

func (g *GCSDriver) UploadPart(ctx context.Context, bucket, key, uploadID string, partNumber int, body io.Reader, size int64) (*PartInfo, error) {
	g.mu.Lock()
	defer g.mu.Unlock()

	sess, ok := g.uploads[uploadID]
	if !ok {
		return nil, fmt.Errorf("invalid upload ID")
	}

	data, err := io.ReadAll(body)
	if err != nil {
		return nil, err
	}

	etag := fmt.Sprintf("\"%x\"", md5.Sum(data))
	sess.Parts[partNumber] = data

	return &PartInfo{
		PartNumber: partNumber,
		ETag:       etag,
		Size:       int64(len(data)),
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

	var buf bytes.Buffer
	sort.Slice(parts, func(i, j int) bool {
		return parts[i].PartNumber < parts[j].PartNumber
	})

	for _, p := range parts {
		data, ok := sess.Parts[p.PartNumber]
		if !ok {
			return nil, fmt.Errorf("missing part %d", p.PartNumber)
		}
		buf.Write(data)
	}

	return g.PutObject(ctx, bucket, key, &buf, int64(buf.Len()), sess.ContentType, sess.Metadata)
}

func (g *GCSDriver) AbortMultipartUpload(ctx context.Context, bucket, key, uploadID string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.uploads, uploadID)
	return nil
}

func osErr(err error) error {
	if err == storage.ErrObjectNotExist {
		return storage.ErrObjectNotExist
	}
	return err
}
