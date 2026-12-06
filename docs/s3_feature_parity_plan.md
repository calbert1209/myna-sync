# S3 Compatibility Feature Parity Analysis & GCP Service Architecture

This document provides a detailed survey of how **remotely-save** and **remotely-sync** interact with S3-compatible object storage services, enumerates all features and S3 API operations required for 100% client compatibility, and presents an architectural design for deploying a compatible backend service on **Google Cloud Platform (GCP)**.

---

## 1. Executive Summary & Plugin Architecture

Both `remotely-save` and `remotely-sync` use official AWS SDK v3 clients (`@aws-sdk/client-s3` and `@aws-sdk/lib-storage`) configured to talk to custom endpoints. They operate across desktop and mobile Obsidian installations.

### Key Operational Characteristics
1. **HTTP Client / Transport Layer**:
   - Both implement a custom `ObsHttpHandler` subclassing Smithy's `FetchHttpHandler`.
   - On Obsidian desktop & mobile, `ObsHttpHandler` routes requests via Obsidian's internal `requestUrl()` API when `bypassCorsLocally` is enabled.
   - When using standard web browser fetch (or `bypassCorsLocally: false`), CORS preflight (`OPTIONS`) and headers are strictly enforced.
2. **AWS SigV4 Authentication**:
   - All requests are standard AWS Signature Version 4 signed (`Authorization: AWS4-HMAC-SHA256 Credential=... SignedHeaders=... Signature=...`).
   - Signatures include `x-amz-date` / `date`, `x-amz-content-sha256`, and canonicalized queries/headers.
   - A reverse proxy feature (`reverseProxyNoSignUrl`) exists in `remotely-save` to allow rewriting the `Host` header after signing, useful for tunneling through custom domain gateways.
3. **URL Styles**:
   - Both plugins support **Virtual Hosted-Style** (`https://<bucket>.<endpoint>/<key>`) and **Path-Style** (`https://<endpoint>/<bucket>/<key>`) via `forcePathStyle`.

---

## 2. Inventory of S3 API Operations Used by the Plugins

The plugins invoke a concise, focused subset of the S3 REST API:

| # | S3 API Operation | HTTP Method & Resource | Used By | Purpose / Plugin Functionality |
|---|---|---|---|---|
| 1 | **HeadBucket** | `HEAD /{bucket}` | `remotely-sync` | Quick connectivity validation (`checkConnectivity`). Returns `200 OK` if bucket exists and credentials are valid. |
| 2 | **ListObjectsV2** | `GET /{bucket}?list-type=2` | `remotely-save`, `remotely-sync` | - Vault file enumeration (`_walkFromRoot`, `listFromRemote`)<br>- Pagination via `continuation-token` and `NextContinuationToken`<br>- Folder/prefix filtering (`prefix=...`)<br>- Connection check (`MaxKeys=10` or default) |
| 3 | **HeadObject** | `HEAD /{bucket}/{key}` | `remotely-save`, `remotely-sync` | - File metadata check (`stat`, `getRemoteMeta`)<br>- Reading `ETag`, `Content-Length`, `Last-Modified`<br>- Extracting custom timestamp metadata (`x-amz-meta-mtime`, `x-amz-meta-ctime`, or `x-amz-meta-modification_time`) |
| 4 | **GetObject** | `GET /{bucket}/{key}` | `remotely-save`, `remotely-sync` | - File downloading (`readFile`, `downloadFromRemoteRaw`)<br>- Downloading vault sync metadata file (`_remotely-save-metadata-on-remote.json` / `.bin`)<br>- Binary / text stream retrieval |
| 5 | **PutObject** | `PUT /{bucket}/{key}` | `remotely-save`, `remotely-sync` | - Single-part uploads (`uploadFile`, `writeFile`, `_mkdirFromRoot`)<br>- Creating 0-byte directory marker objects (e.g. `folder/`) with `Content-Length: 0`<br>- Setting user-defined metadata headers (`x-amz-meta-*`) |
| 6 | **CreateMultipartUpload** | `POST /{bucket}/{key}?uploads` | `remotely-save`, `remotely-sync` (`@aws-sdk/lib-storage` `Upload`) | Initiated automatically for files >= 5MB (`bytesIn5MB = 5242880`). Concurrency controlled by `partsConcurrency` (default 20). |
| 7 | **UploadPart** | `PUT /{bucket}/{key}?partNumber={n}&uploadId={id}` | `remotely-save`, `remotely-sync` (`Upload`) | Uploading 5MB chunk buffers concurrently. Returns `ETag`. |
| 8 | **CompleteMultipartUpload** | `POST /{bucket}/{key}?uploadId={id}` | `remotely-save`, `remotely-sync` (`Upload`) | Assembling uploaded parts using `<CompleteMultipartUpload><Part>...` XML payload. Returns object XML representation. |
| 9 | **AbortMultipartUpload** | `DELETE /{bucket}/{key}?uploadId={id}` | `remotely-save`, `remotely-sync` (`Upload`) | Cancels unfinished multipart uploads upon upload error (`leavePartsOnError: false`). |
| 10 | **DeleteObject** | `DELETE /{bucket}/{key}` | `remotely-save`, `remotely-sync` | - Deleting single files (`rm`, `deleteFromRemote`)<br>- Deleting folder marker objects (`folder/`) |
| 11 | **CORS Preflight (OPTIONS)** | `OPTIONS /{bucket}/{key}` | Browser / Non-requestUrl clients | Validating CORS origin, allowed methods (`GET, PUT, POST, DELETE, HEAD`), and exposed headers. |

