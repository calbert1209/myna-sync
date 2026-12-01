package server

import (
	"encoding/xml"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"s3-gateway/internal/storage"
)

type Server struct {
	driver storage.StorageDriver
	auth   SigV4Config
}

func NewServer(driver storage.StorageDriver, auth SigV4Config) *Server {
	return &Server{
		driver: driver,
		auth:   auth,
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && r.URL.Path == "/_health" {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}` + "\n"))
		return
	}

	SetupCORS(w, r)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusOK)
		return
	}

	if err := ValidateSigV4(r, s.auth); err != nil {
		log.Printf("SigV4 rejected %s %s: %v", r.Method, r.URL.Path, err)
		s.sendError(w, http.StatusForbidden, "AccessDenied", err.Error(), r.URL.Path)
		return
	}

	path := strings.TrimPrefix(r.URL.Path, "/")
	if path == "" && r.Method == http.MethodGet {
		w.WriteHeader(http.StatusOK)
		return
	}

	parts := strings.SplitN(path, "/", 2)
	bucket := parts[0]
	key := ""
	if len(parts) > 1 {
		key = parts[1]
	}

	// Unescape URL encoded keys (e.g. path%20to%20file.md -> path to file.md)
	if unescapedKey, err := url.PathUnescape(key); err == nil {
		key = unescapedKey
	}

	ctx := r.Context()
	query := r.URL.Query()

	// Bucket-level ops
	if key == "" {
		switch r.Method {
		case http.MethodHead:
			if err := s.driver.HeadBucket(ctx, bucket); err != nil {
				s.sendError(w, http.StatusNotFound, "NoSuchBucket", "Bucket does not exist", path)
				return
			}
			w.WriteHeader(http.StatusOK)
			return

		case http.MethodGet:
			if query.Get("list-type") == "2" || query.Has("list-type") {
				maxKeys := 1000
				if mk := query.Get("max-keys"); mk != "" {
					if n, err := strconv.Atoi(mk); err == nil {
						maxKeys = n
					}
				}
				opts := storage.ListObjectsOptions{
					Prefix:            query.Get("prefix"),
					ContinuationToken: query.Get("continuation-token"),
					MaxKeys:           maxKeys,
				}
				res, err := s.driver.ListObjectsV2(ctx, bucket, opts)
				if err != nil {
					s.sendError(w, http.StatusInternalServerError, "InternalError", err.Error(), path)
					return
				}

				var contents []ListContents
				for _, obj := range res.Objects {
					contents = append(contents, ListContents{
						Key:          obj.Key,
						LastModified: FormatS3Time(obj.LastModified),
						ETag:         obj.ETag,
						Size:         obj.Size,
						StorageClass: "STANDARD",
					})
				}

				xmlResp := ListBucketResult{
					Xmlns:                 "http://s3.amazonaws.com/doc/2006-03-01/",
					Name:                  bucket,
					Prefix:                opts.Prefix,
					KeyCount:              len(contents),
					MaxKeys:               maxKeys,
					IsTruncated:           res.IsTruncated,
					Contents:              contents,
					NextContinuationToken: res.NextContinuationToken,
				}

				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusOK)
				if _, err := w.Write([]byte(xml.Header)); err == nil {
					_ = xml.NewEncoder(w).Encode(xmlResp)
				}
				return
			}
		}
	}

	// Object-level ops
	switch r.Method {
	case http.MethodHead:
		meta, err := s.driver.HeadObject(ctx, bucket, key)
		if err != nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("ETag", meta.ETag)
		w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
		w.Header().Set("Content-Type", meta.ContentType)
		w.Header().Set("Last-Modified", meta.LastModified.UTC().Format(http.TimeFormat))
		for k, v := range meta.Metadata {
			w.Header().Set("x-amz-meta-"+k, v)
		}
		w.WriteHeader(http.StatusOK)
		return

	case http.MethodGet:
		reader, meta, err := s.driver.GetObject(ctx, bucket, key)
		if err != nil {
			s.sendError(w, http.StatusNotFound, "NoSuchKey", "The specified key does not exist.", path)
			return
		}
		defer reader.Close()

		w.Header().Set("ETag", meta.ETag)
		w.Header().Set("Content-Length", strconv.FormatInt(meta.Size, 10))
		w.Header().Set("Content-Type", meta.ContentType)
		w.Header().Set("Last-Modified", meta.LastModified.UTC().Format(http.TimeFormat))
		for k, v := range meta.Metadata {
			w.Header().Set("x-amz-meta-"+k, v)
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.Copy(w, reader)
		return

	case http.MethodPut:
		// Upload part or PutObject
		uploadID := query.Get("uploadId")
		partNumStr := query.Get("partNumber")

		metadata := make(map[string]string)
		for k, v := range r.Header {
			lk := strings.ToLower(k)
			if strings.HasPrefix(lk, "x-amz-meta-") {
				metaKey := strings.TrimPrefix(lk, "x-amz-meta-")
				if len(v) > 0 {
					metadata[metaKey] = v[0]
				}
			}
		}

		if uploadID != "" && partNumStr != "" {
			partNum, err := strconv.Atoi(partNumStr)
			if err != nil {
				s.sendError(w, http.StatusBadRequest, "InvalidArgument", "Invalid part number", path)
				return
			}
			partInfo, err := s.driver.UploadPart(ctx, bucket, key, uploadID, partNum, r.Body, r.ContentLength)
			if err != nil {
				s.sendError(w, http.StatusInternalServerError, "InternalError", err.Error(), path)
				return
			}
			w.Header().Set("ETag", partInfo.ETag)
			w.WriteHeader(http.StatusOK)
			return
		}

		// Regular PutObject
		contentType := r.Header.Get("Content-Type")
		if contentType == "" {
			contentType = "application/octet-stream"
		}

		meta, err := s.driver.PutObject(ctx, bucket, key, r.Body, r.ContentLength, contentType, metadata)
		if err != nil {
			s.sendError(w, http.StatusInternalServerError, "InternalError", err.Error(), path)
			return
		}

		w.Header().Set("ETag", meta.ETag)
		w.WriteHeader(http.StatusOK)
		return

	case http.MethodPost:
		if query.Has("uploads") {
			// Initiate Multipart Upload
			metadata := make(map[string]string)
			for k, v := range r.Header {
				lk := strings.ToLower(k)
				if strings.HasPrefix(lk, "x-amz-meta-") {
					metaKey := strings.TrimPrefix(lk, "x-amz-meta-")
					if len(v) > 0 {
						metadata[metaKey] = v[0]
					}
				}
			}
			uploadID, err := s.driver.CreateMultipartUpload(ctx, bucket, key, r.Header.Get("Content-Type"), metadata)
			if err != nil {
				s.sendError(w, http.StatusInternalServerError, "InternalError", err.Error(), path)
				return
			}

			xmlResp := InitiateMultipartUploadResult{
				Xmlns:    "http://s3.amazonaws.com/doc/2006-03-01/",
				Bucket:   bucket,
				Key:      key,
				UploadId: uploadID,
			}
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusOK)
			if _, err := w.Write([]byte(xml.Header)); err == nil {
				_ = xml.NewEncoder(w).Encode(xmlResp)
			}
			return
		}

		if uploadID := query.Get("uploadId"); uploadID != "" {
			// Complete Multipart Upload
			var req CompleteMultipartUpload
			bodyBytes, err := io.ReadAll(r.Body)
			if err != nil {
				s.sendError(w, http.StatusBadRequest, "BadRequest", "Failed to read body", path)
				return
			}
			if err := xml.Unmarshal(bodyBytes, &req); err != nil {
				s.sendError(w, http.StatusBadRequest, "MalformedXML", err.Error(), path)
				return
			}

			var parts []storage.PartInfo
			for _, p := range req.Parts {
				parts = append(parts, storage.PartInfo{
					PartNumber: p.PartNumber,
					ETag:       p.ETag,
				})
			}

			meta, err := s.driver.CompleteMultipartUpload(ctx, bucket, key, uploadID, parts)
			if err != nil {
				s.sendError(w, http.StatusInternalServerError, "InternalError", err.Error(), path)
				return
			}

			xmlResp := CompleteMultipartUploadResult{
				Xmlns:    "http://s3.amazonaws.com/doc/2006-03-01/",
				Location: fmt.Sprintf("/%s/%s", bucket, key),
				Bucket:   bucket,
				Key:      key,
				ETag:     meta.ETag,
			}
			w.Header().Set("Content-Type", "application/xml")
			w.WriteHeader(http.StatusOK)
			if _, err := w.Write([]byte(xml.Header)); err == nil {
				_ = xml.NewEncoder(w).Encode(xmlResp)
			}
			return
		}

	case http.MethodDelete:
		if uploadID := query.Get("uploadId"); uploadID != "" {
			// Abort Multipart Upload
			if err := s.driver.AbortMultipartUpload(ctx, bucket, key, uploadID); err != nil {
				s.sendError(w, http.StatusInternalServerError, "InternalError", err.Error(), path)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}

		// Delete Object
		if err := s.driver.DeleteObject(ctx, bucket, key); err != nil {
			s.sendError(w, http.StatusInternalServerError, "InternalError", err.Error(), path)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}

	s.sendError(w, http.StatusMethodNotAllowed, "MethodNotAllowed", "Method not allowed", path)
}

func (s *Server) sendError(w http.ResponseWriter, status int, code, msg, resource string) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	resp := ErrorResponse{
		Code:      code,
		Message:   msg,
		Resource:  resource,
		RequestId: "req-12345",
	}
	if _, err := w.Write([]byte(xml.Header)); err == nil {
		_ = xml.NewEncoder(w).Encode(resp)
	}
}
