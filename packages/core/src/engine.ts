import { resolveModelUri } from "./resolver.js";
import { SmokeTestCache } from "./test-cache.js";
import type {
  HarnessAdapter,
  HarnessModelBinding,
  ModelCheckResult,
  ModelResolverBackend,
  PluginConfig,
  PreviewPolicy,
  RegistryDocument,
  RegistrySource,
  ResolveResult,
  SmokeTestRecord,
  UpdateRunResult,
} from "./types.js";

export class RegistryResolverBackend implements ModelResolverBackend {
  public readonly name: string;
  private readonly registrySource: RegistrySource;

  constructor(registrySource: RegistrySource) {
    this.registrySource = registrySource;
    this.name = registrySource.name;
  }

  public async resolve(
    uri: string,
    options: {
      readonly previewPolicy?: PreviewPolicy;
      readonly forceRefresh?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ResolveResult & { readonly registryUpdated?: string }> {
    const registry = await this.registrySource.getRegistry({
      ...(options.forceRefresh !== undefined ? { forceRefresh: options.forceRefresh } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const res = resolveModelUri(registry, uri, {
      ...(options.previewPolicy !== undefined
        ? { previewPolicy: options.previewPolicy }
        : {}),
    });
    return { ...res, registryUpdated: registry.updated };
  }
}

export type UpdateEngineOptions = (
  | { readonly registrySource: RegistrySource; readonly resolverBackend?: never }
  | { readonly resolverBackend: ModelResolverBackend; readonly registrySource?: never }
) & {
  readonly testCache?: SmokeTestCache;
  readonly smokeTestTimeoutMs?: number;
  readonly now?: () => number;
};

export interface RunOptions {
  readonly forceRegistryRefresh?: boolean;
  readonly bypassTestCache?: boolean;
  readonly signal?: AbortSignal;
}

export class UpdateEngine {
  private readonly registrySource?: RegistrySource;
  private readonly resolverBackend: ModelResolverBackend;
  private readonly testCache: SmokeTestCache;
  private readonly smokeTestTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: UpdateEngineOptions) {
    if (options.resolverBackend) {
      this.resolverBackend = options.resolverBackend;
    } else {
      this.registrySource = options.registrySource;
      this.resolverBackend = new RegistryResolverBackend(options.registrySource);
    }
    this.testCache = options.testCache ?? new SmokeTestCache();
    this.smokeTestTimeoutMs = options.smokeTestTimeoutMs ?? 15_000;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Executes one full check/update cycle against a HarnessAdapter:
   * 1. Resolves active modeluri tracks via RegistrySource (registry.json) or ModelUriMcpClient.
   * 2. Reads active harness model bindings (never touching secrets).
   * 3. Skips disabled subscriptions.
   * 4. Runs an ephemeral in-harness smoke test ONLY when a new candidate ID is found.
   * 5. In "auto" mode, applies updates ONLY if pre-write smoke test passes, then verifies
   *    the applied config (when verifyApplied is provided) and AUTOMATICALLY REVERTS to the
   *    user's previous working model if anything fails — never leaving the harness broken.
   * 6. Always invokes adapter.notify() with the structured summary (including any reverts).
   */
  public async run(
    adapter: HarnessAdapter,
    config: PluginConfig,
    options: RunOptions = {},
  ): Promise<UpdateRunResult> {
    const checkedAt = new Date(this.now()).toISOString();
    const warnings: string[] = [];

    // If backed by a RegistrySource, fetch once per run so all tracks see a consistent snapshot.
    let snapshotRegistry: RegistryDocument | undefined;
    let registryUpdated: string | undefined;
    if (this.registrySource) {
      snapshotRegistry = await this.registrySource.getRegistry({
        ...(options.forceRegistryRefresh !== undefined
          ? { forceRefresh: options.forceRegistryRefresh }
          : {}),
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
      registryUpdated = snapshotRegistry.updated;
    }

    const bindings = await adapter.getConfiguredModels();
    const bindingIndex = new Map<string, HarnessModelBinding>();
    for (const b of bindings) {
      bindingIndex.set(`${b.provider}::${b.trackKey}`, b);
    }

    const results: ModelCheckResult[] = [];

    for (const [provider, subConfig] of Object.entries(config.subscriptions)) {
      if (!subConfig.enabled) {
        for (const [trackKey, requestedUri] of Object.entries(subConfig.tracks)) {
          const binding = bindingIndex.get(`${provider}::${trackKey}`);
          results.push({
            provider,
            trackKey,
            requestedUri,
            currentModelId: binding?.currentModelId ?? "",
            action: "skipped-disabled",
          });
        }
        continue;
      }

      const previewPolicy = subConfig.previewPolicy ?? config.defaultPreviewPolicy;

      for (const [trackKey, requestedUri] of Object.entries(subConfig.tracks)) {
        const binding = bindingIndex.get(`${provider}::${trackKey}`);
        if (!binding) {
          warnings.push(
            `Track "${provider}/${trackKey}" is configured in frontier-updater but not present in ${adapter.name} config`,
          );
          continue;
        }

        let resolved: ResolveResult & { readonly registryUpdated?: string };
        try {
          if (snapshotRegistry) {
            resolved = resolveModelUri(snapshotRegistry, requestedUri, { previewPolicy });
          } else {
            resolved = await this.resolverBackend.resolve(requestedUri, {
              previewPolicy,
              ...(options.forceRegistryRefresh !== undefined
                ? { forceRefresh: options.forceRegistryRefresh }
                : {}),
              ...(options.signal !== undefined ? { signal: options.signal } : {}),
            });
            if (resolved.registryUpdated) {
              registryUpdated = resolved.registryUpdated;
            }
          }
        } catch (err) {
          results.push({
            provider,
            trackKey,
            requestedUri,
            currentModelId: binding.currentModelId,
            action: "error",
            error: `Resolution failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }

        if (!resolved.ok) {
          results.push({
            provider,
            trackKey,
            requestedUri,
            currentModelId: binding.currentModelId,
            action: "error",
            error: resolved.error,
          });
          continue;
        }

        if (resolved.native === binding.currentModelId) {
          results.push({
            provider,
            trackKey,
            requestedUri,
            currentModelId: binding.currentModelId,
            resolvedPinnedUri: resolved.uri,
            candidateModelId: resolved.native,
            isPreview: resolved.isPreview,
            ...(resolved.hint !== undefined ? { hint: resolved.hint } : {}),
            action: "up-to-date",
          });
          continue;
        }

        // New candidate model discovered — verify ephemerally inside the harness first.
        const smokeTest = await this.runOrGetCachedSmokeTest(
          adapter,
          provider,
          resolved.native,
          trackKey,
          options,
        );

        if (smokeTest.status !== "ok") {
          results.push({
            provider,
            trackKey,
            requestedUri,
            currentModelId: binding.currentModelId,
            resolvedPinnedUri: resolved.uri,
            candidateModelId: resolved.native,
            isPreview: resolved.isPreview,
            ...(resolved.hint !== undefined ? { hint: resolved.hint } : {}),
            smokeTest,
            action: "skipped-test-failed",
          });
          continue;
        }

        if (config.mode === "auto") {
          const applyOutcome = await this.applyWithRevertGuard(
            adapter,
            provider,
            trackKey,
            binding.currentModelId,
            resolved.native,
            options,
            warnings,
          );

          results.push({
            provider,
            trackKey,
            ...(applyOutcome.nextTrackKey !== undefined
              ? { nextTrackKey: applyOutcome.nextTrackKey }
              : {}),
            requestedUri,
            currentModelId: binding.currentModelId,
            resolvedPinnedUri: resolved.uri,
            candidateModelId: resolved.native,
            isPreview: resolved.isPreview,
            ...(resolved.hint !== undefined ? { hint: resolved.hint } : {}),
            smokeTest: applyOutcome.finalSmokeTest ?? smokeTest,
            action: applyOutcome.action,
            ...(applyOutcome.revertedTo !== undefined
              ? { revertedTo: applyOutcome.revertedTo }
              : {}),
            ...(applyOutcome.revertFailed !== undefined
              ? { revertFailed: applyOutcome.revertFailed }
              : {}),
            ...(applyOutcome.error !== undefined ? { error: applyOutcome.error } : {}),
          });
        } else {
          // Safe mode ("notify"): never write to harness config.
          results.push({
            provider,
            trackKey,
            requestedUri,
            currentModelId: binding.currentModelId,
            resolvedPinnedUri: resolved.uri,
            candidateModelId: resolved.native,
            isPreview: resolved.isPreview,
            ...(resolved.hint !== undefined ? { hint: resolved.hint } : {}),
            smokeTest,
            action: "notify",
          });
        }
      }
    }

    const runResult: UpdateRunResult = {
      mode: config.mode,
      registrySource: this.resolverBackend.name,
      ...(registryUpdated !== undefined ? { registryUpdated } : {}),
      checkedAt,
      results,
      warnings,
    };

    if (adapter.notify) {
      await adapter.notify(runResult);
    }

    return runResult;
  }

  /**
   * Transactional apply-verify-revert guard:
   * - Applies the update to harness config.
   * - Runs post-apply verification (if adapter.verifyApplied is provided).
   * - If EITHER applyUpdate throws OR post-apply verification fails, immediately
   *   reverts back to previousModelId so the user's harness never stays broken.
   */
  private async applyWithRevertGuard(
    adapter: HarnessAdapter,
    provider: string,
    trackKey: string,
    previousModelId: string,
    candidateModelId: string,
    options: RunOptions,
    warnings: string[],
  ): Promise<{
    readonly action: "updated" | "reverted" | "error";
    readonly nextTrackKey?: string;
    readonly revertedTo?: string;
    readonly revertFailed?: boolean;
    readonly finalSmokeTest?: SmokeTestRecord;
    readonly error?: string;
  }> {
    let failureReason: string | undefined;
    let finalSmokeTest: SmokeTestRecord | undefined;
    let nextTrackKey: string | undefined;

    try {
      const applyRes = await adapter.applyUpdate(provider, trackKey, candidateModelId);
      if (applyRes && typeof applyRes === "object" && applyRes.nextTrackKey) {
        nextTrackKey = applyRes.nextTrackKey;
      }
    } catch (err) {
      failureReason = `Failed to apply update: ${err instanceof Error ? err.message : String(err)}`;
    }

    if (!failureReason && adapter.verifyApplied) {
      const timeoutSignal = AbortSignal.timeout(this.smokeTestTimeoutMs);
      const signal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
      const start = this.now();

      try {
        const outcome = await adapter.verifyApplied(
          provider,
          trackKey,
          candidateModelId,
          signal,
        );
        const latencyMs = outcome.latencyMs ?? Math.max(0, this.now() - start);
        if (outcome.status !== "ok") {
          finalSmokeTest = await this.testCache.set(provider, candidateModelId, {
            ...outcome,
            latencyMs,
          });
          failureReason =
            outcome.reason ??
            `Post-apply verification failed with status "${outcome.status}"`;
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        finalSmokeTest = await this.testCache.set(provider, candidateModelId, {
          status: "error",
          reason,
          latencyMs: Math.max(0, this.now() - start),
        });
        failureReason = `Post-apply verification threw: ${reason}`;
      }
    }

    if (!failureReason) {
      return {
        action: "updated",
        ...(nextTrackKey !== undefined ? { nextTrackKey } : {}),
      };
    }

    // Something failed — ALWAYS revert back to the user's previous working model.
    try {
      if (adapter.revertUpdate) {
        await adapter.revertUpdate(provider, trackKey, previousModelId);
      } else {
        await adapter.applyUpdate(provider, trackKey, previousModelId);
      }
      return {
        action: "reverted",
        revertedTo: previousModelId,
        ...(finalSmokeTest !== undefined ? { finalSmokeTest } : {}),
        error: failureReason,
      };
    } catch (revertErr) {
      const revertMsg =
        revertErr instanceof Error ? revertErr.message : String(revertErr);
      warnings.push(
        `CRITICAL: Failed to revert "${provider}/${trackKey}" back to "${previousModelId}" after error (${failureReason}): ${revertMsg}`,
      );
      return {
        action: "error",
        revertFailed: true,
        ...(finalSmokeTest !== undefined ? { finalSmokeTest } : {}),
        error: `${failureReason}; revert also failed: ${revertMsg}`,
      };
    }
  }

  private async runOrGetCachedSmokeTest(
    adapter: HarnessAdapter,
    provider: string,
    candidateModelId: string,
    trackKey: string,
    options: RunOptions,
  ): Promise<SmokeTestRecord> {
    if (!options.bypassTestCache) {
      const cached = await this.testCache.get(provider, candidateModelId);
      if (cached) return cached;
    }

    const timeoutSignal = AbortSignal.timeout(this.smokeTestTimeoutMs);
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const start = this.now();
    try {
      const outcome = await adapter.smokeTest(provider, candidateModelId, signal, trackKey);
      const latencyMs = outcome.latencyMs ?? Math.max(0, this.now() - start);
      return await this.testCache.set(provider, candidateModelId, {
        ...outcome,
        latencyMs,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return await this.testCache.set(provider, candidateModelId, {
        status: "error",
        reason,
        latencyMs: Math.max(0, this.now() - start),
      });
    }
  }
}