---

## 3. Detailed Client Behaviors & Metadata Conventions

### 3.1 Metadata Headers & Timestamps
S3 native `Last-Modified` timestamps only support 1-second resolution. Because Obsidian file sync relies heavily on client-side modification times (`mtime`) and creation times (`ctime`), the plugins utilize S3 user metadata:

- **`remotely-save`**:
  - Sets headers on `PutObject` / `Upload`:
    - `x-amz-meta-mtime`: floating point seconds string (`${mtime / 1000.0}`) or epoch milliseconds.
    - `x-amz-meta-ctime`: floating point seconds string (`${ctime / 1000.0}`).
  - Reads metadata from `HeadObject`:
    - Checks `x.Metadata.mtime` or `x.Metadata.MTime` (case-insensitive in AWS SDK).
    - If `>= 1000000000000` (13 digits), treats as millisecond integer.
    - Otherwise multiplies seconds by 1000.
  - Optional flag: `useAccurateMTime` (when enabled, performs concurrent `HeadObject` calls for every item returned in `ListObjectsV2`).
- **`remotely-sync`**:
  - Sets header on `PutObject` / `Upload`:
    - `x-amz-meta-modification_time`: string representation of millisecond integer (`fileStat.mtime.toString()`).
  - Reads metadata in `fromS3HeadObjectToRemoteItem`:
    - Checks `x.Metadata['modification_time']`.
  - Configurable toggle: `disableS3MetadataSync`.

### 3.2 Folder Marker Objects
- S3 is a flat key-value store, but Obsidian relies on a hierarchical folder structure.
- **`remotely-save`**:
  - Can run in two modes controlled by `generateFolderObject`:
    1. `false` (default): Synthesizes folders purely in memory by walking object keys with `/` delimiters (`synthFoldersCache`).
    2. `true`: Emits explicit 0-byte objects ending with `/` (e.g., `photos/`, `notes/projects/`) with `Content-Type: application/octet-stream` and `Content-Length: 0`.
  - `rm` on a folder performs `DeleteObject` on the folder key, plus cleans local memory caches.
- **`remotely-sync`**:
  - Uploads explicit empty objects for folder keys ending in `/`.
  - On `deleteFromRemote` for a folder, performs a prefix `ListObjectsV2` and issues `DeleteObject` for all keys under that folder prefix.

