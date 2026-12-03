import { join } from "node:path";
import {
  ConfigStore,
  ModelUriMcpClient,
  ModelUriRegistrySource,
  SmokeTestCache,
  UpdateEngine,
  acquireLock,
  getCacheDir,
  type ModelResolverBackend,
  type UpdateRunResult,
} from "@frontier-updater/core";
import { OpenCodeAdapter } from "./adapter.js";
import type {
  OpencodeClientLike,
  OpencodePluginHooks,
  OpencodePluginInput,
  OpencodeV2SetupContext,
} from "./types.js";

export interface FrontierUpdaterPluginOptions {
  readonly pluginConfigPath?: string;
  readonly opencodeConfigPath?: string;
  readonly testCachePath?: string;
  readonly registryCachePath?: string;
  readonly lockFilePath?: string;
  readonly resolverBackend?: ModelResolverBackend;
  readonly onRunComplete?: (result: UpdateRunResult) => void;
  readonly onRunError?: (error: unknown) => void;
}

/**
 * Factory for the OpenCode Frontier Updater plugin.
 * Runs asynchronously on startup without ever blocking or crashing OpenCode.
 */
export function createFrontierUpdaterPlugin(
  pluginOptions: FrontierUpdaterPluginOptions = {},
) {
  return async function FrontierUpdaterPlugin(
    input: OpencodePluginInput,
  ): Promise<OpencodePluginHooks> {
    const runCheck = async (): Promise<void> => {
      const lockPath = pluginOptions.lockFilePath ?? join(getCacheDir(), "run.lock");
      const lock = await acquireLock(lockPath);
      if (!lock) {
        // Another OpenCode instance is already running startup checks; avoid races & duplicate API calls.
        return;
      }

      try {
        const configStore = new ConfigStore(pluginOptions.pluginConfigPath);
        const config = await configStore.load();

        // If no subscriptions are enabled, exit silently without network traffic.
        const hasEnabled = Object.values(config.subscriptions).some((s) => s.enabled);
        if (!hasEnabled) return;

        const adapter = new OpenCodeAdapter({
          client: input.client,
          showOnlyUpdates: config.showOnlyUpdates,
          onShowOnlyUpdatesSelected: async () => {
            await configStore.setShowOnlyUpdates(true);
          },
          ...(pluginOptions.opencodeConfigPath !== undefined
            ? { configPath: pluginOptions.opencodeConfigPath }
            : {}),
          ...(input.directory !== undefined ? { directory: input.directory } : {}),
        });

        const testCache = new SmokeTestCache({
          ...(pluginOptions.testCachePath !== undefined
            ? { filePath: pluginOptions.testCachePath }
            : {}),
          okTtlMs: config.testCacheTtlHours * 60 * 60 * 1000,
          deniedTtlMs: config.deniedTestCacheTtlHours * 60 * 60 * 1000,
        });

        let engine: UpdateEngine;
        if (pluginOptions.resolverBackend) {
          engine = new UpdateEngine({
            resolverBackend: pluginOptions.resolverBackend,
            testCache,
          });
        } else if (config.resolverBackend === "mcp") {
          engine = new UpdateEngine({
            resolverBackend: new ModelUriMcpClient({ url: config.mcpUrl }),
            testCache,
          });
        } else {
          engine = new UpdateEngine({
            registrySource: new ModelUriRegistrySource({
              url: config.registryUrl,
              cacheTtlMs: config.cacheTtlHours * 60 * 60 * 1000,
              ...(pluginOptions.registryCachePath !== undefined
                ? { cacheFilePath: pluginOptions.registryCachePath }
                : {}),
            }),
            testCache,
          });
        }

        const result = await engine.run(adapter, config);

        // Keep `models:<id>` track keys synchronized after successful renames.
        for (const item of result.results) {
          if (
            item.action === "updated" &&
            item.nextTrackKey &&
            item.nextTrackKey !== item.trackKey
          ) {
            await configStore.renameTrackKey(
              item.provider,
              item.trackKey,
              item.nextTrackKey,
            );
          }
        }

        pluginOptions.onRunComplete?.(result);
      } finally {
        await lock.release();
      }
    };

    // Non-blocking startup execution — never delays or crashes OpenCode startup.
    void runCheck().catch((err) => {
      pluginOptions.onRunError?.(err);
    });

    return {};
  };
}

export const FrontierUpdaterPlugin = createFrontierUpdaterPlugin();

/**
 * OpenCode v2 `setup(ctx)` entrypoint supporting both TUI plugins (`ctx.client.generate` + `ctx.ui.toast`)
 * and server plugins (`ctx.generate`).
 */
export function createOpenCodeV2Setup(
  pluginOptions: FrontierUpdaterPluginOptions = {},
) {
  const serverPlugin = createFrontierUpdaterPlugin(pluginOptions);

  return async function setupOpenCodeV2(
    ctx?: OpencodeV2SetupContext,
  ): Promise<() => Promise<void>> {
    if (!ctx) return async () => {};

    const generate = ctx.client?.generate ?? ctx.generate;
    const ui = ctx.ui;
    const session = ctx.client?.session;
    if (!generate && !session) return async () => {};

    const client: OpencodeClientLike = {
      ...(generate ? { generate } : {}),
      ...(session ? { session } : {}),
      ...(ui ? { ui } : {}),
    };

    const directory = ctx.location?.directory;
    await serverPlugin({
      client,
      ...(directory !== undefined ? { directory } : {}),
    });

    return async () => {};
  };
}

/**
 * OpenCode 2 PluginModule default export (`{ id, setup, server }`).
 */
export const FrontierUpdaterPluginModule = {
  id: "frontier-updater",
  setup: createOpenCodeV2Setup(),
  server: FrontierUpdaterPlugin,
};

export default FrontierUpdaterPluginModule;
