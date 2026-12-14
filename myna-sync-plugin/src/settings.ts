import {
  type App,
  type ButtonComponent,
  type DropdownComponent,
  Modal,
  Notice,
  Platform,
  type Plugin,
  PluginSettingTab,
  SecretComponent,
  Setting,
  type TextComponent,
} from "obsidian";
import {
  type ConflictActionType,
  DEFAULT_REMOTE_CONFIG,
  type MynaSyncPluginSettings,
  type PathFilterSyntaxType,
  type RemoteConfig,
  type SyncDirectionType,
  type SyncTriggerSourceType,
} from "./baseTypes";
import { resolveRuntimeSecrets } from "./configPersist";
import type { TranslatedCryptoError } from "./cryptoErrors";
import { exportVaultSyncPlansToFiles } from "./debugMode";
import { getClient } from "./fsGetter";
import { FakeFsRemote, MEBIBYTE, classifyConnectionError } from "./fsRemote";
import type { I18n, TransItemType } from "./i18n";
import { LinkDeviceModal } from "./linkDeviceModal";
import {
  type InternalDBs,
  clearAllPrevSyncRecordByVault,
  destroyDBs,
} from "./localdb";
import { changeMobileStatusBar, stringToFragment } from "./misc";
import { isNetworkInformationSupported } from "./networkGuard";
import { validatePathPatterns } from "./pathFilter";
import { checkIsSkipItemOrNotByName } from "./sync";

export interface MynaSyncPluginLike extends Plugin {
  settings: MynaSyncPluginSettings;
  i18n: I18n;
  db: InternalDBs;
  vaultRandomID: string;
  autoRunIntervalID?: number;
  appContainerObserver?: MutationObserver;
  serverMaxFileMB?: number;
  isSyncing?: boolean;
  saveSettings(): Promise<void>;
  syncRun(
    triggerSource?: SyncTriggerSourceType,
    options?: { bypassModifyProtection?: boolean }
  ): Promise<void>;
  rescheduleAutoSync(intervalMs: number): void;
  onSyncOnEditSettingsChanged?(): void;
  setStatusBarVisible?(visible: boolean): void;
  updateLastSyncMsg(
    s: SyncTriggerSourceType | undefined,
    syncStatus: "not_syncing" | "syncing",
    lastSuccessSyncMillis: number | null | undefined,
    lastFailedSyncMillis: number | null | undefined
  ): void;
  getVaultBasePath(): string;
}

const VAULT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Validate a remote vault slug (`1-64` ASCII letters, digits, `_`, or `-`).
 */
export function isValidVaultId(id: string): boolean {
  return VAULT_ID_PATTERN.test(id);
}

function ensureRemoteConfig(settings: MynaSyncPluginSettings): RemoteConfig {
  if (!settings.remote) {
    settings.remote = { ...DEFAULT_REMOTE_CONFIG };
  }
  return settings.remote;
}

function setVaultDropdownOptions(
  dropdown: DropdownComponent,
  vaultIds: string[],
  selectedVaultId: string
): void {
  if (dropdown.selectEl) {
    while (dropdown.selectEl.firstChild) {
      dropdown.selectEl.removeChild(dropdown.selectEl.firstChild);
    }
  }
  const uniqueIds = Array.from(
    new Set(
      [...vaultIds, selectedVaultId]
        .map((v) => v.trim())
        .filter((v) => v !== "")
    )
  );
  if (uniqueIds.length === 0) {
    uniqueIds.push("default");
  }
  for (const id of uniqueIds) {
    dropdown.addOption(id, id);
  }
  dropdown.setValue(selectedVaultId || uniqueIds[0]);
}

export class CreateVaultModal extends Modal {
  readonly plugin: MynaSyncPluginLike;
  readonly onCreated?: (vaultId: string) => void | Promise<void>;
  private vaultIdInput = "";

  constructor(
    app: App,
    plugin: MynaSyncPluginLike,
    onCreated?: (vaultId: string) => void | Promise<void>
  ) {
    super(app);
    this.plugin = plugin;
    this.onCreated = onCreated;
  }

  onOpen(): void {
    const { contentEl } = this;
    const t = (x: TransItemType, vars?: Record<string, string>) => {
      return this.plugin.i18n.t(x, vars);
    };

    contentEl.createEl("h2", { text: t("modal_createvault_title") });

    const errorEl = contentEl.createEl("p", {
      cls: "myna-sync-modal-error",
    });

    new Setting(contentEl)
      .setName(t("settings_remote_vault"))
      .addText((text) => {
        text
          .setPlaceholder(t("modal_createvault_placeholder"))
          .setValue(this.vaultIdInput)
          .onChange((value) => {
            this.vaultIdInput = value.trim();
            if (errorEl && typeof errorEl.setText === "function") {
              errorEl.setText("");
            }
          });
      });

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText(t("modal_createvault_submit"));
        button.setCta();
        button.onClick(async () => {
          await this.submitCreate(errorEl);
        });
      })
      .addButton((button) => {
        button.setButtonText(t("goback"));
        button.onClick(() => {
          this.close();
        });
      });
  }

  async submitCreate(errorEl?: HTMLElement): Promise<boolean> {
    const t = (x: TransItemType, vars?: Record<string, string>) => {
      return this.plugin.i18n.t(x, vars);
    };
    const candidate = this.vaultIdInput.trim();
    if (!isValidVaultId(candidate)) {
      const msg =
        "Vault ID must be 1-64 characters using only letters, numbers, '-' or '_'.";
      if (errorEl && typeof errorEl.setText === "function") {
        errorEl.setText(msg);
      }
      new Notice(msg);
      return false;
    }

    try {
      const resolved = resolveRuntimeSecrets(
        this.app.secretStorage,
        this.plugin.settings
      );
      const remoteClient = new FakeFsRemote(ensureRemoteConfig(resolved));
      const created = await remoteClient.createVault(candidate);
      const createdId = created.id || candidate;
      const remote = ensureRemoteConfig(this.plugin.settings);
      remote.vaultId = createdId;
      await this.plugin.saveSettings();
      await this.onCreated?.(createdId);
      this.close();
      return true;
    } catch (err) {
      const errMsg = `${err}`;
      if (errorEl && typeof errorEl.setText === "function") {
        errorEl.setText(errMsg);
      }
      new Notice(t("settings_remote_connect_fail"));
      new Notice(errMsg);
      return false;
    }
  }

  onClose(): void {
    const { contentEl } = this;
    contentEl.empty();
  }
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  return unitIdx === 0
    ? `${Math.round(value)} B`
    : `${value.toFixed(1)} ${units[unitIdx]}`;
}

export interface ManageVaultResult {
  action: "renamed" | "deleted";
  oldVaultId: string;
  newVaultId?: string;
}

export class ManageVaultModal extends Modal {
  readonly plugin: MynaSyncPluginLike;
  readonly vaultId: string;
  readonly onCompleted?: (result: ManageVaultResult) => void | Promise<void>;
  private renameInput = "";
  private deleteConfirmInput = "";

