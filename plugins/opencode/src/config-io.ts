import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  atomicWriteFile,
  createBackupFile,
  type HarnessModelBinding,
} from "@frontier-updater/core";
import type { OpencodeConfigFile } from "./types.js";

export function getDefaultOpencodeConfigPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const xdg = env["XDG_CONFIG_HOME"]?.trim();
  if (xdg) return join(xdg, "opencode", "opencode.json");
  return join(homedir(), ".config", "opencode", "opencode.json");
}

export interface ResolveConfigPathOptions {
  readonly directory?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Resolves the OpenCode config file path with project-local precedence:
 * 1. Explicit path if provided.
 * 2. Project-local `<directory>/opencode.json`, then `<directory>/opencode.jsonc`.
 * 3. Global `~/.config/opencode/opencode.json`, then `~/.config/opencode/opencode.jsonc`.
 */
export async function resolveOpencodeConfigPath(
  explicitPath?: string,
  options?: ResolveConfigPathOptions,
): Promise<string> {
  if (explicitPath) return explicitPath;

  const candidates: string[] = [];
  if (options?.directory) {
    candidates.push(
      join(options.directory, "opencode.json"),
      join(options.directory, "opencode.jsonc"),
    );
  }
  const globalJson = getDefaultOpencodeConfigPath(options?.env);
  candidates.push(globalJson, `${globalJson}c`);

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try next candidate
    }
  }
  return globalJson;
}

/**
 * String-aware JSONC comment and trailing-comma stripper.
 * Preserves URLs ("https://..."), escaped quotes, and `,}` / `,]` inside string literals.
 */
export function stripJsonc(raw: string): {
  readonly json: string;
  readonly hasComments: boolean;
} {
  // Pass 1: strip // and /* */ comments outside string literals.
  let noComments = "";
  let i = 0;
  let inString = false;
  let escaped = false;
  let hasComments = false;

  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      i++;
      continue;
    }

    // Line comment // ...
    if (ch === "/" && next === "/") {
      hasComments = true;
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      hasComments = true;
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    noComments += ch;
    i++;
  }

  // Pass 2: strip trailing commas before `}` or `]` strictly outside string literals.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < noComments.length; j++) {
    const ch = noComments[j]!;
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }

    if (ch === ",") {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k]!)) k++;
      if (noComments[k] === "}" || noComments[k] === "]") {
        // Skip trailing comma
        continue;
      }
    }

    cleaned += ch;
  }

  return { json: cleaned, hasComments };
}

const BRACKET_SUFFIX_RE = /(\[[^\]]+\])$/;
const ANTIGRAVITY_PREFIX = "antigravity-";
const REASONING_SUFFIX_RE = /(-(tiered-xhigh|tiered-high|minimal|low|medium|high|xhigh))$/;

/**
 * Splits harness-specific wrapper affixes from a canonical native model ID:
 *   "glm-5.3[1m]" -> { prefix: "", base: "glm-5.3", suffix: "[1m]" }
 *   "antigravity-gemini-3.7-flash-medium" -> { prefix: "antigravity-", base: "gemini-3.7-flash", suffix: "-medium" }
 *   "gemini-3.7-flash" -> { prefix: "", base: "gemini-3.7-flash", suffix: "" }
 */
export function splitModelAffixes(modelId: string): {
  readonly prefix: string;
  readonly base: string;
  readonly suffix: string;
} {
  let working = modelId;
  let prefix = "";
  let suffix = "";

  const bracket = BRACKET_SUFFIX_RE.exec(working);
  if (bracket?.[1]) {
    suffix = bracket[1];
    working = working.slice(0, working.length - bracket[1].length);
  }

  if (working.startsWith(ANTIGRAVITY_PREFIX)) {
    prefix = ANTIGRAVITY_PREFIX;
    working = working.slice(ANTIGRAVITY_PREFIX.length);

    const reasoning = REASONING_SUFFIX_RE.exec(working);
    if (reasoning?.[1]) {
      suffix = `${reasoning[1]}${suffix}`;
      working = working.slice(0, working.length - reasoning[1].length);
    }
  }

  return { prefix, base: working, suffix };
}

/**
 * Backwards-compatible helper returning { base, suffix } for bracket qualifiers.
 */
export function splitModelSuffix(modelId: string): {
  readonly base: string;
  readonly suffix: string;
} {
  const { base, suffix } = splitModelAffixes(modelId);
  return { base, suffix };
}

/**
 * Re-applies preserved harness prefix (e.g. `antigravity-`) and suffix (e.g. `-medium`, `[1m]`)
 * onto a newly resolved canonical native model ID.
 */
export function applyPreservedSuffix(candidateBaseId: string, originalModelId: string): string {
  const { prefix, suffix } = splitModelAffixes(originalModelId);
  let result = candidateBaseId;
  if (prefix && !result.startsWith(prefix)) {
    result = `${prefix}${result}`;
  }
  if (suffix && !result.endsWith(suffix)) {
    // Avoid doubling bracket qualifiers if candidateBaseId already carries one (e.g. [2m]).
    if (BRACKET_SUFFIX_RE.test(suffix) && BRACKET_SUFFIX_RE.test(result)) {
      return result;
    }
    result = `${result}${suffix}`;
  }
  return result;
}

