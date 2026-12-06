# `myna-sync` — S3-Only Obsidian Sync Plugin Design

`myna-sync` is a standalone, S3-only Obsidian synchronization plugin created in this repository by forking `remotely-save` (`v0.5.25`) and stripping out all non-S3 cloud backends, `pro/` features, RClone encryption, Webpack, and QR/URI config sharing. It keeps `remotely-save`'s sync v3 engine, `ObsHttpHandler` (`requestUrl` CORS bypass), OpenSSL-compatible client-side encryption, i18n framework (for S3/core strings), and `esbuild` + Biome + Mocha toolchain, while adding optional S3 provider presets (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Custom) and an isolated `myna-sync` IndexedDB/settings namespace.

## Terms

* **`myna-sync`**: The new S3-only Obsidian sync plugin being designed in this repository, forked from `remotely-save`.
  * **Avoid**: `remotely-s3`, `new-plugin`

## Why

The repository already contains two local Obsidian sync plugins (`remotely-save` and `remotely-sync`), both of which bundle many cloud storage backends (Dropbox, WebDAV, OneDrive, Box, pCloud, Azure, etc.). The goal is to create a new plugin that provides **only** an S3-compatible synchronization option without any other cloud storage backends.

## Locked decisions

### 1. Base codebase: Fork `remotely-save` and strip out non-S3 backends (Q1)

**Decision:** Fork `remotely-save` (`v0.5.25`) and strip out non-S3 backends.

| Option | UX | Correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **Fork `remotely-save` and strip out non-S3 backends** | good | good | mixed | good |
| Fork `remotely-sync` and strip out non-S3 backends | mixed | mixed | poor | good |
| Build a clean-slate plugin from scratch, using `remotely-save` only as reference | good | good | mixed | good |

`remotely-save` provides a battle-tested sync v3 engine, modern `@aws-sdk/client-s3` (`^3.620.0`) and `@smithy/*` stack, TypeScript 5.5, and Obsidian `requestUrl()` CORS handling out of the box. Its weakest axis is **Risk**: decoupling non-S3 backends (`fsDropbox.ts`, `fsOnedrive.ts`, `fsWebdav.ts`, `fsWebdis.ts`, and `pro/`) requires careful cleanup so dead abstractions do not linger.

* **Why `Fork remotely-sync` lost:** `remotely-sync` (`v0.4.49`) is an older fork on TypeScript 4.6 and `@aws-sdk/client-s3` `^3.427.0`, lacks `remotely-save`'s sync v3 improvements, and carries older HTTP handler dependencies.
* **Why `Build from scratch` lost:** Re-implementing S3 multipart uploads, folder marker handling, `ObsHttpHandler` (`requestUrl`), and IndexedDB local state caching risks re-discovering subtle Obsidian desktop and mobile quirks already solved in `remotely-save`.

### 2. Repository layout: Standalone sibling directory (Q2)

**Decision:** Create a new standalone sibling directory (`myna-sync/`) alongside `remotely-save/` and `remotely-sync/`.

| Option | UX | Correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **Create a new standalone sibling directory alongside `remotely-save` and `remotely-sync`** | good | good | good | good |
| Modify `remotely-save` in place to remove other backends | mixed | mixed | poor | good |
| Convert the repo into a shared monorepo workspace | mixed | mixed | mixed | good |

A standalone sibling directory is best on every axis and costs nothing here: it keeps `remotely-save` and `remotely-sync` intact as untouched local references while giving `myna-sync` its own `package.json`, `manifest.json`, and self-contained `main.js` bundle.

* **Why `Modify remotely-save in place` lost:** Mutating `remotely-save/` destroys the local reference implementation and mixes upstream history with a single-backend fork.
* **Why `Shared monorepo workspace` lost:** Workspace hoisting adds unnecessary build and dependency complexity when Obsidian plugins require a standalone `main.js` bundle.

### 3. `pro/` directory: Drop `pro/` completely (Q4)

**Decision:** Drop `pro/` completely and keep only the open-source `src/` sync engine.

| Option | UX | Correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **Drop `pro/` completely and keep only the open-source `src/` sync engine** | mixed | good | good | good |
| Drop `pro/` cloud backends and licensing, but port `conflictLogic.ts` and `clearDupFiles.ts` | good | mixed | mixed | good |

Dropping `pro/` completely keeps licensing clean (pure open-source `src/` without `pro/LICENSE` complications), eliminates account/auth scaffolding (`account.ts`, `oauth2.ts`, `settingsPro.ts`), and avoids maintaining a second sync path in `pro/src/sync.ts`. Its weakest axis is **UX**: users get the standard conflict resolution strategies (keep newer, keep larger, or rename) rather than smart diff-merge or duplicate cleanup.

