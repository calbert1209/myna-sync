package tests

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	smithyhttp "github.com/aws/smithy-go/transport/http"

	"s3-gateway/internal/server"
	"s3-gateway/internal/storage"
)

func setupTestServer(t *testing.T) (*httptest.Server, *s3.Client) {
	t.Helper()
	tempDir, err := os.MkdirTemp("", "s3-test-*")
	if err != nil {
		t.Fatalf("Failed to create temp dir: %v", err)
	}
	t.Cleanup(func() {
		os.RemoveAll(tempDir)
	})

	driver, err := storage.NewLocalDriver(tempDir)
	if err != nil {
		t.Fatalf("Failed to create local driver: %v", err)
	}

	auth := server.SigV4Config{
		AccessKeyID:     "test-access-key",
		SecretAccessKey: "test-secret-key",
	}

	srv := server.NewServer(driver, auth)
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)

	cfg, err := config.LoadDefaultConfig(context.TODO(),
		config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider("test-access-key", "test-secret-key", "")),
		config.WithRegion("us-east-1"),
	)
	if err != nil {
		t.Fatalf("Failed to load AWS config: %v", err)
	}

	client := s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(ts.URL)
		o.UsePathStyle = true
	})

	return ts, client
}

func TestHeadBucketAndListObjects(t *testing.T) {
	_, client := setupTestServer(t)
	ctx := context.Background()
	bucket := "my-vault-bucket"

	// HeadBucket
	_, err := client.HeadBucket(ctx, &s3.HeadBucketInput{
		Bucket: aws.String(bucket),
	})
	if err != nil {
		t.Fatalf("HeadBucket failed: %v", err)
	}

	// ListObjectsV2
	listRes, err := client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
		Bucket:  aws.String(bucket),
		MaxKeys: aws.Int32(10),
	})
	if err != nil {
		t.Fatalf("ListObjectsV2 failed: %v", err)
	}
	if listRes.KeyCount == nil {
		t.Fatalf("Expected KeyCount non-nil")
	}
}

func TestCheckConnectCommonOps(t *testing.T) {
	_, client := setupTestServer(t)
	ctx := context.Background()
	bucket := "test-bucket"

	folderKey := "rs-test-folder-12345/"
	fileKey := folderKey + "rs-test-file-67890.txt"

	// 1. Mkdir (0-byte folder object)
	_, err := client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:        aws.String(bucket),
		Key:           aws.String(folderKey),
		Body:          bytes.NewReader([]byte{}),
		ContentLength: aws.Int64(0),
	})
	if err != nil {
		t.Fatalf("PutObject folder failed: %v", err)
	}

	// 2. Write 100-byte file with metadata
	payload1 := bytes.Repeat([]byte("A"), 100)
	nowStr := fmt.Sprintf("%d", time.Now().UnixMilli())
	_, err = client.PutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(fileKey),
		Body:   bytes.NewReader(payload1),
		Metadata: map[string]string{
			"mtime":             nowStr,
			"modification_time": nowStr,
		},
	})
	if err != nil {
		t.Fatalf("PutObject file failed: %v", err)
	}

	// 3. Overwrite with 200-byte file
	payload2 := bytes.Repeat([]byte("B"), 200)
	_, err = client.PutObject(ctx, &s3.PutObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(fileKey),
		Body:   bytes.NewReader(payload2),
	})
	if err != nil {
		t.Fatalf("Overwrite file failed: %v", err)
	}

	// 4. Download file & verify contents
	getRes, err := client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(fileKey),
	})
	if err != nil {
		t.Fatalf("GetObject failed: %v", err)
	}
	defer getRes.Body.Close()

	downloaded, err := io.ReadAll(getRes.Body)
	if err != nil {
		t.Fatalf("ReadFile body failed: %v", err)
	}
	if !bytes.Equal(downloaded, payload2) {
		t.Fatalf("Downloaded payload mismatch")
	}

	// 5. Delete test file
	_, err = client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(fileKey),
	})
	if err != nil {
		t.Fatalf("DeleteObject file failed: %v", err)
	}

	// 6. Delete test folder
	_, err = client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(folderKey),
	})
	if err != nil {
		t.Fatalf("DeleteObject folder failed: %v", err)
	}
}

