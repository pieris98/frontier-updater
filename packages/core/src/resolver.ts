import type {
  PreviewPolicy,
  RegistryDocument,
  RegistryEntry,
  ResolveResult,
} from "./types.js";
import {
  MAX_URI_LENGTH,
  SELF_HOSTED,
  URI_RE,
  isClosedSelfHosted,
  isPreviewVersion,
  parseModelUri,
  slotOf,
  unversionedUriOf,
} from "./uri.js";

const HOST_HINTS: Readonly<Record<string, string>> = {
  bedrock:
    "bedrock-runtime needs a geographic or global inference profile in front of this id (us., eu., global.); the bare id works on bedrock-mantle only.",
};

export interface ResolveOptions {
  readonly previewPolicy?: PreviewPolicy;
}

function compareReleasedDesc(a: RegistryEntry, b: RegistryEntry): number {
  const ra = a.released ?? "";
  const rb = b.released ?? "";
  if (ra === rb) return 0;
  return rb.localeCompare(ra);
}

function entryIsPreview(entry: RegistryEntry, host: string): boolean {
  const parsed = parseModelUri(entry.uri);
  const nativeId = Object.hasOwn(entry.native, host) ? entry.native[host] : undefined;
  return isPreviewVersion(parsed?.version, nativeId);
}

function selectSlotEntry(
  inSlot: readonly RegistryEntry[],
  host: string,
  version: string | undefined,
  previewPolicy: PreviewPolicy,
): { readonly entry?: RegistryEntry; readonly previewBlocked?: boolean } {
  if (version) {
    const exact = inSlot.find((e) => parseModelUri(e.uri)?.version === version);
    return exact ? { entry: exact } : {};
  }

  const currentEntry = inSlot.find((e) => e.current);

  if (previewPolicy === "ga-only") {
    if (currentEntry && !entryIsPreview(currentEntry, host)) {
      return { entry: currentEntry };
    }
    // If the current entry is a preview (e.g., no GA holds the slot), block auto-advancing
    // unless there is a non-preview entry we can check—per modeluri spec, only current holds
    // the slot, so we report that the current slot is preview-only.
    if (currentEntry && entryIsPreview(currentEntry, host)) {
      return { previewBlocked: true };
    }
    return {};
  }

  // previewPolicy === "opt-in":
  // Consider all entries in the slot that are either current OR newer previews (even if current: false
  // because a GA model still holds the slot).
  const previews = inSlot
    .filter((e) => entryIsPreview(e, host) && Object.hasOwn(e.native, host))
    .sort(compareReleasedDesc);

  const newestPreview = previews[0];
  if (newestPreview && currentEntry) {
    const previewDate = newestPreview.released ?? "";
    const currentDate = currentEntry.released ?? "";
    if (previewDate > currentDate) {
      return { entry: newestPreview };
    }
    return { entry: currentEntry };
  }

  if (currentEntry) return { entry: currentEntry };
  if (newestPreview) return { entry: newestPreview };
  return {};
}

/**
 * Resolves a modeluri (unversioned or pinned) against a RegistryDocument,
 * enforcing the configured PreviewPolicy ("ga-only" by default).
 */
