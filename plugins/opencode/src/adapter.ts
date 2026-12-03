import {
  atomicWriteFile,
  sha256,
  type HarnessAdapter,
  type HarnessModelBinding,
  type SmokeTestOutcome,
  type UpdateRunResult,
} from "@frontier-updater/core";
import {
  applyOpencodeConfigUpdate,
  applyPreservedSuffix,
  extractOpencodeBindings,
  readOpencodeConfigRaw,
  resolveOpencodeConfigPath,
  splitProviderModel,
  writeOpencodeConfigWithBackup,
} from "./config-io.js";
import type { OpencodeClientLike, OpencodeToastBody } from "./types.js";

export interface OpenCodeAdapterOptions {
  readonly client: OpencodeClientLike;
  readonly configPath?: string;
  readonly directory?: string;
  readonly createBackupOnWrite?: boolean;
  /**
   * Optional override for post-apply verification. By default, runs a live ephemeral
   * smoke test against the newly applied model to guarantee the updated config works.
   */
  readonly verifyAfterApply?: boolean;
  /**
   * When true, suppresses skipped/failed provider lines and only shows updates/reverts.
   */
  readonly showOnlyUpdates?: boolean;
  /**
   * Invoked when the user clicks "Show only updates" in the interactive startup dialog.
   */
  readonly onShowOnlyUpdatesSelected?: () => Promise<void> | void;
}

function classifyErrorStatus(err: unknown): {
  readonly status: "denied" | "error";
  readonly reason: string;
} {
  const text =
    err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null
        ? JSON.stringify(err)
        : String(err);

  if (
    /\b(401|403|404)\b|unauthorized|forbidden|permission|not found|does not exist|access denied|tier|subscription/i.test(
      text,
    )
  ) {
    return { status: "denied", reason: text };
  }
  return { status: "error", reason: text };
}

/**
 * Normalizes model-specific error strings so repeated errors across multiple models
 * of the same provider collapse cleanly into one provider-level reason.
 */
export function normalizeSkipReason(reason: string): string {
  return reason
    .replace(/^Cannot initialize [^\s:]+:\s*/i, "")
    .replace(/^(Model not found):\s*[^\s]+$/i, "$1")
    .replace(/:\s*model:[^\s]+$/i, "")
    .trim();
}

export interface FormatToastOptions {
  readonly showOnlyUpdates?: boolean;
}

export function formatToastForRun(
  result: UpdateRunResult,
  options: FormatToastOptions = {},
): OpencodeToastBody | null {
  const showOnlyUpdates = options.showOnlyUpdates ?? false;
  const updated = result.results.filter((r) => r.action === "updated");
  const notify = result.results.filter((r) => r.action === "notify");
  const reverted = result.results.filter((r) => r.action === "reverted");
  const criticalErrors = result.results.filter((r) => r.revertFailed);
  const failed = showOnlyUpdates
    ? criticalErrors
    : result.results.filter(
        (r) => r.action === "skipped-test-failed" || r.action === "error",
      );
  const warnings = showOnlyUpdates
    ? result.warnings.filter((w) => w.startsWith("CRITICAL"))
    : result.warnings;

  if (
    updated.length === 0 &&
    notify.length === 0 &&
    reverted.length === 0 &&
    failed.length === 0 &&
    warnings.length === 0
  ) {
    return null;
  }

  const lines: string[] = [];

  for (const item of updated) {
    lines.push(
      `Updated ${item.provider}/${item.trackKey}: ${item.currentModelId} → ${item.candidateModelId}`,
    );
  }
  for (const item of notify) {
    lines.push(
      `Update available (${item.provider}/${item.trackKey}): ${item.currentModelId} → ${item.candidateModelId}`,
    );
  }
  for (const item of reverted) {
    lines.push(
      `Reverted ${item.provider}/${item.trackKey} back to ${item.revertedTo ?? item.currentModelId} (${item.error ?? "verification failed"})`,
    );
  }

  // Group skipped/failed models per provider so each provider's error is shown once.
  const skipsByProvider = new Map<
    string,
    { count: number; reasons: Set<string> }
  >();
  for (const item of failed) {
    const rawReason = item.error ?? item.smokeTest?.reason ?? "check failed";
    const normalized = normalizeSkipReason(rawReason);
    const group = skipsByProvider.get(item.provider) ?? {
      count: 0,
      reasons: new Set<string>(),
    };
    group.count += 1;
    group.reasons.add(normalized);
    skipsByProvider.set(item.provider, group);
  }

  for (const [provider, group] of skipsByProvider.entries()) {
    const label = group.count === 1 ? "1 model" : `${group.count} models`;
    const reasonText = [...group.reasons].join("; ");
    lines.push(`Skipped ${provider} (${label}): ${reasonText}`);
  }

  for (const w of warnings) {
    lines.push(`Warning: ${w}`);
  }

  const variant: OpencodeToastBody["variant"] =
    reverted.length > 0 || criticalErrors.length > 0
      ? "error"
      : failed.length > 0
        ? "warning"
        : updated.length > 0
          ? "success"
          : "info";

  return {
    title: "Frontier Updater",
    message: lines.join("\n"),
    variant,
    duration: reverted.length > 0 ? 12_000 : 8_000,
  };
}

