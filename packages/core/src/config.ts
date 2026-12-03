import { join } from "node:path";
import { atomicWriteJson, getConfigDir, readJsonFileIfExists } from "./fs-utils.js";
import { DEFAULT_MODELURI_MCP_URL } from "./mcp-client.js";
import { DEFAULT_MODELURI_REGISTRY_URL } from "./registry.js";
import type {
  PluginConfig,
  PreviewPolicy,
  ResolverBackendKind,
  SubscriptionConfig,
  UpdateMode,
} from "./types.js";
import { parseModelUri } from "./uri.js";

export const DEFAULT_CONFIG: PluginConfig = {
  mode: "notify",
  resolverBackend: "registry",
  showOnlyUpdates: false,
  cacheTtlHours: 12,
  testCacheTtlHours: 24,
  deniedTestCacheTtlHours: 6,
  defaultPreviewPolicy: "ga-only",
  registryUrl: DEFAULT_MODELURI_REGISTRY_URL,
  mcpUrl: DEFAULT_MODELURI_MCP_URL,
  subscriptions: {},
};

export function getDefaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getConfigDir(env), "config.json");
}

function isUpdateMode(v: unknown): v is UpdateMode {
  return v === "notify" || v === "auto";
}

function isPreviewPolicy(v: unknown): v is PreviewPolicy {
  return v === "ga-only" || v === "opt-in";
}

function isResolverBackend(v: unknown): v is ResolverBackendKind {
  return v === "registry" || v === "mcp";
}

function validatePositiveNumber(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid config: '${field}' must be a positive number`);
  }
  return value;
}

export function validateConfig(raw: unknown): PluginConfig {
  if (raw === null || raw === undefined) {
    return { ...DEFAULT_CONFIG, subscriptions: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid config: root must be a JSON object");
  }

  const obj = raw as Record<string, unknown>;

  const mode = obj["mode"] === undefined ? DEFAULT_CONFIG.mode : obj["mode"];
  if (!isUpdateMode(mode)) {
    throw new Error(`Invalid config: 'mode' must be "notify" or "auto"`);
  }

  const resolverBackend =
    obj["resolverBackend"] === undefined
      ? DEFAULT_CONFIG.resolverBackend
      : obj["resolverBackend"];
  if (!isResolverBackend(resolverBackend)) {
    throw new Error(`Invalid config: 'resolverBackend' must be "registry" or "mcp"`);
  }

  const showOnlyUpdates =
    obj["showOnlyUpdates"] === undefined
      ? DEFAULT_CONFIG.showOnlyUpdates
      : obj["showOnlyUpdates"];
  if (typeof showOnlyUpdates !== "boolean") {
    throw new Error(`Invalid config: 'showOnlyUpdates' must be a boolean`);
  }

  const defaultPreviewPolicy =
    obj["defaultPreviewPolicy"] === undefined
      ? DEFAULT_CONFIG.defaultPreviewPolicy
      : obj["defaultPreviewPolicy"];
  if (!isPreviewPolicy(defaultPreviewPolicy)) {
    throw new Error(`Invalid config: 'defaultPreviewPolicy' must be "ga-only" or "opt-in"`);
  }

  const cacheTtlHours = validatePositiveNumber(
    obj["cacheTtlHours"],
    "cacheTtlHours",
    DEFAULT_CONFIG.cacheTtlHours,
  );
  const testCacheTtlHours = validatePositiveNumber(
    obj["testCacheTtlHours"],
    "testCacheTtlHours",
    DEFAULT_CONFIG.testCacheTtlHours,
  );
  const deniedTestCacheTtlHours = validatePositiveNumber(
    obj["deniedTestCacheTtlHours"],
    "deniedTestCacheTtlHours",
    DEFAULT_CONFIG.deniedTestCacheTtlHours,
  );

  const registryUrl =
    obj["registryUrl"] === undefined ? DEFAULT_CONFIG.registryUrl : obj["registryUrl"];
  if (typeof registryUrl !== "string" || !registryUrl.startsWith("https://")) {
    throw new Error(`Invalid config: 'registryUrl' must be a valid https:// URL`);
  }

  const mcpUrl = obj["mcpUrl"] === undefined ? DEFAULT_CONFIG.mcpUrl : obj["mcpUrl"];
  if (typeof mcpUrl !== "string" || !mcpUrl.startsWith("https://")) {
    throw new Error(`Invalid config: 'mcpUrl' must be a valid https:// URL`);
  }

  const subscriptions: Record<string, SubscriptionConfig> = {};
  if (obj["subscriptions"] !== undefined) {
    if (
      typeof obj["subscriptions"] !== "object" ||
      obj["subscriptions"] === null ||
      Array.isArray(obj["subscriptions"])
    ) {
      throw new Error("Invalid config: 'subscriptions' must be an object");
    }

    for (const [provider, rawSub] of Object.entries(
      obj["subscriptions"] as Record<string, unknown>,
    )) {
      if (typeof rawSub !== "object" || rawSub === null || Array.isArray(rawSub)) {
        throw new Error(`Invalid config: subscriptions.${provider} must be an object`);
      }
      const subObj = rawSub as Record<string, unknown>;
      const enabled = subObj["enabled"] === undefined ? true : subObj["enabled"];
      if (typeof enabled !== "boolean") {
        throw new Error(
          `Invalid config: subscriptions.${provider}.enabled must be a boolean`,
        );
      }

      let previewPolicy: PreviewPolicy | undefined;
      if (subObj["previewPolicy"] !== undefined) {
        if (!isPreviewPolicy(subObj["previewPolicy"])) {
          throw new Error(
            `Invalid config: subscriptions.${provider}.previewPolicy must be "ga-only" or "opt-in"`,
          );
        }
        previewPolicy = subObj["previewPolicy"];
      }

      const tracks: Record<string, string> = {};
      if (subObj["tracks"] !== undefined) {
        if (
          typeof subObj["tracks"] !== "object" ||
          subObj["tracks"] === null ||
          Array.isArray(subObj["tracks"])
        ) {
          throw new Error(`Invalid config: subscriptions.${provider}.tracks must be an object`);
        }
        for (const [trackKey, uri] of Object.entries(
          subObj["tracks"] as Record<string, unknown>,
        )) {
          if (typeof uri !== "string" || parseModelUri(uri) === null) {
            throw new Error(
              `Invalid config: subscriptions.${provider}.tracks.${trackKey} has invalid model URI "${String(uri)}"`,
            );
          }
          tracks[trackKey] = uri;
        }
      }

      subscriptions[provider] = {
        enabled,
        ...(previewPolicy !== undefined ? { previewPolicy } : {}),
        tracks,
      };
    }
  }

  return {
    mode,
    resolverBackend,
    showOnlyUpdates,
    cacheTtlHours,
    testCacheTtlHours,
    deniedTestCacheTtlHours,
    defaultPreviewPolicy,
    registryUrl,
    mcpUrl,
    subscriptions,
  };
}