export function resolveModelUri(
  registry: RegistryDocument,
  input: string,
  options: ResolveOptions = {},
): ResolveResult {
  const previewPolicy = options.previewPolicy ?? "ga-only";
  const g = parseModelUri(input);

  if (!g) {
    const raw = input.length <= MAX_URI_LENGTH ? URI_RE.exec(input)?.groups : undefined;
    const error =
      raw && isClosedSelfHosted({ host: raw["host"], weights: raw["weights"] })
        ? `closed model, no downloadable weights: @${raw["host"]} needs -open or -weights`
        : input.length > MAX_URI_LENGTH
          ? `not a valid model URI: longer than ${MAX_URI_LENGTH} characters`
          : `not a valid model URI: ${input}`;
    return { ok: false, code: 2, error };
  }

  if (g.author) {
    return { ok: false, code: 1, error: "derived models are not in the registry" };
  }

  if (g.special && registry.specials && !Object.hasOwn(registry.specials, g.special)) {
    return { ok: false, code: 1, error: `unregistered special: ${g.special}` };
  }

  const selfHosted = g.host !== undefined && SELF_HOSTED.has(g.host);
  const host = selfHosted ? "huggingface" : (g.host ?? g.publisher);

  const findInSlot = (q: typeof g) => {
    const targetSlot = slotOf(q);
    const inSlot = registry.entries.filter((e) => {
      const pe = parseModelUri(e.uri);
      return pe !== null && slotOf(pe) === targetSlot;
    });
    const selected = selectSlotEntry(inSlot, host, q.version, previewPolicy);
    return { inSlot, ...selected };
  };

  let { inSlot, entry, previewBlocked } = findInSlot(g);
  let quantFallback = false;

  if (!entry && !previewBlocked && selfHosted && g.quant) {
    const { quant: _quant, ...withoutQuant } = g;
    const plain = findInSlot(withoutQuant);
    if (plain.entry) {
      inSlot = plain.inSlot;
      entry = plain.entry;
      quantFallback = true;
    }
  }

  if (previewBlocked) {
    return {
      ok: false,
      code: 1,
      error: `slot currently only holds a preview model and previewPolicy is "ga-only": ${input.split("@")[0]}`,
    };
  }

  if (!entry) {
    const what = g.version
      ? `no release ${g.version} on this rung`
      : inSlot.length > 0
        ? "this rung has no current model, only older releases; pin a version to use one"
        : "this rung is empty";
    return { ok: false, code: 1, error: `${what}: ${input.split("@")[0]}` };
  }

  const native = Object.hasOwn(entry.native, host) ? entry.native[host] : undefined;
  const base = quantFallback
    ? entry.uri.replace(/:(?=[^:]*$)/, `/${g.quant}:`)
    : entry.uri;
  const pinned = base + (g.host ? `@${g.host}` : "");

  if (!native && Object.keys(entry.native).length === 0) {
    return {
      ok: false,
      code: 1,
      error: `${entry.uri} is no longer served by any host in the registry`,
    };
  }

  if (!native) {
    const known =
      g.host !== undefined &&
      registry.entries.some((e) => Object.hasOwn(e.native, g.host!));
    const why = selfHosted
      ? `${entry.uri} has no published weights repository in the registry`
      : !g.host
        ? "no native name for the publisher's own API"
        : known
          ? `${entry.uri} is not served on ${g.host} in the registry`
          : `unregistered host: ${g.host}`;
    return { ok: false, code: 1, error: why };
  }

  const hint = quantFallback
    ? `the registry lists no ${g.quant} release; this is the repository of the weights as published, quantise them yourself or pick a ${g.quant} build`
    : g.host !== undefined && Object.hasOwn(HOST_HINTS, g.host)
      ? HOST_HINTS[g.host]
      : undefined;

  const isPreview = entryIsPreview(entry, host);

  return {
    ok: true,
    uri: pinned,
    native,
    isPreview,
    ...(entry.released !== undefined ? { released: entry.released } : {}),
    ...(hint !== undefined ? { hint } : {}),
  };
}

export interface ReverseLookupMatch {
  readonly pinnedUri: string;
  readonly unversionedUri: string;
  readonly host: string;
  readonly current: boolean;
}

/**
 * Reverse-maps a provider's native model identifier (e.g. "gemini-3.7-flash")
 * back to matching modeluri entries so users can bootstrap tracks automatically.
 */
export function lookupNativeModel(
  registry: RegistryDocument,
  nativeModelId: string,
  hostFilter?: string,
): readonly ReverseLookupMatch[] {
  const matches: ReverseLookupMatch[] = [];

  for (const entry of registry.entries) {
    const parsed = parseModelUri(entry.uri);
    if (!parsed) continue;

    for (const [host, native] of Object.entries(entry.native)) {
      if (hostFilter && host !== hostFilter) continue;
      if (native === nativeModelId) {
        const baseUnversioned = unversionedUriOf(parsed);
        const unversionedUri =
          host === parsed.publisher ? baseUnversioned : `${baseUnversioned}@${host}`;
        const pinnedUri =
          host === parsed.publisher ? entry.uri : `${entry.uri}@${host}`;

        matches.push({
          pinnedUri,
          unversionedUri,
          host,
          current: entry.current,
        });
      }
    }
  }

  return matches;
}
