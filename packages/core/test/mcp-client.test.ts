import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  MODELURI_MCP_PROTOCOL_VERSION,
  ModelUriMcpClient,
} from "../src/mcp-client.js";

function mcpOkResponse(payload: unknown) {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify(payload) }],
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

describe("ModelUriMcpClient", () => {
  it("refuses insecure http:// MCP URLs by default", () => {
    assert.throws(
      () => new ModelUriMcpClient({ url: "http://modeluri.org/mcp" }),
      /Refusing non-HTTPS/,
    );
  });

  it("speaks stateless MCP 2026-07-28 with required headers and zero auth/user headers", async () => {
    const fetchFn: typeof fetch = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers["MCP-Protocol-Version"], MODELURI_MCP_PROTOCOL_VERSION);
      assert.equal(headers["Mcp-Method"], "tools/call");
      assert.equal(headers["Mcp-Name"], "resolve_model_uri");
      assert.equal(headers["Authorization"], undefined);
      assert.equal(headers["Cookie"], undefined);

      const body = JSON.parse(String(init?.body)) as {
        method: string;
        params: { name: string; arguments: { uri: string }; _meta: Record<string, string> };
      };
      assert.equal(body.method, "tools/call");
      assert.equal(body.params.name, "resolve_model_uri");
      assert.equal(body.params.arguments.uri, "model:google/text/light");
      assert.equal(
        body.params._meta["io.modelcontextprotocol/protocolVersion"],
        MODELURI_MCP_PROTOCOL_VERSION,
      );

      return mcpOkResponse({
        ok: true,
        uri: "model:google/text/light:3.8",
        native: "gemini-3.8-flash",
        released: "2026-10-15",
      });
    };

    const client = new ModelUriMcpClient({ fetchFn });
    const res = await client.resolve("model:google/text/light");
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.uri, "model:google/text/light:3.8");
      assert.equal(res.native, "gemini-3.8-flash");
      assert.equal(res.isPreview, false);
    }
  });

  it("blocks preview-only slots under ga-only and advances to newer previews under opt-in", async () => {
    const fetchFn: typeof fetch = async (_input, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const tool = headers["Mcp-Name"];

      if (tool === "resolve_model_uri") {
        const body = JSON.parse(String(init?.body)) as {
          params: { arguments: { uri: string } };
        };
        if (body.params.arguments.uri === "model:google/omni/core-translate") {
          return mcpOkResponse({
            ok: true,
            uri: "model:google/omni/core-translate:3.5",
            native: "gemini-3.5-live-translate-preview",
            released: "2026-11-01",
          });
        }
        return mcpOkResponse({
          ok: true,
          uri: "model:tencent/text/core-open:3",
          native: "hunyuan-3",
          released: "2026-06-01",
        });
      }

      if (tool === "list_models") {
        return mcpOkResponse({
          models: [
            {
              uri: "model:tencent/text/core-open:3",
              current: true,
              released: "2026-06-01",
              native: { tencent: "hunyuan-3" },
            },
            {
              uri: "model:tencent/text/core-open:4preview",
              current: false,
              released: "2026-11-10",
              native: { tencent: "hunyuan-4-preview" },
            },
          ],
        });
      }

      throw new Error(`Unexpected tool: ${tool}`);
    };

    const client = new ModelUriMcpClient({ fetchFn });

    // ga-only blocks preview-only slot
    const blocked = await client.resolve("model:google/omni/core-translate", {
      previewPolicy: "ga-only",
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.match(blocked.error, /previewPolicy is "ga-only"/);
    }

    // opt-in discovers newer current:false preview via list_models
    const optedIn = await client.resolve("model:tencent/text/core-open", {
      previewPolicy: "opt-in",
    });
    assert.equal(optedIn.ok, true);
    if (optedIn.ok) {
      assert.equal(optedIn.uri, "model:tencent/text/core-open:4preview");
      assert.equal(optedIn.native, "hunyuan-4-preview");
      assert.equal(optedIn.isPreview, true);
    }
  });

  it("supports lookup_native_model", async () => {
    const client = new ModelUriMcpClient({
      fetchFn: async () =>
        mcpOkResponse({
          query: "gemini-3.7-flash",
          registry_matches: [
            {
              uri: "model:google/text/light:3.7",
              current: false,
              superseded_by: "model:google/text/light:3.8",
              native: { google: "gemini-3.7-flash" },
            },
          ],
          incompatible_matches: [],
        }),
    });

    const lookup = await client.lookupNativeModel("gemini-3.7-flash", "google");
    assert.equal(lookup.registry_matches[0]?.superseded_by, "model:google/text/light:3.8");
  });
});
