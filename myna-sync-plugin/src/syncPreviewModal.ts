import { type App, Modal, Setting } from "obsidian";
import type { SyncPlanType } from "./sync";
import {
  MAX_PREVIEW_ITEMS_PER_CATEGORY,
  type SyncPreviewItem,
  summarizeSyncPlan,
} from "./syncPreviewSummary";

export {
  MAX_PREVIEW_ITEMS_PER_CATEGORY,
  type SyncPreviewItem,
  type SyncPreviewSummary,
  summarizeSyncPlan,
} from "./syncPreviewSummary";

export interface SyncPreviewModalOptions {
  onSyncNow: () => void;
  onExportJson?: () => Promise<void> | void;
}

/**
 * Interactive dry-run preview modal displaying pending sync operations
 * grouped by category, with a one-click "Sync Now" CTA.
 */
export class SyncPreviewModal extends Modal {
  readonly plan: SyncPlanType;
  readonly options: SyncPreviewModalOptions;

  constructor(app: App, plan: SyncPlanType, options: SyncPreviewModalOptions) {
    super(app);
    this.plan = plan;
    this.options = options;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("myna-sync-preview-modal");

    contentEl.createEl("h2", { text: "Preview Sync Changes" });

    const summary = summarizeSyncPlan(this.plan);

    if (summary.totalPendingCount === 0) {
      contentEl.createDiv({
        cls: "myna-sync-preview-empty",
        text: "Everything is already up to date.",
      });
    } else {
      contentEl.createDiv({
        cls: "myna-sync-preview-summary",
        text: `${summary.totalPendingCount} pending item(s) across ${[
          summary.uploads.length > 0 ? `${summary.uploads.length} upload` : "",
          summary.downloads.length > 0
            ? `${summary.downloads.length} download`
            : "",
          summary.localDeletes.length > 0
            ? `${summary.localDeletes.length} local delete`
            : "",
          summary.remoteDeletes.length > 0
            ? `${summary.remoteDeletes.length} remote delete`
            : "",
          summary.conflicts.length > 0
            ? `${summary.conflicts.length} conflict`
            : "",
          summary.skipped.length > 0 ? `${summary.skipped.length} skipped` : "",
        ]
          .filter(Boolean)
          .join(", ")}.`,
      });

      const categories: Array<{
        title: string;
        key: string;
        items: SyncPreviewItem[];
      }> = [
        { title: "Upload", key: "uploads", items: summary.uploads },
        { title: "Download", key: "downloads", items: summary.downloads },
        {
          title: "Delete Local",
          key: "localDeletes",
          items: summary.localDeletes,
        },
        {
          title: "Delete Remote",
          key: "remoteDeletes",
          items: summary.remoteDeletes,
        },
        { title: "Conflict", key: "conflicts", items: summary.conflicts },
        { title: "Skipped", key: "skipped", items: summary.skipped },
      ];

      for (const cat of categories) {
        const details = contentEl.createEl("details", {
          cls: "myna-sync-preview-section",
        });
        details.dataset.category = cat.key;
        if (cat.items.length > 0) {
          details.open = true;
        }

        const summaryEl = details.createEl("summary", {
          cls: "myna-sync-preview-section-title",
        });
        summaryEl.createSpan({ text: cat.title });
        summaryEl.createSpan({
          cls: "myna-sync-preview-count",
          text: ` (${cat.items.length})`,
        });

        if (cat.items.length > 0) {
          const listEl = details.createEl("ul", {
            cls: "myna-sync-preview-list",
          });
          const visibleItems = cat.items.slice(
            0,
            MAX_PREVIEW_ITEMS_PER_CATEGORY
          );
          for (const item of visibleItems) {
            listEl.createEl("li", {
              cls: "myna-sync-preview-item",
              text: item.key,
            });
          }
          if (cat.items.length > MAX_PREVIEW_ITEMS_PER_CATEGORY) {
            details.createDiv({
              cls: "myna-sync-preview-truncated",
              text: `and ${cat.items.length - MAX_PREVIEW_ITEMS_PER_CATEGORY} more`,
            });
          }
        }
      }
    }

    const actions = new Setting(contentEl);
    actions.addButton((button) => {
      button.setButtonText("Close");
      button.onClick(() => {
        this.close();
      });
    });

    if (this.options.onExportJson !== undefined) {
      actions.addButton((button) => {
        button.setButtonText("Export JSON");
        button.onClick(async () => {
          await this.options.onExportJson?.();
        });
      });
    }

    actions.addButton((button) => {
      button.setButtonText("Sync Now");
      button.setCta();
      button.onClick(() => {
        this.close();
        this.options.onSyncNow();
      });
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
