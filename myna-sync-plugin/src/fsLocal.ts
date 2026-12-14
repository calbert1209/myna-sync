import {
  type ConfigSyncSettings,
  DEFAULT_DEBUG_FOLDER,
  type Entity,
} from "./baseTypes";
import { isConfigPathAllowed, isConfigSyncAnyEnabled } from "./configSync";
import { FakeFs } from "./fsAll";

import { TFile, TFolder, type Vault } from "obsidian";
import { mkdirpInVault, statFix, unixTimeToStr } from "./misc";
import type { Profiler } from "./profiler";

export class FakeFsLocal extends FakeFs {
  vault: Vault;
  configDir: string;
  pluginID: string;
  profiler: Profiler | undefined;
  deleteToWhere: "obsidian" | "system";
  configSync?: ConfigSyncSettings;
  kind: "local";
  constructor(
    vault: Vault,
    configDir: string,
    pluginID: string,
    profiler: Profiler | undefined,
    deleteToWhere: "obsidian" | "system",
    configSync?: ConfigSyncSettings
  ) {
    super();

    this.vault = vault;
    this.configDir = configDir;
    this.pluginID = pluginID;
    this.profiler = profiler;
    this.deleteToWhere = deleteToWhere;
    this.configSync = configSync;
    this.kind = "local";
  }

  async walk(): Promise<Entity[]> {
    this.profiler?.addIndent();
    this.profiler?.insert("enter walk for local");
    const local: Entity[] = [];

    const localTAbstractFiles = this.vault.getAllLoadedFiles();
    this.profiler?.insert("finish getting walk for local");
    for (const entry of localTAbstractFiles) {
      let r: Entity | undefined = undefined;
      let key = entry.path;
      if (key.startsWith("/")) {
        // why?
        // just remove leading slash /
        key = key.slice(1);
      }

      if (entry.path === "/" || entry.path === "") {
        // ignore
        continue;
      } else if (entry instanceof TFile) {
        let mtimeLocal: number | undefined = entry.stat.mtime;
        if (mtimeLocal <= 0) {
          mtimeLocal = entry.stat.ctime;
        }
        if (mtimeLocal === 0) {
          mtimeLocal = undefined;
        }
        if (mtimeLocal === undefined) {
          throw Error(
            `Your file has last modified time 0: ${key}, don't know how to deal with it`
          );
        }
        r = {
          key: key, // local always unencrypted
          keyRaw: key,
          mtimeCli: mtimeLocal,
          mtimeSvr: mtimeLocal,
          size: entry.stat.size, // local always unencrypted
          sizeRaw: entry.stat.size,
        };
      } else if (entry instanceof TFolder) {
        key = `${key}/`;
        r = {
          key: key,
          keyRaw: key,
          size: 0,
          sizeRaw: 0,
        };
      } else {
        throw Error(`unexpected ${entry}`);
      }

      if (r.keyRaw.startsWith(DEFAULT_DEBUG_FOLDER)) {
        // skip listing the debug folder,
        // which should always not involved in sync
        // continue;
      } else {
        local.push(r);
      }
    }

    this.profiler?.insert("finish transforming walk for local");

    if (isConfigSyncAnyEnabled(this.configSync)) {
      await this.walkConfigDir(local);
    }

    this.profiler?.insert("finish walk for local");
    this.profiler?.removeIndent();
    return local;
  }

  private async walkConfigDir(local: Entity[]): Promise<void> {
    const cleanConfigDir = this.configDir.replace(/\/+$/, "");
    if (!(await this.vault.adapter.exists(cleanConfigDir))) {
      return;
    }

    local.push({
      key: `${cleanConfigDir}/`,
      keyRaw: `${cleanConfigDir}/`,
      size: 0,
      sizeRaw: 0,
    });

    const queue: string[] = [cleanConfigDir];
    while (queue.length > 0) {
      const dir = queue.shift()!;
      const listed = await this.vault.adapter.list(dir);
      for (const folder of listed.folders) {
        const folderKey = folder.endsWith("/") ? folder : `${folder}/`;
        if (
          isConfigPathAllowed(
            folderKey,
            this.configDir,
            this.configSync,
            this.pluginID
          )
        ) {
          local.push({
            key: folderKey,
            keyRaw: folderKey,
            size: 0,
            sizeRaw: 0,
          });
          queue.push(folder.replace(/\/+$/, ""));
        }
      }
      for (const filePath of listed.files) {
        if (
          !isConfigPathAllowed(
            filePath,
            this.configDir,
            this.configSync,
            this.pluginID
          )
        ) {
          continue;
        }
        const statRes = await this.vault.adapter.stat(filePath);
        if (!statRes) continue;
        let mtimeLocal: number | undefined = statRes.mtime;
        if (mtimeLocal <= 0) {
          mtimeLocal = statRes.ctime;
        }
        if (mtimeLocal <= 0) {
          mtimeLocal = Date.now();
        }
        local.push({
          key: filePath,
          keyRaw: filePath,
          mtimeCli: mtimeLocal,
          mtimeSvr: mtimeLocal,
          ctimeCli: statRes.ctime,
          size: statRes.size,
          sizeRaw: statRes.size,
        });
      }
    }
  }

  async walkPartial(): Promise<Entity[]> {
    return await this.walk();
  }

  async stat(key: string): Promise<Entity> {
    const statRes = await statFix(this.vault, key);
    if (statRes === undefined || statRes === null) {
      throw Error(`${key} does not exist! cannot stat for local`);
    }
    const isFolder = statRes.type === "folder";
    return {
      key: isFolder ? `${key}/` : key, // local always unencrypted
      keyRaw: isFolder ? `${key}/` : key,
      ctimeCli: statRes.ctime,
      mtimeCli: statRes.mtime,
      mtimeSvr: statRes.mtime,
      ctimeCliFmt: unixTimeToStr(statRes.ctime),
      mtimeCliFmt: unixTimeToStr(statRes.mtime),
      mtimeSvrFmt: unixTimeToStr(statRes.mtime),
      size: statRes.size, // local always unencrypted
      sizeRaw: statRes.size,
    };
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    // console.debug(`mkdir: ${key}`);
    await mkdirpInVault(key, this.vault);
    return await this.stat(key);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    await this.vault.adapter.writeBinary(key, content, {
      mtime: mtime,
      ctime: ctime,
    });
    return await this.stat(key);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    return await this.vault.adapter.readBinary(key);
  }

  async rename(key1: string, key2: string): Promise<void> {
    return await this.vault.adapter.rename(key1, key2);
  }

  async rm(key: string): Promise<void> {
    if (this.deleteToWhere === "obsidian") {
      await this.vault.adapter.trashLocal(key);
    } else {
      // "system"
      if (!(await this.vault.adapter.trashSystem(key))) {
        await this.vault.adapter.trashLocal(key);
      }
    }
  }
  async checkConnect(callbackFunc?: any): Promise<boolean> {
    return true;
  }

  async getUserDisplayName(): Promise<string> {
    throw new Error("Method not implemented.");
  }

  async revokeAuth(): Promise<any> {
    throw new Error("Method not implemented.");
  }

  allowEmptyFile(): boolean {
    return true;
  }
}
