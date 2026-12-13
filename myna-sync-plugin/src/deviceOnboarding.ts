import type { MynaSyncPluginSettings } from "./baseTypes";
import type { SecretStorageLike } from "./configPersist";

export const SETUP_PROTOCOL_ACTION = "myna-sync-setup";

export interface SecretStorageWritable extends SecretStorageLike {
  setSecret(id: string, secret: string): void | Promise<void>;
}

export interface DeviceSetupPayload {
  endpointUrl: string;
  vaultId: string;
  authToken: string;
  password?: string;
}

export type ParseSetupParamsResult =
  | { valid: true; payload: DeviceSetupPayload }
  | { valid: false; error: string };

/**
 * Builds an `obsidian://myna-sync-setup?...` deep link URI.
 * Excludes the E2EE password unless `includePassword` is explicitly true.
 */
export function buildSetupDeepLinkUri(
  payload: DeviceSetupPayload,
  includePassword = false
): string {
  const params = new URLSearchParams();
  params.set("endpointUrl", payload.endpointUrl.trim());
  params.set("vaultId", payload.vaultId.trim() || "default");
  params.set("authToken", payload.authToken);
  if (includePassword && payload.password && payload.password.length > 0) {
    params.set("password", payload.password);
  }
  return `obsidian://${SETUP_PROTOCOL_ACTION}?${params.toString()}`;
}

/**
 * Parses and validates parameters received from `registerObsidianProtocolHandler`.
 */
export function parseSetupDeepLinkParams(
  params: Record<string, string | undefined>
): ParseSetupParamsResult {
  const endpointRaw = (params.endpointUrl ?? "").trim();
  const vaultId = (params.vaultId ?? "").trim();
  const authToken = (params.authToken ?? "").trim();
  const password = params.password;

  if (!endpointRaw) {
    return { valid: false, error: "Missing endpointUrl parameter." };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(endpointRaw);
  } catch {
    return { valid: false, error: "Invalid endpointUrl format." };
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return {
      valid: false,
      error: "endpointUrl must use http:// or https://.",
    };
  }
  if (!vaultId) {
    return { valid: false, error: "Missing vaultId parameter." };
  }
  if (!authToken) {
    return { valid: false, error: "Missing authToken parameter." };
  }

  return {
    valid: true,
    payload: {
      endpointUrl: endpointRaw.replace(/\/+$/, ""),
      vaultId,
      authToken,
      password: password && password.length > 0 ? password : undefined,
    },
  };
}

/**
 * Persists device setup secrets exclusively into Obsidian SecretStorage and
 * updates `settings` with secret IDs only (never raw tokens or passwords).
 */
export async function applyDeviceSetupSecretsAndSettings(
  secretStorage: SecretStorageWritable,
  settings: MynaSyncPluginSettings,
  payload: DeviceSetupPayload
): Promise<{ authTokenSecretId: string; passwordSecretId: string }> {
  const authTokenSecretId =
    settings.remote?.authTokenSecretId?.trim() || "myna-sync-auth-token";
  await secretStorage.setSecret(authTokenSecretId, payload.authToken);

  let passwordSecretId = settings.passwordSecretId?.trim() ?? "";
  if (payload.password && payload.password.length > 0) {
    if (!passwordSecretId) {
      passwordSecretId = "myna-sync-e2ee-password";
    }
    await secretStorage.setSecret(passwordSecretId, payload.password);
    settings.passwordSecretId = passwordSecretId;
    settings.encryptionMethod = "openssl-base64";
  }

  settings.remote = {
    ...settings.remote,
    endpointUrl: payload.endpointUrl,
    vaultId: payload.vaultId,
    authTokenSecretId,
  };
  delete settings.remote.authToken;
  delete settings.password;

  return { authTokenSecretId, passwordSecretId };
}
