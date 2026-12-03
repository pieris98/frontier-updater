import {
  ConfigStore,
  ModelUriRegistrySource,
  SmokeTestCache,
  lookupNativeModel,
  parseModelUri,
  type PluginConfig,
  type PreviewPolicy,
  type RegistrySource,
  type ResolverBackendKind,
  type UpdateMode,
} from "@frontier-updater/core";
import {
  extractOpencodeBindings,
  readOpencodeConfigRaw,
  resolveOpencodeConfigPath,
} from "@frontier-updater/opencode";

export interface CliIo {
  readonly stdout: (msg: string) => void;
  readonly stderr: (msg: string) => void;
}

export interface CliOptions {
  readonly configPath?: string;
  readonly testCachePath?: string;
  readonly registrySource?: RegistrySource;
  readonly io?: CliIo;
}

const USAGE = `frontier-updater — manage Frontier Updater config & subscriptions

Usage:
  frontier-updater status
  frontier-updater mode <notify|auto>
  frontier-updater backend <registry|mcp>
  frontier-updater enable <provider>
  frontier-updater disable <provider>
  frontier-updater preview <provider> <ga-only|opt-in>
  frontier-updater show-only-updates <on|off>
  frontier-updater track <provider> <trackKey> <modeluri>
  frontier-updater untrack <provider> <trackKey>
  frontier-updater cache-clear [--provider <name>]
  frontier-updater init-opencode [--opencode-config <path>]

Options:
  --config <path>   Override ~/.config/frontier-updater/config.json
  --help, -h        Show this help message
`;

function takeFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  args.splice(idx, val !== undefined ? 2 : 1);
  return val;
}

const OPENCODE_PROVIDER_HOST_ALIASES: Readonly<Record<string, string>> = {
  "zai-coding-plan": "zaicodingplan",
  "zhipuai-coding-plan": "zaicodingplan",
  "amazon-bedrock": "bedrock",
  "google-vertex": "vertex",
  "google-vertex-anthropic": "vertex",
  "azure-openai": "azure",
  "fireworks-ai": "fireworks",
  togetherai: "together",
};

/**
 * Maps OpenCode provider IDs to modeluri host keys for reverse-lookup bootstrapping.
 */
export function opencodeProviderToModelUriHost(provider: string): string {
  return OPENCODE_PROVIDER_HOST_ALIASES[provider] ?? provider;
}

