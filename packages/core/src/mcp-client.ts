import type {
  ModelResolverBackend,
  PreviewPolicy,
  ResolveResult,
} from "./types.js";
import { SELF_HOSTED, isPreviewVersion, parseModelUri, slotOf } from "./uri.js";

export const DEFAULT_MODELURI_MCP_URL = "https://modeluri.org/mcp";
export const MODELURI_MCP_PROTOCOL_VERSION = "2026-07-28";
export const DEFAULT_MCP_TIMEOUT_MS = 10_000;
export const DEFAULT_MCP_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface ModelUriMcpClientOptions {
  readonly url?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly allowInsecureHttp?: boolean;
  readonly fetchFn?: typeof fetch;
}

interface JsonRpcResponse {
  readonly jsonrpc?: string;
  readonly id?: unknown;
  readonly result?: {
    readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
    readonly isError?: boolean;
  };
  readonly error?: {
    readonly code?: number;
    readonly message?: string;
  };
}

interface McpResolvePayload {
  readonly ok?: boolean;
  readonly code?: 1 | 2;
  readonly error?: string;
  readonly uri?: string;
  readonly native?: string;
  readonly released?: string;
  readonly hint?: string;
}

export interface McpLookupNativeResult {
  readonly query: string;
  readonly registry_matches: ReadonlyArray<{
    readonly uri: string;
    readonly current: boolean;
    readonly superseded_by?: string | null;
    readonly released?: string;
    readonly native: Readonly<Record<string, string>>;
  }>;
  readonly incompatible_matches: ReadonlyArray<{
    readonly id: string;
    readonly publisher?: string;
    readonly name?: string;
    readonly reason?: string;
  }>;
}

export interface McpListModelsEntry {
  readonly uri: string;
  readonly current: boolean;
  readonly released?: string;
  readonly native: Readonly<Record<string, string>>;
}

interface McpListModelsResult {
  readonly models?: readonly McpListModelsEntry[];
  readonly results?: readonly McpListModelsEntry[];
}

/**
 * Zero-dependency client for the read-only Model URI MCP server
 * (https://modeluri.org/mcp) speaking stateless protocol 2026-07-28.
 *
 * Privacy/security guarantees:
 * - Enforces HTTPS by default.
 * - Never sends Authorization, Cookie, API keys, or user metadata.
 * - Enforces timeout and response byte-size cap.
 */
export class ModelUriMcpClient implements ModelResolverBackend {
  public readonly name = "modeluri-mcp";

  private readonly url: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchFn: typeof fetch;
  private nextId = 1;