func TestMetadataPreservation(t *testing.T) {
	_, client := setupTestServer(t)
	ctx := context.Background()
	bucket := "meta-bucket"
	key := "notes/daily note.md"

	expectedMeta := map[string]string{
		"mtime":             "1700000000.123",
		"ctime":             "1699999000.456",
		"modification_time": "1700000000123",
	}

	_, err := client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:   aws.String(bucket),
		Key:      aws.String(key),
		Body:     strings.NewReader("# Daily Note"),
		Metadata: expectedMeta,
	})
	if err != nil {
		t.Fatalf("PutObject failed: %v", err)
	}

	headRes, err := client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		t.Fatalf("HeadObject failed: %v", err)
	}

	for k, want := range expectedMeta {
		if got := headRes.Metadata[k]; got != want {
			t.Fatalf("HeadObject metadata[%q] = %q, want %q", k, got, want)
		}
	}

	getRes, err := client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		t.Fatalf("GetObject failed: %v", err)
	}
	defer getRes.Body.Close()

	for k, want := range expectedMeta {
		if got := getRes.Metadata[k]; got != want {
			t.Fatalf("GetObject metadata[%q] = %q, want %q", k, got, want)
		}
	}
}

func TestListObjectsV2Pagination(t *testing.T) {
	_, client := setupTestServer(t)
	ctx := context.Background()
	bucket := "page-bucket"

	keys := []string{"a.md", "b.md", "c.md", "d.md", "e.md"}
	for _, k := range keys {
		_, err := client.PutObject(ctx, &s3.PutObjectInput{
			Bucket: aws.String(bucket),
			Key:    aws.String(k),
			Body:   strings.NewReader("content-" + k),
		})
		if err != nil {
			t.Fatalf("PutObject %s failed: %v", k, err)
		}
	}

	var gotKeys []string
	var token *string
	pages := 0
	for {
		pages++
		res, err := client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{
			Bucket:            aws.String(bucket),
			MaxKeys:           aws.Int32(2),
			ContinuationToken: token,
		})
		if err != nil {
			t.Fatalf("ListObjectsV2 page %d failed: %v", pages, err)
		}
		for _, obj := range res.Contents {
			gotKeys = append(gotKeys, *obj.Key)
		}
		if res.IsTruncated == nil || !*res.IsTruncated {
			break
		}
		if res.NextContinuationToken == nil || *res.NextContinuationToken == "" {
			t.Fatalf("expected NextContinuationToken when IsTruncated=true")
		}
		token = res.NextContinuationToken
	}

	if pages != 3 {
		t.Fatalf("expected 3 pages, got %d", pages)
	}
	if strings.Join(gotKeys, ",") != strings.Join(keys, ",") {
		t.Fatalf("paginated keys = %v, want %v", gotKeys, keys)
	}
}

func TestCORSPreflight(t *testing.T) {
	ts, _ := setupTestServer(t)

	req, err := http.NewRequest(http.MethodOptions, ts.URL+"/vault-bucket/test.md", nil)
	if err != nil {
		t.Fatalf("NewRequest failed: %v", err)
	}
	req.Header.Set("Origin", "app://obsidian.md")
	req.Header.Set("Access-Control-Request-Method", "PUT")
	req.Header.Set("Access-Control-Request-Headers", "authorization,x-amz-date,x-amz-meta-mtime")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("OPTIONS request failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("OPTIONS status = %d, want 200", resp.StatusCode)
	}
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "app://obsidian.md" {
		t.Fatalf("Access-Control-Allow-Origin = %q, want %q", got, "app://obsidian.md")
	}
	if expose := resp.Header.Get("Access-Control-Expose-Headers"); !strings.Contains(expose, "ETag") || !strings.Contains(expose, "x-amz-meta-mtime") {
		t.Fatalf("Access-Control-Expose-Headers missing expected headers: %q", expose)
	}
}

