import type { ParsedModelUri } from "./types.js";

/**
 * SPEC.md section 2 reference regex from modeluri/spec v0.2.0.
 */
export const URI_RE =
  /^model:(?<publisher>[a-z][a-z0-9-]*)\/(?<scope>text|omni|image|video|audio|tts|transcribe|embed|rerank|decision)\/(?<tier>nano|light|core|high|max|ultra)(?:-(?<special>(?!(?:restricted|gov|internal|weights|open)(?=[-/:~@]|$))[a-z]+))?(?:-(?<access>restricted|gov|internal))?(?:-(?<weights>weights|open))?(?:\/(?<size>\d+(?:\.\d+)?[mbt](?:-a\d+(?:\.\d+)?[mbt])?))?(?:\/(?<quant>[a-z]+\d+[a-z0-9]*))?(?::(?<version>latest|[a-z0-9.]+))?(?:~(?<author>[a-z][a-z0-9-]*)-(?<kind>abliterated|ft|merge|distill))?(?:@(?<host>[a-z][a-z0-9]*))?$/;

export const SELF_HOSTED = new Set(["local", "edge"]);
export const MAX_URI_LENGTH = 128;

export function isClosedSelfHosted(g: {
  readonly host?: string | undefined;
  readonly weights?: string | undefined;
}): boolean {
  return g.host !== undefined && SELF_HOSTED.has(g.host) && !g.weights;
}

export function parseModelUri(uri: string): ParsedModelUri | null {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > MAX_URI_LENGTH) {
    return null;
  }
  const m = URI_RE.exec(uri);
  if (!m?.groups) return null;

  const g = m.groups;
  if (!g["publisher"] || !g["scope"] || !g["tier"]) return null;

  const parsed: {
    publisher: string;
    scope: string;
    tier: string;
    special?: string;
    access?: string;
    weights?: string;
    size?: string;
    quant?: string;
    version?: string;
    author?: string;
    kind?: string;
    host?: string;
  } = {
    publisher: g["publisher"],
    scope: g["scope"],
    tier: g["tier"],
  };

  if (g["special"] !== undefined) parsed.special = g["special"];
  if (g["access"] !== undefined) parsed.access = g["access"];
  if (g["weights"] !== undefined) parsed.weights = g["weights"];
  if (g["size"] !== undefined) parsed.size = g["size"];
  if (g["quant"] !== undefined) parsed.quant = g["quant"];
  if (g["version"] !== undefined && g["version"] !== "latest") {
    parsed.version = g["version"];
  }
  if (g["author"] !== undefined) parsed.author = g["author"];
  if (g["kind"] !== undefined) parsed.kind = g["kind"];
  if (g["host"] !== undefined) parsed.host = g["host"];

  if (isClosedSelfHosted(parsed)) return null;
  return parsed;
}

/**
 * Entries share a slot when everything except version, derivation, and host matches.
 */
export function slotOf(g: ParsedModelUri): string {
  return [
    g.publisher,
    g.scope,
    g.tier,
    g.special ?? "",
    g.access ?? "",
    g.weights ?? "",
    g.size ?? "",
    g.quant ?? "",
  ].join("|");
}

/**
 * Strips version and host from a URI to yield its unversioned slot URI.
 */
export function unversionedUriOf(g: ParsedModelUri): string {
  let uri = `model:${g.publisher}/${g.scope}/${g.tier}`;
  if (g.special) uri += `-${g.special}`;
  if (g.access) uri += `-${g.access}`;
  if (g.weights) uri += `-${g.weights}`;
  if (g.size) uri += `/${g.size}`;
  if (g.quant) uri += `/${g.quant}`;
  return uri;
}

const PREVIEW_MARKER_RE = /(?:^|[^a-z])(preview|exp|experimental|alpha|beta)(?:[^a-z]|$)|preview/i;

/**
 * Detects whether a registry entry represents a research preview / pre-GA release.
 * Checks both the modeluri version token (e.g. `:4preview`, `:2.5preview`) and
 * optionally the native identifier (e.g. `gemini-3.5-live-translate-preview`).
 */
export function isPreviewVersion(version?: string, nativeId?: string): boolean {
  if (version && PREVIEW_MARKER_RE.test(version)) return true;
  if (nativeId && /(?:^|[-_./])(preview|experimental|exp)(?:[-_./]|$)/i.test(nativeId)) {
    return true;
  }
  return false;
}
