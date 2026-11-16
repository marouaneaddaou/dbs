import { createEmptySharedState, isSharedStateDocument, normalizeSharedStateDocument, SHARED_BLOB_PATH, SharedStateDocument } from "@/lib/shared/schema";
import { head, get, put } from "@vercel/blob";
import { readFile, writeFile, mkdir, rename, copyFile, unlink } from "fs/promises";
import { join } from "path";

export interface SharedStateResult {
  state: SharedStateDocument;
  etag?: string | null;
}

export function isBlobConfigured(): boolean {
  return !!process.env.BLOB_READ_WRITE_TOKEN;
}

function getLocalDataPath(): string {
  return join(process.cwd(), ".data", "shared-state.json");
}

function getLocalBackupPath(): string {
  return `${getLocalDataPath()}.bak`;
}

const RENAME_ATTEMPTS = 5;

/**
 * Atomic local write: write to a temp file and rename it into place so a
 * concurrent reader never sees a torn/partial JSON document (which would be
 * treated as empty state and could wipe all data on the next mutation).
 *
 * Before swapping, the previous good document is kept as `.bak` so a failed
 * or invalid read can recover instead of silently starting from empty state.
 * Rename can transiently fail on Windows (antivirus/indexer holding the
 * target), so it is retried; leftovers are cleaned up best-effort.
 */
async function writeLocalFileAtomic(path: string, contents: string): Promise<void> {
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, contents, "utf8");
  try {
    // Only rotate a parseable main file into `.bak` so the backup can never
    // be poisoned by a corrupt document.
    const previous = await readFile(path, "utf8");
    JSON.parse(previous);
    await copyFile(path, `${path}.bak`);
  } catch {
    // No previous file or unreadable/invalid — keep the existing backup.
  }
  let lastError: unknown = null;
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(tmpPath, path);
      return;
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }
  await unlink(tmpPath).catch(() => {});
  throw lastError;
}

/**
 * Reads and validates the local document. Returns `null` only when the file
 * does not exist. Any other failure (I/O error, torn/invalid JSON) throws so
 * callers fail loudly instead of treating existing data as empty state. */
async function readLocalSharedState(): Promise<SharedStateDocument | null> {
  const path = getLocalDataPath();
  try {
    const text = await readFile(path, "utf8");
    const parsed = JSON.parse(text);
    if (isSharedStateDocument(parsed)) {
      return normalizeSharedStateDocument(parsed);
    }
    throw new Error("shared state failed schema validation");
  } catch (err: any) {
    if (err?.code === "ENOENT") return null;
    // Corrupt or unreadable main file: recover from the last good backup.
    try {
      const text = await readFile(getLocalBackupPath(), "utf8");
      const parsed = JSON.parse(text);
      if (isSharedStateDocument(parsed)) {
        return normalizeSharedStateDocument(parsed);
      }
    } catch {
      // Fall through to the original error.
    }
    throw err;
  }
}

export async function readSharedState(): Promise<SharedStateResult> {
  if (isBlobConfigured()) {
    try {
      const headResult = await head(SHARED_BLOB_PATH).catch(() => null);
      const etag = headResult?.etag ?? null;
      const res = await get(SHARED_BLOB_PATH, { access: "private" as any, useCache: false } as any);
      if (!res || res.statusCode !== 200 || !res.stream) {
        return { state: createEmptySharedState(), etag: etag ?? null };
      }
      const reader = res.stream.getReader();
      const chunks: Uint8Array[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(text);
      if (isSharedStateDocument(parsed)) {
        return { state: normalizeSharedStateDocument(parsed), etag };
      }
      return { state: createEmptySharedState(), etag };
    } catch (err: any) {
      if (err?.name === "BlobNotFoundError" || err?.message?.includes("not found") || err?.statusCode === 404) {
        return { state: createEmptySharedState(), etag: null };
      }
      throw err;
    }
  }

  const state = await readLocalSharedState();
  if (state) return { state, etag: null };
  return { state: createEmptySharedState(), etag: null };
}

export async function writeSharedState(state: SharedStateDocument, ifMatch?: string | null): Promise<{ etag?: string | null }> {
  const json = JSON.stringify(state);
  if (isBlobConfigured()) {
    try {
      const result: any = await put(SHARED_BLOB_PATH, json, {
        access: "private",
        contentType: "application/json",
        allowOverwrite: true,
        ifMatch: ifMatch ?? undefined,
      } as any);
      return { etag: result?.etag ?? null };
    } catch (err: any) {
      if (err?.name === "BlobPreconditionFailedError") {
        throw err;
      }
      throw err;
    }
  }

  const path = getLocalDataPath();
  await mkdir(join(process.cwd(), ".data"), { recursive: true });
  await writeLocalFileAtomic(path, json);
  return { etag: null };
}

export async function createSharedStateIfNotExists(state: SharedStateDocument): Promise<{ created: boolean; etag?: string | null }> {
  if (isBlobConfigured()) {
    try {
      const result: any = await put(SHARED_BLOB_PATH, JSON.stringify(state), {
        access: "private",
        contentType: "application/json",
        allowOverwrite: false,
      } as any);
      return { created: true, etag: result?.etag ?? null };
    } catch (err: any) {
      if (err?.name === "BlobAlreadyExistsError" || err?.message?.includes("already exists")) {
        return { created: false, etag: null };
      }
      return { created: false, etag: null };
    }
  }

  const path = getLocalDataPath();
  try {
    const text = await readFile(path, "utf8");
    JSON.parse(text);
    return { created: false, etag: null };
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      // The file exists but is unreadable/invalid: never overwrite it with
      // fresh seeds — surface the error instead of wiping data.
      throw err;
    }
    await mkdir(join(process.cwd(), ".data"), { recursive: true });
    await writeLocalFileAtomic(path, JSON.stringify(state));
    return { created: true, etag: null };
  }
}