/**
 * OpenCode implementation of HarnessAdapter.
 *
 * Security & Reliability guarantees:
 * - Zero API keys or auth files are ever read by this adapter.
 * - Ephemeral smoke tests run inside OpenCode via client.session.create -> prompt -> delete
 *   (with tools disabled and guaranteed deletion in `finally` so no visible session remains).
 * - Before any write to opencode.json, saves the exact pre-edit file string and creates a
 *   timestamped `.bak` backup. `revertUpdate()` restores the exact pre-edit file atomically.
 */
export class OpenCodeAdapter implements HarnessAdapter {
  public readonly name = "opencode";

  private readonly client: OpencodeClientLike;
  private readonly explicitConfigPath?: string;
  private resolvedConfigPath?: string;
  private readonly directory?: string;
  private readonly createBackupOnWrite: boolean;
  private readonly verifyAfterApply: boolean;
  private readonly showOnlyUpdates: boolean;
  private readonly onShowOnlyUpdatesSelected?: () => Promise<void> | void;
  private lastReadHash?: string;
  private readonly preEditSnapshots = new Map<string, string>();
  private readonly writtenHashes = new Map<string, string>();
  private readonly appliedEffectiveIds = new Map<string, string>();

  constructor(options: OpenCodeAdapterOptions) {
    this.client = options.client;
    if (options.configPath !== undefined) this.explicitConfigPath = options.configPath;
    if (options.directory !== undefined) this.directory = options.directory;
    this.createBackupOnWrite = options.createBackupOnWrite ?? true;
    this.verifyAfterApply = options.verifyAfterApply ?? true;
    this.showOnlyUpdates = options.showOnlyUpdates ?? false;
    if (options.onShowOnlyUpdatesSelected !== undefined) {
      this.onShowOnlyUpdatesSelected = options.onShowOnlyUpdatesSelected;
    }
  }

  private async getConfigPath(): Promise<string> {
    if (!this.resolvedConfigPath) {
      this.resolvedConfigPath = await resolveOpencodeConfigPath(
        this.explicitConfigPath,
        this.directory !== undefined ? { directory: this.directory } : undefined,
      );
    }
    return this.resolvedConfigPath;
  }

  public async getConfiguredModels(): Promise<readonly HarnessModelBinding[]> {
    const configPath = await this.getConfigPath();
    const { raw, parsed } = await readOpencodeConfigRaw(configPath);
    this.lastReadHash = sha256(raw);
    return extractOpencodeBindings(parsed);
  }

  /**
   * Resolves the effective OpenCode model ID (re-applying preserved affixes such as
   * `antigravity-...-medium` or `[1m]`) for a given trackKey.
   */
  private async resolveEffectiveModelId(
    provider: string,
    candidateModelId: string,
    trackKey?: string,
  ): Promise<string> {
    if (!trackKey) return candidateModelId;
    try {
      const configPath = await this.getConfigPath();
      const { parsed } = await readOpencodeConfigRaw(configPath);
      if (trackKey === "model" || trackKey === "small_model") {
        const existingRef = parsed[trackKey];
        const split = typeof existingRef === "string" ? splitProviderModel(existingRef) : null;
        if (split && split.provider === provider) {
          return applyPreservedSuffix(candidateModelId, split.modelId);
        }
      } else if (trackKey.startsWith("models:")) {
        const oldModelKey = trackKey.slice("models:".length);
        return applyPreservedSuffix(candidateModelId, oldModelKey);
      }
    } catch {
      // Fall back to candidateModelId if config cannot be read.
    }
    return candidateModelId;
  }

