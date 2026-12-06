# remotely-s

`remotely-s` is a workspace containing sub-projects and backend services focused on cloud synchronization plugins for [Obsidian](https://obsidian.md).

---

## 📦 Workspace Sub-Projects

| Directory | Sub-Project | Description | Package Manager / Stack |
| :--- | :--- | :--- | :--- |
| [`myna-sync-plugin`](./myna-sync-plugin) | **Myna Sync Plugin** | Cloud-agnostic Obsidian vault synchronization plugin using the Myna Sync `/v1` API with client-side encryption. | TypeScript, `npm`, `esbuild`, `mocha`, `biome` |
| [`myna-sync-server`](./myna-sync-server) | **Myna Sync Server** | Stateless Go sync gateway backed by pluggable cloud object storage (`BlobStore`: GCS, AWS S3, or local disk). | Go `1.22`, Cloud Run, Docker |
| [`remotely-save`](./remotely-save) | **Remotely Save** | Multi-backend Obsidian cloud sync plugin supporting AWS S3, WebDAV, Dropbox, OneDrive, Google Drive, Box, pCloud, and Webdis. | TypeScript, `npm`, `esbuild`/`webpack`, `jest`, `biome` |
| [`remotely-sync`](./remotely-sync) | **Remotely Sync** | Fork of Remotely Save tailored for lightweight S3 storage synchronization with enhanced AES-GCM security defaults. | TypeScript, `pnpm`, `esbuild`/`webpack` |

---

## 🛠️ Quick Start & Developer Workflow

### `myna-sync-plugin`
```bash
cd myna-sync-plugin
npm install
npm run build     # Typecheck and build production bundle
npm run dev       # Development watch mode
npm run test      # Run unit test suite
npm run lint      # Check formatting and linting via Biome
```

### `myna-sync-server`
```bash
cd myna-sync-server
go vet ./...
go test ./...
go build -o myna-sync-server .
```

### `remotely-save`
```bash
cd remotely-save
npm install
npm run build     # Build production bundle
npm run dev       # Development watch mode
npm run test      # Run unit test suite
npm run lint      # Check formatting and linting via Biome
```

### `remotely-sync`
```bash
cd remotely-sync
pnpm install
pnpm run build    # Build production bundle
pnpm run dev      # Development watch mode
pnpm run test     # Run unit test suite
```

---

## 🤖 AI Agent & Contributor Guidelines

This repository includes operational context and guidelines for AI coding assistants:

* [AGENTS.md](./AGENTS.md): Architectural context, coding standards, verification requirements, and technical domain reference for AI agents.
* `.agent/scratch/`: Dedicated location for transient agent notes and uncommitted feature specs (e.g., [`s3_feature_parity_plan.md`](./.agent/scratch/s3_feature_parity_plan.md)).

---

## ⚠️ Disclaimer

These plugins are **not** the official synchronization service provided by Obsidian. Always maintain local backups of your vaults before testing sync operations.

