import crypto from "node:crypto";
import { browser, expect } from "@wdio/globals";
import {
  closeSettingsModal,
  configureVaultPlugin,
  createTempVault,
  ensureRemoteVault,
  getServerEnv,
  listRemoteObjects,
  openMynaSyncSettingsTab,
  readPluginDataJson,
  readVaultFile,
  removeTempVault,
  seedSecret,
  switchToVault,
  triggerSyncAndWait,
  writeVaultFile,
} from "../helpers/vaultSetup";

function uniqueVaultId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(4).toString("hex")}`;
}

async function selectEncryptionPasswordSecret(secretId: string): Promise<void> {
  const result = await browser.execute((targetSecretId: string) => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>(".setting-item")
    );
    const passwordItem = items.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("encryption password")
    );
    if (!passwordItem) {
      return {
        ok: false,
        reason: "Encryption Password setting item not found",
      };
    }
    const control = passwordItem.querySelector<HTMLElement>(
      ".setting-item-control"
    );
    if (!control) {
      return { ok: false, reason: "setting-item-control not found" };
    }

    const select = control.querySelector<HTMLSelectElement>("select");
    if (select) {
      select.value = targetSecretId;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, kind: "select" };
    }

    const input = control.querySelector<HTMLInputElement>("input");
    if (input) {
      input.value = targetSecretId;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, kind: "input" };
    }

    return {
      ok: false,
      reason: `Unsupported SecretComponent DOM: ${control.innerHTML}`,
    };
  }, secretId);

  if (!result.ok) {
    if (result.reason?.includes("Unsupported SecretComponent DOM")) {
      const opened = await browser.execute(() => {
        const app = (window as any).app;
        const root: ParentNode =
          app?.setting?.activeTab?.containerEl ?? document;
        const summaries = Array.from(
          root.querySelectorAll<HTMLElement>(".myna-sync-collapsible-summary")
        );
        for (const summary of summaries) {
          const details = summary.closest("details");
          if (details && !details.open) {
            details.open = true;
          }
        }
        const items = Array.from(
          root.querySelectorAll<HTMLElement>(".setting-item")
        );
        const passwordItem = items.find((item) =>
          (item.querySelector(".setting-item-name")?.textContent ?? "")
            .toLowerCase()
            .includes("encryption password")
        );
        const btn = passwordItem?.querySelector<HTMLButtonElement>(
          ".setting-item-control button"
        );
        if (!btn) {
          return false;
        }
        btn.click();
        return true;
      });
      if (!opened) {
        throw new Error("SecretComponent Link button not found");
      }

      await browser.waitUntil(
        async () =>
          await browser.execute((id: string) => {
            const app = (window as any).app;
            const doc: Document =
              app?.setting?.activeTab?.containerEl?.ownerDocument ?? document;
            const modals = Array.from(
              doc.querySelectorAll<HTMLElement>(".modal-container .modal")
            );
            return modals.some((m) => (m.textContent ?? "").includes(id));
          }, secretId),
        {
          timeout: 5_000,
          timeoutMsg: `Select secret modal with "${secretId}" did not appear`,
        }
      );

      const selected = await browser.execute((id: string) => {
        const app = (window as any).app;
        const doc: Document =
          app?.setting?.activeTab?.containerEl?.ownerDocument ?? document;
        const modals = Array.from(
          doc.querySelectorAll<HTMLElement>(".modal-container .modal")
        );
        const secretModal = modals.find((m) =>
          (m.textContent ?? "").includes(id)
        );
        if (!secretModal) {
          return { ok: false, reason: "Select secret modal not found" };
        }
        const candidates = Array.from(
          secretModal.querySelectorAll<HTMLElement>(
            ".setting-item, label, li, [role='option'], [role='radio']"
          )
        );
        let match = candidates.find((el) =>
          (el.textContent ?? "").includes(id)
        );
        if (!match) {
          const allDivs = Array.from(
            secretModal.querySelectorAll<HTMLElement>("div, span")
          );
          match = allDivs.find((el) => (el.textContent ?? "").trim() === id);
        }
        if (match) {
          const radio = match.querySelector<HTMLInputElement>(
            "input[type='radio']"
          );
          if (radio) {
            radio.click();
          } else {
            match.click();
          }
        } else {
          return {
            ok: false,
            reason: `Could not find selectable row for ${id} in ${secretModal.innerHTML.slice(0, 400)}`,
          };
        }
        const saveBtn = Array.from(
          secretModal.querySelectorAll<HTMLButtonElement>("button")
        ).find((b) => (b.textContent ?? "").trim() === "Save");
        if (!saveBtn) {
          return {
            ok: false,
            reason: "Save button not found in Select secret modal",
          };
        }
        saveBtn.click();
        return { ok: true };
      }, secretId);

      if (!selected.ok) {
        throw new Error(selected.reason ?? "Failed to select secret in modal");
      }
      return;
    }
    throw new Error(result.reason ?? "Failed to select secret");
  }
}

async function getEncryptionPasswordUiValue(): Promise<string> {
  return await browser.execute(() => {
    const app = (window as any).app;
    const root: ParentNode = app?.setting?.activeTab?.containerEl ?? document;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>(".setting-item")
    );
    const passwordItem = items.find((item) =>
      (item.querySelector(".setting-item-name")?.textContent ?? "")
        .toLowerCase()
        .includes("encryption password")
    );
    const select = passwordItem?.querySelector<HTMLSelectElement>("select");
    if (select) {
      return select.value;
    }
    const input = passwordItem?.querySelector<HTMLInputElement>("input");
    if (input) {
      return input.value;
    }
    const secretValueEl = passwordItem?.querySelector<HTMLElement>(
      ".setting-secret-value"
    );
    if (secretValueEl) {
      return (secretValueEl.textContent ?? "").trim();
    }
    return (
      passwordItem
        ?.querySelector<HTMLElement>(".setting-item-control")
        ?.textContent?.trim() ?? ""
    );
  });
}

async function waitForChangePasswordModalReady(): Promise<void> {
  await browser.waitUntil(
    async () =>
      await browser.execute(() => {
        const app = (window as any).app;
        const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument;
        const docs =
          settingsDoc && settingsDoc !== document
            ? [document, settingsDoc]
            : [document];
        for (const doc of docs) {
          const status = doc.querySelector(".modal .myna-sync-modal-status");
          const actions = doc.querySelector(".modal .myna-sync-modal-actions");
          if (
            status &&
            actions &&
            !(status.textContent ?? "").includes("Checking remote vault") &&
            actions.querySelectorAll("button").length > 0
          ) {
            return true;
          }
        }
        return false;
      }),
    {
      timeout: 15_000,
      timeoutMsg:
        "Timed out waiting for ChangePasswordModal to finish checking remote vault",
    }
  );
}

async function waitForChangePasswordModalClosed(): Promise<void> {
  await browser.waitUntil(
    async () =>
      await browser.execute(() => {
        const app = (window as any).app;
        const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument;
        const docs =
          settingsDoc && settingsDoc !== document
            ? [document, settingsDoc]
            : [document];
        return docs.every(
          (doc) => doc.querySelector(".modal .myna-sync-modal-status") === null
        );
      }),
    { timeout: 5_000 }
  );
}

async function getChangePasswordModalStatusText(): Promise<string> {
  return await browser.execute(() => {
    const app = (window as any).app;
    const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
      | Document
      | undefined;
    const docs: Document[] =
      settingsDoc && settingsDoc !== document
        ? [document, settingsDoc]
        : [document];
    for (const doc of docs) {
      const el = doc.querySelector(".modal .myna-sync-modal-status");
      if (el) {
        return el.textContent ?? "";
      }
    }
    return "";
  });
}

async function clickModalButton(exactText: string): Promise<void> {
  const clicked = await browser.execute((targetText: string) => {
    const app = (window as any).app;
    const settingsDoc = app?.setting?.activeTab?.containerEl?.ownerDocument as
      | Document
      | undefined;
    const docs: Document[] =
      settingsDoc && settingsDoc !== document
        ? [document, settingsDoc]
        : [document];
    const buttons = docs.flatMap((doc) =>
      Array.from(doc.querySelectorAll<HTMLButtonElement>(".modal button"))
    );
    const btn = buttons.find(
      (b) => (b.textContent ?? "").trim() === targetText
    );
    if (!btn) {
      return {
        ok: false,
        available: buttons.map((b) => (b.textContent ?? "").trim()),
      };
    }
    btn.click();
    return { ok: true };
  }, exactText);

  if (!clicked.ok) {
    throw new Error(
      `Modal button "${exactText}" not found. Available: ${JSON.stringify(clicked.available)}`
    );
  }
}

describe("Issue #28: UI Test Plan — Guardrails & Guided Flow for E2EE Password Changes", () => {
  const tempVaults: string[] = [];

  function trackVault(vaultPath: string): string {
    tempVaults.push(vaultPath);
    return vaultPath;
  }

  afterEach(() => {
    while (tempVaults.length > 0) {
      const dir = tempVaults.pop();
      if (dir) {
        removeTempVault(dir);
      }
    }
  });

  it("Case 1: Cancel rollback on SecretComponent reverts UI and leaves data.json unchanged", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId("e2ee-cancel");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vault = trackVault(createTempVault("e2ee-cancel"));
    await switchToVault(vault);
    await configureVaultPlugin(vault, {
      endpointUrl,
      token,
      vaultId,
    });
    await seedSecret(vault, "myna-pass-1", "first-secret-passphrase");

    const beforeData = readPluginDataJson(vault);
    expect(beforeData.passwordSecretId ?? "").toBe("");

    await openMynaSyncSettingsTab();
    await selectEncryptionPasswordSecret("myna-pass-1");
    await waitForChangePasswordModalReady();

    await clickModalButton("Cancel");
    await waitForChangePasswordModalClosed();

    const uiVal = await getEncryptionPasswordUiValue();
    expect(uiVal).not.toContain("myna-pass-1");

    const afterData = readPluginDataJson(vault);
    expect(afterData.passwordSecretId ?? "").toBe("");

    await closeSettingsModal();
  });

  it("Case 2: Wipe Remote Vault & Switch Password clears prevSync and re-uploads encrypted notes", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId("e2ee-wipe");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vault = trackVault(createTempVault("e2ee-wipe"));
    await switchToVault(vault);
    await configureVaultPlugin(vault, {
      endpointUrl,
      token,
      vaultId,
    });
    await seedSecret(vault, "myna-pass-1", "first-secret-passphrase");
    await seedSecret(vault, "myna-pass-2", "second-secret-passphrase");

    await writeVaultFile(vault, "Note1.md", "First note");
    await writeVaultFile(vault, "Note2.md", "Second note");
    await writeVaultFile(vault, "Note3.md", "Third note");
    await triggerSyncAndWait();

    const plainObjects = await listRemoteObjects(endpointUrl, token, vaultId);
    expect(plainObjects.some((o) => o.key === "Note1.md")).toBe(true);

    // Switch empty -> myna-pass-1 via Wipe Remote Vault & Switch Password
    await openMynaSyncSettingsTab();
    await selectEncryptionPasswordSecret("myna-pass-1");
    await waitForChangePasswordModalReady();

    const statusText = await getChangePasswordModalStatusText();
    expect(statusText).toContain("currently contains files");

    await clickModalButton("Wipe Remote Vault & Switch Password");
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const plugin = app?.plugins?.plugins?.["myna-sync"];
          return (
            document.querySelector(".modal .myna-sync-modal-status") === null &&
            plugin &&
            !plugin.isSyncing &&
            plugin.settings.passwordSecretId === "myna-pass-1"
          );
        }),
      { timeout: 20_000 }
    );
    await closeSettingsModal();

    await browser.waitUntil(
      async () => {
        const objs = await listRemoteObjects(endpointUrl, token, vaultId);
        return (
          objs.length >= 3 &&
          !objs.some((o) => o.key === "Note1.md") &&
          objs.every((o) => o.key.startsWith("U2FsdGVkX"))
        );
      },
      {
        timeout: 15_000,
        timeoutMsg: "Expected encrypted objects after first wipe",
      }
    );
    const firstEncKeys = (await listRemoteObjects(endpointUrl, token, vaultId))
      .map((o) => o.key)
      .sort();

    // Repeat: switch myna-pass-1 -> myna-pass-2 via Wipe Remote Vault & Switch Password
    await openMynaSyncSettingsTab();
    await selectEncryptionPasswordSecret("myna-pass-2");
    await waitForChangePasswordModalReady();
    await clickModalButton("Wipe Remote Vault & Switch Password");
    await browser.waitUntil(
      async () =>
        await browser.execute(() => {
          const app = (window as any).app;
          const plugin = app?.plugins?.plugins?.["myna-sync"];
          return (
            document.querySelector(".modal .myna-sync-modal-status") === null &&
            plugin &&
            !plugin.isSyncing &&
            plugin.settings.passwordSecretId === "myna-pass-2"
          );
        }),
      { timeout: 20_000 }
    );
    await closeSettingsModal();

    await browser.waitUntil(
      async () => {
        const objs = await listRemoteObjects(endpointUrl, token, vaultId);
        const keys = objs.map((o) => o.key).sort();
        return (
          keys.length >= 3 &&
          keys.every((k) => k.startsWith("U2FsdGVkX")) &&
          JSON.stringify(keys) !== JSON.stringify(firstEncKeys)
        );
      },
      {
        timeout: 15_000,
        timeoutMsg: "Expected re-encrypted objects after second wipe",
      }
    );
  });

  it("Case 3: Switch Password Only on second device pulls and decrypts without wiping remote", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId("e2ee-multi");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("e2ee-multi-a"));
    const vaultB = trackVault(createTempVault("e2ee-multi-b"));

    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
      password: "second-secret-passphrase",
    });
    await writeVaultFile(vaultA, "Shared.md", "Encrypted across devices");
    await triggerSyncAndWait();

    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, {
      endpointUrl,
      token,
      vaultId,
    });
    await seedSecret(vaultB, "myna-pass-2", "second-secret-passphrase");

    await openMynaSyncSettingsTab();
    await selectEncryptionPasswordSecret("myna-pass-2");
    await waitForChangePasswordModalReady();
    await clickModalButton("Switch Password Only (Remote Already Matches)");
    await waitForChangePasswordModalClosed();
    await closeSettingsModal();

    await triggerSyncAndWait();
    expect(readVaultFile(vaultB, "Shared.md")).toBe("Encrypted across devices");
  });

  it("Case 4: Actionable Wrong-Password Error opens SyncCryptoErrorModal with link to ChangePasswordModal", async () => {
    const { endpointUrl, token } = getServerEnv();
    const vaultId = uniqueVaultId("e2ee-wrong");
    await ensureRemoteVault(endpointUrl, token, vaultId);

    const vaultA = trackVault(createTempVault("e2ee-wrong-a"));
    const vaultB = trackVault(createTempVault("e2ee-wrong-b"));

    await switchToVault(vaultA);
    await configureVaultPlugin(vaultA, {
      endpointUrl,
      token,
      vaultId,
      password: "second-secret-passphrase",
    });
    await writeVaultFile(vaultA, "Locked.md", "Secret text");
    await triggerSyncAndWait();

    await switchToVault(vaultB);
    await configureVaultPlugin(vaultB, {
      endpointUrl,
      token,
      vaultId,
    });
    await seedSecret(vaultB, "myna-pass-1", "first-secret-passphrase");

    await openMynaSyncSettingsTab();
    await selectEncryptionPasswordSecret("myna-pass-1");
    await waitForChangePasswordModalReady();
    await clickModalButton("Switch Password Only (Remote Already Matches)");
    await waitForChangePasswordModalClosed();
    await closeSettingsModal();

    const syncRes = await triggerSyncAndWait({ allowFailure: true });
    expect(
      syncRes.notices.some(
        (n) =>
          n.includes("Encryption Password Mismatch") &&
          !n.includes("password_or_method_not_matched")
      )
    ).toBe(true);

    await browser.waitUntil(
      async () =>
        await browser.execute(
          () =>
            document.querySelector(".modal .myna-sync-crypto-error-message") !==
            null
        ),
      { timeout: 5_000 }
    );

    const modalText = await browser.execute(
      () => document.querySelector(".modal")?.textContent ?? ""
    );
    expect(modalText).toContain("Decryption failed");

    await clickModalButton("Change Encryption Password");
    await waitForChangePasswordModalReady();
    await clickModalButton("Cancel");
  });

  it("Case 5: Offline / Unconfigured Server warns that remote state could not be checked", async () => {
    const vault = trackVault(createTempVault("e2ee-offline"));
    await switchToVault(vault);
    await seedSecret(vault, "myna-pass-1", "first-secret-passphrase");

    await openMynaSyncSettingsTab();
    await selectEncryptionPasswordSecret("myna-pass-1");
    await waitForChangePasswordModalReady();

    const statusText = await getChangePasswordModalStatusText();
    expect(statusText.toLowerCase()).toContain("could not be checked");

    await clickModalButton("Cancel");
    await closeSettingsModal();
  });
});
