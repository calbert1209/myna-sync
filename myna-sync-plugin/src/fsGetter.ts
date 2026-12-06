import type { MynaSyncPluginSettings } from "./baseTypes";
import type { FakeFs } from "./fsAll";
import { FakeFsRemote } from "./fsRemote";

/**
 * To avoid circular dependency, we need a new file here.
 */
export function getClient(
  settings: MynaSyncPluginSettings,
  _vaultName?: string,
  _saveUpdatedConfigFunc?: () => Promise<any>
): FakeFs {
  switch (settings.serviceType) {
    case "myna":
      return new FakeFsRemote(settings.remote);
    default:
      throw Error(`cannot init client for serviceType=${settings.serviceType}`);
  }
}
