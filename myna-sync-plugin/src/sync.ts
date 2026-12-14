// biome-ignore lint/suspicious/noShadowRestrictedNames: <explanation>
import AggregateError from "aggregate-error";
import PQueue from "p-queue";
import type {
  ConfigSyncSettings,
  ConflictActionType,
  Entity,
  MixedEntity,
  MynaSyncPluginSettings,
  PathFilterSyntaxType,
  SUPPORTED_SERVICES_TYPE,
  SyncDirectionType,
  SyncTriggerSourceType,
} from "./baseTypes";
import { isConfigPathAllowed } from "./configSync";
import { copyFile, copyFileOrFolder, copyFolder } from "./copyLogic";
import type { FakeFs } from "./fsAll";
import type { FakeFsEncrypt } from "./fsEncrypt";
import type { ServerLimits } from "./fsRemote";
import {
  type InternalDBs,
  clearPrevSyncRecordByVaultAndProfile,
  getAllPrevSyncRecordsByVaultAndProfile,
  insertSyncPlanRecordByVault,
  upsertPrevSyncRecordByVaultAndProfile,
} from "./localdb";
import {
  DEFAULT_FILE_NAME_FOR_METADATAONREMOTE,
  DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2,
  type DeletionOnRemote,
  type MetadataOnRemote,
  buildRemoteDeletionsMap,
  mergeMetadataOnRemote,
  safeDeserializeMetadataOnRemote,
  serializeMetadataOnRemote,
} from "./metadataOnRemote";
import {
  atWhichLevel,
  buildConflictFilename,
  getFolderLevels,
  getParentFolder,
  isHiddenPath,
  isSpecialFolderNameToSkip,
  roughSizeOfObject,
  unixTimeToStr,
} from "./misc";
import {
  type PlatformFlags,
  findCaseCollisions,
  validateRemotePathForPlatform,
} from "./pathCompat";
import { compilePathPattern, matchesAnyCompiledPattern } from "./pathFilter";
import type { Profiler } from "./profiler";

const copyEntityAndFixTimeFormat = (
  src: Entity,
  _serviceType: SUPPORTED_SERVICES_TYPE
) => {
  const result = Object.assign({}, src);
  if (result.mtimeCli !== undefined) {
    if (result.mtimeCli === 0) {
      result.mtimeCli = undefined;
    } else {
      result.mtimeCliFmt = unixTimeToStr(result.mtimeCli);
    }
  }
  if (result.ctimeCli !== undefined) {
    if (result.ctimeCli === 0) {
      result.ctimeCli = undefined;
    } else {
      result.ctimeCliFmt = unixTimeToStr(result.ctimeCli);
    }
  }
  if (result.mtimeSvr !== undefined) {
    if (result.mtimeSvr === 0) {
      result.mtimeSvr = undefined;
    } else {
      result.mtimeSvrFmt = unixTimeToStr(result.mtimeSvr);
    }
  }
  if (result.prevSyncTime !== undefined) {
    if (result.prevSyncTime === 0) {
      result.prevSyncTime = undefined;
    } else {
      result.prevSyncTimeFmt = unixTimeToStr(result.prevSyncTime);
    }
  }

  return result;
};

/**
 * Directly throw error here.
 * We can only defer the checking now, because before decryption we don't know whether it's a file or folder.
 * @param remote
 */
const ensureMTimeOfRemoteEntityValid = (remote: Entity) => {
  if (
    !remote.key!.endsWith("/") &&
    remote.mtimeCli === undefined &&
    remote.mtimeSvr === undefined
  ) {
    if (remote.key === remote.keyEnc) {
      throw Error(
        `Your remote file ${remote.key} has last modified time 0, don't know how to deal with it.`
      );
    } else {
      throw Error(
        `Your remote file ${remote.key} (encrypted as ${remote.keyEnc}) has last modified time 0, don't know how to deal with it.`
      );
    }
  }
  return remote;
};

const isInsideObsFolder = (x: string, configDir: string) => {
  if (!configDir.startsWith(".")) {
    throw Error(`configDir should starts with . but we get ${configDir}`);
  }
  return x === configDir || x.startsWith(`${configDir}/`);
};

interface IsSkipResult {
  enableAllowMode: boolean;
  isExplictlyAllowed: boolean;
  isExplictlyIgnored: boolean;
  finalIsIgnored: boolean;
}

export const checkIsSkipItemOrNotByName = (
  key: string,
  syncUnderscoreItems: boolean,
  configDir: string,
  ignorePaths: string[],
  onlyAllowPaths: string[],
  pathFilterSyntax: PathFilterSyntaxType = "glob",
  configSync?: ConfigSyncSettings
): IsSkipResult => {
  if (key === undefined) {
    throw Error(`checkIsSkipItemOrNotByName meets undefinded key!`);
  }

  let finalIsIgnored: boolean | undefined = undefined;

  let enableAllowMode = false;
  let isExplictlyAllowed = false;
  if (onlyAllowPaths !== undefined && onlyAllowPaths.length > 0) {
    for (const r of onlyAllowPaths) {
      const compiled = compilePathPattern(r, pathFilterSyntax);
      if (compiled.isCommentOrEmpty) {
        continue;
      }
      enableAllowMode = true; // we really want to check the allow list

      if (
        compiled.regex !== undefined &&
        matchesAnyCompiledPattern(key, [compiled.regex])
      ) {
        isExplictlyAllowed = true;
      }
    }
  }
  // we want to determine "is skippable or not".
  // if the key meets the allow list,
  //     it may or may not be skippable,
  //     and is deferred to next checking steps
  // if the key doesn't meet the allow list,
  //     it must be skippable.
  if (enableAllowMode && !isExplictlyAllowed) {
    finalIsIgnored = true; // must be skippable
  }

  let isExplictlyIgnored = false;
  if (ignorePaths !== undefined && ignorePaths.length > 0) {
    for (const r of ignorePaths) {
      const compiled = compilePathPattern(r, pathFilterSyntax);
      if (compiled.isCommentOrEmpty || compiled.regex === undefined) {
        continue;
      }
      if (matchesAnyCompiledPattern(key, [compiled.regex])) {
        if (finalIsIgnored === undefined) {
          isExplictlyIgnored = true;
          finalIsIgnored = true;
        }
      }
    }
  }

  // Config dir is skipped unless explicitly enabled via configSync.
  if (finalIsIgnored === undefined) {
    if (isInsideObsFolder(key, configDir)) {
      const allowedConfig = isConfigPathAllowed(key, configDir, configSync);
      isExplictlyIgnored = !allowedConfig;
      finalIsIgnored = !allowedConfig;
    }
  }

  if (isSpecialFolderNameToSkip(key, [])) {
    // some special dirs and files are always skipped
    if (finalIsIgnored === undefined) {
      isExplictlyIgnored = true;
      finalIsIgnored = true;
    }
  }

  const checkIsHidden =
    isHiddenPath(key, true, false) ||
    (!syncUnderscoreItems && isHiddenPath(key, false, true)) ||
    key === "/" ||
    key === DEFAULT_FILE_NAME_FOR_METADATAONREMOTE ||
    key === DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2;
  if (finalIsIgnored === undefined) {
    isExplictlyIgnored = checkIsHidden;
    finalIsIgnored = checkIsHidden;
  }

  if (finalIsIgnored === undefined) {
    throw Error(`no finalIsIgnored in checkIsSkipItemOrNotByName for ${key}`);
  }

  return {
    enableAllowMode: enableAllowMode,
    isExplictlyAllowed: isExplictlyAllowed,
    isExplictlyIgnored: isExplictlyIgnored,
    finalIsIgnored: finalIsIgnored,
  };
};

/**
 * | finalIgnored                    | reason                                       | explictlyIgnored | allowMode | explictlyAllowed |
 * | ------------------------------- | -------------------------------------------- | ---------------- | --------- | ---------------- |
 * | no                              | nothing blocking                             | no               | no        | no               |
 * | yes, MAY be changed by children | allow mode not allowed, inexplicitly ignored | no               | yes       | no               |
 * | no, MAY apply to parents        | allow mode allowed                           | no               | yes       | yes              |
 * | yes, also apply to children     | explictly ignored                            | yes              | no        | no               |
 * | yes, also apply to children     | explictly ignored                            | yes              | yes       | no               |
 * | yes, also apply to children     | explictly ignored                            | yes              | yes       | yes              |
 */