### 3.3 Large File Multipart Uploads
- Both plugins instantiate `@aws-sdk/lib-storage` `Upload` with:
  - `partSize = 5242880` (5 MB, minimum S3 part size).
  - `queueSize = partsConcurrency` (configurable between 1 and 20).
  - `leavePartsOnError = false`.
- The S3 service must support concurrent part uploads for the same `uploadId` and compute standard multipart ETags (e.g. `"{hash}-{numParts}"`).

### 3.4 Connection Check Routine (`checkConnect`)
When a user tests their configuration in settings:
1. `remotely-sync` executes `HeadBucketCommand({ Bucket: bucketName })`.
2. `remotely-save` executes `ListObjectsV2Command({ Bucket: bucketName, MaxKeys: 10 })`.
3. If successful, `remotely-save` executes `checkConnectCommonOps`:
   - Creates a random folder: `mkdir("rs-test-folder-<nanoid>/")`.
   - Uploads 100-byte file: `writeFile("rs-test-folder-<nanoid>/rs-test-file-<nanoid>", 100 bytes)`.
   - Overwrites with 200-byte file: `writeFile(..., 200 bytes)`.
   - Downloads file: `readFile(...)` and verifies contents match.
   - Deletes test file: `rm(file)`.
   - Deletes test folder: `rm(folder)`.
   - Returns success only if all 6 steps succeed without error.

### 3.5 Client-Side Encryption Handling
- Both plugins support client-side encryption (OpenSSL AES-GCM or RClone-compatible encryption).
- **Service Impact**: Encryption is performed on the client before calling S3 SDK functions. The S3 service does **not** need specialized decryption capabilities—it treats keys and payload bodies as regular S3 objects and binary data.

### 3.6 CORS & Request Headers
If requests bypass Obsidian's internal `requestUrl` (or run in standard web environments), the server must respond to CORS preflights:
- **Allowed Origins**: `*` or `app://obsidian.md`, `capacitor://localhost`, `http://localhost`.
- **Allowed Methods**: `GET`, `PUT`, `POST`, `DELETE`, `HEAD`, `OPTIONS`.
- **Allowed Headers**: `*` (specifically `Authorization`, `x-amz-date`, `x-amz-content-sha256`, `Content-Type`, `Content-Length`, `x-amz-meta-*`, `cache-control`).
- **Exposed Headers**: `ETag`, `Content-Length`, `Content-Type`, `Date`, `x-amz-meta-*`, `x-amz-request-id`, `x-amz-id-2`.

---

## 4. Google Cloud Platform (GCP) Deployment Options

There are two primary architectural pathways to provide an S3-compatible service on GCP for these plugins:

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ Option A: Direct Google Cloud Storage (GCS) Native XML Interoperability API            │
│                                                                                        │
│   Obsidian Plugin ──(AWS SigV4)──► [storage.googleapis.com] ──► GCS Bucket             │
│   (HMAC Key + Secret generated directly in GCP IAM)                                    │
└────────────────────────────────────────────────────────────────────────────────────────┘

┌────────────────────────────────────────────────────────────────────────────────────────┐
│ Option B: Managed Gateway Service on GCP Cloud Run (Custom Go/Rust/Node or MinIO)      │
│                                                                                        │
│   Obsidian Plugin ──(AWS SigV4)──► [Cloud Run Proxy Service] ──► Google Cloud Storage   │
│                                           │                                            │
│                                           ├── Authentication / IAM / Multi-tenant DB   │
│                                           └── Custom Vault Auditing & Metadata Engine  │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

