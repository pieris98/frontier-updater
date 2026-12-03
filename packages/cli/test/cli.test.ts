import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigStore,
  SmokeTestCache,
  StaticRegistrySource,
  type RegistryDocument,
} from "@frontier-updater/core";
import { opencodeProviderToModelUriHost, runCli } from "../src/cli.js";

const REGISTRY: RegistryDocument = {
  spec: "0.2.0",
  updated: "2026-11-25",
  entries: [
    {
      uri: "model:zhipuai/text/ultra:5.4",
      native: { zaicodingplan: "glm-5.4" },
      current: true,
    },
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

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (m: string) => out.push(m),
      stderr: (m: string) => err.push(m),
    },
  };
}

describe("@frontier-updater/cli", () => {
  it("manages mode, backend, subscription toggles, preview policy, and tracks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-cli-"));
    try {
      const configPath = join(dir, "config.json");
      const { out, err, io } = makeIo();

      assert.equal(await runCli(["mode", "auto"], { configPath, io }), 0);
      assert.equal(await runCli(["backend", "mcp"], { configPath, io }), 0);
      assert.equal(
        await runCli(
          ["track", "zai-coding-plan", "model", "model:zhipuai/text/ultra@zaicodingplan"],
          { configPath, io },
        ),
        0,
      );
      assert.equal(await runCli(["disable", "zai-coding-plan"], { configPath, io }), 0);
      assert.equal(await runCli(["preview", "google", "opt-in"], { configPath, io }), 0);
      assert.equal(await runCli(["show-only-updates", "on"], { configPath, io }), 0);
      assert.equal(await runCli(["status"], { configPath, io }), 0);

      const store = new ConfigStore(configPath);
      const cfg = await store.load();
      assert.equal(cfg.mode, "auto");
      assert.equal(cfg.resolverBackend, "mcp");
      assert.equal(cfg.showOnlyUpdates, true);
      assert.equal(cfg.subscriptions["zai-coding-plan"]?.enabled, false);
      assert.equal(
        cfg.subscriptions["zai-coding-plan"]?.tracks["model"],
        "model:zhipuai/text/ultra@zaicodingplan",
      );
      assert.equal(cfg.subscriptions["google"]?.previewPolicy, "opt-in");
      assert.equal(err.length, 0);
      assert.ok(out.some((l) => l.includes("zai-coding-plan [disabled")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bootstraps tracks from opencode.json via init-opencode in safe notify mode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-cli-init-"));
    try {
      const configPath = join(dir, "config.json");
      const opencodePath = join(dir, "opencode.json");
      await writeFile(
        opencodePath,
        JSON.stringify({
          model: "zai-coding-plan/glm-5.4",
          small_model: "google/antigravity-gemini-3.7-flash-medium",
        }),
        "utf8",
      );

      const { out, io } = makeIo();
      const code = await runCli(["init-opencode", "--opencode-config", opencodePath], {
        configPath,
        registrySource: new StaticRegistrySource(REGISTRY),
        io,
      });

      assert.equal(code, 0);
      const cfg = await new ConfigStore(configPath).load();
      assert.equal(cfg.mode, "notify");
      assert.equal(
        cfg.subscriptions["zai-coding-plan"]?.tracks["model"],
        "model:zhipuai/text/ultra@zaicodingplan",
      );
      assert.equal(
        cfg.subscriptions["google"]?.tracks["small_model"],
        "model:google/text/light",
      );
      assert.ok(out.some((l) => l.includes("Bootstrapped 2 track(s)")));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid model URIs and invalid modes with exit code 2", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-cli-err-"));
    try {
      const configPath = join(dir, "config.json");
      const { err, io } = makeIo();

      assert.equal(await runCli(["mode", "invalid"], { configPath, io }), 2);
      assert.equal(
        await runCli(["track", "google", "model", "not-a-uri"], { configPath, io }),
        2,
      );
      assert.ok(err.length >= 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("clears smoke-test cache (single provider or all) and maps provider host aliases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-cli-cache-"));
    try {
      const testCachePath = join(dir, "smoke-cache.json");
      const cache = new SmokeTestCache({ filePath: testCachePath });
      await cache.set("google", "gemini-3.8-flash", { status: "denied" });
      await cache.set("zai-coding-plan", "glm-5.4", { status: "ok" });

      const { io } = makeIo();
      assert.equal(
        await runCli(["cache-clear", "--provider", "google"], { testCachePath, io }),
        0,
      );
      const afterPartial = new SmokeTestCache({ filePath: testCachePath });
      assert.equal(await afterPartial.get("google", "gemini-3.8-flash"), null);
      assert.equal((await afterPartial.get("zai-coding-plan", "glm-5.4"))?.status, "ok");

      assert.equal(await runCli(["cache-clear"], { testCachePath, io }), 0);
      const afterFull = new SmokeTestCache({ filePath: testCachePath });
      assert.equal(await afterFull.get("zai-coding-plan", "glm-5.4"), null);

      assert.equal(opencodeProviderToModelUriHost("zai-coding-plan"), "zaicodingplan");
      assert.equal(opencodeProviderToModelUriHost("amazon-bedrock"), "bedrock");
      assert.equal(opencodeProviderToModelUriHost("google-vertex"), "vertex");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("init-opencode handles commented opencode.jsonc and falls back to unfiltered exact match for custom provider slugs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-cli-jsonc-"));
    try {
      const configPath = join(dir, "config.json");
      const jsoncPath = join(dir, "opencode.jsonc");
      await writeFile(
        jsoncPath,
        `{
          // Commented OpenCode config with custom provider alias
          "model": "my-custom-google-proxy/gemini-3.7-flash",
        }`,
        "utf8",
      );

      const { io } = makeIo();
      const code = await runCli(["init-opencode", "--opencode-config", jsoncPath], {
        configPath,
        registrySource: new StaticRegistrySource(REGISTRY),
        io,
      });

      assert.equal(code, 0);
      const cfg = await new ConfigStore(configPath).load();
      assert.equal(
        cfg.subscriptions["my-custom-google-proxy"]?.tracks["model"],
        "model:google/text/light",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