export const getSkipItemsByList = (
  skipOrNotResults: Record<string, IsSkipResult>
): string[] => {
  const allPotentialKeys = Object.keys(skipOrNotResults);

  // from short(shadow) to long(deep) , ascending
  const sortedKeys = allPotentialKeys.sort((k1, k2) => k1.length - k2.length);

  // we deal with explicty ignored list firstly, apply them to children
  const explictlyIgnoredSet = new Set<string>();
  for (const key of sortedKeys) {
    if (skipOrNotResults[key].isExplictlyIgnored) {
      skipOrNotResults[key].finalIsIgnored = true;
      explictlyIgnoredSet.add(key);
    } else {
      const parents = getFolderLevels(key, true).reverse();
      for (const key2 of parents) {
        if (explictlyIgnoredSet.has(key2)) {
          skipOrNotResults[key].isExplictlyIgnored = true;
          skipOrNotResults[key].finalIsIgnored = true;
          explictlyIgnoredSet.add(key);
          break;
        }
      }
    }
  }

  // we deal with explictly allow list secondly, apply them to PARENTS if possible
  let enableAllowMode = false;
  if (
    allPotentialKeys.length > 0 &&
    allPotentialKeys[0] !== undefined &&
    skipOrNotResults[allPotentialKeys[0]] !== undefined
  ) {
    enableAllowMode = skipOrNotResults[allPotentialKeys[0]].enableAllowMode;
  }
  if (enableAllowMode) {
    for (let index = 0; index < sortedKeys.length; index++) {
      // reverse order, long(deep) to short(shadow), ascending
      const key = sortedKeys[sortedKeys.length - index - 1];
      if (
        !skipOrNotResults[key].isExplictlyIgnored &&
        skipOrNotResults[key].isExplictlyAllowed
      ) {
        // the file is explictly allowed, and not explictly ignored by anywhere
        // we allow all its parents!
        const parents = getFolderLevels(key, true).reverse();

        for (const key2 of parents) {
          if (
            key2 in skipOrNotResults &&
            !skipOrNotResults[key2].isExplictlyIgnored &&
            !explictlyIgnoredSet.has(key2)
          ) {
            skipOrNotResults[key2].isExplictlyAllowed = true;
            skipOrNotResults[key2].finalIsIgnored = false; // from ignored to allowed
          } else {
            throw Error(
              `${key}'s parent ${key2} in abnormal state: ${JSON.stringify(skipOrNotResults[key2])}`
            );
          }
        }
      }
    }
  }

  // get all finalIsIgnored
  const result: string[] = [];
  for (const key of sortedKeys) {
    if (skipOrNotResults[key].finalIsIgnored) {
      result.push(key);
    }
  }
  console.debug(`finalIsIgnored list= ${JSON.stringify(result)}`);
  return result;
};

export type SyncPlanType = Record<string, MixedEntity>;

const ensembleMixedEnties = async (
  localEntityList: Entity[],
  prevSyncEntityList: Entity[],
  remoteEntityList: Entity[],

  configDir: string,
  syncUnderscoreItems: boolean,
  ignorePaths: string[],
  onlyAllowPaths: string[],
  fsEncrypt: FakeFsEncrypt,
  serviceType: SUPPORTED_SERVICES_TYPE,

  profiler: Profiler | undefined,
  pathFilterSyntax: PathFilterSyntaxType = "glob",
  configSync?: ConfigSyncSettings
): Promise<SyncPlanType> => {
  profiler?.addIndent();
  profiler?.insert("ensembleMixedEnties: enter");
  profiler?.insertSize("sizeof localEntityList", localEntityList);
  profiler?.insertSize("sizeof prevSyncEntityList", prevSyncEntityList);
  profiler?.insertSize("sizeof remoteEntityList", remoteEntityList);

  const finalMappings: SyncPlanType = {};

  const skipOrNotResults: Record<string, IsSkipResult> = {};

  // remote has to be first
  let remoteMaySkipCountAndNotConfig = 0;
  for (const remote of remoteEntityList) {
    const remoteCopied = ensureMTimeOfRemoteEntityValid(
      copyEntityAndFixTimeFormat(remote, serviceType)
    );

    const key = remoteCopied.key!;

    const skipOrNot = checkIsSkipItemOrNotByName(
      key,
      syncUnderscoreItems,
      configDir,
      ignorePaths,
      onlyAllowPaths,
      pathFilterSyntax,
      configSync
    );
    skipOrNotResults[key] = skipOrNot;
    if (skipOrNot.finalIsIgnored && !key.startsWith(configDir)) {
      remoteMaySkipCountAndNotConfig += 1;
    }

    finalMappings[key] = {
      key: key,
      remote: remoteCopied,
    };
  }

  profiler?.insert("ensembleMixedEnties: finish remote");
  profiler?.insertSize("sizeof finalMappings", finalMappings);

  if (
    Object.keys(finalMappings).filter((k) => !k.startsWith(configDir)).length -
      remoteMaySkipCountAndNotConfig ===
      0 ||
    localEntityList.filter((e) => !e.key?.startsWith(configDir)).length === 0
  ) {
    // Special checking:
    // if one side is totally empty,
    // usually that's a hard reset.
    // So we need to ignore everything of prevSyncEntityList to avoid deletions!
  } else {
    // normally go through the prevSyncEntityList
    for (const prevSync of prevSyncEntityList) {
      const key = prevSync.key!;

      if (!(key in skipOrNotResults)) {
        const skipOrNot = checkIsSkipItemOrNotByName(
          key,
          syncUnderscoreItems,
          configDir,
          ignorePaths,
          onlyAllowPaths,
          pathFilterSyntax,
          configSync
        );
        skipOrNotResults[key] = skipOrNot;
      }

      // TODO: abstraction leaking?
      const prevSyncCopied = await fsEncrypt.encryptEntity(
        copyEntityAndFixTimeFormat(prevSync, serviceType)
      );
      if (finalMappings.hasOwnProperty(key)) {
        finalMappings[key].prevSync = prevSyncCopied;
      } else {
        finalMappings[key] = {
          key: key,
          prevSync: prevSyncCopied,
        };
      }
    }
  }

  profiler?.insert("ensembleMixedEnties: finish prevSync");
  profiler?.insertSize("sizeof finalMappings", finalMappings);

  // local has to be last
  // because we want to get keyEnc based on the remote
  // (we don't consume prevSync here because it gains no benefit)
  for (const local of localEntityList) {
    const key = local.key!;

    if (!(key in skipOrNotResults)) {
      const skipOrNot = checkIsSkipItemOrNotByName(
        key,
        syncUnderscoreItems,
        configDir,
        ignorePaths,
        onlyAllowPaths,
        pathFilterSyntax,
        configSync
      );
      skipOrNotResults[key] = skipOrNot;
    }

    // TODO: abstraction leaking?
    const localCopied = await fsEncrypt.encryptEntity(
      copyEntityAndFixTimeFormat(local, serviceType)
    );
    if (finalMappings.hasOwnProperty(key)) {
      finalMappings[key].local = localCopied;
    } else {
      finalMappings[key] = {
        key: key,
        local: localCopied,
      };
    }
  }

  profiler?.insert("ensembleMixedEnties: finish local");
  profiler?.insertSize("sizeof finalMappings", finalMappings);

  // we check the skipOrNotResults again! in case we adjust some paths!
  const allReallySkipKeys = getSkipItemsByList(skipOrNotResults);
  for (const key of allReallySkipKeys) {
    delete finalMappings[key];
  }

  profiler?.insert("ensembleMixedEnties: finish parsing all skip items");
  profiler?.insertSize("sizeof finalMappings", finalMappings);

  profiler?.insert("ensembleMixedEnties: exit");
  profiler?.removeIndent();
  return finalMappings;
};

/**
 * Heavy lifting.
 * Basically follow the sync algorithm of https://github.com/Jwink3101/syncrclone
 * Also deal with syncDirection which makes it more complicated
 */
