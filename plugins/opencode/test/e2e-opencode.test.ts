import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CONFIG,
  SmokeTestCache,
  StaticRegistrySource,
  UpdateEngine,
  type PluginConfig,
  type RegistryDocument,
} from "@frontier-updater/core";
import { OpenCodeAdapter } from "../src/adapter.js";
import type { OpencodeClientLike, OpencodeConfigFile, OpencodeToastBody } from "../src/types.js";

const TEST_REGISTRY: RegistryDocument = {
  spec: "0.2.0",
  updated: "2026-11-25",
  entries: [
    {
      uri: "model:zai/text/core:5.3",
      native: { zai: "glm-5.3" },
      released: "2026-08-01",
      current: false,
    },
    {
      uri: "model:zai/text/core:5.4",
      native: { zai: "glm-5.4" },
      released: "2026-11-20",
      current: true,
    },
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
  ],
};

async function loadBaseOpencodeConfig(): Promise<OpencodeConfigFile> {
  const realPath = join(homedir(), ".config", "opencode", "opencode.json");
  try {
    const raw = await readFile(realPath, "utf8");
    return JSON.parse(raw) as OpencodeConfigFile;
  } catch {
    return {
      $schema: "https://opencode.ai/config.json",
      plugin: ["opencode-antigravity-auth@2.1.0"],
      provider: {
        google: {
          models: {
            "gemini-3.7-flash": { name: "Gemini 3.7 Flash" },
          },
        },
      },
    };
  }
}

describe("OpenCode E2E (isolated copy of real opencode.json with glm-5.3[1m])", () => {
  it("notify mode discovers glm-5.3[1m] -> glm-5.4, tests ephemerally, toasts user, never mutates config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-oc-e2e-notify-"));
    try {
      const base = await loadBaseOpencodeConfig();
      base.model = "zai/glm-5.3[1m]";
      const opencodeConfigPath = join(dir, "opencode.json");
      const originalText = `${JSON.stringify(base, null, 2)}\n`;
      await writeFile(opencodeConfigPath, originalText, "utf8");

      const deletedSessions: string[] = [];
      const toasts: OpencodeToastBody[] = [];

      const client: OpencodeClientLike = {
        session: {
          async create() {
            return { data: { id: "ephemeral-1" } };
          },
          async prompt() {
            return { data: { ok: true } };
          },
          async delete(opts) {
            deletedSessions.push(opts.path.id);
            return { data: true };
          },
        },
        tui: {
          async showToast(opts) {
            if (opts?.body) toasts.push(opts.body);
            return { data: true };
          },
        },
      };

      const adapter = new OpenCodeAdapter({
        client,
        configPath: opencodeConfigPath,
      });

      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(TEST_REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "smoke-cache.json") }),
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "notify",
        subscriptions: {
          zai: { enabled: true, tracks: { model: "model:zai/text/core" } },
        },
      };

      const run = await engine.run(adapter, config);
      assert.equal(run.results[0]?.action, "notify");
      assert.equal(run.results[0]?.candidateModelId, "glm-5.4");
      assert.deepEqual(deletedSessions, ["ephemeral-1"]);
      assert.equal(toasts.length, 1);
      assert.equal(toasts[0]?.variant, "info");
      assert.match(toasts[0]?.message ?? "", /glm-5\.3 → glm-5\.4/);

      // Safe mode guarantee: opencode.json is byte-for-byte untouched.
      assert.equal(await readFile(opencodeConfigPath, "utf8"), originalText);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto mode updates zai/glm-5.3[1m] -> zai/glm-5.4[1m], preserves existing config, and creates .bak", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-oc-e2e-auto-"));
    try {
      const base = await loadBaseOpencodeConfig();
      base.model = "zai/glm-5.3[1m]";
      const opencodeConfigPath = join(dir, "opencode.json");
      await writeFile(opencodeConfigPath, `${JSON.stringify(base, null, 2)}\n`, "utf8");

      const promptedModels: string[] = [];
      const toasts: OpencodeToastBody[] = [];

      const client: OpencodeClientLike = {
        session: {
          async create() {
            return { data: { id: `ephemeral-${promptedModels.length + 1}` } };
          },
          async prompt(opts) {
            promptedModels.push(
              `${opts.body.model?.providerID}/${opts.body.model?.modelID}`,
            );
            return { data: { ok: true } };
          },
          async delete() {
            return { data: true };
          },
        },
        tui: {
          async showToast(opts) {
            if (opts?.body) toasts.push(opts.body);
            return { data: true };
          },
        },
      };

      const adapter = new OpenCodeAdapter({
        client,
        configPath: opencodeConfigPath,
      });

      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(TEST_REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "smoke-cache.json") }),
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          zai: { enabled: true, tracks: { model: "model:zai/text/core" } },
        },
      };

      const run = await engine.run(adapter, config);
      assert.equal(run.results[0]?.action, "updated");

      // Both pre-write check and post-apply verification test the effective model ID (with [1m] suffix!).
      assert.deepEqual(promptedModels, ["zai/glm-5.4[1m]", "zai/glm-5.4[1m]"]);

      const updated = JSON.parse(
        await readFile(opencodeConfigPath, "utf8"),
      ) as OpencodeConfigFile;
      assert.equal(updated.model, "zai/glm-5.4[1m]");
      // Existing user config (e.g. plugin, provider) stays intact.
      assert.deepEqual(updated.plugin, base.plugin);

      const files = await readdir(dir);
      assert.ok(files.some((f) => f.startsWith("opencode.json.") && f.endsWith(".bak")));
      assert.equal(toasts[0]?.variant, "success");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto mode reverts opencode.json byte-for-byte back to glm-5.3[1m] if post-apply test fails for glm-5.4[1m]", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-oc-e2e-revert-"));
    try {
      const base = await loadBaseOpencodeConfig();
      base.model = "zai/glm-5.3[1m]";
      const opencodeConfigPath = join(dir, "opencode.json");
      const originalText = `${JSON.stringify(base, null, 2)}\n`;
      await writeFile(opencodeConfigPath, originalText, "utf8");

      const toasts: OpencodeToastBody[] = [];
      let promptCalls = 0;

      const client: OpencodeClientLike = {
        session: {
          async create() {
            return { data: { id: "ephemeral-revert" } };
          },
          async prompt() {
            promptCalls++;
            // Pre-write check passes, but post-apply check fails after config reload!
            if (promptCalls === 2) {
              return { error: { status: 400, message: "1m context window not enabled on tier" } };
            }
            return { data: { ok: true } };
          },
          async delete() {
            return { data: true };
          },
        },
        tui: {
          async showToast(opts) {
            if (opts?.body) toasts.push(opts.body);
            return { data: true };
          },
        },
      };

      const adapter = new OpenCodeAdapter({
        client,
        configPath: opencodeConfigPath,
      });

      const engine = new UpdateEngine({
        registrySource: new StaticRegistrySource(TEST_REGISTRY),
        testCache: new SmokeTestCache({ filePath: join(dir, "smoke-cache.json") }),
      });

      const config: PluginConfig = {
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          zai: { enabled: true, tracks: { model: "model:zai/text/core" } },
        },
      };

      const run = await engine.run(adapter, config);
      assert.equal(run.results[0]?.action, "reverted");
      assert.equal(run.results[0]?.revertedTo, "glm-5.3");

      // Byte-for-byte restored back to original opencode.json!
      assert.equal(await readFile(opencodeConfigPath, "utf8"), originalText);
      assert.equal(toasts[0]?.variant, "error");
      assert.match(toasts[0]?.message ?? "", /Reverted zai\/model back to glm-5\.3/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
