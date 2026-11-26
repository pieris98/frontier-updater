import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore, DEFAULT_CONFIG, validateConfig } from "../src/config.js";

describe("ConfigStore & validateConfig", () => {
  it("returns safe defaults when config file does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-cfg-"));
    try {
      const store = new ConfigStore(join(dir, "config.json"));
      const loaded = await store.load();
      assert.equal(loaded.mode, "notify");
      assert.equal(loaded.defaultPreviewPolicy, "ga-only");
      assert.deepEqual(loaded.subscriptions, {});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("saves atomically and toggles individual subscriptions without clobbering tracks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-cfg-save-"));
    try {
      const store = new ConfigStore(join(dir, "config.json"));
      await store.save({
        ...DEFAULT_CONFIG,
        mode: "auto",
        subscriptions: {
          google: {
            enabled: true,
            previewPolicy: "ga-only",
            tracks: { fast: "model:google/text/light" },
          },
          anthropic: {
            enabled: true,
            tracks: { core: "model:anthropic/text/core" },
          },
        },
      });

      const updated = await store.setSubscriptionEnabled("google", false);
      assert.equal(updated.subscriptions["google"]?.enabled, false);
      assert.equal(
        updated.subscriptions["google"]?.tracks["fast"],
        "model:google/text/light",
      );
      assert.equal(updated.subscriptions["anthropic"]?.enabled, true);

      const reloaded = await store.load();
      assert.equal(reloaded.subscriptions["google"]?.enabled, false);
      assert.equal(reloaded.mode, "auto");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid mode, non-HTTPS registryUrl, and invalid model URIs", () => {
    assert.throws(() => validateConfig({ mode: "yolo" }), /mode/);
    assert.throws(
      () => validateConfig({ registryUrl: "http://insecure.example/registry.json" }),
      /https:\/\//,
    );
    assert.throws(
      () =>
        validateConfig({
          subscriptions: {
            google: { enabled: true, tracks: { fast: "not-a-model-uri" } },
          },
        }),
      /invalid model URI/,
    );
  });
});
