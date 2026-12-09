//go:build !localonly

package storage

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	awshttp "github.com/aws/aws-sdk-go-v2/aws/transport/http"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/aws/smithy-go"
)

const defaultS3HeadWorkers = 16

var _ BlobStore = (*S3BlobStore)(nil)

// S3Config configures an S3BlobStore (compatible with AWS S3, Cloudflare R2, Backblaze B2, MinIO).
type S3Config struct {
	Bucket          string
	Region          string
	Endpoint        string
	AccessKeyID     string
	SecretAccessKey string
	ForcePathStyle  bool
	HeadWorkers     int
}

// S3BlobStore implements BlobStore backed by an S3-compatible object store.
type S3BlobStore struct {
	client      *s3.Client
	bucket      string
	headWorkers int
}

// NewS3BlobStore constructs an S3BlobStore from cfg.
func NewS3BlobStore(ctx context.Context, cfg S3Config) (*S3BlobStore, error) {
	if cfg.Bucket == "" {
		return nil, errors.New("storage: S3 bucket is required")
	}
	region := cfg.Region
	if region == "" {
		region = "us-east-1"
	}
	headWorkers := cfg.HeadWorkers
	if headWorkers <= 0 {
		headWorkers = defaultS3HeadWorkers
	}

	loadOpts := []func(*config.LoadOptions) error{
		config.WithRegion(region),
	}
	if cfg.AccessKeyID != "" || cfg.SecretAccessKey != "" {
		loadOpts = append(loadOpts, config.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(cfg.AccessKeyID, cfg.SecretAccessKey, ""),
		))
	}

	awsCfg, err := config.LoadDefaultConfig(ctx, loadOpts...)
	if err != nil {
		return nil, fmt.Errorf("storage: load AWS config: %w", err)
	}

	client := s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		if cfg.Endpoint != "" {
			o.BaseEndpoint = aws.String(cfg.Endpoint)
		}
		o.UsePathStyle = cfg.ForcePathStyle
	})

	return &S3BlobStore{
		client:      client,
		bucket:      cfg.Bucket,
		headWorkers: headWorkers,
	}, nil
}

func (s *S3BlobStore) List(ctx context.Context, opts ListOptions) (*ListResult, error) {
	limit := opts.Limit
	if limit <= 0 {
		limit = defaultListLimit
	}
	maxKeys := int32(limit)

	input := &s3.ListObjectsV2Input{
		Bucket:  aws.String(s.bucket),
		MaxKeys: aws.Int32(maxKeys),
	}
	if opts.Prefix != "" {
		input.Prefix = aws.String(opts.Prefix)
	}
	if opts.Cursor != "" {
		input.ContinuationToken = aws.String(opts.Cursor)
	}

	out, err := s.client.ListObjectsV2(ctx, input)
	if err != nil {
		return nil, err
	}

	blobs := make([]BlobInfo, 0, len(out.Contents))
	for _, item := range out.Contents {
		k := aws.ToString(item.Key)
		if strings.HasPrefix(k, chunkUploadPrefix) {
			continue
		}
		blobs = append(blobs, BlobInfo{
			Key:          k,
			Size:         aws.ToInt64(item.Size),
			ETag:         aws.ToString(item.ETag),
			LastModified: aws.ToTime(item.LastModified),
			Metadata:     map[string]string{},
		})
	}

	if err := s.populateHeadMetadata(ctx, blobs); err != nil {
		return nil, err
	}

	return &ListResult{
		Blobs:      blobs,
		NextCursor: aws.ToString(out.NextContinuationToken),
		Truncated:  aws.ToBool(out.IsTruncated),
	}, nil
}

func (s *S3BlobStore) populateHeadMetadata(ctx context.Context, blobs []BlobInfo) error {
	if len(blobs) == 0 {
		return nil
	}

	workers := s.headWorkers
	if workers > len(blobs) {
		workers = len(blobs)
	}

	headCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	jobs := make(chan int, len(blobs))
	for i := range blobs {
		jobs <- i
	}
	close(jobs)

	var (
		wg       sync.WaitGroup
		errOnce  sync.Once
		firstErr error
	)

	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for idx := range jobs {
				if headCtx.Err() != nil {
					return
				}
				headOut, err := s.client.HeadObject(headCtx, &s3.HeadObjectInput{
					Bucket: aws.String(s.bucket),
					Key:    aws.String(blobs[idx].Key),
				})
				if err != nil {
					if isS3NotFound(err) {
						continue
					}
					errOnce.Do(func() {
						firstErr = err
						cancel()
					})
					return
				}
				blobs[idx].ContentType = aws.ToString(headOut.ContentType)
				blobs[idx].Metadata = normalizeMetadata(headOut.Metadata)
				if headOut.ETag != nil {
					blobs[idx].ETag = aws.ToString(headOut.ETag)
				}
				if headOut.LastModified != nil {
					blobs[idx].LastModified = aws.ToTime(headOut.LastModified)
				}
			}
		}()
	}

	wg.Wait()
	return firstErr
}