func TestMultipartUploadConcurrentGreaterThan5MB(t *testing.T) {
	_, client := setupTestServer(t)
	ctx := context.Background()
	bucket := "mp-bucket"
	key := "large-file.bin"

	createRes, err := client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		t.Fatalf("CreateMultipartUpload failed: %v", err)
	}
	uploadID := *createRes.UploadId

	part1Data := make([]byte, 5*1024*1024)
	part2Data := make([]byte, 1*1024*1024)
	_, _ = rand.Read(part1Data)
	_, _ = rand.Read(part2Data)

	partsData := [][]byte{part1Data, part2Data}
	completedParts := make([]types.CompletedPart, len(partsData))
	errs := make([]error, len(partsData))

	var wg sync.WaitGroup
	for i, data := range partsData {
		wg.Add(1)
		go func(idx int, chunk []byte) {
			defer wg.Done()
			partNum := int32(idx + 1)
			res, uploadErr := client.UploadPart(ctx, &s3.UploadPartInput{
				Bucket:     aws.String(bucket),
				Key:        aws.String(key),
				UploadId:   aws.String(uploadID),
				PartNumber: aws.Int32(partNum),
				Body:       bytes.NewReader(chunk),
			})
			if uploadErr != nil {
				errs[idx] = uploadErr
				return
			}
			completedParts[idx] = types.CompletedPart{
				PartNumber: aws.Int32(partNum),
				ETag:       res.ETag,
			}
		}(i, data)
	}
	wg.Wait()

	for i, uploadErr := range errs {
		if uploadErr != nil {
			t.Fatalf("UploadPart %d failed: %v", i+1, uploadErr)
		}
	}

	_, err = client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket:   aws.String(bucket),
		Key:      aws.String(key),
		UploadId: aws.String(uploadID),
		MultipartUpload: &types.CompletedMultipartUpload{
			Parts: completedParts,
		},
	})
	if err != nil {
		t.Fatalf("CompleteMultipartUpload failed: %v", err)
	}

	getRes, err := client.GetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		t.Fatalf("GetObject after multipart failed: %v", err)
	}
	defer getRes.Body.Close()

	gotData, err := io.ReadAll(getRes.Body)
	if err != nil {
		t.Fatalf("ReadAll failed: %v", err)
	}

	expectedData := append(part1Data, part2Data...)
	if !bytes.Equal(gotData, expectedData) {
		t.Fatalf("assembled multipart body mismatch: got %d bytes, want %d bytes", len(gotData), len(expectedData))
	}
}

func TestInvalidSigV4Rejected(t *testing.T) {
	ts, _ := setupTestServer(t)

	cfg, err := config.LoadDefaultConfig(context.TODO(),
		config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider("test-access-key", "wrong-secret", "")),
		config.WithRegion("us-east-1"),
	)
	if err != nil {
		t.Fatalf("LoadDefaultConfig failed: %v", err)
	}
	badClient := s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(ts.URL)
		o.UsePathStyle = true
	})

	_, err = badClient.HeadBucket(context.Background(), &s3.HeadBucketInput{
		Bucket: aws.String("test-bucket"),
	})
	if err == nil {
		t.Fatalf("expected HeadBucket with invalid signature to fail")
	}

	var respErr *smithyhttp.ResponseError
	if !errors.As(err, &respErr) || respErr.HTTPStatusCode() != http.StatusForbidden {
		t.Fatalf("expected 403 Forbidden, got: %v", err)
	}
}

