// biome-ignore lint/suspicious/noShadowRestrictedNames: aggregate-error polyfill for ES2018 target
import AggregateError from "aggregate-error";

export type CryptoErrorCause =
  | "wrong_password_or_mixed"
  | "remote_encrypted_no_local_password"
  | "method_mismatch"
  | "unknown_method";

export interface TranslatedCryptoError {
  title: string;
  message: string;
  cause: CryptoErrorCause;
  rawMessage: string;
}

function matchSingleErrorMessage(
  rawMessage: string
): TranslatedCryptoError | null {
  const normalized = rawMessage.trim();
  if (!normalized) {
    return null;
  }

  if (normalized.includes("remote_encrypted_local_no_password")) {
    return {
      title: "Encryption Password Required",
      cause: "remote_encrypted_no_local_password",
      rawMessage,
      message:
        "The remote vault contains encrypted files, but no encryption password is configured on this device. Set the matching Encryption Password in Settings, or wipe the remote vault if you want to start fresh.",
    };
  }

  if (normalized.includes("encryption_method_not_matched")) {
    return {
      title: "Encryption Method Mismatch",
      cause: "method_mismatch",
      rawMessage,
      message:
        "The remote vault's encryption format does not match the configured encryption method on this device. Check your Encryption Password setting or wipe the remote vault to re-upload.",
    };
  }

  if (normalized.includes("unknown_encryption_method")) {
    return {
      title: "Unsupported Encryption Method",
      cause: "unknown_method",
      rawMessage,
      message:
        "An encryption password is configured, but the encryption method is unknown. Re-select your Encryption Password in Settings to fix this.",
    };
  }

  if (
    normalized.includes("password_not_matched") ||
    normalized.includes(
      "password_or_method_not_matched_or_remote_not_encrypted"
    ) ||
    normalized.includes("Data P must be a multiple of 16 long") ||
    normalized.includes("decryption failed") ||
    normalized.includes("cannot decrypt name=") ||
    normalized.includes("cannot decrypt content")
  ) {
    return {
      title: "Encryption Password Mismatch or Mixed Remote State",
      cause: "wrong_password_or_mixed",
      rawMessage,
      message:
        "Decryption failed. The configured Encryption Password does not match the remote vault, or the remote vault contains mixed encrypted and unencrypted files. Change your Encryption Password or wipe the remote vault to re-upload cleanly.",
    };
  }

  return null;
}

/**
 * Translate opaque upstream crypto/decryption errors into an actionable
 * explanation, or return `null` when the error is unrelated to encryption.
 */
export function translateCryptoError(
  error: unknown
): TranslatedCryptoError | null {
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const translated = translateCryptoError(inner);
      if (translated !== null) {
        return translated;
      }
    }
  }

  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (!rawMessage) {
    return null;
  }

  return matchSingleErrorMessage(rawMessage);
}
