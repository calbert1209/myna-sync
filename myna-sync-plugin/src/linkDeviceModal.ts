import { type App, Modal, Notice, Setting } from "obsidian";
import QRCode from "qrcode";
import {
  type DeviceSetupPayload,
  buildSetupDeepLinkUri,
} from "./deviceOnboarding";

/**
 * Modal displaying a scannable QR code and copyable `obsidian://myna-sync-setup?...`
 * deep link URI for onboarding another device.
 */
export class LinkDeviceModal extends Modal {
  readonly payload: DeviceSetupPayload;
  private includePassword = false;
  private qrContainerEl: HTMLElement | undefined;
  private uriInputEl: HTMLInputElement | undefined;
  private warningEl: HTMLElement | undefined;

  constructor(app: App, payload: DeviceSetupPayload) {
    super(app);
    this.payload = payload;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("myna-sync-link-device-modal");

    contentEl.createEl("h2", { text: "Link Another Device" });
    contentEl.createEl("p", {
      cls: "myna-sync-link-device-desc",
      text: "Scan this QR code or open the setup link on your other device to configure Myna-Sync.",
    });

    this.qrContainerEl = contentEl.createEl("div", {
      cls: "myna-sync-qr-container",
    });

    if (this.payload.password && this.payload.password.length > 0) {
      new Setting(contentEl)
        .setName("Include E2E encryption password")
        .setDesc(
          "Off by default. Enable only if you want to transfer your encryption passphrase in this QR code / link."
        )
        .addToggle((toggle) => {
          toggle.setValue(false);
          toggle.onChange(async (val) => {
            this.includePassword = val;
            await this.refreshQrAndUri();
          });
        });

      this.warningEl = contentEl.createEl("div", {
        cls: "myna-sync-link-password-warning",
        text: "Security warning: Anyone who scans this QR code or reads this link will have your E2E encryption password.",
      });
    }

    const uriRow = contentEl.createEl("div", {
      cls: "myna-sync-link-uri-row",
    });
    this.uriInputEl = uriRow.createEl("input", {
      cls: "myna-sync-link-uri",
      type: "text",
    });
    this.uriInputEl.readOnly = true;

    const actions = new Setting(contentEl);
    actions.addButton((btn) => {
      btn.setButtonText("Close");
      btn.onClick(() => this.close());
    });
    actions.addButton((btn) => {
      btn.setButtonText("Copy Setup Link");
      btn.setCta();
      btn.onClick(async () => {
        const uri = this.uriInputEl?.value ?? "";
        const nav =
          this.contentEl.ownerDocument.defaultView?.navigator ?? navigator;
        try {
          await nav.clipboard.writeText(uri);
          new Notice("Setup link copied to clipboard.");
        } catch {
          new Notice("Clipboard unavailable; copy the link from the box.");
        }
      });
    });

    void this.refreshQrAndUri();
  }

  private refreshQrAndUri(): void {
    const uri = buildSetupDeepLinkUri(this.payload, this.includePassword);
    if (this.uriInputEl) {
      this.uriInputEl.value = uri;
    }
    if (this.warningEl) {
      this.warningEl.style.display = this.includePassword ? "block" : "none";
    }
    if (this.qrContainerEl) {
      this.qrContainerEl.empty();
      try {
        const doc = this.contentEl.ownerDocument;
        const qr = QRCode.create(uri, { errorCorrectionLevel: "M" });
        const size = qr.modules.size;
        const margin = 2;
        const total = size + margin * 2;
        const svgNS = "http://www.w3.org/2000/svg";
        const svgEl = doc.createElementNS(svgNS, "svg");
        svgEl.setAttribute("class", "myna-sync-qr-svg");
        svgEl.setAttribute("viewBox", `0 0 ${total} ${total}`);
        svgEl.setAttribute("role", "img");
        svgEl.setAttribute("aria-label", "Myna-Sync Setup QR Code");

        const bgRect = doc.createElementNS(svgNS, "rect");
        bgRect.setAttribute("width", String(total));
        bgRect.setAttribute("height", String(total));
        bgRect.setAttribute("fill", "#ffffff");
        svgEl.appendChild(bgRect);

        let pathData = "";
        for (let row = 0; row < size; row++) {
          for (let col = 0; col < size; col++) {
            if (qr.modules.get(row, col)) {
              pathData += `M${col + margin},${row + margin}h1v1h-1z`;
            }
          }
        }
        const pathEl = doc.createElementNS(svgNS, "path");
        pathEl.setAttribute("d", pathData);
        pathEl.setAttribute("fill", "#000000");
        svgEl.appendChild(pathEl);

        this.qrContainerEl.appendChild(svgEl);
      } catch (err) {
        this.qrContainerEl.createEl("p", {
          text: `Failed to render QR code: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

/**
 * Phishing-safe confirmation modal shown when an `obsidian://myna-sync-setup`
 * protocol URI is invoked. No settings or secrets are modified until confirmed.
 */
export class ConfirmDeviceSetupModal extends Modal {
  readonly payload: DeviceSetupPayload;
  readonly onConfirm: () => Promise<void>;

  constructor(
    app: App,
    payload: DeviceSetupPayload,
    onConfirm: () => Promise<void>
  ) {
    super(app);
    this.payload = payload;
    this.onConfirm = onConfirm;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("myna-sync-confirm-setup-modal");

    contentEl.createEl("h2", { text: "Confirm Myna-Sync Device Setup" });

    contentEl.createEl("p", {
      cls: "myna-sync-confirm-setup-warning",
      text: "Only confirm if you generated this setup link on another device you trust. Confirming will update your Myna-Sync server URL, vault ID, and stored access token.",
    });

    const detailsEl = contentEl.createEl("div", {
      cls: "myna-sync-confirm-setup-details",
    });
    const endpointRow = detailsEl.createEl("div");
    endpointRow.createEl("strong", { text: "Server URL: " });
    endpointRow.createEl("code", {
      cls: "myna-sync-setup-endpoint",
      text: this.payload.endpointUrl,
    });

    const vaultRow = detailsEl.createEl("div");
    vaultRow.createEl("strong", { text: "Vault ID: " });
    vaultRow.createEl("code", {
      cls: "myna-sync-setup-vault",
      text: this.payload.vaultId,
    });

    const pwRow = detailsEl.createEl("div");
    pwRow.createEl("strong", { text: "E2E Encryption Password Included: " });
    pwRow.createEl("span", {
      text: this.payload.password ? "Yes" : "No",
    });

    new Setting(contentEl)
      .addButton((btn) => {
        btn.setButtonText("Cancel");
        btn.onClick(() => this.close());
      })
      .addButton((btn) => {
        btn.setButtonText("Confirm & Connect");
        btn.setCta();
        btn.onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("Connecting...");
          try {
            await this.onConfirm();
            this.close();
          } catch (err) {
            btn.setDisabled(false);
            btn.setButtonText("Confirm & Connect");
            new Notice(
              `Failed to apply setup: ${err instanceof Error ? err.message : String(err)}`,
              8000
            );
          }
        });
      });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