const getSyncPlanInplace = async (
  mixedEntityMappings: Record<string, MixedEntity>,
  skipSizeLargerThan: number,
  conflictAction: ConflictActionType,
  syncDirection: SyncDirectionType,
  profiler: Profiler | undefined,
  settings: MynaSyncPluginSettings,
  triggerSource: SyncTriggerSourceType,
  configDir: string,
  remoteDeletionsMap?: Map<string, number>
) => {
  profiler?.addIndent();
  profiler?.insert("getSyncPlanInplace: enter");
  // from long(deep) to short(shadow), descending
  const sortedKeys = Object.keys(mixedEntityMappings).sort(
    (k1, k2) => k2.length - k1.length
  );
  profiler?.insert("getSyncPlanInplace: finish sorting");
  profiler?.insertSize("sizeof sortedKeys", sortedKeys);

  const keptFolder = new Set<string>();

  for (let i = 0; i < sortedKeys.length; ++i) {
    if (i % 100 === 0) {
      profiler?.insertSize(
        `sizeof sortedKeys in the beginning of i=${i}`,
        mixedEntityMappings
      );
    }
    const key = sortedKeys[i];
    const mixedEntry = mixedEntityMappings[key];
    const { local, prevSync, remote } = mixedEntry;

    if (key.endsWith("/")) {
      // folder
      // folder doesn't worry about mtime and size, only check their existences
      if (keptFolder.has(key)) {
        // parent should also be kept
        keptFolder.add(getParentFolder(key));
        // should fill the missing part
        if (local !== undefined && remote !== undefined) {
          mixedEntry.decisionBranch = 101;
          mixedEntry.decision = "folder_existed_both_then_do_nothing";
          mixedEntry.change = false;
        } else if (local !== undefined && remote === undefined) {
          if (
            syncDirection === "incremental_pull_only" ||
            syncDirection === "incremental_pull_and_delete_only"
          ) {
            mixedEntry.decisionBranch = 107;
            mixedEntry.decision = "folder_to_skip";
            mixedEntry.change = false;
          } else {
            mixedEntry.decisionBranch = 102;
            mixedEntry.decision =
              "folder_existed_local_then_also_create_remote";
            mixedEntry.change = true;
          }
        } else if (local === undefined && remote !== undefined) {
          if (
            syncDirection === "incremental_push_only" ||
            syncDirection === "incremental_push_and_delete_only"
          ) {
            mixedEntry.decisionBranch = 108;
            mixedEntry.decision = "folder_to_skip";
            mixedEntry.change = false;
          } else {
            mixedEntry.decisionBranch = 103;
            mixedEntry.decision =
              "folder_existed_remote_then_also_create_local";
            mixedEntry.change = true;
          }
        } else {
          // why?? how??
          mixedEntry.decisionBranch = 104;
          mixedEntry.decision = "folder_to_be_created";
          mixedEntry.change = true;
        }
        keptFolder.delete(key); // no need to save it in the Set later
      } else {
        if (local !== undefined && remote !== undefined) {
          // both exist, do nothing
          mixedEntry.decisionBranch = 121;
          mixedEntry.decision = "folder_existed_both_then_do_nothing";
          mixedEntry.change = false;
          keptFolder.add(getParentFolder(key));
        } else if (local !== undefined && remote === undefined) {
          if (prevSync !== undefined) {
            // then the folder is deleted on remote
            if (
              syncDirection === "incremental_push_only" ||
              syncDirection === "incremental_push_and_delete_only"
            ) {
              mixedEntry.decisionBranch = 122;
              mixedEntry.decision = "folder_to_skip";
              keptFolder.add(getParentFolder(key));
              mixedEntry.change = false;
            } else if (syncDirection === "incremental_pull_only") {
              mixedEntry.decisionBranch = 123;
              mixedEntry.decision = "folder_to_skip";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            } else if (syncDirection === "incremental_pull_and_delete_only") {
              if (
                key === `${configDir}/` ||
                key === `${configDir}/bookmarks.json`
              ) {
                // special: never delete .obsidian folder!
                mixedEntry.decisionBranch = 137;
                mixedEntry.decision = "folder_existed_both_then_do_nothing";
                mixedEntry.change = false;
                keptFolder.add(getParentFolder(key));
              } else {
                mixedEntry.decisionBranch = 135;
                mixedEntry.decision = "folder_to_be_deleted_on_local";
                mixedEntry.change = true;
              }
            } else {
              // bidirectional
              if (
                key === `${configDir}/` ||
                key === `${configDir}/bookmarks.json`
              ) {
                // special: never delete .obsidian folder!
                mixedEntry.decisionBranch = 138;
                mixedEntry.decision = "folder_existed_both_then_do_nothing";
                mixedEntry.change = false;
                keptFolder.add(getParentFolder(key));
              } else {
                mixedEntry.decisionBranch = 124;
                mixedEntry.decision = "folder_to_be_deleted_on_local";
                mixedEntry.change = true;
              }
            }
          } else {
            const deletedAt = remoteDeletionsMap?.get(key);
            if (
              deletedAt !== undefined &&
              key !== `${configDir}/` &&
              (local.mtimeCli ?? 0) <= deletedAt &&
              (syncDirection === "bidirectional" ||
                syncDirection === "incremental_pull_and_delete_only")
            ) {
              mixedEntry.decisionBranch = 141;
              mixedEntry.decision = "folder_to_be_deleted_on_local";
              mixedEntry.change = true;
            } else {
              // then the folder is created on local
              if (
                syncDirection === "incremental_push_only" ||
                syncDirection === "incremental_push_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 125;
                mixedEntry.decision =
                  "folder_existed_local_then_also_create_remote";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              } else if (
                syncDirection === "incremental_pull_only" ||
                syncDirection === "incremental_pull_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 126;
                mixedEntry.decision = "folder_to_skip";
                mixedEntry.change = false;
                keptFolder.add(getParentFolder(key));
              } else {
                // bidirectional
                mixedEntry.decisionBranch = 127;
                mixedEntry.decision =
                  "folder_existed_local_then_also_create_remote";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              }
            }
          }
        } else if (local === undefined && remote !== undefined) {
          if (prevSync !== undefined) {
            // then the folder is deleted on local
            if (syncDirection === "incremental_push_only") {
              mixedEntry.decisionBranch = 128;
              mixedEntry.decision = "folder_to_skip";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            } else if (syncDirection === "incremental_push_and_delete_only") {
              mixedEntry.decisionBranch = 136;
              mixedEntry.decision = "folder_to_be_deleted_on_remote";
              mixedEntry.change = true;
            } else if (
              syncDirection === "incremental_pull_only" ||
              syncDirection === "incremental_pull_and_delete_only"
            ) {
              mixedEntry.decisionBranch = 129;
              mixedEntry.decision = "folder_to_skip";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            } else {
              // bidirectional
              mixedEntry.decisionBranch = 130;
              mixedEntry.decision = "folder_to_be_deleted_on_remote";
              mixedEntry.change = true;
            }
          } else {
            // then the folder is created on remote
            if (
              syncDirection === "incremental_push_only" ||
              syncDirection === "incremental_push_and_delete_only"
            ) {
              mixedEntry.decisionBranch = 131;
              mixedEntry.decision = "folder_to_skip";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            } else if (
              syncDirection === "incremental_pull_only" ||
              syncDirection === "incremental_pull_and_delete_only"
            ) {
              mixedEntry.decisionBranch = 132;
              mixedEntry.decision =
                "folder_existed_remote_then_also_create_local";
              mixedEntry.change = true;
              keptFolder.add(getParentFolder(key));
            } else {
              // bidirectional
              mixedEntry.decisionBranch = 133;
              mixedEntry.decision =
                "folder_existed_remote_then_also_create_local";
              mixedEntry.change = true;
              keptFolder.add(getParentFolder(key));
            }
          }
        } else {
          // local === undefined && remote === undefined
          // no folder to delete or create, do nothing
          mixedEntry.decisionBranch = 134;
          mixedEntry.decision = "folder_to_skip";
          mixedEntry.change = false;
        }
      }
    } else {
      // file

      if (local === undefined && remote === undefined) {
        // both deleted, only in history
        mixedEntry.decisionBranch = 1;
        mixedEntry.decision = "only_history";
        mixedEntry.change = false;
      } else if (local !== undefined && remote !== undefined) {
        if (
          (local.mtimeCli === remote.mtimeCli ||
            local.mtimeCli === remote.mtimeSvr) &&
          local.sizeEnc === remote.sizeEnc
        ) {
          // completely equal / identical
          mixedEntry.decisionBranch = 2;
          mixedEntry.decision = "equal";
          mixedEntry.change = false;
          keptFolder.add(getParentFolder(key));
        } else {
          // Both exists, but modified or conflict
          // Look for past files of A or B.
          const localEqualPrevSync =
            prevSync?.mtimeCli === local.mtimeCli &&
            prevSync?.sizeEnc === local.sizeEnc;
          const remoteEqualPrevSync =
            (prevSync?.mtimeSvr === remote.mtimeCli ||
              prevSync?.mtimeSvr === remote.mtimeSvr) &&
            prevSync?.sizeEnc === remote.sizeEnc;

          if (localEqualPrevSync && !remoteEqualPrevSync) {
            // If only one compares true (no prev also means it compares False), the other is modified. Backup and sync.
            if (
              skipSizeLargerThan <= 0 ||
              remote.sizeEnc! <= skipSizeLargerThan
            ) {
              if (
                syncDirection === "incremental_push_only" ||
                syncDirection === "incremental_push_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 26;
                mixedEntry.decision = "conflict_modified_then_keep_local";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              } else {
                mixedEntry.decisionBranch = 9;
                mixedEntry.decision = "remote_is_modified_then_pull";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              }
            } else {
              throw Error(
                `remote is modified (branch 9) but size larger than ${skipSizeLargerThan}, don't know what to do: ${JSON.stringify(
                  mixedEntry
                )}`
              );
            }
          } else if (!localEqualPrevSync && remoteEqualPrevSync) {
            // If only one compares true (no prev also means it compares False), the other is modified. Backup and sync.
            if (
              skipSizeLargerThan <= 0 ||
              local.sizeEnc! <= skipSizeLargerThan
            ) {
              if (
                syncDirection === "incremental_pull_only" ||
                syncDirection === "incremental_pull_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 27;
                mixedEntry.decision = "conflict_modified_then_keep_remote";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              } else {
                mixedEntry.decisionBranch = 10;
                mixedEntry.decision = "local_is_modified_then_push";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              }
            } else {
              throw Error(
                `local is modified (branch 10) but size larger than ${skipSizeLargerThan}, don't know what to do: ${JSON.stringify(
                  mixedEntry
                )}`
              );
            }
          } else if (!localEqualPrevSync && !remoteEqualPrevSync) {
            // If both compare False (Didn't exist means both are new. Both exist but don't compare means both are modified)
            if (prevSync === undefined) {
              // Didn't exist means both are new
              if (syncDirection === "bidirectional") {
                if (conflictAction === "keep_both") {
                  mixedEntry.decisionBranch = 28;
                  mixedEntry.decision = "conflict_created_then_keep_both";
                  mixedEntry.change = true;
                  keptFolder.add(getParentFolder(key));
                } else if (conflictAction === "keep_larger") {
                  if (local.sizeEnc! >= remote.sizeEnc!) {
                    mixedEntry.decisionBranch = 13;
                    mixedEntry.decision = "conflict_created_then_keep_local";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  } else {
                    mixedEntry.decisionBranch = 14;
                    mixedEntry.decision = "conflict_created_then_keep_remote";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  }
                } else {
                  // "keep_newer" and fallback for any non-merge conflict action
                  if (
                    (local.mtimeCli ?? local.mtimeSvr ?? 0) >=
                    (remote.mtimeCli ?? remote.mtimeSvr ?? 0)
                  ) {
                    mixedEntry.decisionBranch = 11;
                    mixedEntry.decision = "conflict_created_then_keep_local";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  } else {
                    mixedEntry.decisionBranch = 12;
                    mixedEntry.decision = "conflict_created_then_keep_remote";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  }
                }
              } else if (
                syncDirection === "incremental_pull_only" ||
                syncDirection === "incremental_pull_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 22;
                mixedEntry.decision = "conflict_created_then_keep_remote";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              } else if (
                syncDirection === "incremental_push_only" ||
                syncDirection === "incremental_push_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 23;
                mixedEntry.decision = "conflict_created_then_keep_local";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              } else {
                throw Error(
                  `no idea how to deal with syncDirection=${syncDirection} while conflict created`
                );
              }
            } else {
              // Both exist but don't compare means both are modified
              if (syncDirection === "bidirectional") {
                if (conflictAction === "keep_both") {
                  mixedEntry.decisionBranch = 29;
                  mixedEntry.decision = "conflict_modified_then_keep_both";
                  mixedEntry.change = true;
                  keptFolder.add(getParentFolder(key));
                } else if (conflictAction === "keep_larger") {
                  if (local.sizeEnc! >= remote.sizeEnc!) {
                    mixedEntry.decisionBranch = 18;
                    mixedEntry.decision = "conflict_modified_then_keep_local";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  } else {
                    mixedEntry.decisionBranch = 19;
                    mixedEntry.decision = "conflict_modified_then_keep_remote";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  }
                } else {
                  // "keep_newer" and fallback for any non-merge conflict action
                  if (
                    (local.mtimeCli ?? local.mtimeSvr ?? 0) >=
                    (remote.mtimeCli ?? remote.mtimeSvr ?? 0)
                  ) {
                    mixedEntry.decisionBranch = 16;
                    mixedEntry.decision = "conflict_modified_then_keep_local";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  } else {
                    mixedEntry.decisionBranch = 17;
                    mixedEntry.decision = "conflict_modified_then_keep_remote";
                    mixedEntry.change = true;
                    keptFolder.add(getParentFolder(key));
                  }
                }
              } else if (
                syncDirection === "incremental_pull_only" ||
                syncDirection === "incremental_pull_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 24;
                mixedEntry.decision = "conflict_modified_then_keep_remote";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              } else if (
                syncDirection === "incremental_push_only" ||
                syncDirection === "incremental_push_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 25;
                mixedEntry.decision = "conflict_modified_then_keep_local";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              } else {
                throw Error(
                  `no idea how to deal with syncDirection=${syncDirection} while conflict modified`
                );
              }
            }
          } else {
            // Both compare true.
            // This is likely because of the mtimeCli and mtimeSvr tricks.
            // The result should be equal!!!
            mixedEntry.decisionBranch = 21;
            mixedEntry.decision = "equal";
            mixedEntry.change = false;
            keptFolder.add(getParentFolder(key));
          }
        }
      } else if (local === undefined && remote !== undefined) {
        // A is missing
        if (prevSync === undefined) {
          // if B is not in the previous list, B is new
          if (
            skipSizeLargerThan <= 0 ||
            remote.sizeEnc! <= skipSizeLargerThan
          ) {
            if (
              syncDirection === "incremental_push_only" ||
              syncDirection === "incremental_push_and_delete_only"
            ) {
              mixedEntry.decisionBranch = 28;
              mixedEntry.decision = "conflict_created_then_do_nothing";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            } else {
              mixedEntry.decisionBranch = 3;
              mixedEntry.decision = "remote_is_created_then_pull";
              mixedEntry.change = true;
              keptFolder.add(getParentFolder(key));
            }
          } else {
            mixedEntry.decisionBranch = 36;
            mixedEntry.decision = "remote_is_created_too_large_then_do_nothing";
            mixedEntry.change = false;
            keptFolder.add(getParentFolder(key));
          }
        } else if (
          (prevSync.mtimeSvr === remote.mtimeCli ||
            prevSync.mtimeSvr === remote.mtimeSvr) &&
          prevSync.sizeEnc === remote.sizeEnc
        ) {
          // if B is in the previous list and UNMODIFIED, B has been deleted by A
          if (syncDirection === "incremental_push_only") {
            mixedEntry.decisionBranch = 29;
            mixedEntry.decision = "conflict_created_then_do_nothing";
            mixedEntry.change = false;
            keptFolder.add(getParentFolder(key));
          } else if (syncDirection === "incremental_push_and_delete_only") {
            mixedEntry.decisionBranch = 38;
            mixedEntry.decision = "local_is_deleted_thus_also_delete_remote";
            mixedEntry.change = true;
          } else if (
            syncDirection === "incremental_pull_only" ||
            syncDirection === "incremental_pull_and_delete_only"
          ) {
            mixedEntry.decisionBranch = 35;
            mixedEntry.decision = "conflict_created_then_keep_remote";
            mixedEntry.change = true;
            keptFolder.add(getParentFolder(key));
          } else {
            mixedEntry.decisionBranch = 4;
            mixedEntry.decision = "local_is_deleted_thus_also_delete_remote";
            mixedEntry.change = true;
          }
        } else {
          // if B is in the previous list and MODIFIED, B has been deleted by A but modified by B
          if (
            skipSizeLargerThan <= 0 ||
            remote.sizeEnc! <= skipSizeLargerThan
          ) {
            if (
              syncDirection === "incremental_push_only" ||
              syncDirection === "incremental_push_and_delete_only"
            ) {
              mixedEntry.decisionBranch = 30;
              mixedEntry.decision = "conflict_created_then_do_nothing";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            } else {
              mixedEntry.decisionBranch = 5;
              mixedEntry.decision = "remote_is_modified_then_pull";
              mixedEntry.change = true;
              keptFolder.add(getParentFolder(key));
            }
          } else {
            throw Error(
              `remote is modified (branch 5) but size larger than ${skipSizeLargerThan}, don't know what to do: ${JSON.stringify(
                mixedEntry
              )}`
            );
          }
        }
      } else if (local !== undefined && remote === undefined) {
        // B is missing

        if (prevSync === undefined) {
          const deletedAt = remoteDeletionsMap?.get(key);
          if (
            deletedAt !== undefined &&
            key !== `${configDir}/` &&
            key !== `${configDir}/bookmarks.json` &&
            (local.mtimeCli ?? 0) <= deletedAt &&
            (syncDirection === "bidirectional" ||
              syncDirection === "incremental_pull_and_delete_only")
          ) {
            mixedEntry.decisionBranch = 41;
            mixedEntry.decision = "remote_is_deleted_thus_also_delete_local";
            mixedEntry.change = true;
          } else {
            // if A is not in the previous list, A is new
            if (
              skipSizeLargerThan <= 0 ||
              local.sizeEnc! <= skipSizeLargerThan
            ) {
              if (
                syncDirection === "incremental_pull_only" ||
                syncDirection === "incremental_pull_and_delete_only"
              ) {
                mixedEntry.decisionBranch = 31;
                mixedEntry.decision = "conflict_created_then_do_nothing";
                mixedEntry.change = false;
                keptFolder.add(getParentFolder(key));
              } else {
                mixedEntry.decisionBranch = 6;
                mixedEntry.decision = "local_is_created_then_push";
                mixedEntry.change = true;
                keptFolder.add(getParentFolder(key));
              }
            } else {
              mixedEntry.decisionBranch = 37;
              mixedEntry.decision =
                "local_is_created_too_large_then_do_nothing";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            }
          }
        } else if (
          (prevSync.mtimeSvr === local.mtimeCli ||
            prevSync.mtimeCli === local.mtimeCli) &&
          prevSync.sizeEnc === local.sizeEnc
        ) {
          // if A is in the previous list and UNMODIFIED, A has been deleted by B
          if (
            syncDirection === "incremental_push_only" ||
            syncDirection === "incremental_push_and_delete_only"
          ) {
            mixedEntry.decisionBranch = 32;
            mixedEntry.decision = "conflict_created_then_keep_local";
            mixedEntry.change = true;
          } else if (syncDirection === "incremental_pull_only") {
            mixedEntry.decisionBranch = 33;
            mixedEntry.decision = "conflict_created_then_do_nothing";
            mixedEntry.change = false;
          } else if (syncDirection === "incremental_pull_and_delete_only") {
            if (
              key === `${configDir}/` ||
              key === `${configDir}/bookmarks.json`
            ) {
              // special: never delete .obsidian/bookmarks.json file!
              mixedEntry.decisionBranch = 139;
              mixedEntry.decision = "conflict_created_then_keep_local";
              mixedEntry.change = true;
              keptFolder.add(getParentFolder(key));
            } else {
              mixedEntry.decisionBranch = 39;
              mixedEntry.decision = "remote_is_deleted_thus_also_delete_local";
              mixedEntry.change = true;
            }
          } else {
            if (
              key === `${configDir}/` ||
              key === `${configDir}/bookmarks.json`
            ) {
              // special: never delete .obsidian/bookmarks.json file!
              mixedEntry.decisionBranch = 140;
              mixedEntry.decision = "conflict_created_then_keep_local";
              mixedEntry.change = true;
              keptFolder.add(getParentFolder(key));
            } else {
              mixedEntry.decisionBranch = 7;
              mixedEntry.decision = "remote_is_deleted_thus_also_delete_local";
              mixedEntry.change = true;
            }
          }
        } else {
          // if A is in the previous list and MODIFIED, A has been deleted by B but modified by A
          if (skipSizeLargerThan <= 0 || local.sizeEnc! <= skipSizeLargerThan) {
            if (
              syncDirection === "incremental_pull_only" ||
              syncDirection === "incremental_pull_and_delete_only"
            ) {
              mixedEntry.decisionBranch = 34;
              mixedEntry.decision = "conflict_created_then_do_nothing";
              mixedEntry.change = false;
              keptFolder.add(getParentFolder(key));
            } else {
              mixedEntry.decisionBranch = 8;
              mixedEntry.decision = "local_is_modified_then_push";
              mixedEntry.change = true;
              keptFolder.add(getParentFolder(key));
            }
          } else {
            throw Error(
              `local is modified (branch 8) but size larger than ${skipSizeLargerThan}, don't know what to do: ${JSON.stringify(
                mixedEntry
              )}`
            );
          }
        }
      } else {
        throw Error(
          `should not reach branch -1 while getting sync plan: ${JSON.stringify(
            mixedEntry
          )}`
        );
      }

      if (mixedEntry.decision === undefined) {
        throw Error(
          `unexpectedly no decision of file in the end: ${JSON.stringify(
            mixedEntry
          )}`
        );
      }
    }
  }

  profiler?.insert("getSyncPlanInplace: finish looping");

  keptFolder.delete("/");
  keptFolder.delete("");
  if (keptFolder.size > 0) {
    console.error(sortedKeys);
    console.error(mixedEntityMappings);
    throw Error(`unexpectedly keptFolder no decisions: ${[...keptFolder]}`);
  }

  // finally we want to make our life easier
  const currTime = Date.now();
  const currTimeFmt = unixTimeToStr(currTime);
  // because the path should not as / in the beginning,
  // we should be safe to add these keys:
  const sizeofmixedEntityMappings = roughSizeOfObject(mixedEntityMappings);
  mixedEntityMappings["/$@meta"] = {
    key: "/$@meta", // don't mess up with the types
    sideNotes: {
      version: "20240714 fs version",
      generateTime: currTime,
      generateTimeFmt: currTimeFmt,
      service: settings.serviceType,
      concurrency: settings.concurrency,
      hasPassword: (settings.password ?? "") !== "",
      syncUnderscoreItems: settings.syncUnderscoreItems,
      skipSizeLargerThan: settings.skipSizeLargerThan,
      protectModifyPercentage: settings.protectModifyPercentage,
      conflictAction: conflictAction,
      syncDirection: syncDirection,
      triggerSource: triggerSource,
      sizeof: sizeofmixedEntityMappings,
    },
  };

  profiler?.insert("getSyncPlanInplace: exit");
  profiler?.insertSize(
    "sizeof mixedEntityMappings in the end of getSyncPlanInplace",
    mixedEntityMappings
  );
  profiler?.removeIndent();

  return mixedEntityMappings;
};

