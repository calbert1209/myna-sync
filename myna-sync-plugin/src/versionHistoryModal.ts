import { type App, Modal, Notice } from "obsidian";
import type { MynaSyncPluginSettings } from "./baseTypes";
import { resolveRuntimeSecrets } from "./configPersist";
import { FakeFsEncrypt } from "./fsEncrypt";
import { getClient } from "./fsGetter";
import {
  FakeFsRemote,
  type RemoteTrashItem,
  type RemoteVersionInfo,
} from "./fsRemote";
import { formatByteSize } from "./settings";

export interface VersionModalPluginLike {
  settings: MynaSyncPluginSettings;
  app: App;
  saveSettings(): Promise<void>;
  syncRun(triggerSource?: "manual"): Promise<void>;
}

function createRemoteClients(
  app: App,
  plugin: VersionModalPluginLike
): { fsRemote: FakeFsRemote; fsEncrypt: FakeFsEncrypt } {
  const resolved = resolveRuntimeSecrets(app.secretStorage, plugin.settings);
  const fsRemote = getClient(
    resolved,
    app.vault.getName(),
    async () => await plugin.saveSettings()
  );
  if (!(fsRemote instanceof FakeFsRemote)) {
    throw new Error("Version history requires a Myna-Sync remote client");
  }
  const fsEncrypt = new FakeFsEncrypt(
    fsRemote,
    resolved.password ?? "",
    resolved.encryptionMethod ?? "openssl-base64"
  );
  return { fsRemote, fsEncrypt };
}

export class RemoteVersionHistoryModal extends Modal {
  private readonly plugin: VersionModalPluginLike;
  private readonly filePath: string;
  private fsEncrypt?: FakeFsEncrypt;

  constructor(app: App, plugin: VersionModalPluginLike, filePath: string) {
    super(app);
    this.plugin = plugin;
    this.filePath = filePath;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("myna-sync-version-history-modal");
    contentEl.createEl("h2", {
      text: `Remote Version History: ${this.filePath}`,
    });

    const statusEl = contentEl.createEl("p", {
      text: "Loading remote versions…",
      cls: "myna-sync-modal-status",
    });
    const listEl = contentEl.createDiv({
      cls: "myna-sync-version-list",
    });
    const previewEl = contentEl.createEl("pre", {
      cls: "myna-sync-version-preview",
    });

    void this.loadVersions(statusEl, listEl, previewEl);
  }

  private async loadVersions(
    statusEl: HTMLElement,
    listEl: HTMLElement,
    previewEl: HTMLElement
  ): Promise<void> {
    try {
      const { fsRemote, fsEncrypt } = createRemoteClients(
        this.app,
        this.plugin
      );
      this.fsEncrypt = fsEncrypt;
      const remoteKey = await fsEncrypt.resolveRemoteKey(this.filePath);
      const versions = await fsRemote.listVersions(remoteKey);
      if (versions.length === 0) {
        statusEl.setText("No archived remote versions found for this note.");
        return;
      }
      statusEl.setText(`${versions.length} archived version(s) available.`);
      for (const ver of versions) {
        this.renderVersionRow(
          listEl,
          previewEl,
          fsRemote,
          fsEncrypt,
          remoteKey,
          ver
        );
      }
    } catch (err) {
      statusEl.setText(`Failed to load version history: ${err}`);
    }
  }

