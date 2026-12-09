//go:build !localonly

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
	"time"

	"cloud.google.com/go/storage"
	"google.golang.org/api/googleapi"
	"google.golang.org/api/iterator"
	"google.golang.org/api/option"
)

const (
	cloudBackendsEnabled  = true
	gcsChunkStagingPrefix = "_uploads/chunks/"
	maxGCSComposeParts    = 32
)

var _ BlobStore = (*GCSBlobStore)(nil)

// GCSBlobStore implements BlobStore backed by Google Cloud Storage.
type GCSBlobStore struct {
	client     *storage.Client
	bucketName string
}

// NewGCSBlobStore constructs a bucket-scoped GCSBlobStore.
func NewGCSBlobStore(ctx context.Context, bucketName string, opts ...option.ClientOption) (*GCSBlobStore, error) {
	if bucketName == "" {
		return nil, errors.New("storage: GCS bucket name is required")
	}
	client, err := storage.NewClient(ctx, opts...)
	if err != nil {
		return nil, fmt.Errorf("storage: failed to create GCS client: %w", err)
	}
	return &GCSBlobStore{
		client:     client,
		bucketName: bucketName,
	}, nil
}

// Close releases underlying GCS client resources.
func (g *GCSBlobStore) Close() error {
	if g.client == nil {
		return nil
	}
	return g.client.Close()
}

func (g *GCSBlobStore) List(ctx context.Context, opts ListOptions) (*ListResult, error) {
	bkt := g.client.Bucket(g.bucketName)
	it := bkt.Objects(ctx, &storage.Query{
		Prefix: opts.Prefix,
	})

	blobs := make([]BlobInfo, 0)
	for {
		attrs, err := it.Next()
		if errors.Is(err, iterator.Done) {
			break
		}
		if err != nil {
			return nil, err
		}
		if strings.HasPrefix(attrs.Name, chunkUploadPrefix) {
			continue
		}
		blobs = append(blobs, gcsAttrsToBlobInfo(attrs))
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

func (g *GCSBlobStore) Stat(ctx context.Context, key string) (*BlobInfo, error) {
	attrs, err := g.client.Bucket(g.bucketName).Object(key).Attrs(ctx)
	if err != nil {
		return nil, mapGCSError(err)
	}
	info := gcsAttrsToBlobInfo(attrs)
	return &info, nil
}

func (g *GCSBlobStore) Get(ctx context.Context, key string, byteRange *ByteRange) (io.ReadCloser, *BlobInfo, error) {
	if err := validateByteRange(byteRange); err != nil {
		return nil, nil, err
	}

	obj := g.client.Bucket(g.bucketName).Object(key)
	attrs, err := obj.Attrs(ctx)
	if err != nil {
		return nil, nil, mapGCSError(err)
	}

	var reader io.ReadCloser
	if byteRange != nil {
		if byteRange.Start >= attrs.Size {
			return nil, nil, fmt.Errorf("storage: byte range [%d, %d] out of bounds for size %d", byteRange.Start, byteRange.End, attrs.Size)
		}
		length := byteRange.End - byteRange.Start + 1
		reader, err = obj.NewRangeReader(ctx, byteRange.Start, length)
	} else {
		reader, err = obj.NewReader(ctx)
	}
	if err != nil {
		return nil, nil, mapGCSError(err)
	}

	info := gcsAttrsToBlobInfo(attrs)
	return reader, &info, nil
}

func (g *GCSBlobStore) Put(ctx context.Context, key string, body io.Reader, size int64, contentType string, meta map[string]string) (*BlobInfo, error) {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	normMeta := normalizeMetadata(meta)

	writeCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	obj := g.client.Bucket(g.bucketName).Object(key)
	writer := obj.NewWriter(writeCtx)
	writer.ContentType = contentType
	writer.Metadata = normMeta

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
			return &BlobInfo{
				Key:          key,
				Size:         written,
				ETag:         fmt.Sprintf("\"%x\"", hasher.Sum(nil)),
				LastModified: time.Now().UTC(),
				ContentType:  contentType,
				Metadata:     normMeta,
			}, nil
		}
	}

	info := gcsAttrsToBlobInfo(attrs)
	if info.ETag == "\"\"" || info.ETag == "" {
		info.ETag = fmt.Sprintf("\"%x\"", hasher.Sum(nil))
	}
	return &info, nil
}

func (g *GCSBlobStore) Delete(ctx context.Context, key string) error {
	err := g.client.Bucket(g.bucketName).Object(key).Delete(ctx)
	if err == nil || isGCSNotFound(err) {
		return nil
	}
	return err
}

func (g *GCSBlobStore) CreateChunkedUpload(ctx context.Context, key string, contentType string, meta map[string]string) (string, error) {
	if key == "" {
		return "", errors.New("storage: key is required")
	}
	return newUploadNonce()
}