  constructor(
    app: App,
    plugin: MynaSyncPluginLike,
    vaultId: string,
    onCompleted?: (result: ManageVaultResult) => void | Promise<void>
  ) {
    super(app);
    this.plugin = plugin;
    this.vaultId = vaultId;
    this.onCompleted = onCompleted;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass?.("myna-sync-manage-vault-modal");

    contentEl.createEl("h2", {
      text: `Manage Vault: ${this.vaultId}`,
    });

    const errorEl = contentEl.createEl("p", {
      cls: "myna-sync-modal-error mod-warning",
    });

    const setError = (msg: string) => {
      if (errorEl && typeof errorEl.setText === "function") {
        errorEl.setText(msg);
      }
    };

    const getRemoteClient = (): FakeFsRemote => {
      const resolved = resolveRuntimeSecrets(
        this.app.secretStorage,
        this.plugin.settings
      );
      const remoteCfg = ensureRemoteConfig(resolved);
      if (!remoteCfg.endpointUrl?.trim() || !remoteCfg.authToken?.trim()) {
        throw new Error(
          "Configure Remote Endpoint URL and Access Token before managing vaults."
        );
      }
      return new FakeFsRemote(remoteCfg);
    };

    // Rename section
    contentEl.createEl("h3", { text: "Rename Vault" });
    new Setting(contentEl)
      .setName("New vault ID")
      .setDesc(
        "Letters, numbers, underscores, and hyphens only (1-64 chars). Copies all objects before removing the old vault."
      )
      .addText((text) => {
        text
          .setPlaceholder("new-vault-id")
          .setValue(this.renameInput)
          .onChange((val) => {
            this.renameInput = val.trim();
          });
      })
      .addButton((button) => {
        button.setButtonText("Rename").setCta();
        button.onClick(async () => {
          const newId = this.renameInput.trim();
          if (!VAULT_ID_PATTERN.test(newId)) {
            setError(
              "Invalid vault ID: use 1-64 letters, numbers, underscores, or hyphens."
            );
            return;
          }
          if (newId === this.vaultId) {
            setError("New vault ID must differ from the current vault ID.");
            return;
          }
          setError("");
          try {
            const client = getRemoteClient();
            const renamed = await client.renameVault(this.vaultId, newId);
            const finalId = renamed.id || newId;
            ensureRemoteConfig(this.plugin.settings).vaultId = finalId;
            await this.plugin.saveSettings();
            new Notice(`Renamed vault "${this.vaultId}" to "${finalId}".`);
            await this.onCompleted?.({
              action: "renamed",
              oldVaultId: this.vaultId,
              newVaultId: finalId,
            });
            this.close();
          } catch (err) {
            const msg = `${err}`;
            setError(msg);
            new Notice(msg);
          }
        });
      });

    // Delete section
    contentEl.createEl("h3", { text: "Delete Vault" });
    let deleteBtn: ButtonComponent | undefined;

    new Setting(contentEl)
      .setName(`Type "${this.vaultId}" to confirm deletion`)
      .setDesc(
        "Permanently deletes this remote vault and all its synced objects, and clears local sync state."
      )
      .addText((text) => {
        text
          .setPlaceholder(this.vaultId)
          .setValue(this.deleteConfirmInput)
          .onChange((val) => {
            this.deleteConfirmInput = val.trim();
            const matches = this.deleteConfirmInput === this.vaultId;
            deleteBtn?.setDisabled(!matches);
            if (deleteBtn?.buttonEl) {
              deleteBtn.buttonEl.disabled = !matches;
            }
          });
      })
      .addButton((button) => {
        deleteBtn = button;
        button.setButtonText("Delete Vault").setWarning().setDisabled(true);
        if (button.buttonEl) {
          button.buttonEl.disabled = true;
        }
        button.onClick(async () => {
          if (this.deleteConfirmInput.trim() !== this.vaultId) {
            setError(`Type "${this.vaultId}" to confirm deletion.`);
            return;
          }
          setError("");
          try {
            const client = getRemoteClient();
            await client.deleteVault(this.vaultId);
            await clearAllPrevSyncRecordByVault(
              this.plugin.db,
              this.plugin.vaultRandomID
            );
            ensureRemoteConfig(this.plugin.settings).vaultId = "";
            await this.plugin.saveSettings();
            new Notice(`Deleted remote vault "${this.vaultId}".`);
            await this.onCompleted?.({
              action: "deleted",
              oldVaultId: this.vaultId,
            });
            this.close();
          } catch (err) {
            const msg = `${err}`;
            setError(msg);
            new Notice(msg);
          }
        });
      });
  }

  onClose(): void {
    const { contentEl } = this;
    contentEl.empty();
  }
}

export interface ChangePasswordModalOptions {
  previousSecretId: string;
  newSecretId: string;
  allowSecretSelection?: boolean;
  onCancel?: () => void;
  onCompleted?: (result: {
    action: "wipe" | "switch_only";
    newSecretId: string;
  }) => void | Promise<void>;
}

type RemoteVaultInspectResult =
  | { status: "unconfigured" }
  | { status: "empty"; vaultId: string; remoteClient: FakeFsRemote }
  | { status: "non_empty"; vaultId: string; remoteClient: FakeFsRemote }
  | { status: "error"; error: unknown };

export class ChangePasswordModal extends Modal {
  readonly plugin: MynaSyncPluginLike;
  readonly options: ChangePasswordModalOptions;
  checkPromise: Promise<void> = Promise.resolve();
  private committed = false;
  private selectedSecretId: string;

  constructor(
    app: App,
    plugin: MynaSyncPluginLike,
    options: ChangePasswordModalOptions
  ) {
    super(app);
    this.plugin = plugin;
    this.options = options;
    this.selectedSecretId = options.newSecretId;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: "Change Encryption Password" });
    contentEl.createEl("p", {
      text: "Changing, enabling, or clearing the encryption password changes how files and filenames are encrypted. Existing remote files encrypted with a different password (or stored unencrypted) cannot be mixed with the new setting.",
    });

    if (this.options.allowSecretSelection) {
      new Setting(contentEl)
        .setName("New Encryption Password")
        .addComponent((el) =>
          new SecretComponent(this.app, el)
            .setValue(this.selectedSecretId)
            .onChange((value) => {
              this.selectedSecretId = value?.trim() ?? "";
            })
        );
    }

    const statusEl = contentEl.createEl("p", {
      text: "Checking remote vault status...",
      cls: "myna-sync-modal-status",
    });
    const actionsEl = contentEl.createEl("div", {
      cls: "myna-sync-modal-actions",
    });

    new Setting(contentEl).addButton((button) => {
      button.setButtonText("Cancel");
      button.onClick(() => {
        this.close();
      });
    });

    this.checkPromise = this.loadRemoteStateAndRender(statusEl, actionsEl);
  }

  private async inspectRemoteVault(): Promise<RemoteVaultInspectResult> {
    const endpointUrl = this.plugin.settings.remote?.endpointUrl?.trim() ?? "";
    const authTokenSecretId =
      this.plugin.settings.remote?.authTokenSecretId?.trim() ?? "";
    if (!endpointUrl || !authTokenSecretId) {
      return { status: "unconfigured" };
    }

    try {
      const resolved = resolveRuntimeSecrets(this.app.secretStorage, {
        ...this.plugin.settings,
        passwordSecretId: "",
      });
      if (!resolved.remote?.authToken) {
        return { status: "unconfigured" };
      }
      const remoteClient = new FakeFsRemote(ensureRemoteConfig(resolved));
      const vaultId = await remoteClient.ensureVault();
      const objects = await remoteClient.walkPartial();
      if (objects.length > 0) {
        return { status: "non_empty", vaultId, remoteClient };
      }
      return { status: "empty", vaultId, remoteClient };
    } catch (error) {
      return { status: "error", error };
    }
  }

  private async applyNewPasswordSetting(): Promise<void> {
    const newSecretId = this.selectedSecretId;
    this.plugin.settings.passwordSecretId = newSecretId;
    this.plugin.settings.encryptionMethod =
      newSecretId !== "" ? "openssl-base64" : "unknown";
    await this.plugin.saveSettings();
  }

  private async commitSwitchOnly(): Promise<void> {
    await this.applyNewPasswordSetting();
    this.committed = true;
    this.close();
    await this.options.onCompleted?.({
      action: "switch_only",
      newSecretId: this.selectedSecretId,
    });
  }

  private async loadRemoteStateAndRender(
    statusEl: HTMLElement,
    actionsEl: HTMLElement
  ): Promise<void> {
    const result = await this.inspectRemoteVault();
    actionsEl.empty();

    if (result.status === "non_empty") {
      statusEl.setText(
        `Remote vault "${result.vaultId}" currently contains files. Choose how to proceed:`
      );
      new Setting(actionsEl)
        .addButton((button) => {
          button.setButtonText("Wipe Remote Vault & Switch Password");
          button.setCta();
          button.onClick(async () => {
            try {
              await result.remoteClient.deleteVault(result.vaultId);
              await result.remoteClient.createVault(result.vaultId);
              await clearAllPrevSyncRecordByVault(
                this.plugin.db,
                this.plugin.vaultRandomID
              );
              await this.applyNewPasswordSetting();
              this.committed = true;
              this.close();
              await this.options.onCompleted?.({
                action: "wipe",
                newSecretId: this.selectedSecretId,
              });
              await this.plugin.syncRun("manual");
            } catch (err) {
              new Notice(`Failed to wipe remote vault: ${err}`);
            }
          });
        })
        .addButton((button) => {
          button.setButtonText("Switch Password Only (Remote Already Matches)");
          button.onClick(async () => {
            await this.commitSwitchOnly();
          });
        });
      return;
    }

    if (result.status === "empty") {
      statusEl.setText(
        `Remote vault "${result.vaultId}" is empty. You can safely switch the encryption password.`
      );
      new Setting(actionsEl).addButton((button) => {
        button.setButtonText("Switch Password Only (Remote Already Matches)");
        button.setCta();
        button.onClick(async () => {
          await this.commitSwitchOnly();
        });
      });
      return;
    }

    const warningMsg =
      result.status === "unconfigured"
        ? "Remote state could not be checked because the server endpoint or token is not configured. Switching passwords without matching the remote vault will cause sync decryption errors."
        : `Remote state could not be checked (${result.error}). Switching passwords without matching the remote vault will cause sync decryption errors.`;
    statusEl.setText(warningMsg);

    new Setting(actionsEl).addButton((button) => {
      button.setButtonText("Switch Password Only");
      button.setCta();
      button.onClick(async () => {
        await this.commitSwitchOnly();
      });
    });
  }

  onClose(): void {
    const { contentEl } = this;
    contentEl.empty();
    if (!this.committed) {
      this.options.onCancel?.();
    }
  }
}

