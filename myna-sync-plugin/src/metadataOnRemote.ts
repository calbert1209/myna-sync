import isEqual from "lodash/isEqual";
import { base64url } from "rfc4648";
import { reverseString } from "./misc";

const DEFAULT_README_FOR_METADATAONREMOTE =
  "Do NOT edit or delete the file manually. This file is for the plugin remotely-save to store some necessary meta data on the remote services. Its content is slightly obfuscated.";

const DEFAULT_VERSION_FOR_METADATAONREMOTE = "20220220";

export const DEFAULT_FILE_NAME_FOR_METADATAONREMOTE =
  "_remotely-save-metadata-on-remote.json";

export const DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2 =
  "_remotely-save-metadata-on-remote.bin";

export interface DeletionOnRemote {
  key: string;
  actionWhen: number;
}

export interface MetadataOnRemote {
  version?: string;
  generatedWhen?: number;
  deletions?: DeletionOnRemote[];
}

export const isEqualMetadataOnRemote = (
  a: MetadataOnRemote | undefined,
  b: MetadataOnRemote | undefined
) => {
  const m1 = a === undefined ? { deletions: [] } : a;
  const m2 = b === undefined ? { deletions: [] } : b;

  // we only need to compare deletions
  const d1 = m1.deletions === undefined ? [] : m1.deletions;
  const d2 = m2.deletions === undefined ? [] : m2.deletions;
  return isEqual(d1, d2);
};

export const serializeMetadataOnRemote = (x: MetadataOnRemote) => {
  const y: MetadataOnRemote = {
    version: x.version ?? DEFAULT_VERSION_FOR_METADATAONREMOTE,
    generatedWhen: x.generatedWhen ?? Date.now(),
    deletions: x.deletions ?? [],
  };

  const z = {
    readme: DEFAULT_README_FOR_METADATAONREMOTE,
    d: reverseString(
      base64url.stringify(Buffer.from(JSON.stringify(y), "utf-8"), {
        pad: false,
      })
    ),
  };

  return JSON.stringify(z, null, 2);
};

export const deserializeMetadataOnRemote = (x: string | ArrayBuffer) => {
  let y1 = "";
  if (typeof x === "string") {
    y1 = x;
  } else {
    y1 = new TextDecoder().decode(x);
  }

  let y2: any;
  try {
    y2 = JSON.parse(y1);
  } catch (e) {
    throw new Error(
      `invalid remote meta data file with first few chars: ${y1.slice(0, 5)}`
    );
  }

  if (!("readme" in y2 && "d" in y2)) {
    throw new Error(
      'invalid remote meta data file (no "readme" or "d" fields)!'
    );
  }

  let y3: string;
  try {
    y3 = (
      base64url.parse(reverseString(y2["d"]), {
        out: Buffer.allocUnsafe as any,
        loose: true,
      }) as Buffer
    ).toString("utf-8");
  } catch (e) {
    throw new Error('invalid remote meta data file (invalid "d" field)!');
  }

  let y4: MetadataOnRemote;
  try {
    y4 = JSON.parse(y3) as MetadataOnRemote;
  } catch (e) {
    throw new Error(
      `invalid remote meta data file with \"d\" field with first few chars: ${y3.slice(
        0,
        5
      )}`
    );
  }
  return y4;
};

export const MAX_REMOTE_DELETION_TOMBSTONES = 5000;

export interface SafeDeserializeMetadataResult {
  metadata?: MetadataOnRemote;
  corrupted: boolean;
  errorMessage?: string;
}

/**
 * Safely deserializes `_remotely-save-metadata-on-remote.json` (or `.bin`),
 * catching JSON/base64url corruption without throwing.
 */
export function safeDeserializeMetadataOnRemote(
  x: string | ArrayBuffer
): SafeDeserializeMetadataResult {
  try {
    const parsed = deserializeMetadataOnRemote(x);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      (parsed.deletions !== undefined && !Array.isArray(parsed.deletions))
    ) {
      return {
        corrupted: true,
        errorMessage:
          "invalid remote metadata structure (deletions is not an array)",
      };
    }
    return { metadata: parsed, corrupted: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { corrupted: true, errorMessage: msg };
  }
}

/**
 * Merges remote deletion tombstones by key using the latest `actionWhen`
 * timestamp, removing any keys that were resurrected (re-uploaded), and
 * capping total tombstones to `MAX_REMOTE_DELETION_TOMBSTONES`.
 */
export function mergeMetadataOnRemote(
  base: MetadataOnRemote | undefined,
  additions: readonly DeletionOnRemote[],
  resurrectedKeys?: ReadonlySet<string>
): MetadataOnRemote {
  const byKey = new Map<string, number>();

  for (const d of base?.deletions ?? []) {
    if (d && typeof d.key === "string" && typeof d.actionWhen === "number") {
      const prev = byKey.get(d.key) ?? 0;
      if (d.actionWhen >= prev) {
        byKey.set(d.key, d.actionWhen);
      }
    }
  }

  for (const d of additions) {
    if (d && typeof d.key === "string" && typeof d.actionWhen === "number") {
      const prev = byKey.get(d.key) ?? 0;
      if (d.actionWhen >= prev) {
        byKey.set(d.key, d.actionWhen);
      }
    }
  }

  if (resurrectedKeys) {
    for (const k of resurrectedKeys) {
      byKey.delete(k);
    }
  }

  const deletions: DeletionOnRemote[] = Array.from(byKey.entries())
    .map(([key, actionWhen]) => ({ key, actionWhen }))
    .sort((a, b) => b.actionWhen - a.actionWhen)
    .slice(0, MAX_REMOTE_DELETION_TOMBSTONES);

  return {
    version: DEFAULT_VERSION_FOR_METADATAONREMOTE,
    generatedWhen: Date.now(),
    deletions,
  };
}

/**
 * Converts a MetadataOnRemote object into a key -> latest deletion timestamp map.
 */
export function buildRemoteDeletionsMap(
  metadata: MetadataOnRemote | undefined
): Map<string, number> {
  const map = new Map<string, number>();
  for (const d of metadata?.deletions ?? []) {
    if (d && typeof d.key === "string" && typeof d.actionWhen === "number") {
      const prev = map.get(d.key) ?? 0;
      if (d.actionWhen >= prev) {
        map.set(d.key, d.actionWhen);
      }
    }
  }
  return map;
}