  private renderVersionRow(
    listEl: HTMLElement,
    previewEl: HTMLElement,
    fsRemote: FakeFsRemote,
    fsEncrypt: FakeFsEncrypt,
    remoteKey: string,
    ver: RemoteVersionInfo
  ): void {
    const row = listEl.createDiv({ cls: "myna-sync-version-row" });
    row.createSpan({
      text: `${ver.createdAt || ver.versionId} • ${formatByteSize(ver.size)}`,
      cls: "myna-sync-version-meta",
    });

    const actions = row.createDiv({ cls: "myna-sync-version-actions" });
    const previewBtn = actions.createEl("button", { text: "Preview" });
    previewBtn.addEventListener("click", () => {
      void (async () => {
        try {
          const raw = await fsRemote.getVersionContent(
            remoteKey,
            ver.versionId
          );
          const decrypted = await fsEncrypt.decryptContent(raw);
          const text = new TextDecoder("utf-8").decode(decrypted);
          previewEl.setText(text);
        } catch (err) {
          new Notice(`Failed to preview version: ${err}`);
        }
      })();
    });

    const restoreBtn = actions.createEl("button", {
      text: "Restore",
      cls: "mod-cta",
    });
    restoreBtn.addEventListener("click", () => {
      void (async () => {
        try {
          const raw = await fsRemote.getVersionContent(
            remoteKey,
            ver.versionId
          );
          const decrypted = await fsEncrypt.decryptContent(raw);
          await this.app.vault.adapter.writeBinary(this.filePath, decrypted);
          new Notice(
            `Restored "${this.filePath}" to version ${ver.versionId}.`
          );
          this.close();
        } catch (err) {
          new Notice(`Failed to restore version: ${err}`);
        }
      })();
    });
  }

  onClose(): void {
    this.fsEncrypt?.closeResources();
    this.fsEncrypt = undefined;
    this.contentEl.empty();
  }
}

export class RemoteTrashModal extends Modal {
  private readonly plugin: VersionModalPluginLike;
  private fsEncrypt?: FakeFsEncrypt;

  constructor(app: App, plugin: VersionModalPluginLike) {
    super(app);
    this.plugin = plugin;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("myna-sync-remote-trash-modal");
    contentEl.createEl("h2", { text: "Remote Trash" });

    const statusEl = contentEl.createEl("p", {
      text: "Loading soft-deleted remote files…",
      cls: "myna-sync-modal-status",
    });
    const listEl = contentEl.createDiv({ cls: "myna-sync-trash-list" });

    void this.loadTrash(statusEl, listEl);
  }

  private async loadTrash(
    statusEl: HTMLElement,
    listEl: HTMLElement
  ): Promise<void> {
    try {
      const { fsRemote, fsEncrypt } = createRemoteClients(
        this.app,
        this.plugin
      );
      this.fsEncrypt = fsEncrypt;
      const items = await fsRemote.listTrash();
      if (items.length === 0) {
        statusEl.setText("Remote trash is empty.");
        return;
      }
      statusEl.setText(`${items.length} soft-deleted item(s) in Remote Trash.`);
      for (const item of items) {
        await this.renderTrashRow(listEl, fsRemote, fsEncrypt, item);
      }
    } catch (err) {
      statusEl.setText(`Failed to load remote trash: ${err}`);
    }
  }

  private async renderTrashRow(
    listEl: HTMLElement,
    fsRemote: FakeFsRemote,
    fsEncrypt: FakeFsEncrypt,
    item: RemoteTrashItem
  ): Promise<void> {
    const dec = await fsEncrypt.tryDecryptName(item.key);
    const row = listEl.createDiv({
      cls: dec.ok
        ? "myna-sync-trash-row"
        : "myna-sync-trash-row is-undecryptable",
    });
    const label = dec.ok
      ? dec.decryptedKey
      : `Undecryptable item (${item.key.slice(0, 24)}…)`;
    row.createSpan({
      text: `${label} • ${item.deletedAt || item.trashId} • ${formatByteSize(item.size)}`,
      cls: "myna-sync-trash-meta",
    });

    if (dec.ok) {
      const restoreBtn = row.createEl("button", {
        text: "Restore",
        cls: "mod-cta",
      });
      restoreBtn.addEventListener("click", () => {
        void (async () => {
          try {
            await fsRemote.restoreFromTrash(item.key, item.trashId);
            new Notice(`Restored "${dec.decryptedKey}" from Remote Trash.`);
            this.close();
            await this.plugin.syncRun("manual");
          } catch (err) {
            new Notice(`Failed to restore from trash: ${err}`);
          }
        })();
      });
    }
  }

  onClose(): void {
    this.fsEncrypt?.closeResources();
    this.fsEncrypt = undefined;
    this.contentEl.empty();
  }
}