export function splitProviderModel(ref: string): {
  readonly provider: string;
  readonly modelId: string;
} | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return {
    provider: ref.slice(0, slash),
    modelId: ref.slice(slash + 1),
  };
}

export async function readOpencodeConfigRaw(configPath: string): Promise<{
  readonly raw: string;
  readonly parsed: OpencodeConfigFile;
  readonly hasComments: boolean;
}> {
  const raw = await readFile(configPath, "utf8");
  const { json, hasComments } = stripJsonc(raw);
  const parsed = JSON.parse(json) as OpencodeConfigFile;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid OpenCode config at ${configPath}: root must be a JSON object`);
  }
  return { raw, parsed, hasComments };
}

/**
 * Extracts active model bindings from opencode.json WITHOUT reading any secrets.
 *
 * Track key conventions:
 * - Top-level `model`: trackKey = "model"
 * - Top-level `small_model`: trackKey = "small_model"
 * - `provider.<p>.models.<id>`: trackKey = "models:<id>" (base ID without bracket suffix
 *   is exposed as `currentModelId` so core can compare cleanly against modeluri native IDs).
 */
export function extractOpencodeBindings(config: OpencodeConfigFile): HarnessModelBinding[] {
  const bindings: HarnessModelBinding[] = [];

  if (typeof config.model === "string") {
    const split = splitProviderModel(config.model);
    if (split) {
      bindings.push({
        provider: split.provider,
        trackKey: "model",
        currentModelId: splitModelSuffix(split.modelId).base,
      });
    }
  }

  if (typeof config.small_model === "string") {
    const split = splitProviderModel(config.small_model);
    if (split) {
      bindings.push({
        provider: split.provider,
        trackKey: "small_model",
        currentModelId: splitModelSuffix(split.modelId).base,
      });
    }
  }

  if (config.provider && typeof config.provider === "object") {
    for (const [provider, providerCfg] of Object.entries(config.provider)) {
      if (!providerCfg || typeof providerCfg !== "object" || !providerCfg.models) continue;
      for (const modelKey of Object.keys(providerCfg.models)) {
        bindings.push({
          provider,
          trackKey: `models:${modelKey}`,
          currentModelId: splitModelSuffix(modelKey).base,
        });
      }
    }
  }

  return bindings;
}

/**
 * Applies a model ID update to a parsed OpenCodeConfigFile clone while preserving:
 * - Bracket suffixes (e.g. `glm-5.3[1m]` -> `glm-5.4[1m]`)
 * - All existing provider options, model limits, modalities, variants, plugins, and keys
 */
export function applyOpencodeConfigUpdate(
  config: OpencodeConfigFile,
  provider: string,
  trackKey: string,
  newBaseModelId: string,
): { readonly updated: OpencodeConfigFile; readonly effectiveNewModelId: string } {
  const clone = structuredClone(config);

  if (trackKey === "model" || trackKey === "small_model") {
    const existingRef = clone[trackKey];
    const existingSplit =
      typeof existingRef === "string" ? splitProviderModel(existingRef) : null;
    const effectiveNewModelId = existingSplit
      ? applyPreservedSuffix(newBaseModelId, existingSplit.modelId)
      : newBaseModelId;
    clone[trackKey] = `${provider}/${effectiveNewModelId}`;
    return { updated: clone, effectiveNewModelId };
  }

  if (trackKey.startsWith("models:")) {
    const oldModelKey = trackKey.slice("models:".length);
    const providerCfg = clone.provider?.[provider];
    if (!providerCfg?.models || !Object.hasOwn(providerCfg.models, oldModelKey)) {
      throw new Error(
        `Cannot update "${provider}/${trackKey}": entry not found in opencode.json`,
      );
    }

    const effectiveNewModelId = applyPreservedSuffix(newBaseModelId, oldModelKey);
    if (effectiveNewModelId === oldModelKey) {
      return { updated: clone, effectiveNewModelId };
    }

    if (Object.hasOwn(providerCfg.models, effectiveNewModelId)) {
      throw new Error(
        `Target model "${effectiveNewModelId}" already exists in provider.${provider}.models; refusing to overwrite existing model configuration`,
      );
    }

    const existingEntry = providerCfg.models[oldModelKey]!;
    const updatedModels: Record<string, (typeof providerCfg.models)[string]> = {};

    // Preserve key order when replacing oldModelKey -> effectiveNewModelId.
    for (const [k, v] of Object.entries(providerCfg.models)) {
      if (k === oldModelKey) {
        updatedModels[effectiveNewModelId] = existingEntry;
      } else {
        updatedModels[k] = v;
      }
    }

    providerCfg.models = updatedModels;
    return { updated: clone, effectiveNewModelId };
  }

  throw new Error(`Unsupported OpenCode trackKey: "${trackKey}"`);
}

export async function writeOpencodeConfigWithBackup(
  configPath: string,
  updated: OpencodeConfigFile,
  createBackup = true,
): Promise<string | undefined> {
  let backupPath: string | undefined;
  if (createBackup) {
    backupPath = await createBackupFile(configPath);
  }
  await atomicWriteFile(configPath, `${JSON.stringify(updated, null, 2)}\n`, {
    mode: 0o600,
  });
  return backupPath;
}