const splitFourStepsOnEntityMappings = (
  mixedEntityMappings: Record<string, MixedEntity>
) => {
  type StepArrayType = MixedEntity[] | undefined | null;
  const onlyMarkSyncedOps: StepArrayType[] = [];
  const folderCreationOps: StepArrayType[] = [];
  const deletionOps: StepArrayType[] = [];
  const uploadDownloads: StepArrayType[] = [];

  // from long(deep) to short(shadow)
  const sortedKeys = Object.keys(mixedEntityMappings).sort(
    (k1, k2) => k2.length - k1.length
  );

  let allFilesCount = 0; // how many files in entities
  let realModifyDeleteCount = 0; // how many files to be modified / deleted
  let realTotalCount = 0; // how many files to be delt with

  for (let i = 0; i < sortedKeys.length; ++i) {
    const key = sortedKeys[i];

    if (key === "/$@meta") {
      continue; // special
    }

    const val = mixedEntityMappings[key];

    if (!key.endsWith("/")) {
      allFilesCount += 1;
    }

    if (val.decision !== undefined && NOOP_DECISIONS.has(val.decision)) {
      // pass
    } else if (
      val.decision === "equal" ||
      val.decision === "conflict_created_then_do_nothing" ||
      val.decision === "folder_existed_both_then_do_nothing"
    ) {
      if (
        onlyMarkSyncedOps.length === 0 ||
        onlyMarkSyncedOps[0] === undefined ||
        onlyMarkSyncedOps[0] === null
      ) {
        onlyMarkSyncedOps[0] = [val];
      } else {
        onlyMarkSyncedOps[0].push(val); // only one level is needed here
      }

      // don't need to update realTotalCount here
    } else if (
      val.decision === "folder_existed_local_then_also_create_remote" ||
      val.decision === "folder_existed_remote_then_also_create_local" ||
      val.decision === "folder_to_be_created"
    ) {
      const level = atWhichLevel(key);
      const k = folderCreationOps[level - 1];
      if (k === undefined || k === null) {
        folderCreationOps[level - 1] = [val];
      } else {
        k.push(val);
      }
      realTotalCount += 1;
    } else if (
      val.decision === "only_history" ||
      val.decision === "local_is_deleted_thus_also_delete_remote" ||
      val.decision === "remote_is_deleted_thus_also_delete_local" ||
      val.decision === "folder_to_be_deleted_on_both" ||
      val.decision === "folder_to_be_deleted_on_local" ||
      val.decision === "folder_to_be_deleted_on_remote"
    ) {
      const level = atWhichLevel(key);
      const k = deletionOps[level - 1];
      if (k === undefined || k === null) {
        deletionOps[level - 1] = [val];
      } else {
        k.push(val);
      }
      realTotalCount += 1;

      if (
        val.decision.includes("deleted") &&
        !val.decision.includes("folder")
      ) {
        // only count files here, skip folder
        realModifyDeleteCount += 1;
      }
    } else if (
      val.decision === "local_is_modified_then_push" ||
      val.decision === "remote_is_modified_then_pull" ||
      val.decision === "local_is_created_then_push" ||
      val.decision === "remote_is_created_then_pull" ||
      val.decision === "conflict_created_then_keep_both" ||
      val.decision === "conflict_created_then_keep_local" ||
      val.decision === "conflict_created_then_keep_remote" ||
      val.decision === "conflict_created_then_smart_conflict" ||
      val.decision === "conflict_modified_then_keep_both" ||
      val.decision === "conflict_modified_then_keep_local" ||
      val.decision === "conflict_modified_then_keep_remote" ||
      val.decision === "conflict_modified_then_smart_conflict"
    ) {
      if (
        uploadDownloads.length === 0 ||
        uploadDownloads[0] === undefined ||
        uploadDownloads[0] === null
      ) {
        uploadDownloads[0] = [val];
      } else {
        uploadDownloads[0].push(val); // only one level is needed here
      }
      realTotalCount += 1;

      if (
        val.decision.includes("modified") ||
        val.decision.includes("conflict")
      ) {
        realModifyDeleteCount += 1;
      }
    } else {
      throw Error(`unknown decision ${val.decision} for ${key}`);
    }
  }

  // the deletionOps should be run from max level to min level
  // right now it is sorted by level from min to max (NOT length of key!)
  // so we need to reverse it!
  deletionOps.reverse(); // inplace reverse

  return {
    onlyMarkSyncedOps: onlyMarkSyncedOps,
    folderCreationOps: folderCreationOps,
    deletionOps: deletionOps,
    uploadDownloads: uploadDownloads,
    allFilesCount: allFilesCount,
    realModifyDeleteCount: realModifyDeleteCount,
    realTotalCount: realTotalCount,
  };
};