export class ConfigStore {
  private readonly filePath: string;

  constructor(filePath: string = getDefaultConfigPath()) {
    this.filePath = filePath;
  }

  public getPath(): string {
    return this.filePath;
  }

  public async load(): Promise<PluginConfig> {
    const raw = await readJsonFileIfExists<unknown>(this.filePath);
    return validateConfig(raw);
  }

  public async save(config: PluginConfig): Promise<void> {
    const validated = validateConfig(config);
    await atomicWriteJson(this.filePath, validated, { mode: 0o600 });
  }

  /**
   * Convenience helper to toggle a single subscription on or off without disturbing other settings.
   */
  public async setSubscriptionEnabled(
    provider: string,
    enabled: boolean,
  ): Promise<PluginConfig> {
    const current = await this.load();
    const existing = current.subscriptions[provider];
    const updated: PluginConfig = {
      ...current,
      subscriptions: {
        ...current.subscriptions,
        [provider]: {
          enabled,
          ...(existing?.previewPolicy !== undefined
            ? { previewPolicy: existing.previewPolicy }
            : {}),
          tracks: existing?.tracks ?? {},
        },
      },
    };
    await this.save(updated);
    return updated;
  }

  /**
   * Renames a track key (e.g. `models:antigravity-gemini-3.7-flash` -> `models:antigravity-gemini-3.8-flash`)
   * after an automatic config update so subsequent startups keep tracking the renamed entry.
   */
  public async renameTrackKey(
    provider: string,
    oldTrackKey: string,
    newTrackKey: string,
  ): Promise<PluginConfig> {
    const current = await this.load();
    const existing = current.subscriptions[provider];
    if (!existing || !Object.hasOwn(existing.tracks, oldTrackKey) || oldTrackKey === newTrackKey) {
      return current;
    }

    const nextTracks: Record<string, string> = {};
    for (const [k, v] of Object.entries(existing.tracks)) {
      if (k === oldTrackKey) {
        nextTracks[newTrackKey] = v;
      } else {
        nextTracks[k] = v;
      }
    }

    const updated: PluginConfig = {
      ...current,
      subscriptions: {
        ...current.subscriptions,
        [provider]: {
          enabled: existing.enabled,
          ...(existing.previewPolicy !== undefined
            ? { previewPolicy: existing.previewPolicy }
            : {}),
          tracks: nextTracks,
        },
      },
    };
    await this.save(updated);
    return updated;
  }

  public async setShowOnlyUpdates(showOnlyUpdates: boolean): Promise<PluginConfig> {
    const current = await this.load();
    const updated: PluginConfig = { ...current, showOnlyUpdates };
    await this.save(updated);
    return updated;
  }
}
