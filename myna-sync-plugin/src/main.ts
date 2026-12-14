// biome-ignore lint/suspicious/noShadowRestrictedNames: <explanation>
import AggregateError from "aggregate-error";
import cloneDeep from "lodash/cloneDeep";
import { FileText, RefreshCcw, RotateCcw, createElement } from "lucide";
import {
  FileSystemAdapter,
  Menu,
  Notice,
  Platform,
  Plugin,
  TFolder,
  addIcon,
  setIcon,
} from "obsidian";
import {
  DEFAULT_REMOTE_CONFIG,
  type MynaSyncPluginSettings,
  type SyncTriggerSourceType,
} from "./baseTypes";
import {
  resolveRuntimeSecrets,
  sanitizeSettingsForSave,
} from "./configPersist";
import { translateCryptoError } from "./cryptoErrors";
import { exportSingleSyncPlanToFile } from "./debugMode";
import {
  SETUP_PROTOCOL_ACTION,
  applyDeviceSetupSecretsAndSettings,
  parseSetupDeepLinkParams,
} from "./deviceOnboarding";
import { FakeFsEncrypt } from "./fsEncrypt";
import { getClient } from "./fsGetter";
import { FakeFsLocal } from "./fsLocal";
import { FakeFsRemote } from "./fsRemote";
import { I18n } from "./i18n";
import type { LangTypeAndAuto, TransItemType } from "./i18n";
import { ConfirmDeviceSetupModal } from "./linkDeviceModal";
import {
  type InternalDBs,
  clearAllLoggerOutputRecords,
  clearExpiredSyncPlanRecords,
  getLastFailedSyncTimeByVault,
  getLastSuccessSyncTimeByVault,
  prepareDBs,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
  upsertPluginVersionByVault,
} from "./localdb";
import { changeMobileStatusBar } from "./misc";
import {
  type NetworkConnectionLike,
  shouldSkipSyncForPauseOrMetered,
} from "./networkGuard";
import { DEFAULT_PROFILER_CONFIG, Profiler } from "./profiler";
import {
  MynaSyncSettingTab,
  ProtectModifyAbortModal,
  SyncCryptoErrorModal,
} from "./settings";
import {
  ProtectModifyAbortError,
  checkIsSkipItemOrNotByName,
  syncer,
} from "./sync";
import {
  buildSyncActivityEntry,
  recordSyncActivityEntry,
} from "./syncActivity";
import { SyncActivityModal } from "./syncActivityModal";
import { SyncPreviewModal } from "./syncPreviewModal";
import {
  RemoteTrashModal,
  RemoteVersionHistoryModal,
} from "./versionHistoryModal";

export const DEFAULT_SETTINGS: MynaSyncPluginSettings = {
  remote: DEFAULT_REMOTE_CONFIG,
  passwordSecretId: "",
  serviceType: "myna",
  currLogLevel: "info",
  // vaultRandomID: "", // deprecated
  autoRunEveryMilliseconds: -1,
  initRunAfterMilliseconds: -1,
  agreeToUploadExtraMetadata: true,
  concurrency: 5,
  syncUnderscoreItems: false,
  lang: "auto",
  logToDB: false,
  skipSizeLargerThan: -1,
  ignorePaths: [],
  onlyAllowPaths: [],
  pathFilterSyntax: "glob",
  syncPaused: false,
  pauseOnMeteredNetwork: false,
  syncOnEditEnabled: false,
  syncOnEditDelayMs: 15000,
  enableStatusBarInfo: true,
  deleteToWhere: "system",
  conflictAction: "keep_both",
  howToCleanEmptyFolder: "clean_both",
  protectModifyPercentage: 50,
  syncDirection: "bidirectional",
  enableMobileStatusBar: false,
  encryptionMethod: "openssl-base64",
  configSync: {
    appearanceAndThemes: false,
    hotkeysAndCoreSettings: false,
    bookmarks: false,
    communityPlugins: false,
  },
  profiler: DEFAULT_PROFILER_CONFIG,
};

const iconNameSyncWait = "myna-sync-sync-wait";
const iconNameSyncRunning = "myna-sync-sync-running";
const iconNameLogs = "myna-sync-logs";

const getIconSvg = () => {
  const iconSvgSyncWait = createElement(RotateCcw);
  iconSvgSyncWait.setAttribute("width", "100");
  iconSvgSyncWait.setAttribute("height", "100");
  const iconSvgSyncRunning = createElement(RefreshCcw);
  iconSvgSyncRunning.setAttribute("width", "100");
  iconSvgSyncRunning.setAttribute("height", "100");
  const iconSvgLogs = createElement(FileText);
  iconSvgLogs.setAttribute("width", "100");
  iconSvgLogs.setAttribute("height", "100");
  const res = {
    iconSvgSyncWait: iconSvgSyncWait.outerHTML,
    iconSvgSyncRunning: iconSvgSyncRunning.outerHTML,
    iconSvgLogs: iconSvgLogs.outerHTML,
  };

  iconSvgSyncWait.empty();
  iconSvgSyncRunning.empty();
  iconSvgLogs.empty();
  return res;
};

const getStatusBarShortMsgFromSyncSource = (
  t: (x: TransItemType, vars?: any) => string,
  s: SyncTriggerSourceType | undefined
) => {
  if (s === undefined) {
    return "";
  }
  switch (s) {
    case "manual":
      return t("statusbar_sync_source_manual");
    case "dry":
      return t("statusbar_sync_source_dry");
    case "auto":
      return t("statusbar_sync_source_auto");
    case "auto_once_init":
      return t("statusbar_sync_source_auto_once_init");
    default:
      throw Error(`no translate for ${s}`);
  }
};

export class MynaSyncPlugin extends Plugin {
  settings!: MynaSyncPluginSettings;
  db!: InternalDBs;
  isSyncing!: boolean;
  statusBarItem?: HTMLElement;
  statusBarElement?: HTMLSpanElement;
  private statusBarIntervalID?: number;
  currLogLevel!: string;
  currSyncMsg?: string;
  syncRibbon?: HTMLElement;
  autoRunIntervalID?: number;
  editSyncDebounceTimerID?: number;
  hasPendingEditSync = false;
  hasLocalDirtyEventsSinceLastSync = false;
  lastSyncWasShortCircuited = false;
  private suppressVaultEventsUntilMs = 0;
  private lastSyncedVaultState?: {
    endpointUrl: string;
    vaultId: string;
    revision?: number;
    etag?: string;
    localFingerprint?: string;
  };
  i18n!: I18n;
  vaultRandomID!: string;
  debugServerTemp?: string;
  appContainerObserver?: MutationObserver;
  serverMaxFileMB?: number;

