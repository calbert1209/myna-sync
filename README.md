<p align="center">
  <img src="./assets/myna-sync-logo.jpg" alt="Myna-Sync logo" width="240" />
</p>

# Myna-Sync

**Myna-Sync** is an [Obsidian](https://obsidian.md) client plugin and self-hosted sync server for synchronizing notes to cloud storage that you own.

---

## 📦 Workspace Sub-Projects

| Directory | Sub-Project | Description | Package Manager / Stack |
| :--- | :--- | :--- | :--- |
| [`myna-sync-plugin`](./myna-sync-plugin) | **Myna-Sync Plugin** | Cloud-agnostic Obsidian vault synchronization plugin using the Myna-Sync `/v1` API with client-side encryption. | TypeScript, `npm`, `esbuild`, `mocha`, `biome` |
| [`myna-sync-server`](./myna-sync-server) | **Myna-Sync Server** | Stateless Go sync gateway backed by pluggable cloud object storage (`BlobStore`: GCS, AWS S3, or local disk). | Go `1.22`, Cloud Run, Docker |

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

---

## 🤖 AI Agent & Contributor Guidelines

This repository includes operational context and guidelines for AI coding assistants:

* [AGENTS.md](./AGENTS.md): Architectural context, coding standards, verification requirements, and technical domain reference for AI agents.
* `docs/`: Architecture and deployment documentation (e.g., [Architecture Design](./docs/plans/2026-12-06-myna-sync-architecture-design.md), [GCP Deployment Guide](./docs/gcp-deployment-guide.md)).
* `.agent/scratch/`: Dedicated location for transient agent notes and uncommitted feature specs.

---

## ⚠️ Disclaimer

This plugin is **not** the official synchronization service provided by Obsidian. Always maintain local backups of your vaults before testing sync operations.