export class ProtectModifyAbortModal extends Modal {
  readonly plugin: MynaSyncPluginLike;
  readonly realModifyDeleteCount: number;
  readonly allFilesCount: number;
  readonly percentText: string;
  readonly thresholdPercent: number;

  constructor(
    app: App,
    plugin: MynaSyncPluginLike,
    details: {
      realModifyDeleteCount: number;
      allFilesCount: number;
      percentText: string;
      protectModifyPercentage: number;
    }
  ) {
    super(app);
    this.plugin = plugin;
    this.realModifyDeleteCount = details.realModifyDeleteCount;
    this.allFilesCount = details.allFilesCount;
    this.percentText = details.percentText;
    this.thresholdPercent = details.protectModifyPercentage;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", {
      text: "Bulk Modification Protection Triggered",
    });

    contentEl.createEl("p", {
      text: `${this.realModifyDeleteCount} / ${this.allFilesCount} files (${this.percentText}%) would be modified or deleted, exceeding your configured ${this.thresholdPercent}% safety threshold.`,
    });

    contentEl.createEl("p", {
      text: "You can cancel to inspect your vault, or allow this sync once without changing your saved protection threshold.",
    });

    new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText("Cancel");
        button.onClick(() => {
          this.close();
        });
      })
      .addButton((button) => {
        button.setButtonText("Allow Once & Sync Now");
        button.setCta();
        button.onClick(() => {
          this.close();
          void (async () => {
            const deadline = Date.now() + 3000;
            while (this.plugin.isSyncing && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 25));
            }
            await this.plugin.syncRun("manual", {
              bypassModifyProtection: true,
            });
          })();
        });
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

export class SyncCryptoErrorModal extends Modal {
  readonly plugin: MynaSyncPluginLike;
  readonly translated: TranslatedCryptoError;

  constructor(
    app: App,
    plugin: MynaSyncPluginLike,
    translated: TranslatedCryptoError
  ) {
    super(app);
    this.plugin = plugin;
    this.translated = translated;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();

    contentEl.createEl("h2", { text: this.translated.title });
    contentEl.createEl("p", {
      text: this.translated.message,
      cls: "myna-sync-crypto-error-message",
    });

    const setting = new Setting(contentEl)
      .addButton((button) => {
        button.setButtonText("Change Encryption Password");
        button.setCta();
        button.onClick(() => {
          this.close();
          const currentSecretId = this.plugin.settings.passwordSecretId ?? "";
          new ChangePasswordModal(this.app, this.plugin, {
            previousSecretId: currentSecretId,
            newSecretId: currentSecretId,
            allowSecretSelection: true,
          }).open();
        });
      })
      .addButton((button) => {
        button.setButtonText("Close");
        button.onClick(() => {
          this.close();
        });
      });

    const appWithSetting = this.app as unknown as {
      setting?: { open?: () => void; openTabById?: (id: string) => void };
    };
    if (
      typeof appWithSetting.setting?.open === "function" &&
      typeof appWithSetting.setting?.openTabById === "function"
    ) {
      setting.addButton((button) => {
        button.setButtonText("Open Plugin Settings");
        button.onClick(() => {
          this.close();
          appWithSetting.setting?.open?.();
          appWithSetting.setting?.openTabById?.(this.plugin.manifest.id);
        });
      });
    }
  }

  onClose(): void {
    const { contentEl } = this;
    contentEl.empty();
  }
}

export class MynaSyncSettingTab extends PluginSettingTab {
  readonly plugin: MynaSyncPluginLike;
  private displayGeneration = 0;
  private autoFetchTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(app: App, plugin: MynaSyncPluginLike) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.style.setProperty("overflow-wrap", "break-word");

    containerEl.empty();

    const renderGeneration = ++this.displayGeneration;
    if (this.autoFetchTimer !== undefined) {
      clearTimeout(this.autoFetchTimer);
      this.autoFetchTimer = undefined;
    }
    const isStaleRender = (): boolean =>
      renderGeneration !== this.displayGeneration ||
      containerEl.children.length === 0;

    const t = (x: TransItemType, vars?: Record<string, string>) => {
      return this.plugin.i18n.t(x, vars);
    };

    const remote = ensureRemoteConfig(this.plugin.settings);

    containerEl.createEl("h1", {
      text: "Myna Sync",
    });

    //////////////////////////////////////////////////
    // below for Myna Sync connection
    //////////////////////////////////////////////////

    const remoteDiv = containerEl.createEl("div");
    remoteDiv.createEl("h2", { text: t("settings_remote") });

    const remoteLongDescDiv = remoteDiv.createEl("div", {
      cls: "settings-long-desc",
    });
    remoteLongDescDiv.createEl("p", {
      text: t("settings_remote_desc"),
    });

    const connectionStatusEl = remoteDiv.createEl("div", {
      cls: "myna-sync-connection-status",
    });
    const setConnectionStatus = (
      state: "idle" | "pending" | "connected" | "error",
      text: string
    ) => {
      if (isStaleRender()) {
        return;
      }
      const extraClass =
        state === "connected"
          ? " is-connected"
          : state === "error"
            ? " is-error"
            : "";
      connectionStatusEl.className = `myna-sync-connection-status${extraClass}`;
      connectionStatusEl.setText(text);
    };

    let vaultDropdown: DropdownComponent | undefined;
    let knownVaultIds: string[] = [];
    const currentVaultId = remote.vaultId?.trim() || "default";
    const vaultStatsContainer: { el?: HTMLDivElement } = {};

    const setVaultStatsText = (text: string) => {
      if (
        vaultStatsContainer.el &&
        typeof vaultStatsContainer.el.setText === "function"
      ) {
        vaultStatsContainer.el.setText(text);
      }
    };