  /**
   * Executes an ephemeral, non-visible smoke test inside OpenCode using OpenCode's
   * own provider credentials:
   * - On OpenCode v2: uses `client.generate.text()` (completely stateless, zero sessions created!).
   * - On OpenCode v1: uses `session.create -> prompt (tools: {}) -> delete` in `finally`.
   */
  public async smokeTest(
    provider: string,
    candidateModelId: string,
    signal?: AbortSignal,
    trackKey?: string,
  ): Promise<SmokeTestOutcome> {
    const start = Date.now();
    const effectiveModelId = await this.resolveEffectiveModelId(
      provider,
      candidateModelId,
      trackKey,
    );

    const raceWithAbort = async <T>(promise: Promise<T>): Promise<T> => {
      if (!signal) return promise;
      if (signal.aborted) {
        throw signal.reason ?? new Error("Smoke test aborted");
      }
      return await new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new Error("Smoke test timed out"));
        signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (val) => {
            signal.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    };

    // Preferred path (OpenCode v2): stateless non-session text generation.
    if (this.client.generate?.text) {
      try {
        await raceWithAbort(
          this.client.generate.text({
            model: { providerID: provider, id: effectiveModelId },
            prompt: "Reply with OK.",
            maxOutputTokens: 8,
          }),
        );
        return { status: "ok", latencyMs: Date.now() - start };
      } catch (err) {
        const classified = classifyErrorStatus(err);
        return { ...classified, latencyMs: Date.now() - start };
      }
    }

    // Fallback path (OpenCode v1): temporary session with guaranteed deletion in `finally`.
    if (!this.client.session) {
      return {
        status: "error",
        reason: "OpenCode client exposes neither generate.text nor session API",
        latencyMs: Date.now() - start,
      };
    }

    const query = this.directory ? { directory: this.directory } : undefined;
    let sessionId: string | undefined;

    try {
      const created = await this.client.session.create({
        body: { title: `[frontier-updater] ephemeral check ${provider}/${effectiveModelId}` },
        ...(query ? { query } : {}),
      });

      if (created.error || !created.data?.id) {
        return {
          status: "error",
          reason: `Could not create ephemeral OpenCode session: ${JSON.stringify(created.error ?? "missing session id")}`,
          latencyMs: Date.now() - start,
        };
      }

      sessionId = created.data.id;

      const prompted = await this.client.session.prompt({
        path: { id: sessionId },
        body: {
          model: { providerID: provider, modelID: effectiveModelId },
          system: "Reply with OK.",
          tools: {},
          parts: [{ type: "text", text: "OK" }],
        },
        ...(query ? { query } : {}),
      });

      const latencyMs = Date.now() - start;
      if (prompted.error) {
        const classified = classifyErrorStatus(prompted.error);
        return { ...classified, latencyMs };
      }

      // OpenCode's session.prompt can also return an assistant message with an embedded error object.
      const msgError = (prompted.data as { info?: { error?: unknown } } | undefined)?.info?.error;
      if (msgError) {
        const classified = classifyErrorStatus(msgError);
        return { ...classified, latencyMs };
      }

      return { status: "ok", latencyMs };
    } catch (err) {
      const classified = classifyErrorStatus(err);
      return { ...classified, latencyMs: Date.now() - start };
    } finally {
      if (sessionId) {
        await this.client.session
          .delete({
            path: { id: sessionId },
            ...(query ? { query } : {}),
          })
          .catch(() => {});
      }
    }
  }

  public async applyUpdate(
    provider: string,
    trackKey: string,
    newModelId: string,
  ): Promise<{ readonly nextTrackKey?: string }> {
    const configPath = await this.getConfigPath();
    const { raw, parsed, hasComments } = await readOpencodeConfigRaw(configPath);

    if (hasComments) {
      throw new Error(
        `Refusing auto-write on commented JSONC config (${configPath}) to avoid stripping comments; use mode="notify" or remove comments`,
      );
    }

    const currentHash = sha256(raw);
    if (this.lastReadHash !== undefined && currentHash !== this.lastReadHash) {
      throw new Error(
        `${configPath} was modified externally while checks were running; skipping write to preserve your manual edits`,
      );
    }

    const snapshotKey = `${provider}::${trackKey}`;
    this.preEditSnapshots.set(snapshotKey, raw);

    const { updated, effectiveNewModelId } = applyOpencodeConfigUpdate(
      parsed,
      provider,
      trackKey,
      newModelId,
    );
    this.appliedEffectiveIds.set(snapshotKey, effectiveNewModelId);

    await writeOpencodeConfigWithBackup(
      configPath,
      updated,
      this.createBackupOnWrite,
    );

    const writtenRaw = `${JSON.stringify(updated, null, 2)}\n`;
    const writtenHash = sha256(writtenRaw);
    this.writtenHashes.set(snapshotKey, writtenHash);
    this.lastReadHash = writtenHash;

    if (trackKey.startsWith("models:")) {
      return { nextTrackKey: `models:${effectiveNewModelId}` };
    }
    return {};
  }

