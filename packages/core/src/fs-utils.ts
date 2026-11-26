import {
  chmod,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";

export const APP_NAME = "frontier-updater";

export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  if (xdg) return join(xdg, APP_NAME);
  return join(homedir(), ".config", APP_NAME);
}

export function getCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env["XDG_CACHE_HOME"]?.trim();
  if (xdg) return join(xdg, APP_NAME);
  return join(homedir(), ".cache", APP_NAME);
}

/**
 * Atomically writes text content to targetPath using a unique sibling temp file
 * and rename(), ensuring concurrent reads never observe partial/corrupted files.
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string,
  options?: { readonly mode?: number },
): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });

  const tmpName = `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmpPath = join(dir, tmpName);
  const fileMode = options?.mode ?? 0o600;

  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: fileMode });
    try {
      await chmod(tmpPath, fileMode);
    } catch {
      // Ignore chmod errors on filesystems that don't support POSIX modes.
    }
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function atomicWriteJson(
  targetPath: string,
  data: unknown,
  options?: { readonly mode?: number },
): Promise<void> {
  await atomicWriteFile(targetPath, `${JSON.stringify(data, null, 2)}\n`, options);
}

export const DEFAULT_MAX_BACKUPS = 5;

/**
 * Creates a timestamped backup copy before modifying a user's harness config,
 * and prunes older frontier-updater backups beyond `maxBackups` (default 5).
 */
export async function createBackupFile(
  targetPath: string,
  options?: { readonly maxBackups?: number },
): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${targetPath}.${stamp}.bak`;
  await copyFile(targetPath, backupPath);

  const maxBackups = options?.maxBackups ?? DEFAULT_MAX_BACKUPS;
  if (maxBackups > 0) {
    await pruneOldBackups(targetPath, maxBackups).catch(() => {});
  }
  return backupPath;
}

const BACKUP_STAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.bak$/;

async function pruneOldBackups(targetPath: string, maxBackups: number): Promise<void> {
  const dir = dirname(targetPath);
  const base = basename(targetPath);
  const prefix = `${base}.`;
  const entries = await readdir(dir);
  const matching = entries
    .filter((name) => name.startsWith(prefix) && BACKUP_STAMP_RE.test(name.slice(prefix.length)))
    .sort(); // ISO timestamps sort chronologically ascending

  const excess = matching.length - maxBackups;
  for (let i = 0; i < excess; i++) {
    const oldest = matching[i];
    if (oldest) {
      await rm(join(dir, oldest), { force: true }).catch(() => {});
    }
  }
}

export function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isNodeError(err) && err.code === "EPERM";
  }
}

export interface LockHandle {
  release(): Promise<void>;
}

/**
 * Acquires an exclusive cross-process lockfile (`O_CREAT | O_EXCL`) with automatic
 * stale-lock cleanup (dead PID or expired TTL). Returns null if already held by an
 * active process.
 */
export async function acquireLock(
  lockPath: string,
  options?: { readonly ttlMs?: number; readonly now?: () => number },
): Promise<LockHandle | null> {
  const ttlMs = options?.ttlMs ?? 2 * 60 * 1000;
  const now = options?.now ?? (() => Date.now());
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  const tryCreate = async (): Promise<LockHandle | null> => {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      try {
        await fh.writeFile(
          JSON.stringify({ pid: process.pid, acquiredAt: now() }),
          "utf8",
        );
      } finally {
        await fh.close();
      }
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          await rm(lockPath, { force: true }).catch(() => {});
        },
      };
    } catch (err) {
      if (isNodeError(err) && err.code === "EEXIST") {
        return null;
      }
      throw err;
    }
  };

  const first = await tryCreate();
  if (first) return first;

  // Check if existing lock is stale (dead PID or expired TTL).
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { pid?: number; acquiredAt?: number };
    const expired =
      typeof parsed.acquiredAt !== "number" || now() - parsed.acquiredAt > ttlMs;
    const dead = typeof parsed.pid !== "number" || !isPidAlive(parsed.pid);
    if (expired || dead) {
      await rm(lockPath, { force: true }).catch(() => {});
      return await tryCreate();
    }
  } catch {
    // Unreadable/corrupt lock file — remove and retry once.
    await rm(lockPath, { force: true }).catch(() => {});
    return await tryCreate();
  }

  return null;
}

export async function readJsonFileIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

export function isNodeError(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === "object" && err !== null && "code" in err;
}