func (s *S3BlobStore) Stat(ctx context.Context, key string) (*BlobInfo, error) {
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		return nil, mapS3Error(err)
	}

	return &BlobInfo{
		Key:          key,
		Size:         aws.ToInt64(out.ContentLength),
		ETag:         aws.ToString(out.ETag),
		LastModified: aws.ToTime(out.LastModified),
		ContentType:  aws.ToString(out.ContentType),
		Metadata:     normalizeMetadata(out.Metadata),
	}, nil
}

func (s *S3BlobStore) Get(ctx context.Context, key string, byteRange *ByteRange) (io.ReadCloser, *BlobInfo, error) {
	if err := validateByteRange(byteRange); err != nil {
		return nil, nil, err
	}

	input := &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	}
	if byteRange != nil {
		rng := fmt.Sprintf("bytes=%d-%d", byteRange.Start, byteRange.End)
		input.Range = aws.String(rng)
	}

	out, err := s.client.GetObject(ctx, input)
	if err != nil {
		return nil, nil, mapS3Error(err)
	}

	totalSize := aws.ToInt64(out.ContentLength)
	if out.ContentRange != nil {
		if parsed, ok := parseTotalFromContentRange(*out.ContentRange); ok {
			totalSize = parsed
		}
	}

	info := &BlobInfo{
		Key:          key,
		Size:         totalSize,
		ETag:         aws.ToString(out.ETag),
		LastModified: aws.ToTime(out.LastModified),
		ContentType:  aws.ToString(out.ContentType),
		Metadata:     normalizeMetadata(out.Metadata),
	}
	return out.Body, info, nil
}

func (s *S3BlobStore) Put(ctx context.Context, key string, body io.Reader, size int64, contentType string, meta map[string]string) (*BlobInfo, error) {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	normMeta := normalizeMetadata(meta)

	if body == nil {
		body = bytes.NewReader(nil)
		size = 0
	}

	input := &s3.PutObjectInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(key),
		Body:        body,
		ContentType: aws.String(contentType),
		Metadata:    normMeta,
	}
	if size >= 0 {
		input.ContentLength = aws.Int64(size)
	}

	var optFns []func(*s3.Options)
	if _, seekable := body.(io.ReadSeeker); !seekable {
		optFns = append(optFns, s3.WithAPIOptions(v4.SwapComputePayloadSHA256ForUnsignedPayloadMiddleware))
	}

	out, err := s.client.PutObject(ctx, input, optFns...)
	if err != nil {
		return nil, err
	}

	return &BlobInfo{
		Key:          key,
		Size:         size,
		ETag:         aws.ToString(out.ETag),
		LastModified: time.Now().UTC(),
		ContentType:  contentType,
		Metadata:     normMeta,
	}, nil
}

func (s *S3BlobStore) Delete(ctx context.Context, key string) error {
	_, err := s.client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	})
	if err == nil || isS3NotFound(err) {
		return nil
	}
	return err
}

func (s *S3BlobStore) CreateChunkedUpload(ctx context.Context, key string, contentType string, meta map[string]string) (string, error) {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	out, err := s.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(key),
		ContentType: aws.String(contentType),
		Metadata:    normalizeMetadata(meta),
	})
	if err != nil {
		return "", err
	}
	return aws.ToString(out.UploadId), nil
}

