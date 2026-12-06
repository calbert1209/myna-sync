import cloneDeep from "lodash/cloneDeep";
import {
  DEFAULT_REMOTE_CONFIG,
  type MynaSyncPluginSettings,
} from "./baseTypes";

export interface SecretStorageLike {
  getSecret(id: string): string | null;
}

/**
 * Resolve a single SecretStorage reference or fall back to an existing/empty value.
 */
const resolveSecret = (
  secretStorage: SecretStorageLike | undefined,
  secretId: string | undefined,
  fallback: string | undefined,
  label: string
): string => {
  const trimmedId = secretId?.trim() ?? "";
  if (trimmedId === "") {
    return fallback ?? "";
  }
  const secretVal = secretStorage?.getSecret(trimmedId) ?? null;
  if (secretVal === null) {
    throw new Error(
      `${label} "${trimmedId}" was not found in Obsidian SecretStorage.`
    );
  }
  return secretVal;
};

/**
 * Strip runtime-only secret values before writing plain JSON to data.json.
 */
export const sanitizeSettingsForSave = (
  settings: MynaSyncPluginSettings
): MynaSyncPluginSettings => {
  const sanitized = cloneDeep(settings);
  if (sanitized.remote) {
    delete sanitized.remote.authToken;
  }
  delete sanitized.password;
  return sanitized;
};

/**
 * Resolve SecretStorage references into a runtime-only settings clone
 * without mutating the persisted settings object.
 */
export const resolveRuntimeSecrets = (
  secretStorage: SecretStorageLike | undefined,
  settings: MynaSyncPluginSettings
): MynaSyncPluginSettings => {
  const resolved = cloneDeep(settings);
  if (!resolved.remote) {
    resolved.remote = { ...DEFAULT_REMOTE_CONFIG };
  }

  resolved.remote.authToken = resolveSecret(
    secretStorage,
    resolved.remote.authTokenSecretId,
    resolved.remote.authToken,
    "Remote auth token"
  );

  resolved.password = resolveSecret(
    secretStorage,
    resolved.passwordSecretId,
    resolved.password,
    "Encryption password"
  );

  return resolved;
};