    const refreshVaultStats = async (targetVaultId?: string) => {
      const vaultId = (
        targetVaultId ??
        ensureRemoteConfig(this.plugin.settings).vaultId ??
        ""
      ).trim();
      if (!vaultId) {
        setVaultStatsText("No remote vault selected");
        return;
      }
      const cfg = ensureRemoteConfig(this.plugin.settings);
      if (!cfg.endpointUrl?.trim()) {
        setVaultStatsText("");
        return;
      }
      setVaultStatsText("Loading vault usage…");
      try {
        const resolved = resolveRuntimeSecrets(
          this.app.secretStorage,
          this.plugin.settings
        );
        const remoteCfg = ensureRemoteConfig(resolved);
        if (!remoteCfg.authToken?.trim()) {
          setVaultStatsText("");
          return;
        }
        const client = new FakeFsRemote(remoteCfg);
        const stats = await client.getVaultStats(vaultId);
        if (isStaleRender()) {
          return;
        }
        const unit = stats.objectCount === 1 ? "file" : "files";
        setVaultStatsText(
          `${stats.objectCount} ${unit} • ${formatByteSize(stats.totalBytes)}`
        );
      } catch {
        if (!isStaleRender()) {
          setVaultStatsText("Usage stats unavailable");
        }
      }
    };

    const refreshVaults = async (preferredVaultId?: string) => {
      if (isStaleRender()) {
        return;
      }
      const resolved = resolveRuntimeSecrets(
        this.app.secretStorage,
        this.plugin.settings
      );
      const client = new FakeFsRemote(ensureRemoteConfig(resolved));
      const vaults = await client.listVaults();
      if (isStaleRender()) {
        return;
      }
      knownVaultIds = vaults.map((v) => v.id);

      const targetRemote = ensureRemoteConfig(this.plugin.settings);
      const existing = targetRemote.vaultId?.trim() ?? "";
      let selected = preferredVaultId?.trim() || existing;
      let autoSelected = false;

      if (!selected) {
        if (knownVaultIds.length > 0) {
          selected = knownVaultIds.includes("default")
            ? "default"
            : knownVaultIds[0];
          targetRemote.vaultId = selected;
          autoSelected = true;
        } else {
          selected = "default";
        }
      }

      if (vaultDropdown) {
        setVaultDropdownOptions(vaultDropdown, knownVaultIds, selected);
      }
      if (autoSelected) {
        await this.plugin.saveSettings();
      }
    };

    const fetchProfileAndVaults = async (
      preferredVaultId?: string,
      options?: { showErrorNotice?: boolean }
    ): Promise<boolean> => {
      if (isStaleRender()) {
        return false;
      }
      const currentRemote = ensureRemoteConfig(this.plugin.settings);
      const endpoint = currentRemote.endpointUrl?.trim() ?? "";
      const tokenSecretId = currentRemote.authTokenSecretId?.trim() ?? "";
      const inlineToken = currentRemote.authToken?.trim() ?? "";

      if (!endpoint || (!tokenSecretId && !inlineToken)) {
        setConnectionStatus(
          "idle",
          "Not connected — enter an endpoint URL and access token."
        );
        return false;
      }

      if (tokenSecretId && !inlineToken) {
        const storedSecret = this.app.secretStorage?.getSecret(tokenSecretId);
        if (!storedSecret || !storedSecret.trim()) {
          setConnectionStatus(
            "error",
            "Token missing or not configured — select or create a valid access token."
          );
          return false;
        }
      }

      setConnectionStatus("pending", "Checking connection…");

      try {
        const resolved = resolveRuntimeSecrets(
          this.app.secretStorage,
          this.plugin.settings
        );
        const client = new FakeFsRemote(ensureRemoteConfig(resolved));
        const profile = await client.getProfileAndVaults();
        if (isStaleRender()) {
          return false;
        }

        knownVaultIds = profile.vaults.map((v) => v.id);
        const targetRemote = ensureRemoteConfig(this.plugin.settings);
        const existing = targetRemote.vaultId?.trim() ?? "";
        let selected = preferredVaultId?.trim() || existing;
        let autoSelected = false;

        if (!selected) {
          if (knownVaultIds.length > 0) {
            selected = knownVaultIds.includes("default")
              ? "default"
              : knownVaultIds[0];
            targetRemote.vaultId = selected;
            autoSelected = true;
          } else {
            selected = "default";
          }
        }

        if (vaultDropdown) {
          setVaultDropdownOptions(vaultDropdown, knownVaultIds, selected);
        }
        if (autoSelected) {
          await this.plugin.saveSettings();
        }
        if (isStaleRender()) {
          return false;
        }

        if (profile.maxFileMB !== undefined) {
          this.plugin.serverMaxFileMB = profile.maxFileMB;
          skipLargeFilesSetting?.setDesc(formatSkipLargeFilesDesc());
        }

        const maxFileLabel =
          profile.maxFileMB !== undefined
            ? profile.maxFileMB > 0
              ? `${profile.maxFileMB} MB`
              : "unlimited"
            : "unknown";
        setConnectionStatus(
          "connected",
          `Connected as ${profile.userId} • Max file: ${maxFileLabel} • ${profile.vaults.length} vault(s)`
        );
        void refreshVaultStats(selected);
        return true;
      } catch (err) {
        if (isStaleRender()) {
          return false;
        }
        const msg = classifyConnectionError(err);
        setConnectionStatus("error", msg);
        if (options?.showErrorNotice) {
          new Notice(t("settings_remote_connect_fail"));
          new Notice(msg);
        }
        return false;
      }
    };

    const scheduleAutoFetch = () => {
      if (this.autoFetchTimer !== undefined) {
        clearTimeout(this.autoFetchTimer);
      }
      this.autoFetchTimer = setTimeout(() => {
        this.autoFetchTimer = undefined;
        void fetchProfileAndVaults();
      }, 400);
    };

    new Setting(remoteDiv)
      .setName(t("settings_remote_endpoint"))
      .setDesc(t("settings_remote_endpoint_desc"))
      .addText((text) =>
        text
          .setPlaceholder("https://sync.example.com")
          .setValue(remote.endpointUrl ?? "")
          .onChange(async (value) => {
            ensureRemoteConfig(this.plugin.settings).endpointUrl = value.trim();
            await this.plugin.saveSettings();
            scheduleAutoFetch();
          })
      );

    new Setting(remoteDiv)
      .setName(t("settings_remote_token"))
      .setDesc(t("settings_remote_token_desc"))
      .addComponent((el) =>
        new SecretComponent(this.app, el)
          .setValue(remote.authTokenSecretId ?? "")
          .onChange(async (value) => {
            ensureRemoteConfig(this.plugin.settings).authTokenSecretId =
              value?.trim() ?? "";
            await this.plugin.saveSettings();
            scheduleAutoFetch();
          })
      );