func (s *S3BlobStore) UploadChunk(ctx context.Context, key string, backendUploadID string, partNumber int, body io.Reader, size int64) (*ChunkInfo, error) {
	if partNumber < 1 {
		return nil, fmt.Errorf("storage: invalid part number %d", partNumber)
	}
	if body == nil {
		body = bytes.NewReader(nil)
		size = 0
	}

	cr := &countingReader{r: body}
	pn := int32(partNumber)
	input := &s3.UploadPartInput{
		Bucket:     aws.String(s.bucket),
		Key:        aws.String(key),
		UploadId:   aws.String(backendUploadID),
		PartNumber: aws.Int32(pn),
		Body:       cr,
	}
	if size >= 0 {
		input.ContentLength = aws.Int64(size)
	}

	out, err := s.client.UploadPart(ctx, input, s3.WithAPIOptions(v4.SwapComputePayloadSHA256ForUnsignedPayloadMiddleware))
	if err != nil {
		return nil, err
	}

	reportedSize := cr.n
	if reportedSize == 0 && size > 0 {
		reportedSize = size
	}

	return &ChunkInfo{
		PartNumber: partNumber,
		ETag:       aws.ToString(out.ETag),
		Size:       reportedSize,
	}, nil
}

func (s *S3BlobStore) CompleteChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo, contentType string, meta map[string]string) (*BlobInfo, error) {
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	sorted := make([]ChunkInfo, len(chunks))
	copy(sorted, chunks)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].PartNumber < sorted[j].PartNumber
	})

	completedParts := make([]types.CompletedPart, len(sorted))
	var totalSize int64
	for i, c := range sorted {
		completedParts[i] = types.CompletedPart{
			PartNumber: aws.Int32(int32(c.PartNumber)),
			ETag:       aws.String(c.ETag),
		}
		totalSize += c.Size
	}

	out, err := s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket:   aws.String(s.bucket),
		Key:      aws.String(key),
		UploadId: aws.String(backendUploadID),
		MultipartUpload: &types.CompletedMultipartUpload{
			Parts: completedParts,
		},
	})
	if err != nil {
		return nil, err
	}

	return &BlobInfo{
		Key:          key,
		Size:         totalSize,
		ETag:         aws.ToString(out.ETag),
		LastModified: time.Now().UTC(),
		ContentType:  contentType,
		Metadata:     normalizeMetadata(meta),
	}, nil
}

func (s *S3BlobStore) AbortChunkedUpload(ctx context.Context, key string, backendUploadID string, chunks []ChunkInfo) error {
	_, err := s.client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{
		Bucket:   aws.String(s.bucket),
		Key:      aws.String(key),
		UploadId: aws.String(backendUploadID),
	})
	if err != nil && isS3NotFound(err) {
		return nil
	}
	return err
}

func (s *S3BlobStore) ListPrefixes(ctx context.Context, prefix string) ([]string, error) {
	var (
		token    *string
		prefixes = make([]string, 0)
	)
	for {
		input := &s3.ListObjectsV2Input{
			Bucket:            aws.String(s.bucket),
			Delimiter:         aws.String("/"),
			ContinuationToken: token,
		}
		if prefix != "" {
			input.Prefix = aws.String(prefix)
		}
		out, err := s.client.ListObjectsV2(ctx, input)
		if err != nil {
			return nil, err
		}
		for _, cp := range out.CommonPrefixes {
			p := aws.ToString(cp.Prefix)
			if p == "" || strings.HasPrefix(p, chunkUploadPrefix) {
				continue
			}
			prefixes = append(prefixes, p)
		}
		if !aws.ToBool(out.IsTruncated) || out.NextContinuationToken == nil {
			break
		}
		token = out.NextContinuationToken
	}
	sort.Strings(prefixes)
	return prefixes, nil
}

func isS3NotFound(err error) bool {
	var nsk *types.NoSuchKey
	if errors.As(err, &nsk) {
		return true
	}
	var nf *types.NotFound
	if errors.As(err, &nf) {
		return true
	}
	var respErr *awshttp.ResponseError
	if errors.As(err, &respErr) && respErr.HTTPStatusCode() == http.StatusNotFound {
		return true
	}
	var apiErr smithy.APIError
	if errors.As(err, &apiErr) {
		code := apiErr.ErrorCode()
		if code == "NoSuchKey" || code == "NotFound" {
			return true
		}
	}
	return false
}

func mapS3Error(err error) error {
	if isS3NotFound(err) {
		return ErrBlobNotFound
	}
	return err
}

func parseTotalFromContentRange(cr string) (int64, bool) {
	slash := strings.LastIndexByte(cr, '/')
	if slash < 0 || slash+1 >= len(cr) {
		return 0, false
	}
	totalStr := strings.TrimSpace(cr[slash+1:])
	if totalStr == "*" {
		return 0, false
	}
	total, err := strconv.ParseInt(totalStr, 10, 64)
	if err != nil {
		return 0, false
	}
	return total, true
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}
