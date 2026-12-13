import { type App, Modal, Notice } from "obsidian";
import type { InternalDBs } from "./localdb";
import {
  type SyncActivityEntry,
  formatActivityCountsSummary,
  formatDiagnosticSummary,
  getSyncActivityEntriesByVault,
} from "./syncActivity";

export interface SyncActivityModalOptions {
  onSyncNow: () => Promise<void>;
  getKnownSecrets?: () => Promise<string[]>;
}

function formatRelativeTime(ts: number, now = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

/**
 * Modal displaying reverse-chronological sync run history for the current vault,
 * with expandable file/error details, secret-redacted diagnostic copy, and a
 * header "Sync Now" CTA.
 */
export class SyncActivityModal extends Modal {
  readonly db: Pick<InternalDBs, "syncActivityTbl">;
  readonly vaultRandomID: string;
  readonly options: SyncActivityModalOptions;
  private listContainerEl: HTMLElement | undefined;

  constructor(
    app: App,
    db: Pick<InternalDBs, "syncActivityTbl">,
    vaultRandomID: string,
    options: SyncActivityModalOptions
  ) {
    super(app);
    this.db = db;
    this.vaultRandomID = vaultRandomID;
    this.options = options;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("myna-sync-activity-modal");

    const headerEl = contentEl.createDiv({
      cls: "myna-sync-activity-header",
    });
    headerEl.createEl("h2", { text: "Sync Activity Log" });

    const syncNowBtn = headerEl.createEl("button", {
      cls: "mod-cta myna-sync-activity-sync-btn",
      text: "Sync Now",
    });
    syncNowBtn.addEventListener("click", () => {
      syncNowBtn.disabled = true;
      syncNowBtn.setText("Syncing...");
      void this.options.onSyncNow().finally(async () => {
        syncNowBtn.disabled = false;
        syncNowBtn.setText("Sync Now");
        await this.renderEntries();
      });
    });

    this.listContainerEl = contentEl.createDiv({
      cls: "myna-sync-activity-list",
    });
    void this.renderEntries();
  }

  async renderEntries(): Promise<void> {
    const container = this.listContainerEl;
    if (!container) return;
    container.empty();

    const entries = await getSyncActivityEntriesByVault(
      this.db,
      this.vaultRandomID
    );

    if (entries.length === 0) {
      container.createDiv({
        cls: "myna-sync-activity-empty",
        text: "No sync activity recorded yet.",
      });
      return;
    }

    for (const entry of entries) {
      this.renderEntry(container, entry);
    }
  }

  private renderEntry(container: HTMLElement, entry: SyncActivityEntry): void {
    const card = container.createDiv({
      cls: "myna-sync-activity-entry",
    });
    card.dataset.entryId = entry.id;
    card.dataset.status = entry.status;

    const topRow = card.createDiv({ cls: "myna-sync-activity-entry-top" });
    const badge = topRow.createSpan({
      cls: `myna-sync-activity-badge is-${entry.status}`,
      text: entry.status,
    });
    void badge;

    topRow.createSpan({
      cls: "myna-sync-activity-trigger",
      text: entry.triggerSource,
    });

    const timeEl = topRow.createSpan({
      cls: "myna-sync-activity-time",
      text: formatRelativeTime(entry.timestamp),
    });
    timeEl.title = new Date(entry.timestamp).toISOString();

    topRow.createSpan({
      cls: "myna-sync-activity-duration",
      text: `${entry.durationMs}ms`,
    });

    card.createDiv({
      cls: "myna-sync-activity-summary",
      text: formatActivityCountsSummary(entry.counts),
    });

    if (entry.errorMessage) {
      card.createDiv({
        cls: "myna-sync-activity-error",
        text: entry.errorMessage,
      });
    }

    const detailsEl = card.createEl("details", {
      cls: "myna-sync-activity-details",
    });
    detailsEl.createEl("summary", {
      text: `Details (${entry.files.length} file${entry.files.length === 1 ? "" : "s"})`,
    });

    if (entry.files.length > 0) {
      const ul = detailsEl.createEl("ul", {
        cls: "myna-sync-activity-files",
      });
      for (const f of entry.files) {
        ul.createEl("li", {
          text: `[${f.action}] ${f.path}`,
        });
      }
      if (entry.totalFilesCount > entry.files.length) {
        detailsEl.createDiv({
          cls: "myna-sync-activity-truncated",
          text: `and ${entry.totalFilesCount - entry.files.length} more`,
        });
      }
    } else {
      detailsEl.createDiv({
        cls: "myna-sync-activity-no-files",
        text: "No file operations recorded.",
      });
    }

    const copyBtn = detailsEl.createEl("button", {
      cls: "myna-sync-activity-copy-btn",
      text: "Copy Diagnostic Summary",
    });
    copyBtn.addEventListener("click", async () => {
      const secrets = (await this.options.getKnownSecrets?.()) ?? [];
      const diagnostic = formatDiagnosticSummary(entry, secrets);
      copyBtn.dataset.lastDiagnostic = diagnostic;
      try {
        await navigator.clipboard.writeText(diagnostic);
        new Notice("Diagnostic summary copied to clipboard.");
      } catch {
        new Notice("Clipboard unavailable; diagnostic summary logged.");
      }
      copyBtn.dataset.copied = "true";
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
