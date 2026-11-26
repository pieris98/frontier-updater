import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigStore,
  DEFAULT_CONFIG,
  RegistryResolverBackend,
  SmokeTestCache,
  StaticRegistrySource,
  UpdateEngine,
  acquireLock,
  type RegistryDocument,
  type UpdateRunResult,
} from "@frontier-updater/core";
import { OpenCodeAdapter } from "../src/adapter.js";
import {
  applyOpencodeConfigUpdate,
  resolveOpencodeConfigPath,
  stripJsonc,
} from "../src/config-io.js";
import { createFrontierUpdaterPlugin } from "../src/plugin.js";
import type { OpencodeClientLike } from "../src/types.js";

const REGISTRY: RegistryDocument = {
  spec: "0.2.0",
  updated: "2026-11-26",
  entries: [
    {
      uri: "model:google/text/light:3.7",
      native: { google: "gemini-3.7-flash" },
      current: false,
    },
    {
      uri: "model:google/text/light:3.8",
      native: { google: "gemini-3.8-flash" },
      current: true,
    },
  ],
};

describe("OpenCode production hardening", () => {
  it("parses JSONC comments & trailing commas (preserving https:// URLs) and refuses auto-write on commented configs", async () => {
    const rawJsonc = `{
      // User comment
      "$schema": "https://opencode.ai/config.json",
      /* block comment */
      "model": "google/gemini-3.7-flash",
    }`;

    const stripped = stripJsonc(rawJsonc);
    assert.equal(stripped.hasComments, true);
    const parsed = JSON.parse(stripped.json) as { $schema: string; model: string };
    assert.equal(parsed.$schema, "https://opencode.ai/config.json");
    assert.equal(parsed.model, "google/gemini-3.7-flash");

    const dir = await mkdtemp(join(tmpdir(), "fu-jsonc-"));
    try {
      const cfgPath = join(dir, "opencode.jsonc");
      await writeFile(cfgPath, rawJsonc, "utf8");

      const client: OpencodeClientLike = {
        generate: { async text() { return { text: "OK" }; } },
      };
      const adapter = new OpenCodeAdapter({ client, configPath: cfgPath });
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "tc.json") }),
      });

      // Notify mode works cleanly on JSONC!
      const notifyRun = await engine.run(adapter, {
        ...DEFAULT_CONFIG,
        mode: "notify",
        subscriptions: { google: { enabled: true, tracks: { model: "model:google/text/light" } } },
      });
      assert.equal(notifyRun.results[0]?.action, "notify");

      // Auto mode refuses to destroy comments and leaves file untouched!
      const autoRun = await engine.run(adapter, {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: { google: { enabled: true, tracks: { model: "model:google/text/light" } } },
      });
      assert.equal(autoRun.results[0]?.action, "reverted");
      assert.match(autoRun.results[0]?.error ?? "", /commented JSONC/i);
      assert.equal(await readFile(cfgPath, "utf8"), rawJsonc);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to opencode.jsonc when opencode.json does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-jsonc-res-"));
    try {
      const ocDir = join(dir, "opencode");
      await writeFile(join(dir, "dummy"), "", "utf8");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(ocDir, { recursive: true });
      const jsoncPath = join(ocDir, "opencode.jsonc");
      await writeFile(jsoncPath, '{"model":"google/gemini-3.7-flash"}\n', "utf8");

      const resolved = await resolveOpencodeConfigPath(undefined, {
        env: { XDG_CONFIG_HOME: dir },
      });
      assert.equal(resolved, jsoncPath);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prefers project-local opencode.json / opencode.jsonc over global config (#10)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-proj-local-"));
    try {
      const { mkdir } = await import("node:fs/promises");
      const globalDir = join(dir, "xdg", "opencode");
      const projectDir = join(dir, "my-repo");
      await mkdir(globalDir, { recursive: true });
      await mkdir(projectDir, { recursive: true });

      const globalPath = join(globalDir, "opencode.json");
      const localJsonc = join(projectDir, "opencode.jsonc");
      const localJson = join(projectDir, "opencode.json");

      await writeFile(globalPath, '{"model":"google/gemini-3.7-flash"}\n', "utf8");
      await writeFile(localJsonc, '{"model":"google/gemini-3.8-flash"}\n', "utf8");

      // Local opencode.jsonc wins over global opencode.json
      assert.equal(
        await resolveOpencodeConfigPath(undefined, {
          directory: projectDir,
          env: { XDG_CONFIG_HOME: join(dir, "xdg") },
        }),
        localJsonc,
      );

      // Local opencode.json wins over local opencode.jsonc
      await writeFile(localJson, '{"model":"google/gemini-3.8-flash"}\n', "utf8");
      assert.equal(
        await resolveOpencodeConfigPath(undefined, {
          directory: projectDir,
          env: { XDG_CONFIG_HOME: join(dir, "xdg") },
        }),
        localJson,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("JSONC torture test: preserves //, /* */, escaped quotes, and ,} / ,] inside string literals", () => {
    const torture = `{
      // real comment
      "url": "https://example.com//path/*not-comment*/",
      "trickyCommaObj": "keep this ,} intact",
      "trickyCommaArr": "keep this , ] intact",
      "escapedQuote": "say \\"hello // world\\",}",
      "arr": [1, 2, ],
    }`;
    const { json, hasComments } = stripJsonc(torture);
    assert.equal(hasComments, true);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    assert.equal(parsed["url"], "https://example.com//path/*not-comment*/");
    assert.equal(parsed["trickyCommaObj"], "keep this ,} intact");
    assert.equal(parsed["trickyCommaArr"], "keep this , ] intact");
    assert.equal(parsed["escapedQuote"], 'say "hello // world",}');
    assert.deepEqual(parsed["arr"], [1, 2]);
  });

  it("multi-track auto run: Track 1 updates cleanly while Track 2 fails post-apply and reverts without losing Track 1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-multi-track-"));
    try {
      const cfgPath = join(dir, "opencode.json");
      await writeFile(
        cfgPath,
        JSON.stringify(
          {
            model: "google/gemini-3.7-flash",
            small_model: "zai-coding-plan/glm-5.3",
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );

      const multiReg: RegistryDocument = {
        spec: "0.2.0",
        updated: "2026-11-26",
        entries: [
          ...REGISTRY.entries,
          {
            uri: "model:zhipuai/text/ultra:5.4",
            native: { zaicodingplan: "glm-5.4" },
            current: true,
          },
        ],
      };

      let zaiCalls = 0;
      const client: OpencodeClientLike = {
        generate: {
          async text(input) {
            if (input.model.providerID === "zai-coding-plan") {
              zaiCalls++;
              // Pre-write check succeeds, post-apply check fails!
              if (zaiCalls === 2) throw new Error("HTTP 500 post-reload failure");
            }
            return { text: "OK" };
          },
        },
      };

      const adapter = new OpenCodeAdapter({ client, configPath: cfgPath });
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(multiReg),
        testCache: new SmokeTestCache({ filePath: join(dir, "tc.json") }),
      });

      const run = await engine.run(adapter, {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          google: { enabled: true, tracks: { model: "model:google/text/light" } },
          "zai-coding-plan": {
            enabled: true,
            tracks: { small_model: "model:zhipuai/text/ultra@zaicodingplan" },
          },
        },
      });

      assert.equal(run.results.find((r) => r.provider === "google")?.action, "updated");
      assert.equal(run.results.find((r) => r.provider === "zai-coding-plan")?.action, "reverted");

      const finalCfg = JSON.parse(await readFile(cfgPath, "utf8")) as {
        model: string;
        small_model: string;
      };
      // Track 1 update is preserved, Track 2 reverted cleanly!
      assert.equal(finalCfg.model, "google/gemini-3.8-flash");
      assert.equal(finalCfg.small_model, "zai-coding-plan/glm-5.3");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to clobber manual edit made between applyUpdate and revertUpdate and emits CRITICAL warning", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-revert-guard-"));
    try {
      const cfgPath = join(dir, "opencode.json");
      await writeFile(cfgPath, JSON.stringify({ model: "google/gemini-3.7-flash" }, null, 2), "utf8");

      const userPostWriteEdit = JSON.stringify({ model: "google/gemini-3.8-flash", lsp: false }, null, 2);
      let calls = 0;
      const client: OpencodeClientLike = {
        generate: {
          async text() {
            calls++;
            if (calls === 2) {
              // User edits file right before post-apply verification fails!
              await writeFile(cfgPath, userPostWriteEdit, "utf8");
              throw new Error("Post-apply failure");
            }
            return { text: "OK" };
          },
        },
      };

      const adapter = new OpenCodeAdapter({ client, configPath: cfgPath });
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "tc.json") }),
      });

      const run = await engine.run(adapter, {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: { google: { enabled: true, tracks: { model: "model:google/text/light" } } },
      });

      assert.equal(run.results[0]?.revertFailed, true);
      assert.ok(run.warnings.some((w) => w.includes("CRITICAL")));
      // Manual edit was NOT overwritten!
      assert.equal(await readFile(cfgPath, "utf8"), userPostWriteEdit);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("classifies HTTP 429 rate-limit as transient 'error' and enforces smokeTestTimeoutMs on hung providers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-429-timeout-"));
    try {
      const cfgPath = join(dir, "opencode.json");
      await writeFile(cfgPath, JSON.stringify({ model: "google/gemini-3.7-flash" }), "utf8");

      // 429 rate limit -> status "error" (15m TTL), NOT "denied" (6h TTL)
      const rateLimitAdapter = new OpenCodeAdapter({
        client: {
          generate: {
            async text() {
              throw new Error("HTTP 429 Too Many Requests");
            },
          },
        },
        configPath: cfgPath,
      });
      const rateRes = await rateLimitAdapter.smokeTest("google", "gemini-3.8-flash");
      assert.equal(rateRes.status, "error");

      // Hung provider -> aborted by smokeTestTimeoutMs
      const hungAdapter = new OpenCodeAdapter({
        client: {
          generate: {
            async text() {
              await new Promise((r) => setTimeout(r, 10_000));
              return { text: "OK" };
            },
          },
        },
        configPath: cfgPath,
      });
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "tc.json") }),
        smokeTestTimeoutMs: 50,
      });

      const run = await engine.run(hungAdapter, {
        ...DEFAULT_CONFIG,
        mode: "notify",
        subscriptions: { google: { enabled: true, tracks: { model: "model:google/text/light" } } },
      });
      assert.equal(run.results[0]?.action, "skipped-test-failed");
      assert.equal(run.results[0]?.smokeTest?.status, "error");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("releases lockfile cleanly even when opencode.json is missing or corrupt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-corrupt-lock-"));
    try {
      const pluginCfgPath = join(dir, "fu-config.json");
      const lockPath = join(dir, "run.lock");
      const missingOcPath = join(dir, "does-not-exist.json");

      const store = new ConfigStore(pluginCfgPath);
      await store.save({
        ...DEFAULT_CONFIG,
        subscriptions: { google: { enabled: true, tracks: { model: "model:google/text/light" } } },
      });

      let caughtError: unknown;
      let resolveErr!: () => void;
      const errDone = new Promise<void>((r) => (resolveErr = r));

      const plugin = createFrontierUpdaterPlugin({
        pluginConfigPath: pluginCfgPath,
        opencodeConfigPath: missingOcPath,
        lockFilePath: lockPath,
        resolverBackend: new RegistryResolverBackend(new StaticRegistrySource(REGISTRY)),
        onRunError(err) {
          caughtError = err;
          resolveErr();
        },
      });

      await plugin({ client: { generate: { async text() { return { text: "OK" }; } } } });
      await errDone;
      assert.ok(caughtError);

      // Lock MUST have been released despite the failure!
      const lockAfter = await acquireLock(lockPath);
      assert.ok(lockAfter);
      await lockAfter.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses to clobber an existing target model entry in provider.*.models", () => {
    assert.throws(
      () =>
        applyOpencodeConfigUpdate(
          {
            provider: {
              google: {
                models: {
                  "antigravity-gemini-3.7-flash-medium": { name: "Old" },
                  "antigravity-gemini-3.8-flash-medium": { name: "Existing Custom" },
                },
              },
            },
          },
          "google",
          "models:antigravity-gemini-3.7-flash-medium",
          "gemini-3.8-flash",
        ),
      /already exists/i,
    );
  });

  it("refuses to overwrite opencode.json if user edited it mid-flight during smoke tests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-midflight-"));
    try {
      const cfgPath = join(dir, "opencode.json");
      await writeFile(cfgPath, JSON.stringify({ model: "google/gemini-3.7-flash" }, null, 2), "utf8");

      const manualEdit = JSON.stringify({ model: "google/gemini-3.7-flash", lsp: false }, null, 2);
      const client: OpencodeClientLike = {
        generate: {
          async text() {
            // Simulate user saving opencode.json while the smoke test is in flight!
            await writeFile(cfgPath, manualEdit, "utf8");
            return { text: "OK" };
          },
        },
      };

      const adapter = new OpenCodeAdapter({ client, configPath: cfgPath });
      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "tc.json") }),
      });

      const run = await engine.run(adapter, {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: { google: { enabled: true, tracks: { model: "model:google/text/light" } } },
      });

      assert.equal(run.results[0]?.action, "reverted");
      assert.match(run.results[0]?.error ?? "", /modified externally/i);
      // User's manual edit MUST still be intact!
      assert.equal(await readFile(cfgPath, "utf8"), manualEdit);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("syncs renamed models:<id> track key in frontier-updater config and respects run lockfile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-sync-"));
    try {
      const pluginCfgPath = join(dir, "fu-config.json");
      const ocCfgPath = join(dir, "opencode.json");
      const lockPath = join(dir, "run.lock");

      await writeFile(
        ocCfgPath,
        JSON.stringify({
          provider: {
            google: {
              models: {
                "antigravity-gemini-3.7-flash-medium": { name: "Gemini Flash" },
              },
            },
          },
        }),
        "utf8",
      );

      const store = new ConfigStore(pluginCfgPath);
      await store.save({
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          google: {
            enabled: true,
            tracks: {
              "models:antigravity-gemini-3.7-flash-medium": "model:google/text/light",
            },
          },
        },
      });

      const completed: UpdateRunResult[] = [];
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => (resolveDone = r));

      const plugin = createFrontierUpdaterPlugin({
        pluginConfigPath: pluginCfgPath,
        opencodeConfigPath: ocCfgPath,
        testCachePath: join(dir, "tc.json"),
        lockFilePath: lockPath,
        resolverBackend: new RegistryResolverBackend(new StaticRegistrySource(REGISTRY)),
        onRunComplete(res) {
          completed.push(res);
          resolveDone();
        },
      });

      const client: OpencodeClientLike = {
        generate: { async text() { return { text: "OK" }; } },
      };

      // Hold lock first -> plugin startup should skip cleanly without running.
      const held = await acquireLock(lockPath);
      assert.ok(held);
      await plugin({ client });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(completed.length, 0);
      await held.release();

      // Now run unlocked -> renames both opencode.json AND frontier-updater's track key!
      await plugin({ client });
      await done;

      assert.equal(completed[0]?.results[0]?.action, "updated");
      const updatedCfg = await store.load();
      assert.equal(
        updatedCfg.subscriptions["google"]?.tracks["models:antigravity-gemini-3.7-flash-medium"],
        undefined,
      );
      assert.equal(
        updatedCfg.subscriptions["google"]?.tracks["models:antigravity-gemini-3.8-flash-medium"],
        "model:google/text/light",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
