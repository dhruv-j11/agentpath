import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

export class LocalFileUnavailable extends Error {}

/** A stored record exists but is malformed, inconsistent, or uses an unsupported schema version. */
export class StoredRecordInvalid extends Error {}

export function isInvalidRecord(error: unknown) {
  return error instanceof StoredRecordInvalid;
}

// Parse failures of stored data become a typed error so callers can isolate one bad record.
export function parseRecord<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError")) {
      throw new StoredRecordInvalid("The stored record is invalid.", { cause: error });
    }
    throw error;
  }
}

export function isMissing(error: unknown) {
  return error instanceof LocalFileUnavailable ||
    (error instanceof Error && "code" in error && ["ENOENT", "ELOOP", "ENOTDIR"].includes(String(error.code)));
}

// Callers supply schema-validated segments underneath a trusted local workspace.
export async function readLocalFile(root: string, relative: string, limit: number) {
  const segments = relative.split("/");
  if (segments.some((segment) => !/^[a-z0-9_.-]+$/i.test(segment) || segment === "." || segment === "..")) {
    throw new LocalFileUnavailable();
  }
  let directory = root;
  for (const segment of ["", ...segments.slice(0, -1)]) {
    directory = join(directory, segment);
    if (!(await lstat(directory)).isDirectory()) throw new LocalFileUnavailable();
  }
  const path = join(root, relative);
  if (!(await lstat(path)).isFile()) throw new LocalFileUnavailable();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new LocalFileUnavailable();
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}