export async function runCli(
  rawArgs: readonly string[],
  options: CliOptions = {},
): Promise<number> {
  const io: CliIo = options.io ?? {
    stdout: (m) => process.stdout.write(`${m}\n`),
    stderr: (m) => process.stderr.write(`${m}\n`),
  };

  const args = [...rawArgs];
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    io.stdout(USAGE.trimEnd());
    return 0;
  }

  const configPathFlag = takeFlag(args, "--config");
  const store = new ConfigStore(configPathFlag ?? options.configPath);
  const cmd = args[0];

  try {
    switch (cmd) {
      case "status": {
        const cfg = await store.load();
        io.stdout(`Config:           ${store.getPath()}`);
        io.stdout(`Mode:             ${cfg.mode}`);
        io.stdout(`Resolver backend: ${cfg.resolverBackend}`);
        io.stdout(`Preview policy:   ${cfg.defaultPreviewPolicy}`);
        io.stdout(`Show only updates:${cfg.showOnlyUpdates ? " true" : " false"}`);
        const subs = Object.entries(cfg.subscriptions);
        if (subs.length === 0) {
          io.stdout("Subscriptions:    (none configured — run `frontier-updater init-opencode` or `track`)");
        } else {
          io.stdout("Subscriptions:");
          for (const [provider, sub] of subs) {
            const state = sub.enabled ? "enabled" : "disabled";
            const policy = sub.previewPolicy ?? cfg.defaultPreviewPolicy;
            io.stdout(`  - ${provider} [${state}, preview=${policy}]`);
            for (const [trackKey, uri] of Object.entries(sub.tracks)) {
              io.stdout(`      ${trackKey} -> ${uri}`);
            }
          }
        }
        return 0;
      }

      case "mode": {
        const nextMode = args[1];
        if (nextMode !== "notify" && nextMode !== "auto") {
          io.stderr(`Invalid mode "${nextMode ?? ""}". Expected "notify" or "auto".`);
          return 2;
        }
        const cfg = await store.load();
        const updated: PluginConfig = { ...cfg, mode: nextMode as UpdateMode };
        await store.save(updated);
        io.stdout(`Set mode to "${nextMode}".`);
        return 0;
      }

      case "backend": {
        const nextBackend = args[1];
        if (nextBackend !== "registry" && nextBackend !== "mcp") {
          io.stderr(`Invalid backend "${nextBackend ?? ""}". Expected "registry" or "mcp".`);
          return 2;
        }
        const cfg = await store.load();
        const updated: PluginConfig = {
          ...cfg,
          resolverBackend: nextBackend as ResolverBackendKind,
        };
        await store.save(updated);
        io.stdout(`Set resolverBackend to "${nextBackend}".`);
        return 0;
      }

      case "enable":
      case "disable": {
        const provider = args[1];
        if (!provider) {
          io.stderr(`Usage: frontier-updater ${cmd} <provider>`);
          return 2;
        }
        const enabled = cmd === "enable";
        await store.setSubscriptionEnabled(provider, enabled);
        io.stdout(`Subscription "${provider}" is now ${enabled ? "enabled" : "disabled"}.`);
        return 0;
      }

      case "preview": {
        const provider = args[1];
        const policy = args[2];
        if (!provider || (policy !== "ga-only" && policy !== "opt-in")) {
          io.stderr(`Usage: frontier-updater preview <provider> <ga-only|opt-in>`);
          return 2;
        }
        const cfg = await store.load();
        const existing = cfg.subscriptions[provider];
        const updated: PluginConfig = {
          ...cfg,
          subscriptions: {
            ...cfg.subscriptions,
            [provider]: {
              enabled: existing?.enabled ?? true,
              previewPolicy: policy as PreviewPolicy,
              tracks: existing?.tracks ?? {},
            },
          },
        };
        await store.save(updated);
        io.stdout(`Set previewPolicy for "${provider}" to "${policy}".`);
        return 0;
      }

      case "show-only-updates": {
        const val = args[1];
        if (val !== "on" && val !== "off" && val !== "true" && val !== "false") {
          io.stderr(`Usage: frontier-updater show-only-updates <on|off>`);
          return 2;
        }
        const enabled = val === "on" || val === "true";
        await store.setShowOnlyUpdates(enabled);
        io.stdout(`Set showOnlyUpdates to ${enabled}.`);
        return 0;
      }

      case "track": {
        const provider = args[1];
        const trackKey = args[2];
        const uri = args[3];
        if (!provider || !trackKey || !uri) {
          io.stderr(`Usage: frontier-updater track <provider> <trackKey> <modeluri>`);
          return 2;
        }
        if (!parseModelUri(uri)) {
          io.stderr(`Invalid model URI: "${uri}"`);
          return 2;
        }
        const cfg = await store.load();
        const existing = cfg.subscriptions[provider];
        const updated: PluginConfig = {
          ...cfg,
          subscriptions: {
            ...cfg.subscriptions,
            [provider]: {
              enabled: existing?.enabled ?? true,
              ...(existing?.previewPolicy !== undefined
                ? { previewPolicy: existing.previewPolicy }
                : {}),
              tracks: {
                ...(existing?.tracks ?? {}),
                [trackKey]: uri,
              },
            },
          },
        };
        await store.save(updated);
        io.stdout(`Tracking ${provider}/${trackKey} -> ${uri}`);
        return 0;
      }

      case "untrack": {
        const provider = args[1];
        const trackKey = args[2];
        if (!provider || !trackKey) {
          io.stderr(`Usage: frontier-updater untrack <provider> <trackKey>`);
          return 2;
        }
        const cfg = await store.load();
        const existing = cfg.subscriptions[provider];
        if (!existing || !Object.hasOwn(existing.tracks, trackKey)) {
          io.stderr(`Track "${provider}/${trackKey}" is not configured.`);
          return 1;
        }
        const remaining = { ...existing.tracks };
        delete remaining[trackKey];
        const updated: PluginConfig = {
          ...cfg,
          subscriptions: {
            ...cfg.subscriptions,
            [provider]: {
              enabled: existing.enabled,
              ...(existing.previewPolicy !== undefined
                ? { previewPolicy: existing.previewPolicy }
                : {}),
              tracks: remaining,
            },
          },
        };
        await store.save(updated);
        io.stdout(`Removed track ${provider}/${trackKey}.`);
        return 0;
      }

      case "cache-clear": {
        const provider = takeFlag(args, "--provider");
        const cache = new SmokeTestCache(
          options.testCachePath !== undefined
            ? { filePath: options.testCachePath }
            : {},
        );
        if (provider) {
          await cache.invalidate(provider);
          io.stdout(`Cleared smoke-test cache for provider "${provider}".`);
        } else {
          await cache.clear();
          io.stdout("Cleared all smoke-test cache entries.");
        }
        return 0;
      }

      case "init-opencode": {
        const explicitPath = takeFlag(args, "--opencode-config");
        const opencodePath = await resolveOpencodeConfigPath(explicitPath);
        const cfg = await store.load();
        const { parsed } = await readOpencodeConfigRaw(opencodePath);
        const bindings = extractOpencodeBindings(parsed);

        const source =
          options.registrySource ??
          new ModelUriRegistrySource({ url: cfg.registryUrl });
        const registry = await source.getRegistry();

        const nextSubs: Record<
          string,
          { enabled: boolean; previewPolicy?: PreviewPolicy; tracks: Record<string, string> }
        > = {};
        for (const [p, s] of Object.entries(cfg.subscriptions)) {
          nextSubs[p] = {
            enabled: s.enabled,
            ...(s.previewPolicy !== undefined ? { previewPolicy: s.previewPolicy } : {}),
            tracks: { ...s.tracks },
          };
        }

        let mappedCount = 0;
        for (const b of bindings) {
          const hostFilter = opencodeProviderToModelUriHost(b.provider);
          let matches = lookupNativeModel(registry, b.currentModelId, hostFilter);
          if (matches.length === 0) {
            matches = lookupNativeModel(registry, b.currentModelId);
          }
          const match = matches[0];
          if (!match) continue;

          const sub = nextSubs[b.provider] ?? { enabled: true, tracks: {} };
          sub.tracks[b.trackKey] = match.unversionedUri;
          nextSubs[b.provider] = sub;
          mappedCount++;
          io.stdout(
            `Mapped ${b.provider}/${b.trackKey} (${b.currentModelId}) -> ${match.unversionedUri}`,
          );
        }

        const updated: PluginConfig = {
          ...cfg,
          subscriptions: nextSubs,
        };
        await store.save(updated);
        io.stdout(
          `Bootstrapped ${mappedCount} track(s) into ${store.getPath()} (mode="${updated.mode}").`,
        );
        return 0;
      }

      default:
        io.stderr(`Unknown command: "${cmd}". Run with --help for usage.`);
        return 2;
    }
  } catch (err) {
    io.stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