    new Setting(remoteDiv)
      .setName(t("settings_remote_vault"))
      .setDesc(t("settings_remote_vault_desc"))
      .addDropdown((dropdown) => {
        vaultDropdown = dropdown;
        setVaultDropdownOptions(dropdown, knownVaultIds, currentVaultId);
        dropdown.onChange(async (val) => {
          const nextId = val.trim();
          ensureRemoteConfig(this.plugin.settings).vaultId = nextId;
          await this.plugin.saveSettings();
          void refreshVaultStats(nextId);
        });
      })
      .addButton((button) => {
        button.setButtonText(t("settings_remote_vault_refresh"));
        button.onClick(async () => {
          try {
            await refreshVaults();
            void refreshVaultStats();
          } catch (err) {
            new Notice(t("settings_remote_connect_fail"));
            new Notice(`${err}`);
          }
        });
      })
      .addButton((button) => {
        button.setButtonText(t("settings_remote_vault_create"));
        button.onClick(() => {
          new CreateVaultModal(this.app, this.plugin, async (createdId) => {
            knownVaultIds = Array.from(new Set([...knownVaultIds, createdId]));
            if (vaultDropdown) {
              setVaultDropdownOptions(vaultDropdown, knownVaultIds, createdId);
            }
            try {
              await refreshVaults(createdId);
            } catch {
              // Dropdown already reflects the newly created vault ID.
            }
            void refreshVaultStats(createdId);
          }).open();
        });
      })
      .addButton((button) => {
        button.setButtonText("Manage Vault");
        button.onClick(() => {
          const activeVaultId =
            ensureRemoteConfig(this.plugin.settings).vaultId?.trim() ||
            "default";
          new ManageVaultModal(
            this.app,
            this.plugin,
            activeVaultId,
            async (res) => {
              if (res.action === "renamed" && res.newVaultId) {
                knownVaultIds = Array.from(
                  new Set([
                    ...knownVaultIds.filter((id) => id !== res.oldVaultId),
                    res.newVaultId,
                  ])
                );
                if (vaultDropdown) {
                  setVaultDropdownOptions(
                    vaultDropdown,
                    knownVaultIds,
                    res.newVaultId
                  );
                }
                void refreshVaultStats(res.newVaultId);
              } else if (res.action === "deleted") {
                knownVaultIds = knownVaultIds.filter(
                  (id) => id !== res.oldVaultId
                );
                if (vaultDropdown) {
                  setVaultDropdownOptions(vaultDropdown, knownVaultIds, "");
                }
                setVaultStatsText("No remote vault selected");
              }
            }
          ).open();
        });
      });

    vaultStatsContainer.el = remoteDiv.createEl("div", {
      cls: "myna-sync-vault-stats",
    });

    new Setting(remoteDiv)
      .setName("Link another device")
      .setDesc(
        "Generate a QR code and setup link to configure Myna-Sync on mobile or another desktop."
      )
      .addButton((button) => {
        button.setButtonText("Link Another Device");
        button.onClick(() => {
          let resolved: MynaSyncPluginSettings;
          try {
            resolved = resolveRuntimeSecrets(
              this.app.secretStorage,
              this.plugin.settings
            );
          } catch (err) {
            new Notice(
              `Unable to resolve stored credentials: ${err instanceof Error ? err.message : String(err)}`,
              8000
            );
            return;
          }
          const endpointUrl = resolved.remote.endpointUrl?.trim() ?? "";
          const authToken = resolved.remote.authToken?.trim() ?? "";
          const vaultId = resolved.remote.vaultId?.trim() || "default";
          if (!endpointUrl || !authToken) {
            new Notice(
              "Please configure your server URL and access token before linking another device."
            );
            return;
          }
          new LinkDeviceModal(this.app, {
            endpointUrl,
            vaultId,
            authToken,
            password: resolved.password || undefined,
          }).open();
        });
      });

    new Setting(remoteDiv)
      .setName(t("settings_checkonnectivity"))
      .setDesc(t("settings_checkonnectivity_desc"))
      .addButton((button) => {
        button.setButtonText(t("settings_checkonnectivity_button"));
        button.onClick(async () => {
          new Notice(t("settings_checkonnectivity_checking"));
          try {
            const resolvedSettings = resolveRuntimeSecrets(
              this.app.secretStorage,
              this.plugin.settings
            );
            const client = getClient(
              resolvedSettings,
              this.app.vault.getName(),
              () => this.plugin.saveSettings()
            );
            const errors = { msg: "" };
            const res = await client.checkConnect((err: unknown) => {
              errors.msg = `${err}`;
            });
            if (res) {
              await fetchProfileAndVaults(undefined, { showErrorNotice: true });
              new Notice(t("settings_remote_connect_succ"));
            } else {
              const msg = classifyConnectionError(
                errors.msg || "Connection failed"
              );
              setConnectionStatus("error", msg);
              new Notice(t("settings_remote_connect_fail"));
              if (errors.msg) {
                new Notice(errors.msg);
              }
            }
          } catch (err) {
            const msg = classifyConnectionError(err);
            setConnectionStatus("error", msg);
            new Notice(t("settings_remote_connect_fail"));
            new Notice(`${err}`);
          }
        });
      });

    const createCollapsibleSection = (
      parent: HTMLElement,
      title: string
    ): HTMLElement => {
      const details = parent.createEl("details", {
        cls: "myna-sync-collapsible-section",
      });
      const summary = details.createEl("summary", {
        cls: "myna-sync-collapsible-summary",
      });
      summary.createEl("h2", { text: title });
      return details.createEl("div", {
        cls: "myna-sync-collapsible-content",
      });
    };

    //////////////////////////////////////////////////
    // below for basic settings
    //////////////////////////////////////////////////

    const basicDiv = createCollapsibleSection(containerEl, t("settings_basic"));

    const passwordSetting = new Setting(basicDiv)
      .setName(t("settings_password"))
      .setDesc(t("settings_password_desc"))
      .addComponent((el) => {
        const secretComp = new SecretComponent(this.app, el).setValue(
          this.plugin.settings.passwordSecretId ?? ""
        );
        secretComp.onChange((value) => {
          const newSecretId = value?.trim() ?? "";
          const previousSecretId = this.plugin.settings.passwordSecretId ?? "";
          if (newSecretId === previousSecretId) {
            return;
          }
          new ChangePasswordModal(this.app, this.plugin, {
            previousSecretId,
            newSecretId,
            onCancel: () => {
              secretComp.setValue(previousSecretId);
            },
          }).open();
        });
        return secretComp;
      });
    const encryptionPillEl = (passwordSetting.nameEl ?? basicDiv).createEl(
      "span",
      {
        cls: "myna-sync-encryption-pill",
      }
    );
    const updateEncryptionPill = (secretId: string | undefined) => {
      const encrypted = Boolean(secretId?.trim());
      encryptionPillEl.className = `myna-sync-encryption-pill ${
        encrypted ? "is-encrypted" : "is-unencrypted"
      }`;
      encryptionPillEl.setText(
        encrypted
          ? "End-to-end encrypted"
          : "Unencrypted (files stored in plaintext)"
      );
    };
    updateEncryptionPill(this.plugin.settings.passwordSecretId);

    new Setting(basicDiv)
      .setName(t("settings_autorun"))
      .setDesc(t("settings_autorun_desc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("-1", t("settings_autorun_notset"));
        dropdown.addOption(`${1000 * 60 * 1}`, t("settings_autorun_1min"));
        dropdown.addOption(`${1000 * 60 * 5}`, t("settings_autorun_5min"));
        dropdown.addOption(`${1000 * 60 * 10}`, t("settings_autorun_10min"));
        dropdown.addOption(`${1000 * 60 * 30}`, t("settings_autorun_30min"));

        dropdown
          .setValue(`${this.plugin.settings.autoRunEveryMilliseconds ?? -1}`)
          .onChange(async (val: string) => {
            const realVal = Number.parseInt(val, 10);
            this.plugin.settings.autoRunEveryMilliseconds = realVal;
            await this.plugin.saveSettings();
            this.plugin.rescheduleAutoSync(realVal);
          });
      });

    new Setting(basicDiv)
      .setName("Sync on edit")
      .setDesc(
        "Automatically sync after creating, modifying, deleting, or renaming notes (and flush pending edits when backgrounding)."
      )
      .addToggle((toggle) => {
        if (toggle.toggleEl) {
          toggle.toggleEl.dataset.setting = "sync-on-edit-enabled";
        }
        toggle
          .setValue(this.plugin.settings.syncOnEditEnabled === true)
          .onChange(async (val) => {
            this.plugin.settings.syncOnEditEnabled = val;
            await this.plugin.saveSettings();
            this.plugin.onSyncOnEditSettingsChanged?.();
          });
      });