const fullfillMTimeOfRemoteEntityInplace = (
  remote: Entity,
  mtimeCli?: number
) => {
  // Do not check remote.mtimeCli here in case remote mtimeCli is not updated when only metadata changes.
  if (mtimeCli !== undefined && mtimeCli > 0) {
    remote.mtimeCli = mtimeCli;
  }
  return remote;
};

const dispatchOperationToActualV3 = async (
  key: string,
  vaultRandomID: string,
  profileID: string,
  r: MixedEntity,
  fsLocal: FakeFs,
  fsEncrypt: FakeFsEncrypt,
  db: InternalDBs
): Promise<{ createdConflictCopy: boolean }> => {
  if (r.decision === "only_history") {
    await clearPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      key
    );
  } else if (r.decision !== undefined && NOOP_DECISIONS.has(r.decision)) {
    // !! no actual sync being kept happens,
    // so no sync record here
    // pass
  } else if (
    r.decision === "equal" ||
    r.decision === "conflict_created_then_do_nothing" ||
    r.decision === "folder_existed_both_then_do_nothing"
  ) {
    // !! we MIGHT need to upsert the record,
    // so that next time we can determine the change delta

    if (r.prevSync !== undefined) {
      // if we have prevSync,
      // we don't need to update prevSync, because the record is already there!
    } else {
      // if we don't have prevSync, we use remote entity AND local mtime
      // as if it is "uploaded"
      if (r.remote !== undefined) {
        let entity = r.remote;
        entity = fullfillMTimeOfRemoteEntityInplace(entity, r.local?.mtimeCli);

        if (entity !== undefined) {
          await upsertPrevSyncRecordByVaultAndProfile(
            db,
            vaultRandomID,
            profileID,
            entity
          );
        }
      }
    }
  } else if (
    r.decision === "local_is_modified_then_push" ||
    r.decision === "local_is_created_then_push" ||
    r.decision === "folder_existed_local_then_also_create_remote" ||
    r.decision === "conflict_created_then_keep_local" ||
    r.decision === "conflict_modified_then_keep_local"
  ) {
    const mtimeCli = (await fsLocal.stat(r.key)).mtimeCli!;
    const { entity } = await copyFileOrFolder(r.key, fsLocal, fsEncrypt);
    fullfillMTimeOfRemoteEntityInplace(entity, mtimeCli);
    await upsertPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      entity
    );
  } else if (
    r.decision === "remote_is_modified_then_pull" ||
    r.decision === "remote_is_created_then_pull" ||
    r.decision === "conflict_created_then_keep_remote" ||
    r.decision === "conflict_modified_then_keep_remote" ||
    r.decision === "folder_existed_remote_then_also_create_local"
  ) {
    if (r.key.endsWith("/")) {
      await fsLocal.mkdir(r.key);
    } else {
      await copyFile(r.key, fsEncrypt, fsLocal);
    }
    await upsertPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      r.remote!
    );
  } else if (r.decision === "local_is_deleted_thus_also_delete_remote") {
    // local is deleted, we need to delete remote now
    await fsEncrypt.rm(r.key);
    await clearPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      r.key
    );
  } else if (r.decision === "remote_is_deleted_thus_also_delete_local") {
    // remote is deleted, we need to delete local now
    await fsLocal.rm(r.key);
    await clearPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      r.key
    );
  } else if (
    r.decision === "conflict_created_then_keep_both" ||
    r.decision === "conflict_modified_then_keep_both"
  ) {
    if (r.key.endsWith("/")) {
      await fsLocal.mkdir(r.key);
      await upsertPrevSyncRecordByVaultAndProfile(
        db,
        vaultRandomID,
        profileID,
        r.remote!
      );
      return { createdConflictCopy: false };
    }

    const conflictKey = buildConflictFilename(r.key);
    const localStat = await fsLocal.stat(r.key);
    const localContent = await fsLocal.readFile(r.key);
    const localMtime = localStat.mtimeCli ?? Date.now();
    const localCtime = localStat.ctimeCli ?? localMtime;

    await fsLocal.writeFile(conflictKey, localContent, localMtime, localCtime);
    const conflictMtimeCli =
      (await fsLocal.stat(conflictKey)).mtimeCli ?? localMtime;
    const { entity: conflictEntity } = await copyFileOrFolder(
      conflictKey,
      fsLocal,
      fsEncrypt
    );
    fullfillMTimeOfRemoteEntityInplace(conflictEntity, conflictMtimeCli);
    await upsertPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      conflictEntity
    );

    await copyFile(r.key, fsEncrypt, fsLocal);
    await upsertPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      r.remote!
    );
    return { createdConflictCopy: true };
  } else if (
    r.decision === "conflict_created_then_smart_conflict" ||
    r.decision === "conflict_modified_then_smart_conflict"
  ) {
    // Standard keep_newer fallback when pro smart_conflict merge is not enabled
    const localTime = r.local?.mtimeCli ?? r.local?.mtimeSvr ?? 0;
    const remoteTime = r.remote?.mtimeCli ?? r.remote?.mtimeSvr ?? 0;
    if (localTime >= remoteTime) {
      const mtimeCli = (await fsLocal.stat(r.key)).mtimeCli!;
      const { entity } = await copyFileOrFolder(r.key, fsLocal, fsEncrypt);
      fullfillMTimeOfRemoteEntityInplace(entity, mtimeCli);
      await upsertPrevSyncRecordByVaultAndProfile(
        db,
        vaultRandomID,
        profileID,
        entity
      );
    } else {
      if (r.key.endsWith("/")) {
        await fsLocal.mkdir(r.key);
      } else {
        await copyFile(r.key, fsEncrypt, fsLocal);
      }
      await upsertPrevSyncRecordByVaultAndProfile(
        db,
        vaultRandomID,
        profileID,
        r.remote!
      );
    }
  } else if (r.decision === "folder_to_be_created") {
    await fsLocal.mkdir(r.key);
    const { entity } = await copyFolder(r.key, fsLocal, fsEncrypt);
    await upsertPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      entity
    );
  } else if (
    r.decision === "folder_to_be_deleted_on_both" ||
    r.decision === "folder_to_be_deleted_on_local" ||
    r.decision === "folder_to_be_deleted_on_remote"
  ) {
    if (
      r.decision === "folder_to_be_deleted_on_both" ||
      r.decision === "folder_to_be_deleted_on_local"
    ) {
      await fsLocal.rm(r.key);
    }
    if (
      r.decision === "folder_to_be_deleted_on_both" ||
      r.decision === "folder_to_be_deleted_on_remote"
    ) {
      await fsEncrypt.rm(r.key);
    }
    await clearPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      r.key
    );
  } else {
    throw Error(`don't know how to dispatch decision: ${JSON.stringify(r)}`);
  }
  return { createdConflictCopy: false };
};