func (g *GCSBlobStore) UploadChunk(ctx context.Context, key string, backendUploadID string, partNumber int, body io.Reader, size int64) (*ChunkInfo, error) {
	if err := validateUploadID(backendUploadID); err != nil {
		return nil, err
	}
	if partNumber < 1 {
		return nil, fmt.Errorf("storage: invalid part number %d", partNumber)
	}

	partKey := gcsChunkPartKey(backendUploadID, partNumber)

	writeCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	writer := g.client.Bucket(g.bucketName).Object(partKey).NewWriter(writeCtx)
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

	return &ChunkInfo{
		PartNumber: partNumber,
		ETag:       fmt.Sprintf("\"%x\"", hasher.Sum(nil)),
		Size:       written,
	}, nil
}

func (g *GCSBlobStore) CompleteChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo, contentType string, meta map[string]string) (*BlobInfo, error) {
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

	partKeys := make([]string, 0, len(sorted))
	for _, c := range sorted {
		if c.PartNumber < 1 {
			return nil, fmt.Errorf("storage: invalid part number %d", c.PartNumber)
		}
		partKeys = append(partKeys, gcsChunkPartKey(backendUploadID, c.PartNumber))
	}

	defer g.deleteKeysBestEffort(partKeys)

	if len(partKeys) == 0 {
		return g.Put(ctx, key, nil, 0, contentType, normMeta)
	}

	attrs, err := g.composeObjects(ctx, key, backendUploadID, partKeys, contentType, normMeta)
	if err != nil {
		return nil, mapGCSError(err)
	}

	info := gcsAttrsToBlobInfo(attrs)
	return &info, nil
}

func (g *GCSBlobStore) AbortChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo) error {
	if err := validateUploadID(backendUploadID); err != nil {
		return err
	}
	bkt := g.client.Bucket(g.bucketName)
	for _, c := range chunks {
		_ = bkt.Object(gcsChunkPartKey(backendUploadID, c.PartNumber)).Delete(ctx)
	}
	// Also clean up any staged chunks under this upload ID when chunks are omitted.
	prefix := fmt.Sprintf("%s%s/", gcsChunkStagingPrefix, backendUploadID)
	it := bkt.Objects(ctx, &storage.Query{Prefix: prefix})
	for {
		attrs, err := it.Next()
		if err != nil {
			break
		}
		_ = bkt.Object(attrs.Name).Delete(ctx)
	}
	return nil
}

func (g *GCSBlobStore) ListPrefixes(ctx context.Context, prefix string) ([]string, error) {
	bkt := g.client.Bucket(g.bucketName)
	it := bkt.Objects(ctx, &storage.Query{
		Prefix:    prefix,
		Delimiter: "/",
	})

	prefixes := make([]string, 0)
	for {
		attrs, err := it.Next()
		if errors.Is(err, iterator.Done) {
			break
		}
		if err != nil {
			return nil, err
		}
		if attrs.Prefix == "" || strings.HasPrefix(attrs.Prefix, chunkUploadPrefix) {
			continue
		}
		prefixes = append(prefixes, attrs.Prefix)
	}

	sort.Strings(prefixes)
	return prefixes, nil
}

func (g *GCSBlobStore) composeObjects(ctx context.Context, dstKey, uploadID string, srcKeys []string, contentType string, metadata map[string]string) (*storage.ObjectAttrs, error) {
	bkt := g.client.Bucket(g.bucketName)
	current := srcKeys
	round := 0
	var intermediates []string
	defer func() {
		g.deleteKeysBestEffort(intermediates)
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
			tmpKey := fmt.Sprintf("%s%s/compose-%d-%d", gcsChunkStagingPrefix, uploadID, round, i)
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

func (g *GCSBlobStore) deleteKeysBestEffort(keys []string) {
	bkt := g.client.Bucket(g.bucketName)
	for _, k := range keys {
		_ = bkt.Object(k).Delete(context.Background())
	}
}

func gcsChunkPartKey(uploadID string, partNumber int) string {
	return fmt.Sprintf("%s%s/%d", gcsChunkStagingPrefix, uploadID, partNumber)
}

func gcsAttrsToBlobInfo(attrs *storage.ObjectAttrs) BlobInfo {
	etag := formatMD5ETag(attrs.MD5)
	if (etag == "\"\"" || etag == "") && attrs.Etag != "" {
		etag = fmt.Sprintf("\"%s\"", strings.Trim(attrs.Etag, "\""))
	}
	return BlobInfo{
		Key:          attrs.Name,
		Size:         attrs.Size,
		ETag:         etag,
		LastModified: attrs.Updated,
		ContentType:  attrs.ContentType,
		Metadata:     normalizeMetadata(attrs.Metadata),
	}
}

func formatMD5ETag(sum []byte) string {
	if len(sum) == 0 {
		return "\"\""
	}
	return fmt.Sprintf("\"%x\"", sum)
}

func isGCSNotFound(err error) bool {
	if errors.Is(err, storage.ErrObjectNotExist) {
		return true
	}
	var gErr *googleapi.Error
	return errors.As(err, &gErr) && gErr.Code == http.StatusNotFound
}

func mapGCSError(err error) error {
	if isGCSNotFound(err) {
		return ErrBlobNotFound
	}
	return err
}
