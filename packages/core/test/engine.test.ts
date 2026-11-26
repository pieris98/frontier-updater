import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "../src/config.js";
import { UpdateEngine } from "../src/engine.js";
import { ModelUriMcpClient } from "../src/mcp-client.js";
import { StaticRegistrySource } from "../src/registry.js";
import { SmokeTestCache } from "../src/test-cache.js";
import type {
  HarnessAdapter,
  HarnessModelBinding,
  PluginConfig,
  RegistryDocument,
  SmokeTestOutcome,
  UpdateRunResult,
} from "../src/types.js";

const REGISTRY: RegistryDocument = {
  spec: "0.2.0",
  updated: "2026-11-24",
  entries: [
    {
      uri: "model:google/text/light:3.7",
      native: { google: "gemini-3.7-flash" },
      released: "2026-07-01",
      current: false,
    },
    {
      uri: "model:google/text/light:3.8",
      native: { google: "gemini-3.8-flash" },
      released: "2026-10-15",
      current: true,
    },
    {
      uri: "model:anthropic/text/core:5.5",
      native: { anthropic: "claude-sonnet-5-5" },
      released: "2026-09-01",
      current: true,
    },
    {
      uri: "model:anthropic/text/core:5.6preview",
      native: { anthropic: "claude-sonnet-5-6-preview" },
      released: "2026-11-20",
      current: false,
    },
  ],
};

function createMockAdapter(opts: {
  bindings: HarnessModelBinding[];
  smokeTestImpl?: (provider: string, modelId: string) => Promise<SmokeTestOutcome>;
}) {
  const smokeCalls: Array<{ provider: string; modelId: string }> = [];
  const appliedUpdates: Array<{ provider: string; trackKey: string; newModelId: string }> = [];
  const notifications: UpdateRunResult[] = [];

  const adapter: HarnessAdapter = {
    name: "mock-harness",
    async getConfiguredModels() {
      return opts.bindings;
    },
    async smokeTest(provider, candidateModelId) {
      smokeCalls.push({ provider, modelId: candidateModelId });
      if (opts.smokeTestImpl) {
        return opts.smokeTestImpl(provider, candidateModelId);
      }
      return { status: "ok", latencyMs: 42 };
    },
    async applyUpdate(provider, trackKey, newModelId) {
      appliedUpdates.push({ provider, trackKey, newModelId });
    },
    async notify(result) {
      notifications.push(result);
    },
  };

  return { adapter, smokeCalls, appliedUpdates, notifications };
}

