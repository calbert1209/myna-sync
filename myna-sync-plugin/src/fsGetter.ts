import type { MynaSyncPluginSettings } from "./baseTypes";
import type { FakeFs } from "./fsAll";
import { FakeFsS3 } from "./fsS3";

/**
 * To avoid circular dependency, we need a new file here.
 */
export function getClient(
  settings: MynaSyncPluginSettings,
  _vaultName?: string,
  _saveUpdatedConfigFunc?: () => Promise<any>
): FakeFs {
  switch (settings.serviceType) {
    case "s3":
      return new FakeFsS3(settings.s3);
    default:
      throw Error(`cannot init client for serviceType=${settings.serviceType}`);
  }
}
