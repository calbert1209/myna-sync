import cloneDeep from "lodash/cloneDeep";
import type { MynaSyncPluginSettings } from "./baseTypes";

export interface SecretStorageLike {
  getSecret(id: string): string | null;
}

/**
 * Strip runtime-only secret values before writing plain JSON to data.json.
 */
export const sanitizeSettingsForSave = (
  settings: MynaSyncPluginSettings
): MynaSyncPluginSettings => {
  const sanitized = cloneDeep(settings);
  if (sanitized.s3) {
    delete sanitized.s3.s3SecretAccessKey;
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

  const s3SecretId = resolved.s3?.s3SecretAccessKeySecretId?.trim() ?? "";
  if (s3SecretId !== "") {
    const secretVal = secretStorage?.getSecret(s3SecretId) ?? null;
    if (secretVal === null) {
      throw new Error(
        `S3 Secret Access Key "${s3SecretId}" was not found in Obsidian SecretStorage.`
      );
    }
    resolved.s3.s3SecretAccessKey = secretVal;
  } else {
    resolved.s3.s3SecretAccessKey = resolved.s3.s3SecretAccessKey ?? "";
  }

  const passwordSecretId = resolved.passwordSecretId?.trim() ?? "";
  if (passwordSecretId !== "") {
    const passwordVal = secretStorage?.getSecret(passwordSecretId) ?? null;
    if (passwordVal === null) {
      throw new Error(
        `Encryption password "${passwordSecretId}" was not found in Obsidian SecretStorage.`
      );
    }
    resolved.password = passwordVal;
  } else {
    resolved.password = resolved.password ?? "";
  }

  return resolved;
};