    new Setting(basicDiv)
      .setName("Sync on edit delay")
      .setDesc("Quiet window after the last edit before triggering auto-sync.")
      .addDropdown((dropdown) => {
        if (dropdown.selectEl) {
          dropdown.selectEl.dataset.setting = "sync-on-edit-delay";
        }
        dropdown.addOption("5000", "5 seconds");
        dropdown.addOption("15000", "15 seconds");
        dropdown.addOption("30000", "30 seconds");
        const curDelay = this.plugin.settings.syncOnEditDelayMs ?? 15000;
        if (![5000, 15000, 30000].includes(curDelay)) {
          dropdown.addOption(`${curDelay}`, `${curDelay} ms`);
        }
        dropdown.setValue(`${curDelay}`).onChange(async (val: string) => {
          const parsed = Number.parseInt(val, 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            this.plugin.settings.syncOnEditDelayMs = parsed;
            await this.plugin.saveSettings();
            this.plugin.onSyncOnEditSettingsChanged?.();
          }
        });
      });

    new Setting(basicDiv)
      .setName(t("settings_runoncestartup"))
      .setDesc(t("settings_runoncestartup_desc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("-1", t("settings_runoncestartup_notset"));
        dropdown.addOption(
          `${1000 * 1 * 1}`,
          t("settings_runoncestartup_1sec")
        );
        dropdown.addOption(
          `${1000 * 10 * 1}`,
          t("settings_runoncestartup_10sec")
        );
        dropdown.addOption(
          `${1000 * 30 * 1}`,
          t("settings_runoncestartup_30sec")
        );
        dropdown
          .setValue(`${this.plugin.settings.initRunAfterMilliseconds ?? -1}`)
          .onChange(async (val: string) => {
            const realVal = Number.parseInt(val);
            this.plugin.settings.initRunAfterMilliseconds = realVal;
            await this.plugin.saveSettings();
          });
      });

    const meteredBaseDesc =
      "Skip automatic background syncs when on a cellular connection or when Data Saver is enabled.";
    const meteredPlatformNote = isNetworkInformationSupported()
      ? ""
      : " (Note: this platform does not report network type via navigator.connection; auto-sync will not be blocked.)";