export class ProtectModifyAbortError extends Error {
  readonly protectModifyPercentage: number;
  readonly realModifyDeleteCount: number;
  readonly allFilesCount: number;
  readonly percentText: string;

  constructor(
    message: string,
    protectModifyPercentage: number,
    realModifyDeleteCount: number,
    allFilesCount: number
  ) {
    super(message);
    this.name = "ProtectModifyAbortError";
    this.protectModifyPercentage = protectModifyPercentage;
    this.realModifyDeleteCount = realModifyDeleteCount;
    this.allFilesCount = allFilesCount;
    this.percentText = ((100 * realModifyDeleteCount) / allFilesCount).toFixed(
      1
    );
  }
}

export const doActualSync = async (
  mixedEntityMappings: Record<string, MixedEntity>,
  fsLocal: FakeFs,
  fsEncrypt: FakeFsEncrypt,
  vaultRandomID: string,
  profileID: string,
  concurrency: number,
  protectModifyPercentage: number,
  getProtectModifyPercentageErrorStrFunc: any,
  db: InternalDBs,
  profiler: Profiler | undefined,
  conflictAction: ConflictActionType,
  triggerSource: SyncTriggerSourceType,
  callbackSyncProcess?: any,
  onConflictCopyCreated?: () => void,
  onIncompatiblePathSkipped?: (skipped: SkippedIncompatiblePath) => void,
  bypassModifyProtection = false,
  onOperationSuccess?: (val: MixedEntity) => void
) => {
  profiler?.addIndent();
  profiler?.insert("doActualSync: enter");
  console.debug(`concurrency === ${concurrency}`);
  const {
    onlyMarkSyncedOps,
    folderCreationOps,
    deletionOps,
    uploadDownloads,
    allFilesCount,
    realModifyDeleteCount,
    realTotalCount,
  } = splitFourStepsOnEntityMappings(mixedEntityMappings);
  console.debug(`allFilesCount: ${allFilesCount}`);
  console.debug(`realModifyDeleteCount: ${realModifyDeleteCount}`);
  console.debug(`realTotalCount: ${realTotalCount}`);
  profiler?.insert("doActualSync: finish splitting steps");

  profiler?.insertSize(
    "doActualSync: sizeof onlyMarkSyncedOps",
    onlyMarkSyncedOps
  );
  profiler?.insertSize(
    "doActualSync: sizeof folderCreationOps",
    folderCreationOps
  );
  profiler?.insertSize("doActualSync: sizeof realTotalCount", deletionOps);

  console.debug(`protectModifyPercentage: ${protectModifyPercentage}`);

  if (
    !bypassModifyProtection &&
    protectModifyPercentage >= 0 &&
    realModifyDeleteCount >= 0 &&
    allFilesCount > 0
  ) {
    if (
      protectModifyPercentage === 100 &&
      realModifyDeleteCount === allFilesCount
    ) {
      // special treatment for 100%
      // let it pass, we do nothing here
    } else if (
      realModifyDeleteCount * 100 >=
      allFilesCount * protectModifyPercentage
    ) {
      const errorStr: string = getProtectModifyPercentageErrorStrFunc(
        protectModifyPercentage,
        realModifyDeleteCount,
        allFilesCount
      );

      profiler?.insert("doActualSync: error branch");
      profiler?.removeIndent();
      throw new ProtectModifyAbortError(
        errorStr,
        protectModifyPercentage,
        realModifyDeleteCount,
        allFilesCount
      );
    }
  }

  const nested = [
    onlyMarkSyncedOps,
    folderCreationOps,
    deletionOps,
    uploadDownloads,
  ];
  const logTexts = [
    `1. record the items already being synced`,
    `2. create all folders from shadowest to deepest`,
    `3. delete files and folders from deepest to shadowest`,
    `4. upload or download files in parallel, with the desired concurrency=${concurrency}`,
  ];

  let realCounter = 0;
  let conflictCopyCount = 0;
  for (let i = 0; i < nested.length; ++i) {
    profiler?.addIndent();
    profiler?.insert(`doActualSync: step ${i} start`);
    console.debug(logTexts[i]);

    const operations = nested[i];

    for (let j = 0; j < operations.length; ++j) {
      const singleLevelOps = operations[j];
      if (singleLevelOps === undefined || singleLevelOps === null) {
        continue;
      }

      const queue = new PQueue({ concurrency: concurrency, autoStart: true });
      const potentialErrors: Error[] = [];
      let tooManyErrors = false;

      for (let k = 0; k < singleLevelOps.length; ++k) {
        const val = singleLevelOps[k];
        const key = val.key;

        const fn = async () => {
          await callbackSyncProcess?.(
            triggerSource,
            realCounter,
            realTotalCount,
            key,
            val.decision
          );

          if (val.change === undefined || val.change) {
            realCounter += 1;
          }

          const dispatchRes = await dispatchOperationToActualV3(
            key,
            vaultRandomID,
            profileID,
            val,
            fsLocal,
            fsEncrypt,
            db
          );
          onOperationSuccess?.(val);
          if (dispatchRes.createdConflictCopy) {
            conflictCopyCount += 1;
            onConflictCopyCreated?.();
          }
        };

        queue.add(fn).catch((e) => {
          if (isPullToLocalDecision(val) && isLocalPathWriteError(e)) {
            const reason =
              e instanceof Error ? e.message : String(e ?? "invalid path");
            console.warn(
              `Skipping remote path "${key}" due to local filesystem error: ${reason}`
            );
            onIncompatiblePathSkipped?.({ path: key, reason });
            return;
          }
          const msg = `${key}: ${e.message}`;
          potentialErrors.push(new Error(msg));
          if (potentialErrors.length >= 3) {
            tooManyErrors = true;
            queue.pause();
            queue.clear();
          }
        });
      }

      await queue.onIdle();

      if (potentialErrors.length > 0) {
        if (tooManyErrors) {
          potentialErrors.push(
            new Error("too many errors, stop the remaining tasks")
          );
        }
        throw new AggregateError(potentialErrors);
      }
    }

    profiler?.insert(`doActualSync: step ${i} end`);
    profiler?.removeIndent();
  }

  profiler?.insert(`doActualSync: exit`);
  profiler?.removeIndent();
  return { conflictCopyCount };
};

