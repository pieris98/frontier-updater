import { join } from "node:path";
import { atomicWriteJson, getCacheDir, readJsonFileIfExists } from "./fs-utils.js";
import type { SmokeTestOutcome, SmokeTestRecord } from "./types.js";

interface TestCacheFile {
  readonly version: 1;
  readonly entries: Record<string, SmokeTestRecord>;
}

export interface TestCacheOptions {
  readonly filePath?: string;
  readonly okTtlMs?: number;
  readonly deniedTtlMs?: number;
  readonly errorTtlMs?: number;
  readonly now?: () => number;
}

/**
 * Caches ephemeral smoke-test results per (provider, nativeModelId) so harness startup
 * does not repeatedly spend tokens or add latency for models already verified.
 *
 * Uses separate TTLs:
 * - ok: 24h (model confirmed working)
 * - denied: 6h (subscription tier may gain access later)
 * - error: 15m (transient network/rate-limit failure)
 */
export class SmokeTestCache {
  private readonly filePath: string;
  private readonly okTtlMs: number;
  private readonly deniedTtlMs: number;
  private readonly errorTtlMs: number;
  private readonly now: () => number;
  private entries: Record<string, SmokeTestRecord> = {};
  private loaded = false;

  constructor(options: TestCacheOptions = {}) {
    this.filePath = options.filePath ?? join(getCacheDir(), "smoke-test-cache.json");
    this.okTtlMs = options.okTtlMs ?? 24 * 60 * 60 * 1000;
    this.deniedTtlMs = options.deniedTtlMs ?? 6 * 60 * 60 * 1000;
    this.errorTtlMs = options.errorTtlMs ?? 15 * 60 * 1000;
    this.now = options.now ?? (() => Date.now());
  }

  private key(provider: string, nativeModelId: string): string {
    return `${provider}::${nativeModelId}`;
  }

  private ttlFor(status: SmokeTestRecord["status"]): number {
    switch (status) {
      case "ok":
        return this.okTtlMs;
      case "denied":
        return this.deniedTtlMs;
      case "error":
        return this.errorTtlMs;
    }
  }

  public async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const data = await readJsonFileIfExists<TestCacheFile>(this.filePath);
      if (data && data.version === 1 && typeof data.entries === "object" && data.entries !== null) {
        this.entries = { ...data.entries };
      }
    } catch {
      this.entries = {};
    }
  }

  public async get(provider: string, nativeModelId: string): Promise<SmokeTestRecord | null> {
    await this.load();
    const record = this.entries[this.key(provider, nativeModelId)];
    if (!record) return null;

    const checkedTs = Date.parse(record.checkedAt);
    if (!Number.isFinite(checkedTs)) return null;

    if (this.now() - checkedTs >= this.ttlFor(record.status)) {
      delete this.entries[this.key(provider, nativeModelId)];
      return null;
    }
    return record;
  }

  public async set(
    provider: string,
    nativeModelId: string,
    outcome: SmokeTestOutcome,
  ): Promise<SmokeTestRecord> {
    await this.load();
    const record: SmokeTestRecord = {
      status: outcome.status,
      checkedAt: new Date(this.now()).toISOString(),
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
      ...(outcome.latencyMs !== undefined ? { latencyMs: outcome.latencyMs } : {}),
    };
    this.entries[this.key(provider, nativeModelId)] = record;
    await this.persist();
    return record;
  }

  public async invalidate(provider: string, nativeModelId?: string): Promise<void> {
    await this.load();
    if (nativeModelId !== undefined) {
      delete this.entries[this.key(provider, nativeModelId)];
    } else {
      const prefix = `${provider}::`;
      for (const k of Object.keys(this.entries)) {
        if (k.startsWith(prefix)) delete this.entries[k];
      }
    }
    await this.persist();
  }

  public async clear(): Promise<void> {
    await this.load();
    this.entries = {};
    await this.persist();
  }

  private async persist(): Promise<void> {
    const payload: TestCacheFile = {
      version: 1,
      entries: this.entries,
    };
    await atomicWriteJson(this.filePath, payload, { mode: 0o600 }).catch(() => {});
  }
}
