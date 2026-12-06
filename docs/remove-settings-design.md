# `myna-sync` — Remove Unneeded Settings Design

Remove 6 unneeded settings options from `myna-sync` via a deep codebase cleanup (`reverseProxyNoSignUrl`, `generateFolderObject`, `syncOnSaveAfterMilliseconds`, `syncConfigDir`, `syncBookmarks`, and `obfuscateSettingFile`), while keeping `remotePrefix` so multiple Obsidian vaults can share a single S3 bucket. `data.json` will always be saved obfuscated while continuing to accept plain JSON on load for manual debugging.

## Terms

* **`myna-sync`**: The S3-only Obsidian sync plugin in `myna-sync/`.
  * **Avoid**: `remotely-save`, `remotely-s3`

## Why

Several inherited settings from `remotely-save` add unnecessary UI clutter and code complexity for `myna-sync`. Removing them simplifies the settings tab, deletes dead code paths (`obsFolderLister.ts`, `SyncConfigDirModal`, reverse-proxy URL rewriting, folder-object generation, and sync-on-save watchers), and hardcodes safe defaults.

## Locked decisions

### 1. `data.json` obfuscation (`obfuscateSettingFile`) (Q1)

**Decision:** Remove the `obfuscateSettingFile` setting and always obfuscate `data.json` on save (while continuing to accept plain JSON on load via `messyConfigToNormal`).

| Option | UX | Correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **Remove the setting and always obfuscate `data.json` on save (still accept plain JSON on load)** | good | good | mixed | good |
| Remove the setting and always save plain JSON (drop `configPersist.ts` obfuscation) | good | good | mixed | good |
| Keep the `obfuscateSettingFile` toggle under Debug settings | mixed | good | good | good |

Always obfuscating on save keeps `s3SecretAccessKey` and the OpenSSL password out of casual plaintext view on disk, while still allowing plain JSON to be dropped into `data.json` during debugging because `messyConfigToNormal` transparently accepts both formats. Its weakest axis is **Risk**: obfuscation is trivially reversible and reading live saved settings requires decoding.

* **Why `Always save plain JSON` lost:** Leaves `s3SecretAccessKey` and encryption password in plaintext inside `.obsidian/plugins/myna-sync/data.json`.
* **Why `Keep the toggle` lost:** Keeps an extra UI control that is unnecessary when `messyConfigToNormal` already loads plain JSON.

### 2. Code removal depth (Q2)

**Decision:** Deep cleanup — remove UI controls, dead code paths, unused types, and unused `langs/*.json` keys.

| Option | UX | Correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| **Deep cleanup: remove UI, dead code paths, unused types, and unused `langs/*.json` keys** | good | good | mixed | good |
| UI-only removal: hide controls in `settings.ts` and hardcode defaults in `main.ts` | good | poor | good | good |

Deep cleanup removes unreachable code (`obsFolderLister.ts`, `SyncConfigDirModal`, `reverseProxyNoSignUrl` rewriting, `generateFolderObject` upload branches, `syncOnSave` vault watchers, and unused translation keys). Its weakest axis is **Risk**: touching `fsS3.ts`, `fsLocal.ts`, and `sync.ts` requires thorough test verification and means re-enabling a feature later requires restoring from `remotely-save`.

* **Why `UI-only removal` lost:** Leaves hundreds of lines of dead code and unused types/translations in `myna-sync`.

### 3. Keep `remotePrefix` (Q3)

**Decision:** Keep `remotePrefix` (do not remove it) so multiple vaults can share one S3 bucket.

| Option | UX | Correctness | Risk | Cost |
| :--- | :--- | :--- | :--- | :--- |
| Yes — remove `remotePrefix` and always sync at the bucket root | good | good | mixed | good |
| **Keep `remotePrefix` so multiple vaults can share one bucket** | mixed | good | good | good |

Because an empty `remotePrefix` syncs directly at the S3 bucket root (`key = fileOrFolderPath`), keeping `remotePrefix` preserves the ability to isolate multiple vaults inside one S3 bucket without future migrations. Its weakest axis is **UX**: retains one additional S3 setting and modal.

* **Why `Remove remotePrefix` lost:** Locking sync to the bucket root prevents sharing one bucket across multiple Obsidian vaults.

## Routine choices

* Hardcode `generateFolderObject` behavior to `false` (never upload 0-byte `/` folder marker objects).
* Hardcode `syncOnSave` behavior to disabled (remove `syncOnSaveAfterMilliseconds`, `syncOnSave` event listeners, and `toggleSyncOnSaveIfSet`).
* Hardcode `syncConfigDir` and `syncBookmarks` to disabled (remove `obsFolderLister.ts`, `SyncConfigDirModal`, and config-dir/bookmarks sync branches).

## Verified facts

* `obsFolderLister.ts` is imported exclusively by `fsLocal.ts` for `syncConfigDir || syncBookmarks`.
* `configPersist.ts`'s `messyConfigToNormal` already loads plain (non-obfuscated) `data.json` cleanly when `"d"` is absent.
* `fsS3.ts` uses `remotePrefix === ""` as bucket root (`key = fileOrFolderPath`).

## Risks

* **Existing `data.json` fields:** Any user who already has `myna-sync/data.json` containing the removed keys must still load cleanly without crashing; extra unknown keys in loaded JSON are ignored and dropped on save.
* **Test updates:** Existing tests (`settingsPresets.test.ts`, `fsGetter.test.ts`, `i18n.test.ts`, `defaultSettings.test.ts`) reference several removed fields and must be updated alongside the code cleanup.

## Deferred

* None.

## Open threads

* None.