describe("UpdateEngine", () => {
  it("notify mode (safe default): runs ephemeral smoke test, notifies user, never writes harness config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-eng-notify-"));
    try {
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "cache.json") }),
      });

      const { adapter, smokeCalls, appliedUpdates, notifications } = createMockAdapter({
        bindings: [{ provider: "google", trackKey: "fast", currentModelId: "gemini-3.7-flash" }],
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "notify",
        subscriptions: {
          google: {
            enabled: true,
            tracks: { fast: "model:google/text/light" },
          },
        },
      };

      const run = await engine.run(adapter, config);
      assert.equal(appliedUpdates.length, 0);
      assert.equal(smokeCalls.length, 1);
      assert.equal(notifications.length, 1);
      assert.equal(run.results[0]?.action, "notify");
      assert.equal(run.results[0]?.candidateModelId, "gemini-3.8-flash");
      assert.equal(run.results[0]?.resolvedPinnedUri, "model:google/text/light:3.8");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto mode: applies update only when smoke test passes, skips when denied", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-eng-auto-"));
    try {
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "cache.json") }),
      });

      const { adapter, appliedUpdates } = createMockAdapter({
        bindings: [
          { provider: "google", trackKey: "fast", currentModelId: "gemini-3.7-flash" },
          { provider: "anthropic", trackKey: "core", currentModelId: "claude-sonnet-5-0" },
        ],
        smokeTestImpl: async (provider) => {
          if (provider === "google") return { status: "ok" };
          return { status: "denied", reason: "Subscription tier does not include model" };
        },
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          google: { enabled: true, tracks: { fast: "model:google/text/light" } },
          anthropic: { enabled: true, tracks: { core: "model:anthropic/text/core" } },
        },
      };

      const run = await engine.run(adapter, config);
      assert.equal(appliedUpdates.length, 1);
      assert.deepEqual(appliedUpdates[0], {
        provider: "google",
        trackKey: "fast",
        newModelId: "gemini-3.8-flash",
      });

      const googleRes = run.results.find((r) => r.provider === "google");
      const anthropicRes = run.results.find((r) => r.provider === "anthropic");
      assert.equal(googleRes?.action, "updated");
      assert.equal(anthropicRes?.action, "skipped-test-failed");
      assert.equal(anthropicRes?.smokeTest?.status, "denied");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("skips disabled subscriptions, skips smoke tests for up-to-date models, and caches smoke tests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-eng-cache-"));
    try {
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "cache.json") }),
      });

      const { adapter, smokeCalls } = createMockAdapter({
        bindings: [
          { provider: "google", trackKey: "fast", currentModelId: "gemini-3.7-flash" },
          { provider: "anthropic", trackKey: "core", currentModelId: "claude-sonnet-5-5" },
        ],
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "notify",
        subscriptions: {
          google: { enabled: true, tracks: { fast: "model:google/text/light" } },
          anthropic: { enabled: true, tracks: { core: "model:anthropic/text/core" } },
          disabledProvider: { enabled: false, tracks: { main: "model:google/text/light" } },
        },
      };

      const firstRun = await engine.run(adapter, config);
      // Only google needed a smoke test (anthropic is already up-to-date, disabledProvider is off).
      assert.equal(smokeCalls.length, 1);
      assert.equal(
        firstRun.results.find((r) => r.provider === "anthropic")?.action,
        "up-to-date",
      );
      assert.equal(
        firstRun.results.find((r) => r.provider === "disabledProvider")?.action,
        "skipped-disabled",
      );

      // Second run must reuse cached smoke test result (0 new smoke calls).
      await engine.run(adapter, config);
      assert.equal(smokeCalls.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports per-provider opt-in preview policy and isolates throwing smoke tests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-eng-preview-"));
    try {
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "cache.json") }),
      });

      const { adapter } = createMockAdapter({
        bindings: [
          { provider: "anthropic", trackKey: "core", currentModelId: "claude-sonnet-5-5" },
        ],
        smokeTestImpl: async () => {
          throw new Error("Simulated transient network drop");
        },
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "auto",
        defaultPreviewPolicy: "ga-only",
        subscriptions: {
          anthropic: {
            enabled: true,
            previewPolicy: "opt-in",
            tracks: { core: "model:anthropic/text/core" },
          },
        },
      };

      const run = await engine.run(adapter, config);
      assert.equal(run.results[0]?.candidateModelId, "claude-sonnet-5-6-preview");
      assert.equal(run.results[0]?.isPreview, true);
      assert.equal(run.results[0]?.action, "skipped-test-failed");
      assert.equal(run.results[0]?.smokeTest?.status, "error");
      assert.match(run.results[0]?.smokeTest?.reason ?? "", /transient network drop/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto mode: automatically reverts to previous working model if post-apply verification fails and informs user", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-eng-revert-"));
    try {
      const testCache = new SmokeTestCache({ filePath: join(dir, "cache.json") });
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache,
      });

      let activeModel = "gemini-3.7-flash";
      const revertedCalls: Array<{ provider: string; trackKey: string; prev: string }> = [];
      const notifications: UpdateRunResult[] = [];

      const adapter: HarnessAdapter = {
        name: "mock-harness",
        async getConfiguredModels() {
          return [{ provider: "google", trackKey: "fast", currentModelId: activeModel }];
        },
        async smokeTest() {
          return { status: "ok", latencyMs: 25 };
        },
        async applyUpdate(_provider, _trackKey, newModelId) {
          activeModel = newModelId;
        },
        async verifyApplied() {
          // Simulate config reload failure / runtime incompatibility with newly applied model
          return { status: "error", reason: "Model rejected after config reload (HTTP 400)" };
        },
        async revertUpdate(provider, trackKey, previousModelId) {
          revertedCalls.push({ provider, trackKey, prev: previousModelId });
          activeModel = previousModelId;
        },
        async notify(result) {
          notifications.push(result);
        },
      };

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          google: { enabled: true, tracks: { fast: "model:google/text/light" } },
        },
      };

      const run = await engine.run(adapter, config);
      // Harness config MUST be restored back to the user's working model.
      assert.equal(activeModel, "gemini-3.7-flash");
      assert.equal(revertedCalls.length, 1);
      assert.equal(revertedCalls[0]?.prev, "gemini-3.7-flash");

      // User MUST be informed via notify() about the problem and revert.
      assert.equal(notifications.length, 1);
      assert.equal(run.results[0]?.action, "reverted");
      assert.equal(run.results[0]?.revertedTo, "gemini-3.7-flash");
      assert.match(run.results[0]?.error ?? "", /HTTP 400/);

      // Cache MUST record the failure so subsequent startups don't thrash.
      const cached = await testCache.get("google", "gemini-3.8-flash");
      assert.equal(cached?.status, "error");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto mode: falls back to applyUpdate(previousModelId) when revertUpdate is omitted and applyUpdate throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-eng-revert-fallback-"));
    try {
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "cache.json") }),
      });

      const appliedIds: string[] = [];
      const adapter: HarnessAdapter = {
        name: "mock-harness",
        async getConfiguredModels() {
          return [{ provider: "google", trackKey: "fast", currentModelId: "gemini-3.7-flash" }];
        },
        async smokeTest() {
          return { status: "ok" };
        },
        async applyUpdate(_p, _t, modelId) {
          appliedIds.push(modelId);
          if (modelId === "gemini-3.8-flash") {
            throw new Error("Simulated write failure");
          }
        },
      };

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          google: { enabled: true, tracks: { fast: "model:google/text/light" } },
        },
      };

      const run = await engine.run(adapter, config);
      assert.deepEqual(appliedIds, ["gemini-3.8-flash", "gemini-3.7-flash"]);
      assert.equal(run.results[0]?.action, "reverted");
      assert.equal(run.results[0]?.revertedTo, "gemini-3.7-flash");
      assert.match(run.results[0]?.error ?? "", /Simulated write failure/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("works end-to-end with ModelUriMcpClient as resolverBackend", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-eng-mcp-"));
    try {
      const mcpClient = new ModelUriMcpClient({
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      uri: "model:google/text/light:3.8",
                      native: "gemini-3.8-flash",
                      released: "2026-10-15",
                    }),
                  },
                ],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      });

      const engine = new UpdateEngine({
        resolverBackend: mcpClient,
        testCache: new SmokeTestCache({ filePath: join(dir, "cache.json") }),
      });

      const { adapter, appliedUpdates } = createMockAdapter({
        bindings: [{ provider: "google", trackKey: "fast", currentModelId: "gemini-3.7-flash" }],
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "auto",
        resolverBackend: "mcp",
        subscriptions: {
          google: { enabled: true, tracks: { fast: "model:google/text/light" } },
        },
      };

      const run = await engine.run(adapter, config);
      assert.equal(run.registrySource, "modeluri-mcp");
      assert.equal(run.results[0]?.action, "updated");
      assert.equal(appliedUpdates[0]?.newModelId, "gemini-3.8-flash");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