func TestHealthzEndpoint(t *testing.T) {
	ts, _ := setupTestServer(t)

	resp, err := http.Get(ts.URL + "/_health")
	if err != nil {
		t.Fatalf("GET /_health failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /_health status = %d, want 200", resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll /_health failed: %v", err)
	}
	if !strings.Contains(string(body), `"status":"ok"`) {
		t.Fatalf("unexpected /_health body: %q", string(body))
	}
}

func TestLiveE2E(t *testing.T) {
	endpoint := os.Getenv("S3_ENDPOINT")
	if endpoint == "" {
		t.Skip("S3_ENDPOINT not set; skipping live E2E test")
	}
	bucket := os.Getenv("S3_BUCKET")
	if bucket == "" {
		t.Fatalf("S3_BUCKET must be set when S3_ENDPOINT is set")
	}
	accessKey := os.Getenv("S3_ACCESS_KEY_ID")
	if accessKey == "" {
		accessKey = os.Getenv("AWS_ACCESS_KEY_ID")
	}
	secretKey := os.Getenv("S3_SECRET_ACCESS_KEY")
	if secretKey == "" {
		secretKey = os.Getenv("AWS_SECRET_ACCESS_KEY")
	}
	region := os.Getenv("AWS_REGION")
	if region == "" {
		region = os.Getenv("AWS_DEFAULT_REGION")
	}
	if region == "" {
		region = "us-central1"
	}

	cfg, err := config.LoadDefaultConfig(context.Background(),
		config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(accessKey, secretKey, "")),
		config.WithRegion(region),
	)
	if err != nil {
		t.Fatalf("LoadDefaultConfig failed: %v", err)
	}
	client := s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(endpoint)
		o.UsePathStyle = true
	})

	ctx := context.Background()
	if _, err := client.HeadBucket(ctx, &s3.HeadBucketInput{Bucket: aws.String(bucket)}); err != nil {
		_, listErr := client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{Bucket: aws.String(bucket), MaxKeys: aws.Int32(10)})
		t.Fatalf("HeadBucket failed: %v (ListObjectsV2 diagnostic: %v)", err, listErr)
	}
	if _, err := client.ListObjectsV2(ctx, &s3.ListObjectsV2Input{Bucket: aws.String(bucket), MaxKeys: aws.Int32(10)}); err != nil {
		t.Fatalf("ListObjectsV2 failed: %v", err)
	}

	key := fmt.Sprintf("rs-e2e-check-%d.txt", time.Now().Unix())
	payload := []byte(fmt.Sprintf("obsidian-e2e-payload-%d\n", time.Now().Unix()))
	meta := map[string]string{
		"mtime":             "1700000000.123",
		"ctime":             "1699999000.456",
		"modification_time": "1700000000123",
	}

	if _, err := client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:   aws.String(bucket),
		Key:      aws.String(key),
		Body:     bytes.NewReader(payload),
		Metadata: meta,
	}); err != nil {
		t.Fatalf("PutObject failed: %v", err)
	}
	t.Cleanup(func() {
		_, _ = client.DeleteObject(context.Background(), &s3.DeleteObjectInput{
			Bucket: aws.String(bucket),
			Key:    aws.String(key),
		})
	})

	headRes, err := client.HeadObject(ctx, &s3.HeadObjectInput{Bucket: aws.String(bucket), Key: aws.String(key)})
	if err != nil {
		t.Fatalf("HeadObject failed: %v", err)
	}
	if headRes.Metadata["mtime"] != meta["mtime"] {
		t.Fatalf("HeadObject mtime = %q, want %q", headRes.Metadata["mtime"], meta["mtime"])
	}

	getRes, err := client.GetObject(ctx, &s3.GetObjectInput{Bucket: aws.String(bucket), Key: aws.String(key)})
	if err != nil {
		t.Fatalf("GetObject failed: %v", err)
	}
	got, err := io.ReadAll(getRes.Body)
	_ = getRes.Body.Close()
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("GetObject payload mismatch: err=%v", err)
	}

	if _, err := client.DeleteObject(ctx, &s3.DeleteObjectInput{Bucket: aws.String(bucket), Key: aws.String(key)}); err != nil {
		t.Fatalf("DeleteObject failed: %v", err)
	}
}