export type SyncStatusType =
  | "idle"
  | "preparing"
  | "getting_remote_files_list"
  | "getting_local_meta"
  | "getting_local_prev_sync"
  | "checking_password"
  | "generating_plan"
  | "syncing"
  | "cleaning"
  | "finish";

export function computeEffectiveMaxUploadBytes(
  userSkipSizeLargerThan: number | undefined,
  serverMaxFileBytes: number | undefined
): number {
  const userLimit =
    userSkipSizeLargerThan !== undefined && userSkipSizeLargerThan > 0
      ? userSkipSizeLargerThan
      : undefined;
  const serverLimit =
    serverMaxFileBytes !== undefined && serverMaxFileBytes > 0
      ? serverMaxFileBytes
      : undefined;
  if (userLimit !== undefined && serverLimit !== undefined) {
    return Math.min(userLimit, serverLimit);
  }
  return userLimit ?? serverLimit ?? -1;
}

const NOOP_DECISIONS = new Set<string>([
  "local_is_created_too_large_then_do_nothing",
  "remote_is_created_too_large_then_do_nothing",
  "remote_is_incompatible_then_do_nothing",
  "folder_to_skip",
]);

const UPLOAD_DECISIONS = new Set<string>([
  "local_is_created_then_push",
  "local_is_modified_then_push",
  "conflict_created_then_keep_local",
  "conflict_modified_then_keep_local",
  "conflict_created_then_keep_both",
  "conflict_modified_then_keep_both",
  "conflict_created_then_smart_conflict",
  "conflict_modified_then_smart_conflict",
]);

const PULL_TO_LOCAL_DECISIONS = new Set<string>([
  "remote_is_created_then_pull",
  "remote_is_modified_then_pull",
  "conflict_created_then_keep_remote",
  "conflict_modified_then_keep_remote",
  "conflict_created_then_keep_both",
  "conflict_modified_then_keep_both",
  "folder_existed_remote_then_also_create_local",
  "folder_to_be_created",
]);

function isPullToLocalDecision(entry: MixedEntity): boolean {
  if (!entry.decision) {
    return false;
  }
  if (PULL_TO_LOCAL_DECISIONS.has(entry.decision)) {
    return true;
  }
  if (
    entry.decision === "conflict_created_then_smart_conflict" ||
    entry.decision === "conflict_modified_then_smart_conflict"
  ) {
    const localTime = entry.local?.mtimeCli ?? entry.local?.mtimeSvr ?? 0;
    const remoteTime = entry.remote?.mtimeCli ?? entry.remote?.mtimeSvr ?? 0;
    return remoteTime > localTime;
  }
  return false;
}

export interface SkippedIncompatiblePath {
  path: string;
  reason: string;
}

function isLocalPathWriteError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const maybeErr = err as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (maybeErr.code === "ENOENT" || maybeErr.code === "EINVAL") {
    return true;
  }
  if (typeof maybeErr.message === "string") {
    if (
      /\bENOENT\b/.test(maybeErr.message) ||
      /\bEINVAL\b/.test(maybeErr.message)
    ) {
      return true;
    }
  }
  if (maybeErr.cause !== undefined && maybeErr.cause !== err) {
    return isLocalPathWriteError(maybeErr.cause);
  }
  return false;
}

/**
 * Every input variable should be mockable, so that testable.
 */
async function readRemoteMetadataSafe(
  fsRemote: FakeFs,
  remoteEntityList?: Entity[]
): Promise<{ metadata?: MetadataOnRemote; corrupted: boolean }> {
  const candidates = [
    DEFAULT_FILE_NAME_FOR_METADATAONREMOTE,
    DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2,
  ];
  // If remoteEntityList was provided and we are in plaintext mode, check presence first
  // (in E2EE mode fsEncrypt skips metadata files from remoteEntityList, so we still probe).
  const hasAnyInList =
    remoteEntityList === undefined ||
    remoteEntityList.some(
      (e) =>
        e.key === DEFAULT_FILE_NAME_FOR_METADATAONREMOTE ||
        e.key === DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2 ||
        e.keyRaw === DEFAULT_FILE_NAME_FOR_METADATAONREMOTE ||
        e.keyRaw === DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2
    );

  // If remoteEntityList is non-empty and none of the items are metadata,
  // still allow probing when E2EE might have filtered it out, but skip if list is empty.
  if (
    remoteEntityList !== undefined &&
    remoteEntityList.length === 0 &&
    !hasAnyInList
  ) {
    return { metadata: undefined, corrupted: false };
  }

  for (const candidate of candidates) {
    try {
      const buf = await fsRemote.readFile(candidate);
      const parsed = safeDeserializeMetadataOnRemote(buf);
      if (parsed.corrupted) {
        console.error(
          `Corrupted remote metadata (${candidate}): ${parsed.errorMessage ?? "unknown error"}`
        );
        return { metadata: undefined, corrupted: true };
      }
      return { metadata: parsed.metadata, corrupted: false };
    } catch {
      // File does not exist on remote or is unreadable; try next candidate
    }
  }
  return { metadata: undefined, corrupted: false };
}

