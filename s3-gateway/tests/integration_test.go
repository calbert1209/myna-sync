package tests

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"

	"s3-gateway/internal/server"
	"s3-gateway/internal/storage"
)

func setupTestServer(t *testing.T) (*httptest.Server, *s3.Client) {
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

func TestMultipartUpload5MB(t *testing.T) {
	_, client := setupTestServer(t)
	ctx := context.Background()
	bucket := "mp-bucket"
	key := "large-file.bin"

	// Create Multipart Upload
	createRes, err := client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		t.Fatalf("CreateMultipartUpload failed: %v", err)
	}
	uploadID := *createRes.UploadId

	// Upload Part 1 (5MB)
	partSize := 5 * 1024 * 1024
	part1Data := make([]byte, partSize)
	rand.Read(part1Data)

	part1Res, err := client.UploadPart(ctx, &s3.UploadPartInput{
		Bucket:     aws.String(bucket),
		Key:        aws.String(key),
		UploadId:   aws.String(uploadID),
		PartNumber: aws.Int32(1),
		Body:       bytes.NewReader(part1Data),
	})
	if err != nil {
		t.Fatalf("UploadPart 1 failed: %v", err)
	}

	// Complete Multipart Upload
	_, err = client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket:   aws.String(bucket),
		Key:      aws.String(key),
		UploadId: aws.String(uploadID),
		MultipartUpload: &types.CompletedMultipartUpload{
			Parts: []types.CompletedPart{
				{
					PartNumber: aws.Int32(1),
					ETag:       part1Res.ETag,
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CompleteMultipartUpload failed: %v", err)
	}
}

