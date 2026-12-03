export type UpdateMode = "notify" | "auto";

export type PreviewPolicy = "ga-only" | "opt-in";

export type ResolverBackendKind = "registry" | "mcp";

export type SmokeTestStatus = "ok" | "denied" | "error";

export interface RegistryEntry {
  readonly uri: string;
  readonly native: Readonly<Record<string, string>>;
  readonly released?: string;
  readonly license?: string;
  readonly tier_source?: string;
  readonly evidence?: string;
  readonly current: boolean;
}

export interface RegistryDocument {
  readonly spec: string;
  readonly updated: string;
  readonly license?: string;
  readonly note?: string;
  readonly specials?: Readonly<Record<string, string>>;
  readonly entries: readonly RegistryEntry[];
}

export interface RegistryFetchOptions {
  readonly forceRefresh?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Pluggable registry source interface so @frontier-updater/core is not locked
 * into a single upstream registry (e.g., modeluri registry.json, or future
 * models.dev / composite sources).
 */
export interface RegistrySource {
  readonly name: string;
  getRegistry(options?: RegistryFetchOptions): Promise<RegistryDocument>;
}

export interface ParsedModelUri {
  readonly publisher: string;
  readonly scope: string;
  readonly tier: string;
  readonly special?: string;
  readonly access?: string;
  readonly weights?: string;
  readonly size?: string;
  readonly quant?: string;
  readonly version?: string;
  readonly author?: string;
  readonly kind?: string;
  readonly host?: string;
}

export type ResolveResult =
  | {
      readonly ok: true;
      readonly uri: string;
      readonly native: string;
      readonly isPreview: boolean;
      readonly released?: string;
      readonly hint?: string;
    }
  | {
      readonly ok: false;
      readonly code: 1 | 2;
      readonly error: string;
    };

export interface ModelResolverBackend {
  readonly name: string;
  resolve(
    uri: string,
    options?: {
      readonly previewPolicy?: PreviewPolicy;
      readonly forceRefresh?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<ResolveResult & { readonly registryUpdated?: string }>;
}

export interface SubscriptionConfig {
  readonly enabled: boolean;
  readonly previewPolicy?: PreviewPolicy;
  /**
   * Maps a harness-specific model slot / track key (e.g. "default", "small_model", "fast")
   * to an unversioned or pinned modeluri (e.g. "model:google/text/light").
   */
  readonly tracks: Readonly<Record<string, string>>;
}

export interface PluginConfig {
  readonly mode: UpdateMode;
  readonly resolverBackend: ResolverBackendKind;
  readonly showOnlyUpdates: boolean;
  readonly cacheTtlHours: number;
  readonly testCacheTtlHours: number;
  readonly deniedTestCacheTtlHours: number;
  readonly defaultPreviewPolicy: PreviewPolicy;
  readonly registryUrl: string;
  readonly mcpUrl: string;
  readonly subscriptions: Readonly<Record<string, SubscriptionConfig>>;
}

export interface HarnessModelBinding {
  readonly provider: string;
  readonly trackKey: string;
  readonly currentModelId: string;
}

export interface SmokeTestOutcome {
  readonly status: SmokeTestStatus;
  readonly reason?: string;
  readonly latencyMs?: number;
}

export interface SmokeTestRecord extends SmokeTestOutcome {
  readonly checkedAt: string;
}

export type CandidateAction =
  | "up-to-date"
  | "notify"
  | "updated"
  | "reverted"
  | "skipped-test-failed"
  | "skipped-disabled"
  | "error";

export interface ModelCheckResult {
  readonly provider: string;
  readonly trackKey: string;
  readonly nextTrackKey?: string;
  readonly requestedUri: string;
  readonly currentModelId: string;
  readonly resolvedPinnedUri?: string;
  readonly candidateModelId?: string;
  readonly isPreview?: boolean;
  readonly hint?: string;
  readonly smokeTest?: SmokeTestRecord;
  readonly action: CandidateAction;
  readonly revertedTo?: string;
  readonly revertFailed?: boolean;
  readonly error?: string;
}

export interface UpdateRunResult {
  readonly mode: UpdateMode;
  readonly registrySource: string;
  readonly registryUpdated?: string;
  readonly checkedAt: string;
  readonly results: readonly ModelCheckResult[];
  readonly warnings: readonly string[];
}

/**
 * Thin adapter implemented per agent harness (OpenCode, Claude Code, Pi, Hermes).
 * Crucially, API keys and OAuth tokens NEVER cross this boundary into core.
 */
export interface HarnessAdapter {
  readonly name: string;
  /**
   * Returns active provider/track bindings currently configured in the harness.
   * Must NOT include secrets or API keys.
   */
  getConfiguredModels(): Promise<readonly HarnessModelBinding[]>;
  /**
   * Executes an ephemeral, non-persisted smoke test inside the harness using
   * the harness's own credentials/provider client.
   */
  smokeTest(
    provider: string,
    candidateModelId: string,
    signal?: AbortSignal,
    trackKey?: string,
  ): Promise<SmokeTestOutcome>;
  /**
   * Persists an updated model identifier to the harness config (atomic write).
   * Core ONLY calls this when mode === "auto" and pre-write smokeTest.status === "ok".
   * May optionally return `{ nextTrackKey }` if the harness renamed the track key
   * (e.g. OpenCode `models:<oldId>` -> `models:<newId>`).
   */
  applyUpdate(
    provider: string,
    trackKey: string,
    newModelId: string,
  ): Promise<void | { readonly nextTrackKey?: string }>;
  /**
   * Optional post-apply verification hook that validates the newly written config
   * actually works in the harness. If this fails (or throws), core immediately
   * reverts the config back to the user's previous working model ID.
   */
  verifyApplied?(
    provider: string,
    trackKey: string,
    newModelId: string,
    signal?: AbortSignal,
  ): Promise<SmokeTestOutcome>;
  /**
   * Reverts a track back to its previous working model ID (or restores backup).
   * If omitted, core falls back to calling applyUpdate(provider, trackKey, previousModelId).
   */
  revertUpdate?(
    provider: string,
    trackKey: string,
    previousModelId: string,
  ): Promise<void>;
  /**
   * Displays a startup notification/popup to the user.
   */
  notify?(result: UpdateRunResult): Promise<void>;
}