    new Setting(basicDiv)
      .setName("Pause auto-sync on metered/cellular networks")
      .setDesc(meteredBaseDesc + meteredPlatformNote)
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.pauseOnMeteredNetwork === true)
          .onChange(async (val) => {
            this.plugin.settings.pauseOnMeteredNetwork = val;
            await this.plugin.saveSettings();
          })
      );

    // custom status bar items is not supported on mobile
    if (!Platform.isMobileApp) {
      new Setting(basicDiv)
        .setName(t("settings_enablestatusbar_info"))
        .setDesc(t("settings_enablestatusbar_info_desc"))
        .addToggle((toggle) => {
          toggle
            .setValue(this.plugin.settings.enableStatusBarInfo ?? false)
            .onChange(async (val) => {
              this.plugin.settings.enableStatusBarInfo = val;
              await this.plugin.saveSettings();
              this.plugin.setStatusBarVisible?.(val);
            });
        });
    }

    //////////////////////////////////////////////////
    // below for advanced settings
    //////////////////////////////////////////////////

    const advDiv = createCollapsibleSection(containerEl, t("settings_adv"));

    const formatSkipLargeFilesDesc = (): string => {
      const base = t("settings_skiplargefiles_desc");
      const serverMB = this.plugin.serverMaxFileMB;
      if (serverMB === undefined || serverMB <= 0) {
        return base;
      }
      const serverBytes = serverMB * MEBIBYTE;
      const selectedBytes = this.plugin.settings.skipSizeLargerThan ?? -1;
      const annotation = `Server limit: ${serverMB} MB.`;
      if (selectedBytes > serverBytes) {
        return `${base} ${annotation} Warning: Your selected threshold exceeds the server's ${serverMB} MB limit; files larger than ${serverMB} MB will still be skipped.`;
      }
      return `${base} ${annotation}`;
    };

    const skipLargeFilesSetting = new Setting(advDiv)
      .setName(t("settings_skiplargefiles"))
      .setDesc(formatSkipLargeFilesDesc())
      .addDropdown((dropdown) => {
        dropdown.addOption("-1", t("settings_skiplargefiles_notset"));

        const mbs = [1, 5, 10, 20, 50, 100, 200, 500, 1000];
        for (const mb of mbs) {
          dropdown.addOption(`${mb * 1000 * 1000}`, `${mb} MB`);
        }
        dropdown
          .setValue(`${this.plugin.settings.skipSizeLargerThan ?? -1}`)
          .onChange(async (val) => {
            this.plugin.settings.skipSizeLargerThan = Number.parseInt(val);
            await this.plugin.saveSettings();
            skipLargeFilesSetting.setDesc(formatSkipLargeFilesDesc());
          });
      });

    const getActiveSyntax = (): PathFilterSyntaxType =>
      this.plugin.settings.pathFilterSyntax ?? "glob";

    let syntaxDropdown: DropdownComponent | undefined;
    const syntaxSetting = new Setting(advDiv)
      .setName("Pattern syntax")
      .setDesc(
        "Glob (recommended) supports .gitignore-style patterns (*, **, ?, trailing /, # comments, or re:<regex>). Regex (legacy) uses XRegExp anchored at the start."
      )
      .addDropdown((dropdown) => {
        syntaxDropdown = dropdown;
        dropdown.addOption("glob", "Glob (recommended)");
        dropdown.addOption("regex", "Regex (legacy)");
        dropdown.setValue(getActiveSyntax());
        dropdown.onChange(async (val) => {
          this.plugin.settings.pathFilterSyntax = val as PathFilterSyntaxType;
          await this.plugin.saveSettings();
          refreshSyntaxHint();
          refreshValidation();
        });
      });

    const syntaxHintEl = advDiv.createEl("div", {
      cls: "myna-sync-legacy-syntax-hint",
    });
    const refreshSyntaxHint = () => {
      syntaxHintEl.empty();
      if (getActiveSyntax() === "regex") {
        syntaxHintEl.style.display = "flex";
        syntaxHintEl.createEl("span", {
          text: "Legacy regex mode is active to preserve existing rules. ",
        });
        const migrateBtn = syntaxHintEl.createEl("button", {
          text: "Switch to Glob",
        });
        migrateBtn.addEventListener("click", async () => {
          this.plugin.settings.pathFilterSyntax = "glob";
          await this.plugin.saveSettings();
          syntaxDropdown?.setValue("glob");
          refreshSyntaxHint();
          refreshValidation();
        });
      } else {
        syntaxHintEl.style.display = "none";
      }
    };
    void syntaxSetting;

    let ignoreValidationEl: HTMLElement | undefined = undefined;
    let allowValidationEl: HTMLElement | undefined = undefined;
    const renderValidationFor = (
      el: HTMLElement | undefined,
      patterns: readonly string[]
    ) => {
      if (!el) return;
      el.empty();
      const errs = validatePathPatterns(patterns, getActiveSyntax());
      if (errs.length === 0) {
        el.classList.remove("is-error");
        return;
      }
      el.classList.add("is-error");
      for (const err of errs.slice(0, 5)) {
        el.createEl("div", {
          text: `Line ${err.line} (${err.pattern}): ${err.error}`,
        });
      }
    };
    const refreshValidation = () => {
      renderValidationFor(
        ignoreValidationEl,
        this.plugin.settings.ignorePaths ?? []
      );
      renderValidationFor(
        allowValidationEl,
        this.plugin.settings.onlyAllowPaths ?? []
      );
    };

    new Setting(advDiv)
      .setName(t("settings_ignorepaths"))
      .setDesc(t("settings_ignorepaths_desc"))
      .setClass("ignorepaths-settings")
      .addTextArea((textArea) => {
        textArea
          .setValue(`${(this.plugin.settings.ignorePaths ?? []).join("\n")}`)
          .onChange(async (value) => {
            this.plugin.settings.ignorePaths = value
              .trim()
              .split("\n")
              .filter((x) => x.trim() !== "");
            await this.plugin.saveSettings();
            refreshValidation();
          });
        textArea.inputEl.rows = 10;
        textArea.inputEl.cols = 30;

        textArea.inputEl.addClass("ignorepaths-textarea");
      });
    ignoreValidationEl = advDiv.createEl("div", {
      cls: "myna-sync-pattern-validation",
    });

    new Setting(advDiv)
      .setName(t("settings_onlyallowpaths"))
      .setDesc(t("settings_onlyallowpaths_desc"))
      .setClass("onlyallowpaths-settings")
      .addTextArea((textArea) => {
        textArea
          .setValue(`${(this.plugin.settings.onlyAllowPaths ?? []).join("\n")}`)
          .onChange(async (value) => {
            this.plugin.settings.onlyAllowPaths = value
              .trim()
              .split("\n")
              .filter((x) => x.trim() !== "");
            await this.plugin.saveSettings();
            refreshValidation();
          });
        textArea.inputEl.rows = 10;
        textArea.inputEl.cols = 30;

        textArea.inputEl.addClass("onlyallowpaths-textarea");
      });
    allowValidationEl = advDiv.createEl("div", {
      cls: "myna-sync-pattern-validation",
    });

    const previewContainerEl = advDiv.createEl("div", {
      cls: "myna-sync-pattern-preview",
    });
    new Setting(advDiv)
      .setName("Test against vault")
      .setDesc(
        "Preview which current vault files are excluded (ignored) vs. kept by your filter rules."
      )
      .addButton((button) => {
        button.setButtonText("Test against vault");
        button.onClick(() => {
          previewContainerEl.empty();
          const files = this.app.vault
            .getFiles()
            .map((f) => f.path)
            .sort();
          const matchedIgnored: string[] = [];
          const kept: string[] = [];
          const syntax = getActiveSyntax();
          const ignoreList = this.plugin.settings.ignorePaths ?? [];
          const allowList = this.plugin.settings.onlyAllowPaths ?? [];
          const syncUnderscore =
            this.plugin.settings.syncUnderscoreItems ?? false;
          const configDir = this.app.vault.configDir;

          for (const filePath of files) {
            const res = checkIsSkipItemOrNotByName(
              filePath,
              syncUnderscore,
              configDir,
              ignoreList,
              allowList,
              syntax
            );
            if (res.finalIsIgnored) {
              matchedIgnored.push(filePath);
            } else {
              kept.push(filePath);
            }
          }

          previewContainerEl.createEl("div", {
            cls: "myna-sync-pattern-preview-summary",
            text: `Matched (excluded): ${matchedIgnored.length} | Kept (synced): ${kept.length}`,
          });

          const matchedDiv = previewContainerEl.createEl("div", {
            cls: "myna-sync-pattern-preview-group",
          });
          matchedDiv.createEl("strong", { text: "Matched / Excluded:" });
          const matchedUl = matchedDiv.createEl("ul");
          for (const p of matchedIgnored.slice(0, 20)) {
            matchedUl.createEl("li", { text: p });
          }

          const keptDiv = previewContainerEl.createEl("div", {
            cls: "myna-sync-pattern-preview-group",
          });
          keptDiv.createEl("strong", { text: "Kept / Synced:" });
          const keptUl = keptDiv.createEl("ul");
          for (const p of kept.slice(0, 20)) {
            keptUl.createEl("li", { text: p });
          }
        });
      });

    refreshSyntaxHint();
    refreshValidation();

    new Setting(advDiv)
      .setName(t("settings_concurrency"))
      .setDesc(t("settings_concurrency_desc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("1", "1");
        dropdown.addOption("2", "2");
        dropdown.addOption("3", "3");
        dropdown.addOption("5", "5 (default)");
        dropdown.addOption("10", "10");
        dropdown.addOption("15", "15");
        dropdown.addOption("20", "20");

        dropdown
          .setValue(`${this.plugin.settings.concurrency ?? 5}`)
          .onChange(async (val) => {
            const realVal = Number.parseInt(val);
            this.plugin.settings.concurrency = realVal;
            await this.plugin.saveSettings();
          });
      });

    new Setting(advDiv)
      .setName(t("settings_syncunderscore"))
      .setDesc(t("settings_syncunderscore_desc"))
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.syncUnderscoreItems ?? false)
          .onChange(async (val) => {
            this.plugin.settings.syncUnderscoreItems = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(advDiv)
      .setName(t("settings_deletetowhere"))
      .setDesc(t("settings_deletetowhere_desc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("system", t("settings_deletetowhere_system_trash"));
        dropdown.addOption(
          "obsidian",
          t("settings_deletetowhere_obsidian_trash")
        );
        dropdown
          .setValue(this.plugin.settings.deleteToWhere ?? "system")
          .onChange(async (val) => {
            this.plugin.settings.deleteToWhere = val as "system" | "obsidian";
            await this.plugin.saveSettings();
          });
      });

    const conflictActionSetting = new Setting(advDiv)
      .setName(t("settings_conflictaction"))
      .setDesc(stringToFragment(t("settings_conflictaction_desc")));
    conflictActionSetting.addDropdown((dropdown) => {
      const currentConflictAction =
        this.plugin.settings.conflictAction === "keep_larger"
          ? "keep_larger"
          : this.plugin.settings.conflictAction === "keep_newer"
            ? "keep_newer"
            : "keep_both";
      dropdown
        .addOption("keep_both", t("settings_conflictaction_keep_both"))
        .addOption("keep_newer", t("settings_conflictaction_keep_newer"))
        .addOption("keep_larger", t("settings_conflictaction_keep_larger"))
        .setValue(currentConflictAction)
        .onChange(async (val) => {
          this.plugin.settings.conflictAction = val as ConflictActionType;
          await this.plugin.saveSettings();
        });
    });

    const formatProtectModifyDesc = (val: number): string => {
      const base = t("settings_protectmodifypercentage_desc");
      if (val >= 100) {
        return `${base} Current: 100% (protection disabled).`;
      }
      if (val <= 0) {
        return `${base} Current: 0% (block all modifications/deletions).`;
      }
      return `${base} Current: ${val}%.`;
    };

    const initialProtectPct = Math.min(
      100,
      Math.max(0, this.plugin.settings.protectModifyPercentage ?? 50)
    );
    const protectSetting = new Setting(advDiv)
      .setName(t("settings_protectmodifypercentage"))
      .setDesc(formatProtectModifyDesc(initialProtectPct));

    protectSetting.addSlider((slider) => {
      slider.setLimits(0, 100, 5);
      if (slider.sliderEl && initialProtectPct % 5 !== 0) {
        slider.sliderEl.step = "any";
      }
      slider
        .setValue(initialProtectPct)
        .setDynamicTooltip()
        .onChange(async (val) => {
          const clamped = Math.min(100, Math.max(0, val));
          this.plugin.settings.protectModifyPercentage = clamped;
          protectSetting.setDesc(formatProtectModifyDesc(clamped));
          await this.plugin.saveSettings();
        });
    });

    const getSyncDirectionHint = (
      mode: SyncDirectionType
    ): { text: string; destructive: boolean } => {
      switch (mode) {
        case "incremental_push_only":
          return {
            text: "Uploads new and modified local files to remote. Remote files are never deleted.",
            destructive: false,
          };
        case "incremental_pull_only":
          return {
            text: "Downloads new and modified remote files to this device. Local files are never deleted.",
            destructive: false,
          };
        case "incremental_push_and_delete_only":
          return {
            text: "Warning (destructive mirror): Uploads local changes and deletes remote files that no longer exist locally.",
            destructive: true,
          };
        case "incremental_pull_and_delete_only":
          return {
            text: "Warning (destructive mirror): Downloads remote changes and deletes local files that no longer exist remotely.",
            destructive: true,
          };
        default:
          return {
            text: "Changes and deletions on either side sync to the other.",
            destructive: false,
          };
      }
    };

    const syncDirectionSetting = new Setting(advDiv).setName(
      t("setting_syncdirection")
    );
    const syncDirectionDescRoot = syncDirectionSetting.descEl ?? advDiv;
    syncDirectionDescRoot.createEl("div", {
      cls: "myna-sync-direction-summary",
      text: t("setting_syncdirection_desc"),
    });
    const syncDirectionHintEl = syncDirectionDescRoot.createEl("div", {
      cls: "myna-sync-direction-hint",
    });
    const updateSyncDirectionHint = (mode: SyncDirectionType) => {
      const hint = getSyncDirectionHint(mode);
      syncDirectionHintEl.className = `myna-sync-direction-hint${
        hint.destructive ? " is-destructive" : ""
      }`;
      syncDirectionHintEl.setText(hint.text);
    };
    const currentSyncDirection =
      this.plugin.settings.syncDirection ?? "bidirectional";
    updateSyncDirectionHint(currentSyncDirection);

    syncDirectionSetting.addDropdown((dropdown) => {
      dropdown.addOption(
        "bidirectional",
        t("setting_syncdirection_bidirectional_desc")
      );
      dropdown.addOption(
        "incremental_push_only",
        t("setting_syncdirection_incremental_push_only_desc")
      );
      dropdown.addOption(
        "incremental_push_and_delete_only",
        t("setting_syncdirection_incremental_push_and_delete_only_desc")
      );
      dropdown.addOption(
        "incremental_pull_only",
        t("setting_syncdirection_incremental_pull_only_desc")
      );
      dropdown.addOption(
        "incremental_pull_and_delete_only",
        t("setting_syncdirection_incremental_pull_and_delete_only_desc")
      );

      dropdown.setValue(currentSyncDirection).onChange(async (val) => {
        const nextMode = val as SyncDirectionType;
        this.plugin.settings.syncDirection = nextMode;
        updateSyncDirectionHint(nextMode);
        await this.plugin.saveSettings();
      });
    });

    if (Platform.isMobile) {
      new Setting(advDiv)
        .setName(t("settings_enablemobilestatusbar"))
        .setDesc(t("settings_enablemobilestatusbar_desc"))
        .addToggle((toggle) => {
          toggle
            .setValue(this.plugin.settings.enableMobileStatusBar ?? false)
            .onChange(async (val) => {
              if (val) {
                this.plugin.settings.enableMobileStatusBar = true;
                this.plugin.appContainerObserver =
                  changeMobileStatusBar("enable");
              } else {
                this.plugin.settings.enableMobileStatusBar = false;
                changeMobileStatusBar(
                  "disable",
                  this.plugin.appContainerObserver
                );
                this.plugin.appContainerObserver?.disconnect();
                this.plugin.appContainerObserver = undefined;
              }
              await this.plugin.saveSettings();
            });
        });
    }

    //////////////////////////////////////////////////
    // below for Vault Configuration Sync
    //////////////////////////////////////////////////

    const configSyncDiv = createCollapsibleSection(
      containerEl,
      "Vault Configuration Sync"
    );

    configSyncDiv.createEl("p", {
      text: "Selectively sync Obsidian configuration categories. Volatile workspace state (workspace.json, workspace-mobile.json) and myna-sync/data.json are always excluded. Plugin or theme updates may require an Obsidian reload.",
      cls: "setting-item-description",
    });

    const ensureConfigSync = () => {
      if (!this.plugin.settings.configSync) {
        this.plugin.settings.configSync = {
          appearanceAndThemes: false,
          hotkeysAndCoreSettings: false,
          bookmarks: false,
          communityPlugins: false,
        };
      }
      return this.plugin.settings.configSync;
    };

    new Setting(configSyncDiv)
      .setName("Appearance & Themes")
      .setDesc("Sync appearance.json, themes/**, and CSS snippets/**.")
      .addToggle((toggle) => {
        toggle
          .setValue(
            this.plugin.settings.configSync?.appearanceAndThemes === true
          )
          .onChange(async (val) => {
            ensureConfigSync().appearanceAndThemes = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(configSyncDiv)
      .setName("Hotkeys & Core Settings")
      .setDesc(
        "Sync app.json, core-plugins.json, hotkeys.json, graph.json, and types.json."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(
            this.plugin.settings.configSync?.hotkeysAndCoreSettings === true
          )
          .onChange(async (val) => {
            ensureConfigSync().hotkeysAndCoreSettings = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(configSyncDiv)
      .setName("Bookmarks")
      .setDesc("Sync bookmarks.json across devices.")
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.configSync?.bookmarks === true)
          .onChange(async (val) => {
            ensureConfigSync().bookmarks = val;
            await this.plugin.saveSettings();
          });
      });

    new Setting(configSyncDiv)
      .setName("Community Plugins")
      .setDesc(
        "Sync community-plugins.json and plugins/** (excluding myna-sync/data.json and cache/log files)."
      )
      .addToggle((toggle) => {
        toggle
          .setValue(this.plugin.settings.configSync?.communityPlugins === true)
          .onChange(async (val) => {
            ensureConfigSync().communityPlugins = val;
            await this.plugin.saveSettings();
          });
      });

    //////////////////////////////////////////////////
    // below for debug
    //////////////////////////////////////////////////

    const debugDiv = createCollapsibleSection(containerEl, t("settings_debug"));

    new Setting(debugDiv)
      .setName(t("settings_debuglevel"))
      .setDesc(t("settings_debuglevel_desc"))
      .addDropdown((dropdown) => {
        dropdown.addOption("info", "info");
        dropdown.addOption("debug", "debug");
        dropdown
          .setValue(this.plugin.settings.currLogLevel ?? "info")
          .onChange(async (val: string) => {
            this.plugin.settings.currLogLevel = val;
            await this.plugin.saveSettings();
            console.info(`the log level is changed to ${val}`);
          });
      });

    new Setting(debugDiv)
      .setName(t("settings_delprevsync"))
      .setDesc(t("settings_delprevsync_desc"))
      .addButton((button) => {
        button.setButtonText(t("settings_delprevsync_button"));
        button.onClick(async () => {
          await clearAllPrevSyncRecordByVault(
            this.plugin.db,
            this.plugin.vaultRandomID
          );
          new Notice(t("settings_delprevsync_notice"));
        });
      });

    new Setting(debugDiv)
      .setName("Export sync plans (latest 1)")
      .setDesc(
        "Export the most recent sync plan changes to a Markdown file in the debug folder."
      )
      .addButton((button) => {
        button.setButtonText("Export");
        button.onClick(async () => {
          await exportVaultSyncPlansToFiles(
            this.plugin.db,
            this.app.vault,
            this.plugin.vaultRandomID,
            1,
            true
          );
          new Notice(t("settings_syncplans_notice"));
        });
      });

    new Setting(debugDiv)
      .setName(t("settings_resetcache"))
      .setDesc(t("settings_resetcache_desc"))
      .addButton((button) => {
        button.setButtonText(t("settings_resetcache_button"));
        button.onClick(async () => {
          await destroyDBs();
          new Notice(t("settings_resetcache_notice"));
          this.plugin.unload();
        });
      });

    void fetchProfileAndVaults();
  }

  hide() {
    this.displayGeneration++;
    if (this.autoFetchTimer !== undefined) {
      clearTimeout(this.autoFetchTimer);
      this.autoFetchTimer = undefined;
    }
    const { containerEl } = this;
    containerEl.empty();
    super.hide();
  }
}