* **Why `Port conflictLogic.ts and clearDupFiles.ts` lost:** Porting those utilities requires untangling `pro/src/sync.ts` and `pro/src/localdb.ts` hooks and reviewing `pro/LICENSE` terms.

### 4. Client-side encryption: Keep only OpenSSL encryption and drop RClone (Q5)

**Decision:** Keep only OpenSSL encryption (`openssl-base64` via `encryptOpenSSL.ts`) and drop RClone (`rclone-base64`).

| Option | UX | Correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| Keep both OpenSSL and RClone encryption | good | good | good | good |
| **Keep only OpenSSL encryption and drop RClone** | mixed | good | mixed | good |
| Drop client-side encryption entirely | poor | good | poor | good |

The user chose **OpenSSL-only** after confirming that RClone (`rclone-base64`) is only needed for `rclone` CLI interoperability or migrating an existing `rclone-base64` bucket. Keeping `encryptOpenSSL.ts` uses built-in Web Crypto (`PBKDF2` SHA-256 + `AES-CBC`) with zero extra crypto dependencies and avoids bundling `@fyears/rclone-crypt` and `encryptRClone.worker.ts`.

* **Why `Keep both OpenSSL and RClone` lost:** RClone adds `@fyears/rclone-crypt` and Web Worker bundling complexity that is unnecessary when `rclone` CLI compatibility is not required.
* **Why `Drop client-side encryption entirely` lost:** Exposes plaintext vault notes to the S3 provider.

## Routine choices

* **Plugin name and folder (Q3):** `myna-sync` (directory `myna-sync/`, Obsidian plugin `id: "myna-sync"`).
* **Bundler and tooling (Q6):** Standardize on `esbuild` (`esbuild.config.mjs`) + Biome (`@biomejs/biome`) + Mocha (`tsx`), dropping Webpack (`webpack.config.js`, `ts-loader`).
* **S3 connection settings (Q7):** Keep all `S3Config` fields (endpoint, region, bucket, access/secret keys, `forcePathStyle`, `partsConcurrency`, `bypassCorsLocally` / `requestUrl`, custom headers, remote prefix) and add optional provider presets (AWS S3, Cloudflare R2, Backblaze B2, MinIO, Custom) that pre-fill endpoint and path-style defaults.
* **i18n and settings cleanup (Q8):** Keep `i18n.ts` and existing translations in `langs/` for S3 and core sync strings, stripping all non-S3 provider UI and translation keys.
* **Local storage and config sharing (Q9):** Use an isolated `myna-sync` IndexedDB/settings namespace (preventing collisions with `remotely-save`) and drop QR/URI config import-export (`importExport.ts`, `qrcode`).

## Verified facts

* `remotely-save` (`v0.5.25`) uses TypeScript `^5.5.4`, `@aws-sdk/client-s3` `^3.620.0`, `@aws-sdk/lib-storage` `^3.620.0`, `@smithy/*`, `@biomejs/biome` `1.8.3`, `esbuild` `^0.23.0`, and `mocha` + `tsx` for tests.
* `remotely-save/src/` contains S3 implementation in `fsS3.ts`, encryption wrapper in `fsEncrypt.ts`, OpenSSL encryption in `encryptOpenSSL.ts` (Web Crypto PBKDF2 SHA-256 + AES-CBC), and RClone encryption in `encryptRClone.ts` + `encryptRClone.worker.ts`.
* `remotely-save/pro/src/` contains paid cloud backends (Azure, Box, Google Drive, Koofr, OneDrive Full, pCloud, Yandex Disk), `account.ts`, `conflictLogic.ts`, `clearDupFiles.ts`, and `sync.ts`.
* `remotely-sync` (`v0.4.49`) is an older fork on TypeScript `^4.6.4` and `@aws-sdk/client-s3` `^3.427.0`.
* `s3-gateway/` at the repository root is a separate Go service.

## Risks

* **`esbuild` + `@aws-sdk/client-s3` bundling:** Dropping Webpack requires verifying that `esbuild.config.mjs` bundles `@aws-sdk/client-s3`, `@smithy/*`, and browser polyfills cleanly for both Obsidian desktop and mobile without runtime `require`/Node builtin errors.
* **Decoupling `FakeFs` and `settings.ts`:** Stripping non-S3 backends (`fsDropbox.ts`, `fsOnedrive.ts`, `fsWebdav.ts`, `fsWebdis.ts`) and `importExport.ts` / `pro/` must leave `fsAll.ts`, `fsGetter.ts`, `main.ts`, and `settings.ts` free of broken imports or dead service-type branches.
* **No RClone decryption:** Existing `remotely-save` S3 buckets encrypted with `rclone-base64` cannot be read by `myna-sync`; only unencrypted or `openssl-base64` buckets are supported.

## Deferred

* None.

## Open threads

* None.
