import { join } from "node:path";
import {
  atomicWriteJson,
  getCacheDir,
  readJsonFileIfExists,
} from "./fs-utils.js";
import type {
  RegistryDocument,
  RegistryEntry,
  RegistryFetchOptions,
  RegistrySource,
} from "./types.js";

export const DEFAULT_MODELURI_REGISTRY_URL =
  "https://raw.githubusercontent.com/modeluri/spec/main/registry.json";

export const DEFAULT_MAX_REGISTRY_BYTES = 10 * 1024 * 1024; // 10 MiB safety cap
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

interface CachedRegistryFile {
  readonly fetchedAt: string;
  readonly etag?: string;
  readonly sourceUrl: string;
  readonly registry: RegistryDocument;
}

export interface ModelUriRegistrySourceOptions {
  readonly url?: string;
  readonly cacheFilePath?: string;
  readonly cacheTtlMs?: number;
  readonly fetchTimeoutMs?: number;
  readonly maxBytes?: number;
  readonly allowInsecureHttp?: boolean;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
}

export function validateRegistryDocument(data: unknown): RegistryDocument {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("Invalid registry: root must be a JSON object");
  }
  const obj = data as Record<string, unknown>;
  if (typeof obj["spec"] !== "string" || obj["spec"].length === 0) {
    throw new Error("Invalid registry: missing string 'spec'");
  }
  if (typeof obj["updated"] !== "string" || obj["updated"].length === 0) {
    throw new Error("Invalid registry: missing string 'updated'");
  }
  if (!Array.isArray(obj["entries"])) {
    throw new Error("Invalid registry: missing array 'entries'");
  }

  const entries: RegistryEntry[] = [];
  for (let i = 0; i < obj["entries"].length; i++) {
    const raw = obj["entries"][i];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`Invalid registry entry at index ${i}: must be an object`);
    }
    const e = raw as Record<string, unknown>;
    if (typeof e["uri"] !== "string" || !e["uri"].startsWith("model:")) {
      throw new Error(`Invalid registry entry at index ${i}: invalid 'uri'`);
    }
    if (typeof e["current"] !== "boolean") {
      throw new Error(`Invalid registry entry at index ${i}: 'current' must be boolean`);
    }
    if (typeof e["native"] !== "object" || e["native"] === null || Array.isArray(e["native"])) {
      throw new Error(`Invalid registry entry at index ${i}: 'native' must be an object`);
    }
    const nativeRecord: Record<string, string> = {};
    for (const [k, v] of Object.entries(e["native"] as Record<string, unknown>)) {
      if (typeof v !== "string") {
        throw new Error(`Invalid registry entry at index ${i}: native.${k} must be string`);
      }
      nativeRecord[k] = v;
    }

    const entry: {
      uri: string;
      native: Record<string, string>;
      current: boolean;
      released?: string;
      license?: string;
      tier_source?: string;
      evidence?: string;
    } = {
      uri: e["uri"],
      native: nativeRecord,
      current: e["current"],
    };
    if (typeof e["released"] === "string") entry.released = e["released"];
    if (typeof e["license"] === "string") entry.license = e["license"];
    if (typeof e["tier_source"] === "string") entry.tier_source = e["tier_source"];
    if (typeof e["evidence"] === "string") entry.evidence = e["evidence"];
    entries.push(entry);
  }

  let specials: Record<string, string> | undefined;
  if (obj["specials"] !== undefined) {
    if (
      typeof obj["specials"] !== "object" ||
      obj["specials"] === null ||
      Array.isArray(obj["specials"])
    ) {
      throw new Error("Invalid registry: 'specials' must be an object");
    }
    specials = {};
    for (const [k, v] of Object.entries(obj["specials"] as Record<string, unknown>)) {
      if (typeof v === "string") specials[k] = v;
    }
  }

  const doc: {
    spec: string;
    updated: string;
    entries: RegistryEntry[];
    license?: string;
    note?: string;
    specials?: Record<string, string>;
  } = {
    spec: obj["spec"],
    updated: obj["updated"],
    entries,
  };
  if (typeof obj["license"] === "string") doc.license = obj["license"];
  if (typeof obj["note"] === "string") doc.note = obj["note"];
  if (specials !== undefined) doc.specials = specials;

  return doc;
}

/**
 * Fetches modeluri registry.json with:
 * - Strict HTTPS enforcement (unless allowInsecureHttp is set for local tests)
 * - Zero user-identifying headers or secrets
 * - ETag conditional requests (If-None-Match)
 * - Atomic local disk caching with TTL
 * - Stale-while-revalidate / offline graceful fallback to last known-good cache
 * - Response byte-size guard and strict schema validation
 */