  async syncRun(
    triggerSource: SyncTriggerSourceType = "manual",
    options?: { bypassModifyProtection?: boolean }
  ) {
    const conn =
      typeof navigator !== "undefined"
        ? (navigator as unknown as { connection?: NetworkConnectionLike })
            .connection
        : undefined;
    const skipDecision = shouldSkipSyncForPauseOrMetered(
      triggerSource,
      this.settings.syncPaused === true,
      this.settings.pauseOnMeteredNetwork === true,
      conn
    );
    if (skipDecision.skip) {
      if (skipDecision.reason === "paused") {
        this.updatePausedIndicators();
      } else if (skipDecision.reason === "metered") {
        const msg = `Auto-sync skipped on metered/cellular network${
          skipDecision.detail ? ` (${skipDecision.detail})` : ""
        }`;
        if (this.statusBarElement !== undefined) {
          this.statusBarElement.setAttribute("aria-label", msg);
        }
      }
      return;
    }

    let profiler: Profiler | undefined = undefined;
    if (this.settings.profiler?.enable ?? false) {
      profiler = new Profiler(
        undefined,
        this.settings.profiler?.enablePrinting ?? false,
        this.settings.profiler?.recordSize ?? false
      );
    }
    const resolvedSettings = resolveRuntimeSecrets(
      this.app.secretStorage,
      this.settings
    );
    const fsLocal = new FakeFsLocal(
      this.app.vault,
      this.app.vault.configDir,
      this.manifest.id,
      profiler,
      resolvedSettings.deleteToWhere ?? "system",
      resolvedSettings.configSync
    );
    const fsRemote = getClient(
      resolvedSettings,
      this.app.vault.getName(),
      async () => await this.saveSettings()
    );

    if (
      triggerSource === "auto" &&
      !this.hasLocalDirtyEventsSinceLastSync &&
      this.lastSyncedVaultState !== undefined &&
      this.lastSyncedVaultState.localFingerprint ===
        this.computeLocalVaultFingerprint() &&
      fsRemote instanceof FakeFsRemote
    ) {
      const targetVaultId = resolvedSettings.remote.vaultId || "default";
      if (
        this.lastSyncedVaultState.endpointUrl === fsRemote.endpointUrl &&
        this.lastSyncedVaultState.vaultId === targetVaultId
      ) {
        try {
          const state = await fsRemote.getVaultState(
            this.lastSyncedVaultState.etag
          );
          if (
            state.notModified ||
            (state.revision !== undefined &&
              state.revision === this.lastSyncedVaultState.revision)
          ) {
            this.lastSyncWasShortCircuited = true;
            const ts = Date.now();
            await upsertLastSuccessSyncTimeByVault(
              this.db,
              this.vaultRandomID,
              ts
            );
            this.updateLastSyncMsg(triggerSource, "not_syncing", ts, null);
            return;
          }
        } catch (err) {
          console.warn(
            "Lightweight vault state check failed, falling back to full sync:",
            err
          );
        }
      }
    }
    this.lastSyncWasShortCircuited = false;
    const fsEncrypt = new FakeFsEncrypt(
      fsRemote,
      resolvedSettings.password ?? "",
      resolvedSettings.encryptionMethod ?? "openssl-base64"
    );

    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };

    const profileID = this.getCurrProfileID();

    const getProtectError = (
      protectModifyPercentage: number,
      realModifyDeleteCount: number,
      allFilesCount: number
    ) => {
      const percent = ((100 * realModifyDeleteCount) / allFilesCount).toFixed(
        1
      );
      const res = t("syncrun_abort_protectmodifypercentage", {
        protectModifyPercentage,
        realModifyDeleteCount,
        allFilesCount,
        percent,
      });
      return res;
    };

    const getNotice = (
      s: SyncTriggerSourceType,
      msg: string,
      timeout?: number
    ) => {
      if (s === "manual" || s === "dry") {
        new Notice(msg, timeout);
      }
    };

    const notifyFunc = async (s: SyncTriggerSourceType, step: number) => {
      switch (step) {
        case 0:
          if (s === "dry") {
            if (this.settings.currLogLevel === "info") {
              getNotice(s, t("syncrun_shortstep0"));
            } else {
              getNotice(s, t("syncrun_step0"));
            }
          }

          break;

        case 1:
          if (this.settings.currLogLevel === "info") {
            getNotice(s, t("syncrun_shortstep1"));
          } else {
            getNotice(s, t("syncrun_step1"));
          }
          break;

        case 2:
          if (this.settings.currLogLevel === "info") {
            // pass
          } else {
            getNotice(s, t("syncrun_step2"));
          }
          break;

        case 3:
          if (this.settings.currLogLevel === "info") {
            // pass
          } else {
            getNotice(s, t("syncrun_step3"));
          }
          break;

        case 4:
          if (this.settings.currLogLevel === "info") {
            // pass
          } else {
            getNotice(s, t("syncrun_step4"));
          }
          break;

        case 5:
          if (this.settings.currLogLevel === "info") {
            // pass
          } else {
            getNotice(s, t("syncrun_step5"));
          }
          break;

        case 6:
          if (this.settings.currLogLevel === "info") {
            // pass
          } else {
            getNotice(s, t("syncrun_step6"));
          }
          break;

        case 7:
          if (s === "dry") {
            if (this.settings.currLogLevel === "info") {
              getNotice(s, t("syncrun_shortstep2skip"));
            } else {
              getNotice(s, t("syncrun_step7skip"));
            }
          } else {
            if (this.settings.currLogLevel === "info") {
              // pass
            } else {
              getNotice(s, t("syncrun_step7"));
            }
          }
          break;

        case 8:
          if (this.settings.currLogLevel === "info") {
            getNotice(s, t("syncrun_shortstep2"));
          } else {
            getNotice(s, t("syncrun_step8"));
          }
          break;

        default:
          throw Error(`unknown step=${step} for showing notice`);
      }
    };