### Option A: Direct GCS Native XML Interoperability API (Zero-Compute / Serverless)
Google Cloud Storage provides a built-in **XML Interoperability API** that is natively compatible with AWS S3 tools and libraries.
- **Endpoint**: `https://storage.googleapis.com`
- **Authentication**: GCS supports AWS Signature Version 4 and Signature Version 2 using GCS **HMAC Keys** (created for a Service Account or User in GCP IAM).
- **Supported Operations**: `HeadBucket`, `ListObjectsV2` (via XML GET bucket), `GetObject`, `PutObject`, `DeleteObject`, multipart uploads (`CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `AbortMultipartUpload`), and custom metadata (`x-goog-meta-*` mapped to `x-amz-meta-*`).
- **Path Style vs Virtual Host**: Supports path style (`storage.googleapis.com/<bucket>/<key>`).
- **Pros**:
  - Zero code to write and zero servers/containers to maintain.
  - Zero idle cost (pure pay-per-use GCS storage and egress).
  - Maximum reliability and global scalability.
- **Cons / Limitations**:
  - GCS has slight differences in XML namespace tags and multipart ETag formatting.
  - CORS configuration must be applied to the GCS bucket via `gcloud storage buckets update --cors-file=...`.
  - Does not support custom business logic (e.g. rate-limiting, custom token auth, webhooks, multi-user vault isolation behind standard app accounts).

### Selected Architectural Strategy: Plan B (Custom S3 Service on GCP Cloud Run)

> [!IMPORTANT]
> **Decision Confirmed**: We are executing **Plan B**:
> - **Language / Runtime**: **Go (Golang)** &mdash; compiles to a single, static binary with minimal memory footprint (~15-30MB) and near-instant cold starts on GCP Cloud Run.
> - **Tenancy Model**: **Single-tenant (Direct Bucket Mapping)** &mdash; 1:1 direct bucket mapping matching standard S3 semantics; supports personal vaults across multiple devices.
> - **Credential Management**: **Environment Variables / GCP Secret Manager** &mdash; stateless, secure, and easily injected into Cloud Run without external database dependencies.
> - **Security & Isolation Advantage**: The client plugins hold only service-specific credentials (Access Key ID & Secret) validated by our service. The client **never** receives direct GCP IAM credentials or permissions.
> - **Cloud Run Workload Identity**: When deployed to GCP Cloud Run, the service authenticates with Google Cloud Storage using automatic GCP IAM Managed Service Account / Workload Identity. No static GCP credentials exist in client devices or in transit.
> - **Two-Phase Implementation**:
>   - **Phase 1 (Local Service & Test Harness)**: Develop a standalone S3-compatible service codebase in Go with a pluggable storage driver (local disk / in-memory for testing, and GCS for production), validated by an end-to-end integration test suite exercising the exact plugin workflows (`checkConnectCommonOps`, `ListObjectsV2`, `UploadPart`, metadata preservation).
>   - **Phase 2 (Cloud Run Deployment)**: Containerize the service (`Dockerfile`), configure GCS bucket integration, and provide GCP deployment assets (Cloud Run configuration, service account IAM binding, and environment configuration).

---

## 5. Comprehensive Feature Parity Requirements Checklist

For any service running on GCP to achieve complete feature parity with both `remotely-save` and `remotely-sync`, it must satisfy the following checklist:

### S3 Protocol & API Engine
- [ ] **SigV4 Authentication Verification**:
  - Validates `AWS4-HMAC-SHA256` Authorization header.
  - Computes canonical request hash and verifies signature against configured Access Key and Secret.
  - Accepts clock skew tolerance (standard +/- 15 min).
- [ ] **Bucket Operations**:
  - `HEAD /{bucket}`: Return `200 OK` if bucket exists and user has access; `404` if not found; `403` if forbidden.
  - `GET /{bucket}?list-type=2`:
    - Support parameters: `prefix`, `continuation-token`, `max-keys`.
    - Return XML response with `<ListBucketResult>`: `<Contents>`, `<Key>`, `<LastModified>`, `<ETag>`, `<Size>`, `<IsTruncated>`, `<NextContinuationToken>`.
- [ ] **Single Object Operations**:
  - `GET /{bucket}/{key}`: Stream binary data, return `ETag`, `Content-Length`, `Content-Type`, `Last-Modified`, and all `x-amz-meta-*` headers.
  - `HEAD /{bucket}/{key}`: Return object metadata without body; return `404 Not Found` if missing.
  - `PUT /{bucket}/{key}`: Save binary payload; support 0-byte objects (`Content-Length: 0`); persist `x-amz-meta-*` headers.
  - `DELETE /{bucket}/{key}`: Delete single object; return `204 No Content` (idempotent, no error if already deleted).
- [ ] **Multipart Upload Engine**:
  - `POST /{bucket}/{key}?uploads`: Initiate upload, generate unique `UploadId`.
  - `PUT /{bucket}/{key}?partNumber={n}&uploadId={id}`: Accept and store chunk (min 5MB except last part), return part `ETag`.
  - `POST /{bucket}/{key}?uploadId={id}`: Parse XML part list, verify all parts, combine parts in order, persist final object and custom metadata.
  - `DELETE /{bucket}/{key}?uploadId={id}`: Clean up temp parts and abort upload.
- [ ] **Metadata & Header Support**:
  - Preserve and return `x-amz-meta-mtime`, `x-amz-meta-ctime`, `x-amz-meta-modification_time`.
  - Preserve `Cache-Control: no-cache` requests without errors.
- [ ] **CORS Configuration**:
  - Handle HTTP `OPTIONS` requests.
  - Respond with `Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`, and `Access-Control-Expose-Headers` (including `ETag`, `x-amz-meta-*`, etc.).
- [ ] **URL Style Compatibility**:
  - Support Path-Style requests (`/{bucket}/{key}`) so clients setting `forcePathStyle: true` function without custom DNS subdomain wildcard certificates.

---

## 6. Execution Roadmap

### Phase 1: Local Standalone S3 Service & Comprehensive Test Suite (Option 3)
1. **Service Architecture & Tech Stack**:
   - Establish service project in TypeScript/Node.js or Go (e.g. `s3-service/`).
   - Pluggable storage backend interface:
     - `LocalStorageBackend`: stores objects and metadata locally on disk for local dev and automated tests.
     - `GCSStorageBackend`: streams objects and metadata to Google Cloud Storage.
   - S3 Router: handles Path-Style (`/{bucket}/{key}`) and Virtual-Host Style URLs.
   - SigV4 Auth Middleware: validates AWS SigV4 signatures matching configured client credentials.
   - S3 XML Serializer / Parser: formats compliant XML responses for `ListObjectsV2`, `CompleteMultipartUpload`, and S3 error envelopes.
2. **Automated Integration Test Suite**:
   - Write integration tests using `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` directly mirroring the plugins:
     - Connectivity: `HeadBucket` (from `remotely-sync`) and `ListObjectsV2` with `MaxKeys: 10` (from `remotely-save`).
     - Common Ops: execute `checkConnectCommonOps` (create folder, write file, overwrite file, download & assert binary equality, delete file, delete folder).
     - Multipart: upload multi-part file > 5MB with concurrency = 20, verify part assembly and ETag.
     - Metadata: write and verify `x-amz-meta-mtime`, `x-amz-meta-ctime`, `x-amz-meta-modification_time`.
     - Pagination: list objects with continuation tokens.
     - CORS: simulate browser preflight `OPTIONS` requests.

### Phase 2: GCP Cloud Run Deployment & Production Setup (Option 1)
1. **Google Cloud Storage Adapter**:
   - Connect `GCSStorageBackend` using `@google-cloud/storage`.
   - Map S3 custom metadata (`x-amz-meta-*`) seamlessly to GCS object metadata (`metadata: { ... }`).
2. **Containerization & Deployment Configuration**:
   - Create production-ready multi-stage `Dockerfile`.
   - Setup Cloud Run configuration (port, health check, environment variables for allowed access keys, bucket mapping).
   - Set up Cloud Run IAM Service Account with `roles/storage.objectAdmin` on the target GCS bucket.
3. **End-to-End Verification**:
   - Launch service locally pointing to test storage, run full test suite.
   - Deploy to Cloud Run and configure `remotely-save` and `remotely-sync` in an Obsidian vault to verify sync operations against the live endpoint.