export class ModelUriRegistrySource implements RegistrySource {
  public readonly name = "modeluri-registry";

  private readonly url: string;
  private readonly cacheFilePath: string;
  private readonly cacheTtlMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(options: ModelUriRegistrySourceOptions = {}) {
    this.url = options.url ?? DEFAULT_MODELURI_REGISTRY_URL;
    const parsedUrl = new URL(this.url);
    if (parsedUrl.protocol !== "https:" && !options.allowInsecureHttp) {
      throw new Error(
        `Refusing non-HTTPS registry URL "${this.url}". Use https:// for production safety.`,
      );
    }

    this.cacheFilePath =
      options.cacheFilePath ?? join(getCacheDir(), "modeluri-registry-cache.json");
    this.cacheTtlMs = options.cacheTtlMs ?? 12 * 60 * 60 * 1000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_REGISTRY_BYTES;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  public async getRegistry(options: RegistryFetchOptions = {}): Promise<RegistryDocument> {
    const cached = await this.readCacheSafe();

    if (
      cached &&
      !options.forceRefresh &&
      cached.sourceUrl === this.url &&
      this.isCacheFresh(cached.fetchedAt)
    ) {
      return cached.registry;
    }

    try {
      const fresh = await this.fetchRemote(cached, options.signal);
      return fresh;
    } catch (err) {
      // Production safety: never crash harness startup if offline or upstream is down,
      // as long as we have a previously validated cached registry.
      if (cached) {
        return cached.registry;
      }
      throw err;
    }
  }

  private isCacheFresh(fetchedAtIso: string): boolean {
    const ts = Date.parse(fetchedAtIso);
    if (!Number.isFinite(ts)) return false;
    return this.now() - ts < this.cacheTtlMs;
  }

  private async readCacheSafe(): Promise<CachedRegistryFile | null> {
    try {
      const raw = await readJsonFileIfExists<CachedRegistryFile>(this.cacheFilePath);
      if (!raw || typeof raw !== "object") return null;
      const registry = validateRegistryDocument(raw.registry);
      return {
        fetchedAt: typeof raw.fetchedAt === "string" ? raw.fetchedAt : new Date(0).toISOString(),
        sourceUrl: typeof raw.sourceUrl === "string" ? raw.sourceUrl : "",
        ...(typeof raw.etag === "string" ? { etag: raw.etag } : {}),
        registry,
      };
    } catch {
      // Corrupted cache file is ignored; we'll re-fetch cleanly.
      return null;
    }
  }

  private async fetchRemote(
    cached: CachedRegistryFile | null,
    externalSignal?: AbortSignal,
  ): Promise<RegistryDocument> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (cached?.etag && cached.sourceUrl === this.url) {
      headers["If-None-Match"] = cached.etag;
    }

    const timeoutSignal = AbortSignal.timeout(this.fetchTimeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;

    const response = await this.fetchFn(this.url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal,
    });

    if (response.status === 304 && cached) {
      const refreshed: CachedRegistryFile = {
        ...cached,
        fetchedAt: new Date(this.now()).toISOString(),
      };
      await atomicWriteJson(this.cacheFilePath, refreshed).catch(() => {});
      return cached.registry;
    }

    if (!response.ok) {
      throw new Error(
        `Failed to fetch registry from ${this.url}: HTTP ${response.status} ${response.statusText}`,
      );
    }

    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > this.maxBytes) {
        throw new Error(
          `Registry payload too large (${len} bytes > max ${this.maxBytes} bytes)`,
        );
      }
    }

    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > this.maxBytes) {
      throw new Error(`Registry payload exceeded max allowed size (${this.maxBytes} bytes)`);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(
        `Registry response is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const registry = validateRegistryDocument(parsed);
    const etag = response.headers.get("etag") ?? undefined;
    const toStore: CachedRegistryFile = {
      fetchedAt: new Date(this.now()).toISOString(),
      sourceUrl: this.url,
      ...(etag ? { etag } : {}),
      registry,
    };

    // Best-effort cache persistence (never fail resolution if cache dir is read-only).
    await atomicWriteJson(this.cacheFilePath, toStore).catch(() => {});
    return registry;
  }
}

/**
 * In-memory RegistrySource useful for testing or embedded snapshots.
 */
export class StaticRegistrySource implements RegistrySource {
  public readonly name: string;
  private readonly registry: RegistryDocument;

  constructor(registry: RegistryDocument, name = "static-registry") {
    this.registry = validateRegistryDocument(registry);
    this.name = name;
  }

  public async getRegistry(): Promise<RegistryDocument> {
    return this.registry;
  }
}