    const errNotifyFunc = async (s: SyncTriggerSourceType, error: Error) => {
      console.error(error);
      if (error instanceof ProtectModifyAbortError) {
        if (s === "manual") {
          new ProtectModifyAbortModal(this.app, this, error).open();
        } else {
          new Notice(error.message, 10 * 1000);
        }
        return;
      }
      const translated = translateCryptoError(error);
      if (translated !== null) {
        getNotice(s, `${translated.title}: ${translated.message}`, 10 * 1000);
        new SyncCryptoErrorModal(this.app, this, translated).open();
        return;
      }
      if (error instanceof AggregateError) {
        for (const e of error.errors) {
          getNotice(s, e.message, 10 * 1000);
        }
      } else {
        getNotice(s, error?.message ?? "error while sync", 10 * 1000);
      }
    };

    const ribboonFunc = async (s: SyncTriggerSourceType, step: number) => {
      if (step === 1) {
        if (this.syncRibbon !== undefined) {
          setIcon(this.syncRibbon, iconNameSyncRunning);
          this.syncRibbon.setAttribute(
            "aria-label",
            t("syncrun_syncingribbon", {
              pluginName: this.manifest.name,
              triggerSource: s,
            })
          );
        }
      } else if (step === 8) {
        // last step
        if (this.syncRibbon !== undefined) {
          setIcon(this.syncRibbon, iconNameSyncWait);
          const originLabel =
            this.settings.syncPaused === true
              ? "Sync paused"
              : `${this.manifest.name}`;
          this.syncRibbon.setAttribute("aria-label", originLabel);
        }
      }
    };

    const statusBarFunc = async (
      s: SyncTriggerSourceType,
      step: number,
      everythingOk: boolean
    ) => {
      if (step === 1) {
        // change status to "syncing..." on statusbar
        this.updateLastSyncMsg(s, "syncing", -1, -1);
      } else if (s === "dry" && step === 8) {
        // Dry run must not mutate lastSuccessSyncMillis or lastFailedSyncMillis in localdb.
        this.updateLastSyncMsg(s, "not_syncing", null, null);
      } else if (step === 8 && everythingOk) {
        const ts = Date.now();
        await upsertLastSuccessSyncTimeByVault(this.db, this.vaultRandomID, ts);
        this.updateLastSyncMsg(s, "not_syncing", ts, null); // hack: 'not_syncing'
      } else if (s !== "dry" && !everythingOk) {
        const ts = Date.now();
        await upsertLastFailedSyncTimeByVault(this.db, this.vaultRandomID, ts);
        this.updateLastSyncMsg(s, "not_syncing", null, ts);
      }
    };

    const markIsSyncingFunc = async (isSyncing: boolean) => {
      this.isSyncing = isSyncing;
      if (!isSyncing) {
        this.suppressVaultEventsUntilMs = Date.now() + 300;
      }
    };

    const callbackSyncProcess = async (
      s: SyncTriggerSourceType,
      realCounter: number,
      realTotalCount: number,
      pathName: string,
      decision: string
    ) => {
      this.setCurrSyncMsg(
        t,
        s,
        realCounter,
        realTotalCount,
        pathName,
        decision,
        triggerSource
      );
    };

    if (this.isSyncing) {
      getNotice(
        triggerSource,
        t("syncrun_alreadyrunning", {
          pluginName: this.manifest.name,
          syncStatus: "running",
          newTriggerSource: triggerSource,
        })
      );

      if (this.currSyncMsg !== undefined && this.currSyncMsg !== "") {
        getNotice(triggerSource, this.currSyncMsg);
      }
      return;
    }

    const configSaver = async () => await this.saveSettings();
    const syncStartedAt = Date.now();