export async function syncer(
  fsLocal: FakeFs,
  fsRemote: FakeFs,
  fsEncrypt: FakeFsEncrypt,
  profiler: Profiler | undefined,
  db: InternalDBs,
  triggerSource: SyncTriggerSourceType,
  profileID: string,
  vaultRandomID: string,
  configDir: string,
  settings: MynaSyncPluginSettings,
  _pluginVersion: string,
  _configSaver: () => Promise<any>,
  getProtectModifyPercentageErrorStrFunc: any,
  markIsSyncingFunc: (isSyncing: boolean) => void,
  notifyFunc?: (s: SyncTriggerSourceType, step: number) => Promise<any>,
  errNotifyFunc?: (s: SyncTriggerSourceType, error: Error) => Promise<any>,
  ribboonFunc?: (s: SyncTriggerSourceType, step: number) => Promise<any>,
  statusBarFunc?: (
    s: SyncTriggerSourceType,
    step: number,
    everythingOk: boolean
  ) => any,
  callbackSyncProcess?: any,
  platform?: PlatformFlags,
  bypassModifyProtection = false
) {
  console.info(`starting sync.`);
  markIsSyncingFunc(true);

  let everythingOk = true;
  let step = 0;
  let conflictCopyCount = 0;
  let serverMaxFileMB: number | undefined;
  let serverMaxFileBytes: number | undefined;
  const skippedTooLargeFiles: string[] = [];
  const skippedIncompatiblePaths: SkippedIncompatiblePath[] = [];
  let syncPlan: SyncPlanType | undefined;
  let syncError: Error | undefined;

  try {
    await notifyFunc?.(triggerSource, step);

    step = 1;
    await notifyFunc?.(triggerSource, step);
    await ribboonFunc?.(triggerSource, step);
    await statusBarFunc?.(triggerSource, step, everythingOk);
    profiler?.insert("start big sync func");

    step = 2;
    await notifyFunc?.(triggerSource, step);
    await ribboonFunc?.(triggerSource, step);
    await statusBarFunc?.(triggerSource, step, everythingOk);
    if (fsEncrypt.innerFs !== fsRemote) {
      throw Error(`your enc should has inner of the remote`);
    }
    const passwordCheckResult = await fsEncrypt.isPasswordOk();
    if (!passwordCheckResult.ok) {
      throw Error(passwordCheckResult.reason);
    }
    const remoteWithLimits = fsRemote as unknown as {
      fetchServerLimits?: () => Promise<ServerLimits>;
      getServerLimits?: () => ServerLimits;
    };
    if (typeof remoteWithLimits.fetchServerLimits === "function") {
      try {
        const limits = await remoteWithLimits.fetchServerLimits();
        serverMaxFileMB = limits.maxFileMB;
        serverMaxFileBytes = limits.maxFileBytes;
      } catch (err) {
        console.warn("Failed to fetch server limits from /v1/me:", err);
      }
    } else if (typeof remoteWithLimits.getServerLimits === "function") {
      const limits = remoteWithLimits.getServerLimits();
      serverMaxFileMB = limits.maxFileMB;
      serverMaxFileBytes = limits.maxFileBytes;
    }
    profiler?.insert(
      `finish step${step} (list partial remote and check password)`
    );

    step = 3;
    await notifyFunc?.(triggerSource, step);
    await ribboonFunc?.(triggerSource, step);
    await statusBarFunc?.(triggerSource, step, everythingOk);
    const remoteEntityList = await fsEncrypt.walk();
    profiler?.insert(`finish step${step} (list remote)`);

    const remoteMetaRes = await readRemoteMetadataSafe(fsRemote);
    const remoteDeletionsMap = buildRemoteDeletionsMap(remoteMetaRes.metadata);

    step = 4;
    await notifyFunc?.(triggerSource, step);
    await ribboonFunc?.(triggerSource, step);
    await statusBarFunc?.(triggerSource, step, everythingOk);
    const localEntityList = await fsLocal.walk();
    profiler?.insert(`finish step${step} (list local)`);

    step = 5;
    await notifyFunc?.(triggerSource, step);
    await ribboonFunc?.(triggerSource, step);
    await statusBarFunc?.(triggerSource, step, everythingOk);
    const prevSyncEntityList = await getAllPrevSyncRecordsByVaultAndProfile(
      db,
      vaultRandomID,
      profileID
    );
    profiler?.insert(`finish step${step} (prev sync)`);

    step = 6;
    await notifyFunc?.(triggerSource, step);
    await ribboonFunc?.(triggerSource, step);
    await statusBarFunc?.(triggerSource, step, everythingOk);
    let mixedEntityMappings = await ensembleMixedEnties(
      localEntityList,
      prevSyncEntityList,
      remoteEntityList,
      configDir,
      settings.syncUnderscoreItems ?? false,
      settings.ignorePaths ?? [],
      settings.onlyAllowPaths ?? [],
      fsEncrypt,
      settings.serviceType,
      profiler,
      settings.pathFilterSyntax ?? "glob",
      settings.configSync
    );
    profiler?.insert(`finish step${step} (build partial mixedEntity)`);

    const resolvedConflictAction = settings.conflictAction ?? "keep_both";
    const effectiveMaxUploadBytes = computeEffectiveMaxUploadBytes(
      settings.skipSizeLargerThan,
      serverMaxFileBytes
    );
    mixedEntityMappings = await getSyncPlanInplace(
      mixedEntityMappings,
      settings.skipSizeLargerThan ?? -1,
      resolvedConflictAction,
      settings.syncDirection ?? "bidirectional",
      profiler,
      settings,
      triggerSource,
      configDir,
      remoteDeletionsMap
    );
    if (
      effectiveMaxUploadBytes > 0 &&
      serverMaxFileBytes !== undefined &&
      serverMaxFileBytes > 0
    ) {
      for (const [key, entry] of Object.entries(mixedEntityMappings)) {
        if (key === "/$@meta" || !entry.change) {
          continue;
        }
        if (
          entry.decision !== undefined &&
          UPLOAD_DECISIONS.has(entry.decision)
        ) {
          const uploadSize = entry.local?.sizeEnc ?? entry.local?.sizeRaw ?? 0;
          if (uploadSize > effectiveMaxUploadBytes) {
            entry.change = false;
            entry.decision = "local_is_created_too_large_then_do_nothing";
            skippedTooLargeFiles.push(key);
          }
        }
      }
    }
    const remoteKeys = remoteEntityList
      .map((e) => e.key)
      .filter((k): k is string => k !== undefined);
    const caseCollisions = findCaseCollisions(remoteKeys, platform);
    for (const [key, entry] of Object.entries(mixedEntityMappings)) {
      if (key === "/$@meta" || !entry.change) {
        continue;
      }
      if (isPullToLocalDecision(entry)) {
        const compatReason =
          validateRemotePathForPlatform(key, platform) ??
          caseCollisions.get(key) ??
          null;
        if (compatReason !== null) {
          entry.change = false;
          entry.decision = "remote_is_incompatible_then_do_nothing";
          skippedIncompatiblePaths.push({ path: key, reason: compatReason });
          console.warn(
            `Skipping incompatible remote path "${key}": ${compatReason}`
          );
        }
      }
    }
    console.debug(`mixedEntityMappings:`);
    console.debug(mixedEntityMappings); // for debugging
    syncPlan = mixedEntityMappings;
    profiler?.insert("finish building full sync plan");

    if (triggerSource !== "dry") {
      await insertSyncPlanRecordByVault(
        db,
        mixedEntityMappings,
        vaultRandomID,
        settings.serviceType
      );
      profiler?.insert("finish writing sync plan");
    }
    profiler?.insert(`finish step${step} (make plan)`);

    // The operations above are almost read only and kind of safe.
    // The operations below begins to write or delete (!!!) something.

    step = 7;
    if (triggerSource !== "dry") {
      await notifyFunc?.(triggerSource, step);
      await ribboonFunc?.(triggerSource, step);
      await statusBarFunc?.(triggerSource, step, everythingOk);

      const succeededRemoteDeletions: DeletionOnRemote[] = [];
      const succeededResurrections = new Set<string>();
      const onOperationSuccess = (val: MixedEntity) => {
        if (
          val.decision === "local_is_deleted_thus_also_delete_remote" ||
          val.decision === "folder_to_be_deleted_on_remote" ||
          val.decision === "folder_to_be_deleted_on_both"
        ) {
          succeededRemoteDeletions.push({
            key: val.key,
            actionWhen: Date.now(),
          });
        } else if (
          val.decision === "local_is_created_then_push" ||
          val.decision === "local_is_modified_then_push" ||
          val.decision === "folder_existed_local_then_also_create_remote" ||
          val.decision === "conflict_created_then_keep_local" ||
          val.decision === "conflict_modified_then_keep_local"
        ) {
          succeededResurrections.add(val.key);
        }
      };

      try {
        await doActualSync(
          mixedEntityMappings,
          fsLocal,
          fsEncrypt,
          vaultRandomID,
          profileID,
          settings.concurrency ?? 5,
          settings.protectModifyPercentage ?? 50,
          getProtectModifyPercentageErrorStrFunc,
          db,
          profiler,
          resolvedConflictAction,
          triggerSource,
          callbackSyncProcess,
          () => {
            conflictCopyCount += 1;
          },
          (skipped) => {
            skippedIncompatiblePaths.push(skipped);
          },
          bypassModifyProtection,
          onOperationSuccess
        );
      } finally {
        if (
          succeededRemoteDeletions.length > 0 ||
          remoteMetaRes.corrupted ||
          (remoteMetaRes.metadata !== undefined &&
            succeededResurrections.size > 0)
        ) {
          try {
            const latestMetaRes = await readRemoteMetadataSafe(fsRemote);
            const merged = mergeMetadataOnRemote(
              latestMetaRes.metadata,
              succeededRemoteDeletions,
              succeededResurrections
            );
            const payload = new TextEncoder().encode(
              serializeMetadataOnRemote(merged)
            );
            const now = Date.now();
            await fsRemote.writeFile(
              DEFAULT_FILE_NAME_FOR_METADATAONREMOTE,
              payload.buffer as ArrayBuffer,
              now,
              now
            );
          } catch (metaWriteErr) {
            console.error(
              "Failed to update remote deletion metadata:",
              metaWriteErr
            );
          }
        }
      }
      profiler?.insert(`finish step${step} (actual sync)`);
    } else {
      await notifyFunc?.(triggerSource, step);
      await ribboonFunc?.(triggerSource, step);
      await statusBarFunc?.(triggerSource, step, everythingOk);
      profiler?.insert(
        `finish step${step} (skip actual sync because of dry run)`
      );
    }
  } catch (error: any) {
    profiler?.insert("start error branch");
    everythingOk = false;
    syncError = error instanceof Error ? error : new Error(String(error));
    await errNotifyFunc?.(triggerSource, error as Error);

    profiler?.insert("finish error branch");
  }

  profiler?.insert("finish syncRun");
  await profiler?.save(db, vaultRandomID, settings.serviceType);

  step = 8;
  await notifyFunc?.(triggerSource, step);
  await ribboonFunc?.(triggerSource, step);
  await statusBarFunc?.(triggerSource, step, everythingOk);

  console.info(`ending sync.`);
  markIsSyncingFunc(false);
  return {
    conflictCopyCount,
    skippedTooLargeFiles,
    skippedIncompatiblePaths,
    serverMaxFileMB,
    syncPlan,
    everythingOk,
    syncError,
  };
}
