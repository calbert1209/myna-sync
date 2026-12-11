# AGENTS.md

Welcome to **Myna-Sync**! This document provides operational context, codebase architecture overview, and developer guidelines for AI coding agents working in this repository.

---

## 1. Project Overview & Repository Structure

**Myna-Sync** is an Obsidian client plugin and self-hosted sync server for synchronizing notes to user-owned cloud storage.

### Directory Layout
* `myna-sync-plugin/`: Cloud-agnostic Obsidian vault sync plugin (`manifest.json` ID `myna-sync`) built with TypeScript, `esbuild`, `mocha`, and `biome`.
* `myna-sync-server/`: Stateless Go sync gateway (`BlobStore`: GCS, AWS S3, Local) exposing the `/v1` HTTP/JSON-and-binary sync API.
* `docs/`: Committed design documents and deployment guides.
* `.agent/scratch/`: Directory for transient agent analysis notes, scratchpads, and uncommitted design specifications (ignored by version control).
* `docs/plans/`: Recommended directory for committed team design documents and implementation roadmaps.

---

## 2. Agent Guidelines & Workflow Rules

### Plan Storage Conventions
* **Session Plans**: Agent internal planning state handled by the agent UI environment (`<appDataDir>/brain/<conversation-id>/`).
* **Local / Draft Scratchpads**: Place in `.agent/scratch/` or `.scratch/` (these are `.gitignore`d).
* **Team Design / Architectural Specs**: Store under `docs/plans/YYYY-MM-DD-description.md` or `./<feature>_plan.md` if high visibility is required.

### Task & Roadmap Management
* **GitHub Issues & Projects**: Active tasks and bug reports live in **GitHub Issues** on `calbert1209/myna-sync`, with grouping (`Tier`) and priority ordering (`Rank`) recorded in the **Myna-Sync Roadmap** GitHub Project (`#4`).
* **Agent Workflow**: Query, update, or create tasks via `gh issue` / `gh project` (or `github-mcp-server`) rather than creating local `.agent/task_todo/` files. Respect native `blocked-by` issue dependencies when scheduling work.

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

---

## 4. Key Technical Domains

* **`/v1` Sync Protocol & `BlobStore`**: `myna-sync-plugin` (`fsRemote.ts`) communicates with `myna-sync-server` over HTTPS/JSON-and-binary (`/v1/me`, `/v1/vaults`, `/v1/vaults/{vaultId}/objects`, and chunked `/uploads`), while `myna-sync-server` abstracts object storage behind `BlobStore` (`local`, `gcs`, `s3`).
* **Obsidian Transport & Secret Storage**: Plugin HTTP requests use Obsidian's `requestUrl()` API, and Bearer access tokens are stored via Obsidian's `SecretStorage`.
* **Client-Side Encryption & Metadata Sync**: `fsEncrypt.ts` / `encryptOpenSSL.ts` provide client-side encryption, and `X-Myna-Mtime-Cli` / `X-Myna-Ctime-Cli` headers preserve millisecond-accurate file timestamps.