    const syncRes = await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      profiler,
      this.db,
      triggerSource,
      profileID,
      this.vaultRandomID,
      this.app.vault.configDir,
      resolvedSettings,
      this.manifest.version,
      configSaver,
      getProtectError,
      markIsSyncingFunc,
      notifyFunc,
      errNotifyFunc,
      ribboonFunc,
      statusBarFunc,
      callbackSyncProcess,
      {
        isWin: Platform.isWin,
        isMacOS: Platform.isMacOS,
        isIosApp: Platform.isIosApp,
      },
      options?.bypassModifyProtection ?? false
    );
    if (syncRes.serverMaxFileMB !== undefined) {
      this.serverMaxFileMB = syncRes.serverMaxFileMB;
    }
    if (
      syncRes.skippedTooLargeFiles.length > 0 &&
      syncRes.serverMaxFileMB !== undefined &&
      syncRes.serverMaxFileMB > 0
    ) {
      const preview = syncRes.skippedTooLargeFiles.slice(0, 3).join(", ");
      const extra =
        syncRes.skippedTooLargeFiles.length > 3
          ? ` (+${syncRes.skippedTooLargeFiles.length - 3} more)`
          : "";
      new Notice(
        `Skipped ${syncRes.skippedTooLargeFiles.length} file(s) exceeding server limit (${syncRes.serverMaxFileMB} MB): ${preview}${extra}`,
        10 * 1000
      );
    }
    if (syncRes.skippedIncompatiblePaths.length > 0) {
      const preview = syncRes.skippedIncompatiblePaths
        .slice(0, 3)
        .map((s) => `${s.path} (${s.reason})`)
        .join(", ");
      const extra =
        syncRes.skippedIncompatiblePaths.length > 3
          ? ` (+${syncRes.skippedIncompatiblePaths.length - 3} more)`
          : "";
      new Notice(
        `Skipped ${syncRes.skippedIncompatiblePaths.length} incompatible remote file(s): ${preview}${extra}. Rename them on the originating device to sync.`,
        12 * 1000
      );
    }
    if (syncRes.conflictCopyCount > 0) {
      new Notice(
        t("syncrun_conflict_copies_created", {
          count: `${syncRes.conflictCopyCount}`,
        }),
        8 * 1000
      );
    }

    fsEncrypt.closeResources();
    (profiler as Profiler | undefined)?.clear();

    if (syncRes.everythingOk && triggerSource !== "dry") {
      this.hasLocalDirtyEventsSinceLastSync = false;
      this.suppressVaultEventsUntilMs = Date.now() + 300;
      if (fsRemote instanceof FakeFsRemote) {
        try {
          const state = await fsRemote.getVaultState();
          if (state.revision !== undefined) {
            this.lastSyncedVaultState = {
              endpointUrl: fsRemote.endpointUrl,
              vaultId: state.vaultId,
              revision: state.revision,
              etag: state.etag,
              localFingerprint: this.computeLocalVaultFingerprint(),
            };
          }
        } catch (err) {
          console.warn("Failed to refresh vault revision state:", err);
        }
      }
    }

    if (triggerSource !== "dry") {
      const durationMs = Date.now() - syncStartedAt;
      const status = syncRes.everythingOk
        ? "success"
        : syncRes.syncError instanceof ProtectModifyAbortError
          ? "aborted"
          : "failed";
      const entry = buildSyncActivityEntry({
        id: `${syncStartedAt}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: Date.now(),
        triggerSource,
        status,
        durationMs,
        syncPlan: syncRes.syncPlan,
        conflictCopyCount: syncRes.conflictCopyCount,
        errorMessage: syncRes.syncError?.message,
        knownSecrets: [
          resolvedSettings.remote.authToken ?? "",
          resolvedSettings.password ?? "",
        ],
      });
      await recordSyncActivityEntry(this.db, this.vaultRandomID, entry);
    }

    if (
      triggerSource === "dry" &&
      syncRes.everythingOk &&
      syncRes.syncPlan !== undefined
    ) {
      const computedPlan = syncRes.syncPlan;
      new SyncPreviewModal(this.app, computedPlan, {
        onSyncNow: () => {
          void this.syncRun("manual");
        },
        onExportJson: async () => {
          await exportSingleSyncPlanToFile(this.app.vault, computedPlan);
          new Notice(t("settings_syncplans_notice"));
        },
      }).open();
    }
  }

  async onload() {
    console.info(`loading plugin ${this.manifest.id}`);

    const { iconSvgSyncWait, iconSvgSyncRunning, iconSvgLogs } = getIconSvg();

    addIcon(iconNameSyncWait, iconSvgSyncWait);
    addIcon(iconNameSyncRunning, iconSvgSyncRunning);
    addIcon(iconNameLogs, iconSvgLogs);

    this.currSyncMsg = "";
    this.isSyncing = false;

    await this.loadSettings();

    // MUST after loadSettings and before prepareDB
    const profileID: string = this.getCurrProfileID();

    // lang should be load early, but after settings
    this.i18n = new I18n(this.settings.lang!, async (lang: LangTypeAndAuto) => {
      this.settings.lang = lang;
      await this.saveSettings();
    });
    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };

    // MUST before prepareDB()
    // And, it's also possible to be an empty string,
    // which means the vaultRandomID is read from db later!
    const vaultRandomIDFromOldConfigFile =
      await this.getVaultRandomIDFromOldConfigFile();

    // no need to await this
    this.tryToAddIgnoreFile();

    const vaultBasePath = this.getVaultBasePath();

    try {
      await this.prepareDBAndVaultRandomID(
        vaultBasePath,
        vaultRandomIDFromOldConfigFile,
        profileID
      );
    } catch (err: any) {
      new Notice(
        err?.message ?? "error of prepareDBAndVaultRandomID",
        10 * 1000
      );
      throw err;
    }

    // must AFTER preparing DB
    this.enableAutoClearOutputToDBHistIfSet();

    // must AFTER preparing DB
    this.enableAutoClearSyncPlanHist();

    this.syncRibbon = this.addRibbonIcon(
      iconNameSyncWait,
      `${this.manifest.name}`,
      async () => this.syncRun("manual")
    );

    this.enableMobileStatusBarIfSet();

    // Create Status Bar Item
    this.setStatusBarVisible(this.settings.enableStatusBarInfo === true);
    this.updatePausedIndicators();

    this.addCommand({
      id: "start-sync",
      name: t("command_startsync"),
      icon: iconNameSyncWait,
      callback: async () => {
        this.syncRun("manual");
      },
    });

    this.addCommand({
      id: "start-sync-dry-run",
      name: t("command_drynrun"),
      icon: iconNameSyncWait,
      callback: async () => {
        this.syncRun("dry");
      },
    });

    this.addCommand({
      id: "view-sync-activity-log",
      name: "View sync activity log",
      icon: iconNameLogs,
      callback: () => {
        this.openSyncActivityModal();
      },
    });

    this.addCommand({
      id: "toggle-pause-auto-sync",
      name: "Pause / Resume auto-sync",
      icon: iconNameSyncWait,
      callback: async () => {
        await this.toggleSyncPaused();
      },
    });

    this.addCommand({
      id: "toggle-sync-on-edit",
      name: "Toggle Sync on Edit",
      icon: iconNameSyncWait,
      callback: async () => {
        await this.toggleSyncOnEdit();
      },
    });

    this.addCommand({
      id: "view-remote-version-history",
      name: "View Remote Version History",
      icon: iconNameLogs,
      callback: () => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) {
          new Notice("Open a note first to view its remote version history.");
          return;
        }
        new RemoteVersionHistoryModal(this.app, this, activeFile.path).open();
      },
    });

    this.addCommand({
      id: "open-remote-trash",
      name: "Open Remote Trash",
      icon: iconNameLogs,
      callback: () => {
        new RemoteTrashModal(this.app, this).open();
      },
    });

    this.registerObsidianProtocolHandler(SETUP_PROTOCOL_ACTION, (params) => {
      this.handleSetupProtocol(params);
    });

    this.addSettingTab(new MynaSyncSettingTab(this.app, this));

    this.enableCheckingFileStat();
    this.enableVersionHistoryFileMenu();

    this.enableAutoSyncIfSet();
    this.enableInitSyncIfSet();
    this.enableSyncOnEditListeners();

    // record current plugin version
    await upsertPluginVersionByVault(
      this.db,
      this.vaultRandomID,
      this.manifest.version
    );
  }

  async onunload() {
    console.info(`unloading plugin ${this.manifest.id}`);
    this.cancelPendingEditSync();
    this.syncRibbon = undefined;
    if (this.appContainerObserver !== undefined) {
      this.appContainerObserver.disconnect();
      this.appContainerObserver = undefined;
    }
  }

  async loadSettings() {
    const rawData = (await this.loadData()) as Record<string, unknown> | null;
    this.settings = Object.assign({}, cloneDeep(DEFAULT_SETTINGS), rawData);

    if (rawData?.pathFilterSyntax === undefined) {
      const hasLegacyIgnore =
        Array.isArray(rawData?.ignorePaths) && rawData.ignorePaths.length > 0;
      const hasLegacyAllow =
        Array.isArray(rawData?.onlyAllowPaths) &&
        rawData.onlyAllowPaths.length > 0;
      this.settings.pathFilterSyntax =
        hasLegacyIgnore || hasLegacyAllow ? "regex" : "glob";
    }

    this.settings.serviceType = "myna";
    delete (this.settings as unknown as Record<string, unknown>).s3;

    if (this.settings.remote === undefined || this.settings.remote === null) {
      this.settings.remote = cloneDeep(DEFAULT_REMOTE_CONFIG);
    }
    if (this.settings.remote.endpointUrl === undefined) {
      this.settings.remote.endpointUrl = DEFAULT_REMOTE_CONFIG.endpointUrl;
    }
    if (this.settings.remote.authTokenSecretId === undefined) {
      this.settings.remote.authTokenSecretId =
        DEFAULT_REMOTE_CONFIG.authTokenSecretId;
    }
    if (this.settings.remote.vaultId === undefined) {
      this.settings.remote.vaultId = DEFAULT_REMOTE_CONFIG.vaultId;
    }
    delete this.settings.remote.authToken;
    if (this.settings.passwordSecretId === undefined) {
      this.settings.passwordSecretId = "";
    }
    delete this.settings.password;
    if (this.settings.ignorePaths === undefined) {
      this.settings.ignorePaths = [];
    }
    if (this.settings.onlyAllowPaths === undefined) {
      this.settings.onlyAllowPaths = [];
    }
    if (this.settings.enableStatusBarInfo === undefined) {
      this.settings.enableStatusBarInfo = true;
    }
    if (this.settings.deleteToWhere === undefined) {
      this.settings.deleteToWhere = "system";
    }
    this.settings.logToDB = false; // deprecated as of 20240113

    if (this.settings.conflictAction === undefined) {
      this.settings.conflictAction = "keep_both";
    }
    if (this.settings.howToCleanEmptyFolder === undefined) {
      this.settings.howToCleanEmptyFolder = "clean_both";
    }
    if (this.settings.protectModifyPercentage === undefined) {
      this.settings.protectModifyPercentage = 50;
    }
    if (this.settings.syncDirection === undefined) {
      this.settings.syncDirection = "bidirectional";
    }

    if (this.settings.enableMobileStatusBar === undefined) {
      this.settings.enableMobileStatusBar = false;
    }

    if (
      this.settings.encryptionMethod === undefined ||
      this.settings.encryptionMethod === "unknown"
    ) {
      this.settings.encryptionMethod = "openssl-base64";
    }

    if (this.settings.syncPaused === undefined) {
      this.settings.syncPaused = false;
    }
    if (this.settings.syncOnEditEnabled === undefined) {
      this.settings.syncOnEditEnabled = false;
    }
    if (
      this.settings.syncOnEditDelayMs === undefined ||
      !Number.isFinite(this.settings.syncOnEditDelayMs) ||
      this.settings.syncOnEditDelayMs <= 0
    ) {
      this.settings.syncOnEditDelayMs = 15000;
    }
    if (this.settings.pauseOnMeteredNetwork === undefined) {
      this.settings.pauseOnMeteredNetwork = false;
    }
    if (this.settings.configSync === undefined) {
      this.settings.configSync = {
        appearanceAndThemes: false,
        hotkeysAndCoreSettings: false,
        bookmarks: false,
        communityPlugins: false,
      };
    } else {
      this.settings.configSync.appearanceAndThemes ??= false;
      this.settings.configSync.hotkeysAndCoreSettings ??= false;
      this.settings.configSync.bookmarks ??= false;
      this.settings.configSync.communityPlugins ??= false;
    }
    if (this.settings.profiler === undefined) {
      this.settings.profiler = cloneDeep(DEFAULT_PROFILER_CONFIG);
    }
    if (this.settings.profiler.enable === undefined) {
      this.settings.profiler.enable = false;
    }
    if (this.settings.profiler.enablePrinting === undefined) {
      this.settings.profiler.enablePrinting = false;
    }
    if (this.settings.profiler.recordSize === undefined) {
      this.settings.profiler.recordSize = false;
    }

    await this.saveSettings();
  }

  async saveSettings() {
    await this.saveData(sanitizeSettingsForSave(this.settings));
  }

  /**
   * After 202403 the data should be of profile based.
   */
  getCurrProfileID() {
    if (this.settings.serviceType !== undefined) {
      return `${this.settings.serviceType}-default-1`;
    } else {
      throw Error("unknown serviceType in the setting!");
    }
  }

  async getVaultRandomIDFromOldConfigFile() {
    let vaultRandomID = "";
    if (this.settings.vaultRandomID !== undefined) {
      // In old version, the vault id is saved in data.json
      // But we want to store it in localForage later
      if (this.settings.vaultRandomID !== "") {
        // a real string was assigned before
        vaultRandomID = this.settings.vaultRandomID;
      }
      console.debug("vaultRandomID is no longer saved in data.json");
      delete this.settings.vaultRandomID;
      await this.saveSettings();
    }
    return vaultRandomID;
  }

  async trash(x: string) {
    if (this.settings.deleteToWhere === "obsidian") {
      await this.app.vault.adapter.trashLocal(x);
    } else {
      // "system"
      if (!(await this.app.vault.adapter.trashSystem(x))) {
        await this.app.vault.adapter.trashLocal(x);
      }
    }
  }

  getVaultBasePath() {
    if (this.app.vault.adapter instanceof FileSystemAdapter) {
      // in desktop
      return this.app.vault.adapter.getBasePath().split("?")[0];
    } else {
      // in mobile
      return this.app.vault.adapter.getResourcePath("").split("?")[0];
    }
  }

  async prepareDBAndVaultRandomID(
    vaultBasePath: string,
    vaultRandomIDFromOldConfigFile: string,
    profileID: string
  ) {
    const { db, vaultRandomID } = await prepareDBs(
      vaultBasePath,
      vaultRandomIDFromOldConfigFile,
      profileID
    );
    this.db = db;
    this.vaultRandomID = vaultRandomID;
  }

  /**
   * Clear any active auto-sync interval and schedule a new one when `intervalMs > 0`.
   */
  rescheduleAutoSync(intervalMs: number) {
    if (this.autoRunIntervalID !== undefined) {
      window.clearInterval(this.autoRunIntervalID);
      this.autoRunIntervalID = undefined;
    }
    if (intervalMs > 0) {
      const intervalID = window.setInterval(() => {
        this.syncRun("auto");
      }, intervalMs);
      this.autoRunIntervalID = intervalID;
      this.registerInterval(intervalID);
    }
  }

  cancelPendingEditSync() {
    if (this.editSyncDebounceTimerID !== undefined) {
      window.clearTimeout(this.editSyncDebounceTimerID);
      this.editSyncDebounceTimerID = undefined;
    }
    this.hasPendingEditSync = false;
  }

  onSyncOnEditSettingsChanged() {
    if (this.settings.syncOnEditEnabled !== true) {
      this.cancelPendingEditSync();
      return;
    }
    if (this.hasPendingEditSync) {
      this.scheduleEditSyncDebounce();
    }
  }

  async toggleSyncOnEdit() {
    this.settings.syncOnEditEnabled = !(
      this.settings.syncOnEditEnabled === true
    );
    await this.saveSettings();
    this.onSyncOnEditSettingsChanged();
    new Notice(
      this.settings.syncOnEditEnabled
        ? "Sync on edit enabled"
        : "Sync on edit disabled"
    );
  }

  private computeLocalVaultFingerprint(): string {
    const files = this.app?.vault?.getFiles?.() ?? [];
    return files
      .map((f) => `${f.path}:${f.stat?.mtime ?? 0}:${f.stat?.size ?? 0}`)
      .sort()
      .join("|");
  }

  private shouldIgnoreEditPath(filePath: string): boolean {
    const res = checkIsSkipItemOrNotByName(
      filePath,
      this.settings.syncUnderscoreItems ?? false,
      this.app.vault.configDir,
      this.settings.ignorePaths ?? [],
      this.settings.onlyAllowPaths ?? [],
      this.settings.pathFilterSyntax ?? "glob",
      this.settings.configSync
    );
    return res.finalIsIgnored;
  }

  handleVaultEditEvent(filePath: string) {
    if (this.isSyncing || Date.now() < this.suppressVaultEventsUntilMs) {
      return;
    }
    if (this.shouldIgnoreEditPath(filePath)) {
      return;
    }
    this.hasLocalDirtyEventsSinceLastSync = true;
    if (this.settings.syncOnEditEnabled !== true) {
      return;
    }
    this.scheduleEditSyncDebounce();
  }

  private scheduleEditSyncDebounce() {
    if (this.editSyncDebounceTimerID !== undefined) {
      window.clearTimeout(this.editSyncDebounceTimerID);
      this.editSyncDebounceTimerID = undefined;
    }
    this.hasPendingEditSync = true;
    const delayMs =
      this.settings.syncOnEditDelayMs !== undefined &&
      this.settings.syncOnEditDelayMs > 0
        ? this.settings.syncOnEditDelayMs
        : 15000;
    this.editSyncDebounceTimerID = window.setTimeout(() => {
      this.editSyncDebounceTimerID = undefined;
      void this.triggerEditSync();
    }, delayMs);
  }

  private async triggerEditSync() {
    if (this.settings.syncOnEditEnabled !== true) {
      this.hasPendingEditSync = false;
      return;
    }
    if (this.isSyncing) {
      // Wait for the active sync to finish and retry on next debounce window.
      this.scheduleEditSyncDebounce();
      return;
    }
    this.hasPendingEditSync = false;
    await this.syncRun("auto");
  }

  async flushPendingEditSync() {
    if (
      this.settings.syncOnEditEnabled !== true ||
      this.settings.syncPaused === true ||
      this.isSyncing
    ) {
      return;
    }
    if (!this.hasPendingEditSync && !this.hasLocalDirtyEventsSinceLastSync) {
      return;
    }
    this.cancelPendingEditSync();
    await this.syncRun("auto");
  }

  enableSyncOnEditListeners() {
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          this.handleVaultEditEvent(file.path);
        })
      );
      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          this.handleVaultEditEvent(file.path);
        })
      );
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          this.handleVaultEditEvent(file.path);
        })
      );
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          this.handleVaultEditEvent(oldPath);
          this.handleVaultEditEvent(file.path);
        })
      );
      this.registerDomEvent(document, "visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          void this.flushPendingEditSync();
        }
      });
    });
  }

  enableAutoSyncIfSet() {
    const intervalMs = this.settings.autoRunEveryMilliseconds;
    if (intervalMs !== undefined && intervalMs !== null && intervalMs > 0) {
      this.app.workspace.onLayoutReady(() => {
        this.rescheduleAutoSync(intervalMs);
      });
    }
  }

  enableInitSyncIfSet() {
    if (
      this.settings.initRunAfterMilliseconds !== undefined &&
      this.settings.initRunAfterMilliseconds !== null &&
      this.settings.initRunAfterMilliseconds > 0
    ) {
      this.app.workspace.onLayoutReady(() => {
        window.setTimeout(() => {
          this.syncRun("auto_once_init");
        }, this.settings.initRunAfterMilliseconds);
      });
    }
  }

  enableMobileStatusBarIfSet() {
    this.app.workspace.onLayoutReady(() => {
      if (Platform.isMobile && this.settings.enableMobileStatusBar) {
        this.appContainerObserver = changeMobileStatusBar("enable");
      }
    });
  }

  enableVersionHistoryFileMenu() {
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.workspace.on("file-menu", (menu, file) => {
          if (file instanceof TFolder) {
            return;
          }
          menu.addItem((item) => {
            item
              .setTitle("View Remote Version History")
              .setIcon("history")
              .onClick(() => {
                new RemoteVersionHistoryModal(this.app, this, file.path).open();
              });
          });
        })
      );
    });
  }

  enableCheckingFileStat() {
    this.app.workspace.onLayoutReady(() => {
      const t = (x: TransItemType, vars?: any) => {
        return this.i18n.t(x, vars);
      };
      this.registerEvent(
        this.app.workspace.on("file-menu", (menu, file) => {
          if (this.settings.currLogLevel !== "debug") {
            return;
          }
          if (file instanceof TFolder) {
            // folder not supported yet
            return;
          }

          menu.addItem((item) => {
            item
              .setTitle(t("menu_check_file_stat"))
              .setIcon("file-cog")
              .onClick(async () => {
                const filePath = file.path;
                const fsLocal = new FakeFsLocal(
                  this.app.vault,
                  this.app.vault.configDir,
                  this.manifest.id,
                  undefined,
                  this.settings.deleteToWhere ?? "system"
                );
                const s = await fsLocal.stat(filePath);
                new Notice(JSON.stringify(s, null, 2), 10000);
              });
          });
        })
      );
    });
  }

  /**
   * Show or hide the status bar indicator immediately without reloading,
   * managing its click handler and 30s refresh interval without leaks.
   */
  setStatusBarVisible(visible: boolean): void {
    const canShowOnPlatform =
      !Platform.isMobile ||
      (Platform.isMobile && Boolean(this.settings.enableMobileStatusBar));

    if (!visible || !canShowOnPlatform) {
      if (this.statusBarIntervalID !== undefined) {
        window.clearInterval(this.statusBarIntervalID);
        this.statusBarIntervalID = undefined;
      }
      if (this.statusBarItem !== undefined) {
        this.statusBarItem.remove();
        this.statusBarItem = undefined;
      }
      this.statusBarElement = undefined;
      return;
    }

    if (this.statusBarItem === undefined) {
      const statusBarItem = this.addStatusBarItem();
      statusBarItem.addClass("mod-clickable");
      statusBarItem.addClass("myna-sync-status-bar-item");
      statusBarItem.addEventListener("click", () => {
        void this.syncRun("manual");
      });
      statusBarItem.addEventListener("contextmenu", (evt) => {
        const menu = new Menu();
        menu.addItem((item) =>
          item
            .setTitle("Sync Now")
            .setIcon(iconNameSyncWait)
            .onClick(() => {
              void this.syncRun("manual");
            })
        );
        menu.addItem((item) =>
          item
            .setTitle("View Activity Log")
            .setIcon(iconNameLogs)
            .onClick(() => {
              this.openSyncActivityModal();
            })
        );
        menu.addItem((item) =>
          item
            .setTitle(
              this.settings.syncPaused === true
                ? "Resume Auto-Sync"
                : "Pause Auto-Sync"
            )
            .setIcon(iconNameSyncWait)
            .onClick(() => {
              void this.toggleSyncPaused();
            })
        );
        menu.showAtMouseEvent(evt);
      });
      const span = statusBarItem.createEl("span");
      span.setAttribute("data-tooltip-position", "top");
      this.statusBarItem = statusBarItem;
      this.statusBarElement = span;
    }

    if (!this.isSyncing && this.db) {
      void Promise.all([
        getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
        getLastFailedSyncTimeByVault(this.db, this.vaultRandomID),
      ]).then(([lastSuccess, lastFailed]) => {
        if (!this.isSyncing && this.statusBarElement !== undefined) {
          this.updateLastSyncMsg(
            undefined,
            "not_syncing",
            lastSuccess,
            lastFailed
          );
        }
      });
    }

    if (this.statusBarIntervalID === undefined) {
      const id = window.setInterval(async () => {
        if (!this.isSyncing && this.db) {
          this.updateLastSyncMsg(
            undefined,
            "not_syncing",
            await getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
            await getLastFailedSyncTimeByVault(this.db, this.vaultRandomID)
          );
        }
      }, 1000 * 30);
      this.statusBarIntervalID = id;
      this.registerInterval(id);
    }
  }

  setCurrSyncMsg(
    t: (x: TransItemType, vars?: any) => string,
    s: SyncTriggerSourceType,
    i: number,
    totalCount: number,
    pathName: string,
    decision: string,
    triggerSource: SyncTriggerSourceType
  ) {
    const L = `${totalCount}`.length;
    const iStr = `${i}`.padStart(L, "0");
    const prefix = getStatusBarShortMsgFromSyncSource(t, s);
    const shortMsg = prefix + `Syncing ${iStr}/${totalCount}`;
    const longMsg =
      prefix +
      `Syncing progress=${iStr}/${totalCount},decision=${decision},path=${pathName},source=${triggerSource}`;
    this.currSyncMsg = longMsg;

    if (this.statusBarElement !== undefined) {
      this.statusBarElement.setText(shortMsg);
      this.statusBarElement.setAttribute("aria-label", longMsg);
    }
  }

  updateLastSyncMsg(
    s: SyncTriggerSourceType | undefined,
    syncStatus: "not_syncing" | "syncing",
    lastSuccessSyncMillis: number | null | undefined,
    lastFailedSyncMillis: number | null | undefined
  ) {
    if (this.statusBarElement === undefined) return;

    const t = (x: TransItemType, vars?: any) => {
      return this.i18n.t(x, vars);
    };

    let lastSyncMsg = t("statusbar_lastsync_never");
    let lastSyncLabelMsg = t("statusbar_lastsync_never_label");

    const inputTs = Math.max(
      lastSuccessSyncMillis ?? -999,
      lastFailedSyncMillis ?? -999
    );
    const isSuccess =
      (lastSuccessSyncMillis ?? -999) >= (lastFailedSyncMillis ?? -999);

    if (syncStatus === "syncing") {
      lastSyncMsg =
        getStatusBarShortMsgFromSyncSource(t, s!) + t("statusbar_syncing");
    } else if (inputTs > 0) {
      let prefix = "";
      if (isSuccess) {
        prefix = t("statusbar_sync_status_prefix_success");
      } else {
        prefix = t("statusbar_sync_status_prefix_failed");
      }

      const deltaTime = Date.now() - inputTs;
      // create human readable time
      const years = Math.floor(deltaTime / 31556952000);
      const months = Math.floor(deltaTime / 2629746000);
      const weeks = Math.floor(deltaTime / 604800000);
      const days = Math.floor(deltaTime / 86400000);
      const hours = Math.floor(deltaTime / 3600000);
      const minutes = Math.floor(deltaTime / 60000);
      const seconds = Math.floor(deltaTime / 1000);
      let timeText = "";
      if (years > 0) {
        timeText = t("statusbar_time_years", { time: years });
      } else if (months > 0) {
        timeText = t("statusbar_time_months", { time: months });
      } else if (weeks > 0) {
        timeText = t("statusbar_time_weeks", { time: weeks });
      } else if (days > 0) {
        timeText = t("statusbar_time_days", { time: days });
      } else if (hours > 0) {
        timeText = t("statusbar_time_hours", { time: hours });
      } else if (minutes > 0) {
        timeText = t("statusbar_time_minutes", { time: minutes });
      } else if (seconds > 30) {
        timeText = t("statusbar_time_lessminute");
      } else {
        timeText = t("statusbar_time_now");
      }
      const dateText = new Date(inputTs).toLocaleTimeString(
        navigator.language,
        {
          weekday: "long",
          year: "numeric",
          month: "long",
          day: "numeric",
        }
      );

      lastSyncMsg = prefix + timeText;
      lastSyncLabelMsg =
        prefix + t("statusbar_lastsync_label", { date: dateText });
    } else {
      // TODO: no idea what happened.
    }

    if (syncStatus !== "syncing" && this.settings.syncPaused === true) {
      lastSyncMsg = "Sync paused";
      lastSyncLabelMsg =
        "Sync paused (auto-sync disabled; click to sync manually)";
    }

    this.statusBarElement.setText(lastSyncMsg);
    this.statusBarElement.setAttribute("aria-label", lastSyncLabelMsg);
  }

  updatePausedIndicators() {
    const isPaused = this.settings?.syncPaused === true;
    if (this.syncRibbon !== undefined) {
      this.syncRibbon.setAttribute(
        "aria-label",
        isPaused ? "Sync paused" : `${this.manifest.name}`
      );
    }
    if (this.statusBarElement !== undefined && !this.isSyncing) {
      if (isPaused) {
        this.statusBarElement.setText("Sync paused");
        this.statusBarElement.setAttribute(
          "aria-label",
          "Sync paused (auto-sync disabled; click to sync manually)"
        );
      } else if (this.db) {
        void Promise.all([
          getLastSuccessSyncTimeByVault(this.db, this.vaultRandomID),
          getLastFailedSyncTimeByVault(this.db, this.vaultRandomID),
        ]).then(([lastSuccess, lastFailed]) => {
          if (!this.isSyncing) {
            this.updateLastSyncMsg(
              undefined,
              "not_syncing",
              lastSuccess,
              lastFailed
            );
          }
        });
      }
    }
  }

  async toggleSyncPaused() {
    this.settings.syncPaused = !(this.settings.syncPaused === true);
    await this.saveSettings();
    this.updatePausedIndicators();
    new Notice(
      this.settings.syncPaused
        ? "Auto-sync paused. Manual sync remains available."
        : "Auto-sync resumed."
    );
  }

  /**
   * Because data.json contains sensitive information,
   * We usually want to ignore it in the version control.
   * However, if there's already an ignore file (even empty),
   * we respect the existing configure and not add any modifications.
   * @returns
   */
  async tryToAddIgnoreFile() {
    const pluginConfigDir =
      this.manifest.dir ||
      `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    const pluginConfigDirExists =
      await this.app.vault.adapter.exists(pluginConfigDir);
    if (!pluginConfigDirExists) {
      // what happened?
      return;
    }
    const ignoreFile = `${pluginConfigDir}/.gitignore`;
    const ignoreFileExists = await this.app.vault.adapter.exists(ignoreFile);

    const contentText = "data.json\n";

    try {
      if (!ignoreFileExists) {
        // not exists, directly create
        // no need to await
        this.app.vault.adapter.write(ignoreFile, contentText);
      }
    } catch (error) {
      // just skip
    }
  }

  handleSetupProtocol(params: Record<string, string | undefined>) {
    const parsed = parseSetupDeepLinkParams(params);
    if (!parsed.valid) {
      new Notice(`Invalid Myna-Sync setup link: ${parsed.error}`, 8000);
      return;
    }
    const payload = parsed.payload;
    new ConfirmDeviceSetupModal(this.app, payload, async () => {
      await applyDeviceSetupSecretsAndSettings(
        this.app.secretStorage,
        this.settings,
        payload
      );
      await this.saveSettings();

      const resolved = resolveRuntimeSecrets(
        this.app.secretStorage,
        this.settings
      );
      const client = new FakeFsRemote(resolved.remote);
      const ok = await client.checkConnect();
      if (ok) {
        new Notice(
          `Connected to Myna-Sync vault "${payload.vaultId}" (${payload.endpointUrl}).`
        );
      } else {
        new Notice(
          "Saved Myna-Sync setup, but connectivity check failed. Please verify server status.",
          8000
        );
      }
    }).open();
  }

  openSyncActivityModal() {
    new SyncActivityModal(this.app, this.db, this.vaultRandomID, {
      onSyncNow: async () => {
        await this.syncRun("manual");
      },
      getKnownSecrets: async () => {
        try {
          const resolved = resolveRuntimeSecrets(
            this.app.secretStorage,
            this.settings
          );
          return [
            resolved.remote.authToken ?? "",
            resolved.password ?? "",
          ].filter(Boolean);
        } catch {
          return [];
        }
      },
    }).open();
  }

  enableAutoClearOutputToDBHistIfSet() {
    const initClearOutputToDBHistAfterMilliseconds = 1000 * 30;

    this.app.workspace.onLayoutReady(() => {
      // init run
      window.setTimeout(() => {
        clearAllLoggerOutputRecords(this.db);
      }, initClearOutputToDBHistAfterMilliseconds);
    });
  }

  enableAutoClearSyncPlanHist() {
    const initClearSyncPlanHistAfterMilliseconds = 1000 * 45;
    const autoClearSyncPlanHistAfterMilliseconds = 1000 * 60 * 5;

    this.app.workspace.onLayoutReady(() => {
      // init run
      window.setTimeout(() => {
        clearExpiredSyncPlanRecords(this.db);
      }, initClearSyncPlanHistAfterMilliseconds);

      // scheduled run
      const intervalID = window.setInterval(() => {
        clearExpiredSyncPlanRecords(this.db);
      }, autoClearSyncPlanHistAfterMilliseconds);
      this.registerInterval(intervalID);
    });
  }
}

export default MynaSyncPlugin;
