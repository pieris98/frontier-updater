import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelUriRegistrySource, validateRegistryDocument } from "../src/registry.js";
import type { RegistryDocument } from "../src/types.js";

const VALID_DOC: RegistryDocument = {
  spec: "0.2.0",
  updated: "2026-11-24",
  entries: [
    {
      uri: "model:google/text/light:3.8",
      native: { google: "gemini-3.8-flash" },
      current: true,
    },
  ],
};

describe("ModelUriRegistrySource", () => {
  it("refuses insecure http:// URLs by default", () => {
    assert.throws(
      () => new ModelUriRegistrySource({ url: "http://example.com/registry.json" }),
      /Refusing non-HTTPS/,
    );
  });

  it("caches fetched registry, sends ETag on refresh, handles 304, and sends zero auth headers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-reg-"));
    try {
      const cacheFilePath = join(dir, "cache.json");
      let currentTime = 1_700_000_000_000;
      const calls: Array<{ url: string; headers: Record<string, string> }> = [];

      const fetchFn: typeof fetch = async (input, init) => {
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({ url: String(input), headers });

        // Security check: no Authorization or Cookie headers ever sent.
        assert.equal(headers["Authorization"], undefined);
        assert.equal(headers["authorization"], undefined);
        assert.equal(headers["Cookie"], undefined);

        if (calls.length === 1) {
          return new Response(JSON.stringify(VALID_DOC), {
            status: 200,
            headers: { ETag: '"v1-etag"', "Content-Type": "application/json" },
          });
        }
        assert.equal(headers["If-None-Match"], '"v1-etag"');
        return new Response(null, { status: 304 });
      };

      const source = new ModelUriRegistrySource({
        url: "https://modeluri.org/registry.json",
        cacheFilePath,
        cacheTtlMs: 60_000,
        fetchFn,
        now: () => currentTime,
      });

      const first = await source.getRegistry();
      assert.equal(first.entries[0]?.native["google"], "gemini-3.8-flash");
      assert.equal(calls.length, 1);

      // Within TTL: must serve from disk cache without hitting network.
      currentTime += 30_000;
      const cached = await source.getRegistry();
      assert.equal(cached.updated, "2026-11-24");
      assert.equal(calls.length, 1);

      // Past TTL: must send If-None-Match and handle 304 gracefully.
      currentTime += 40_000;
      const revalidated = await source.getRegistry();
      assert.equal(revalidated.updated, "2026-11-24");
      assert.equal(calls.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to stale disk cache when network fails or returns corrupt payload", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-reg-offline-"));
    try {
      const cacheFilePath = join(dir, "cache.json");
      let currentTime = 1_700_000_000_000;
      let attempt = 0;

      const fetchFn: typeof fetch = async () => {
        attempt++;
        if (attempt === 1) {
          return new Response(JSON.stringify(VALID_DOC), { status: 200 });
        }
        if (attempt === 2) {
          throw new Error("ENOTFOUND offline");
        }
        return new Response("not valid json {{{", { status: 200 });
      };

      const source = new ModelUriRegistrySource({
        url: "https://modeluri.org/registry.json",
        cacheFilePath,
        cacheTtlMs: 1_000,
        fetchFn,
        now: () => currentTime,
      });

      await source.getRegistry();

      // Advance past TTL and simulate offline error.
      currentTime += 5_000;
      const fallback1 = await source.getRegistry();
      assert.equal(fallback1.entries.length, 1);

      // Advance past TTL and simulate corrupt upstream JSON.
      currentTime += 5_000;
      const fallback2 = await source.getRegistry();
      assert.equal(fallback2.entries.length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects oversized payloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fu-reg-size-"));
    try {
      const source = new ModelUriRegistrySource({
        url: "https://modeluri.org/registry.json",
        cacheFilePath: join(dir, "cache.json"),
        maxBytes: 50,
        fetchFn: async () => new Response(JSON.stringify(VALID_DOC), { status: 200 }),
      });

      await assert.rejects(() => source.getRegistry(), /max allowed size|too large/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("validateRegistryDocument", () => {
  it("rejects entries with invalid URI or non-boolean current flag", () => {
    assert.throws(() =>
      validateRegistryDocument({
        spec: "0.2.0",
        updated: "2026-11-24",
        entries: [{ uri: "bad-uri", native: {}, current: true }],
      }),
    );
    assert.throws(() =>
      validateRegistryDocument({
        spec: "0.2.0",
        updated: "2026-11-24",
        entries: [{ uri: "model:google/text/light:3.8", native: {}, current: "yes" }],
      }),
    );
  });
});