  constructor(options: ModelUriMcpClientOptions = {}) {
    this.url = options.url ?? DEFAULT_MODELURI_MCP_URL;
    const parsedUrl = new URL(this.url);
    if (parsedUrl.protocol !== "https:" && !options.allowInsecureHttp) {
      throw new Error(
        `Refusing non-HTTPS MCP URL "${this.url}". Use https:// for production safety.`,
      );
    }

    this.timeoutMs = options.timeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MCP_MAX_BYTES;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async resolve(
    uri: string,
    options: {
      readonly previewPolicy?: PreviewPolicy;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<ResolveResult> {
    const previewPolicy = options.previewPolicy ?? "ga-only";
    const parsedInput = parseModelUri(uri);

    const baseResult = await this.resolveModelUriTool(uri, options.signal);

    if (previewPolicy === "ga-only") {
      if (baseResult.ok && baseResult.isPreview) {
        return {
          ok: false,
          code: 1,
          error: `slot currently only holds a preview model and previewPolicy is "ga-only": ${uri.split("@")[0]}`,
        };
      }
      return baseResult;
    }

    // previewPolicy === "opt-in":
    // If input is unversioned, check list_models(current_only: false) for a newer preview
    // in the same slot (even if a GA model holds current: true).
    if (!parsedInput || parsedInput.version) {
      return baseResult;
    }

    const host =
      parsedInput.host !== undefined && SELF_HOSTED.has(parsedInput.host)
        ? "huggingface"
        : (parsedInput.host ?? parsedInput.publisher);

    try {
      const candidates = await this.listModels(
        {
          publisher: parsedInput.publisher,
          scope: parsedInput.scope,
          tier: parsedInput.tier,
          ...(parsedInput.special ? { special: parsedInput.special } : {}),
          ...(parsedInput.access ? { access: parsedInput.access } : {}),
          current_only: false,
          limit: 50,
        },
        options.signal,
      );

      const targetSlot = slotOf(parsedInput);
      const previews = candidates
        .filter((entry) => {
          const pe = parseModelUri(entry.uri);
          if (!pe || slotOf(pe) !== targetSlot) return false;
          const nativeId = Object.hasOwn(entry.native, host) ? entry.native[host] : undefined;
          return nativeId !== undefined && isPreviewVersion(pe.version, nativeId);
        })
        .sort((a, b) => (b.released ?? "").localeCompare(a.released ?? ""));

      const newestPreview = previews[0];
      if (newestPreview) {
        const previewNative = newestPreview.native[host];
        const previewDate = newestPreview.released ?? "";
        const baseDate = baseResult.ok ? (baseResult.released ?? "") : "";
        if (previewNative && (!baseResult.ok || previewDate > baseDate)) {
          const pinned =
            newestPreview.uri + (parsedInput.host ? `@${parsedInput.host}` : "");
          return {
            ok: true,
            uri: pinned,
            native: previewNative,
            isPreview: true,
            ...(newestPreview.released !== undefined
              ? { released: newestPreview.released }
              : {}),
          };
        }
      }
    } catch {
      // If list_models fails, fall back cleanly to the primary resolve_model_uri result.
    }

    return baseResult;
  }

  public async resolveModelUriTool(
    uri: string,
    signal?: AbortSignal,
  ): Promise<ResolveResult> {
    const payload = await this.callTool<McpResolvePayload>(
      "resolve_model_uri",
      { uri },
      signal,
    );

    if (!payload.ok || typeof payload.uri !== "string" || typeof payload.native !== "string") {
      return {
        ok: false,
        code: payload.code === 2 ? 2 : 1,
        error: payload.error ?? `Failed to resolve model URI via MCP: ${uri}`,
      };
    }

    const parsedPinned = parseModelUri(payload.uri);
    const isPreview = isPreviewVersion(parsedPinned?.version, payload.native);

    return {
      ok: true,
      uri: payload.uri,
      native: payload.native,
      isPreview,
      ...(typeof payload.released === "string" ? { released: payload.released } : {}),
      ...(typeof payload.hint === "string" ? { hint: payload.hint } : {}),
    };
  }

  public async lookupNativeModel(
    query: string,
    host?: string,
    signal?: AbortSignal,
  ): Promise<McpLookupNativeResult> {
    return this.callTool<McpLookupNativeResult>(
      "lookup_native_model",
      {
        query,
        ...(host !== undefined ? { host } : {}),
      },
      signal,
    );
  }

  public async listModels(
    filters: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<readonly McpListModelsEntry[]> {
    const data = await this.callTool<McpListModelsResult>("list_models", filters, signal);
    return data.models ?? data.results ?? [];
  }

  private async callTool<T>(
    toolName: string,
    args: Readonly<Record<string, unknown>>,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    const id = this.nextId++;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: toolName,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODELURI_MCP_PROTOCOL_VERSION,
        },
      },
    });

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;

    const response = await this.fetchFn(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "MCP-Protocol-Version": MODELURI_MCP_PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": toolName,
      },
      body,
      redirect: "follow",
      signal,
    });

    if (!response.ok) {
      throw new Error(
        `MCP request (${toolName}) failed: HTTP ${response.status} ${response.statusText}`,
      );
    }

    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > this.maxBytes) {
      throw new Error(`MCP response exceeded max allowed size (${this.maxBytes} bytes)`);
    }

    let rpc: JsonRpcResponse;
    try {
      rpc = JSON.parse(text) as JsonRpcResponse;
    } catch (err) {
      throw new Error(
        `Invalid JSON-RPC response from MCP: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (rpc.error) {
      throw new Error(
        `MCP JSON-RPC error (${rpc.error.code ?? "unknown"}): ${rpc.error.message ?? "unknown error"}`,
      );
    }

    const firstContent = rpc.result?.content?.[0]?.text;
    if (typeof firstContent !== "string") {
      throw new Error(`MCP tool "${toolName}" returned empty or non-text content`);
    }

    try {
      return JSON.parse(firstContent) as T;
    } catch (err) {
      throw new Error(
        `MCP tool "${toolName}" returned non-JSON payload: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