  public async verifyApplied(
    provider: string,
    trackKey: string,
    newModelId: string,
  ): Promise<SmokeTestOutcome> {
    // 1. Verify the written opencode.json is valid JSON and contains the expected update.
    try {
      const configPath = await this.getConfigPath();
      const { parsed } = await readOpencodeConfigRaw(configPath);
      const bindings = extractOpencodeBindings(parsed);
      const snapshotKey = `${provider}::${trackKey}`;
      const effectiveId = this.appliedEffectiveIds.get(snapshotKey) ?? newModelId;

      const found = bindings.some(
        (b) =>
          b.provider === provider &&
          b.currentModelId === newModelId &&
          (b.trackKey === trackKey || b.trackKey === `models:${effectiveId}`),
      );

      if (!found) {
        return {
          status: "error",
          reason: `Post-write check failed: ${provider}/${newModelId} not found in reloaded opencode.json`,
        };
      }
    } catch (err) {
      return {
        status: "error",
        reason: `Post-write config validation failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!this.verifyAfterApply) {
      return { status: "ok" };
    }

    // 2. Run a live ephemeral check with the effective model ID (including preserved suffix like [1m]).
    const snapshotKey = `${provider}::${trackKey}`;
    const effectiveId = this.appliedEffectiveIds.get(snapshotKey) ?? newModelId;
    return this.smokeTest(provider, effectiveId);
  }

  public async revertUpdate(
    provider: string,
    trackKey: string,
    previousModelId: string,
  ): Promise<void> {
    const configPath = await this.getConfigPath();
    const snapshotKey = `${provider}::${trackKey}`;
    const originalRaw = this.preEditSnapshots.get(snapshotKey);

    if (originalRaw !== undefined) {
      // Guard against clobbering manual user edits made after our write.
      const expectedWrittenHash = this.writtenHashes.get(snapshotKey);
      if (expectedWrittenHash !== undefined) {
        const { raw: diskRaw } = await readOpencodeConfigRaw(configPath);
        if (sha256(diskRaw) !== expectedWrittenHash) {
          throw new Error(
            `${configPath} was modified externally after update; refusing to overwrite manual edits during revert`,
          );
        }
      }
      // Byte-for-byte atomic restore of the user's exact pre-edit opencode.json.
      await atomicWriteFile(configPath, originalRaw, { mode: 0o600 });
      this.lastReadHash = sha256(originalRaw);
      this.preEditSnapshots.delete(snapshotKey);
      this.writtenHashes.delete(snapshotKey);
      this.appliedEffectiveIds.delete(snapshotKey);
      return;
    }

    // Fallback if snapshot was not present (e.g. applyUpdate threw before modifying disk):
    // do not touch disk if file wasn't written by us.
    const { parsed } = await readOpencodeConfigRaw(configPath);
    const bindings = extractOpencodeBindings(parsed);
    const alreadyPrevious = bindings.some(
      (b) => b.provider === provider && b.trackKey === trackKey && b.currentModelId === previousModelId,
    );
    if (alreadyPrevious) return;

    const { updated } = applyOpencodeConfigUpdate(
      parsed,
      provider,
      trackKey,
      previousModelId,
    );
    await writeOpencodeConfigWithBackup(configPath, updated, false);
  }

  public async notify(result: UpdateRunResult): Promise<void> {
    const toast = formatToastForRun(result, {
      showOnlyUpdates: this.showOnlyUpdates,
    });
    if (!toast) return;

    // Preferred (OpenCode v2): interactive dialog that stays open until dismissed
    // with "OK" and "Show only updates" buttons.
    if (this.client.ui?.dialog) {
      try {
        if (!this.showOnlyUpdates && this.client.ui.dialog.confirm) {
          const confirmed = await this.client.ui.dialog.confirm({
            title: toast.title ?? "Frontier Updater",
            message: toast.message,
            label: {
              confirm: "OK",
              cancel: "Show only updates",
            },
          });
          // `false` = user explicitly chose "Show only updates" (whereas `undefined` = Esc).
          if (confirmed === false && this.onShowOnlyUpdatesSelected) {
            await this.onShowOnlyUpdatesSelected();
          }
          return;
        }
        if (this.client.ui.dialog.alert) {
          await this.client.ui.dialog.alert({
            title: toast.title ?? "Frontier Updater",
            message: toast.message,
          });
          return;
        }
      } catch {
        // Fall through to toast fallback if dialog fails.
      }
    }

    // Fallback: OpenCode v2 TUI toast API (`ctx.ui.toast.show(...)` or callable `ctx.ui.toast(...)`)
    if (this.client.ui?.toast) {
      try {
        if (typeof this.client.ui.toast === "function") {
          await Promise.resolve(this.client.ui.toast(toast));
        } else if (typeof this.client.ui.toast.show === "function") {
          await Promise.resolve(this.client.ui.toast.show(toast));
        }
      } catch {
        // Never crash harness startup on notification failure.
      }
      return;
    }

    // OpenCode v1 SDK toast API
    if (this.client.tui?.showToast) {
      const query = this.directory ? { directory: this.directory } : undefined;
      await this.client.tui
        .showToast({
          body: toast,
          ...(query ? { query } : {}),
        })
        .catch(() => {});
    }
  }
}
