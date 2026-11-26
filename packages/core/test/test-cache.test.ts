import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SmokeTestCache } from "../src/test-cache.js";

describe("SmokeTestCache", () => {
  it("persists entries and enforces separate TTLs for ok, denied, and error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-tcache-"));
    try {
      const filePath = join(dir, "smoke-cache.json");
      let now = 1_700_000_000_000;

      const cache = new SmokeTestCache({
        filePath,
        okTtlMs: 10_000,
        deniedTtlMs: 5_000,
        errorTtlMs: 2_000,
        now: () => now,
      });

      await cache.set("google", "gemini-3.8-flash", { status: "ok", latencyMs: 120 });
      await cache.set("anthropic", "claude-opus-5", { status: "denied", reason: "403" });
      await cache.set("openai", "gpt-5.2", { status: "error", reason: "timeout" });

      // Reload from disk in a fresh instance
      const reloaded = new SmokeTestCache({
        filePath,
        okTtlMs: 10_000,
        deniedTtlMs: 5_000,
        errorTtlMs: 2_000,
        now: () => now,
      });
      assert.equal((await reloaded.get("google", "gemini-3.8-flash"))?.status, "ok");

      // After 2.5s: error expires, denied & ok remain
      now += 2_500;
      assert.equal(await reloaded.get("openai", "gpt-5.2"), null);
      assert.equal((await reloaded.get("anthropic", "claude-opus-5"))?.status, "denied");
      assert.equal((await reloaded.get("google", "gemini-3.8-flash"))?.status, "ok");

      // After 5.5s: denied expires, ok remains
      now += 3_000;
      assert.equal(await reloaded.get("anthropic", "claude-opus-5"), null);
      assert.equal((await reloaded.get("google", "gemini-3.8-flash"))?.status, "ok");

      // After 10.5s: ok expires
      now += 5_000;
      assert.equal(await reloaded.get("google", "gemini-3.8-flash"), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("recovers cleanly from a corrupted cache file on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-tcache-corrupt-"));
    try {
      const filePath = join(dir, "smoke-cache.json");
      await writeFile(filePath, "{corrupt json", "utf8");

      const cache = new SmokeTestCache({ filePath });
      assert.equal(await cache.get("google", "gemini-3.8-flash"), null);
      await cache.set("google", "gemini-3.8-flash", { status: "ok" });
      assert.equal((await cache.get("google", "gemini-3.8-flash"))?.status, "ok");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
