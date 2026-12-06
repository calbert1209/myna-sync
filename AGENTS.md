# AGENTS.md

Welcome to **remotely-s**! This document provides operational context, codebase architecture overview, and developer guidelines for AI coding agents working in this repository.

---

## 1. Project Overview & Repository Structure

`remotely-s` is a workspace containing sub-projects focused on cloud-synchronized Obsidian vault storage plugins and backend services.

### Directory Layout
* `myna-sync-plugin/`: Cloud-agnostic Obsidian vault sync plugin (`manifest.json` ID `myna-sync`) built with TypeScript, `esbuild`, `mocha`, and `biome`.
* `myna-sync-server/`: Stateless Go sync gateway (`BlobStore`: GCS, AWS S3, Local) exposing the `/v1` HTTP/JSON-and-binary sync API.
* `remotely-save/`: Obsidian plugin supporting multi-backend cloud synchronization (AWS S3, WebDAV, Dropbox, OneDrive, Google Drive). Built with TypeScript, Node.js, `esbuild`/`webpack`, `jest`, and `biome`.
* `remotely-sync/`: Variant/fork of the Obsidian sync plugin tailored for lightweight S3 storage synchronization.
* `.agent/scratch/`: Directory for transient agent analysis notes, scratchpads, and uncommitted design specifications (ignored by version control).
* `docs/plans/`: Recommended directory for committed team design documents and implementation roadmaps.

---

## 2. Agent Guidelines & Workflow Rules

### Plan Storage Conventions
* **Session Plans**: Agent internal planning state handled by the agent UI environment (`<appDataDir>/brain/<conversation-id>/`).
* **Local / Draft Scratchpads**: Place in `.agent/scratch/` or `.scratch/` (these are `.gitignore`d).
* **Team Design / Architectural Specs**: Store under `docs/plans/YYYY-MM-DD-description.md` or `./<feature>_plan.md` if high visibility is required.

### Codebase Modifications & Verification
* **TypeScript Strictness**: Always observe strict type safety. Do not mask errors with `any` unless working with raw legacy SDK responses where types are unavailable.
* **Preserve Documentation**: Retain all docstrings, license headers, and existing code comments unless explicitly refactoring that section.
* **Empirical Verification**: Run tests or build tasks (`npm run build`, `npm test`, or equivalent in the target subdirectory) before declaring tasks complete.
* **No Superficial Fixes**: Fix underlying root causes instead of swallowing exceptions or adding dummy fallbacks.

---

## 3. Sub-Project Setup & Commands

### `myna-sync-plugin`
* **Install Dependencies**: `cd myna-sync-plugin && npm install`
* **Build**: `npm run build` or `npm run dev`
* **Test**: `npm run test`
* **Linting / Formatting**: `npm run lint` or `npx biome check .`

### `myna-sync-server`
* **Vet & Test**: `cd myna-sync-server && go vet ./... && go test ./...`
* **Build**: `go build -o myna-sync-server .`

### `remotely-save`
* **Install Dependencies**: `cd remotely-save && npm install`
* **Build**: `npm run build` or `npm run dev`
* **Test**: `npm run test`
* **Linting / Formatting**: `npm run lint` or `npx biome check .`

### `remotely-sync`
* **Install Dependencies**: `cd remotely-sync && pnpm install`
* **Build**: `pnpm run build`
* **Test**: `pnpm run test`

---

## 4. Key Technical Domains

* **AWS S3 / SigV4 Protocol**: Operations involve `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` (`ListObjectsV2`, `HeadObject`, `GetObject`, `PutObject`, `CreateMultipartUpload`, `UploadPart`, `CompleteMultipartUpload`, `DeleteObject`).
* **Custom Obsidian HTTP Transport**: Handles custom CORS and requests via Obsidian's internal `requestUrl()` API (`ObsHttpHandler`).
* **Metadata & Timestamp Sync**: Custom headers like `x-amz-meta-mtime`, `x-amz-meta-ctime`, and `x-amz-meta-modification_time` are used for precision vault synchronization.

