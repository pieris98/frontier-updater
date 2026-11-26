import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lookupNativeModel, resolveModelUri } from "../src/resolver.js";
import type { RegistryDocument } from "../src/types.js";

const SAMPLE_REGISTRY: RegistryDocument = {
  spec: "0.2.0",
  updated: "2026-11-24",
  specials: {
    code: "Code specialist",
    translate: "Translation specialist",
  },
  entries: [
    {
      uri: "model:google/text/light:3.7",
      native: { google: "gemini-3.7-flash", openrouter: "google/gemini-3.7-flash" },
      released: "2026-07-01",
      current: false,
    },
    {
      uri: "model:google/text/light:3.8",
      native: { google: "gemini-3.8-flash", openrouter: "google/gemini-3.8-flash" },
      released: "2026-10-15",
      current: true,
    },
    {
      uri: "model:anthropic/text/core:5.5",
      native: {
        anthropic: "claude-sonnet-5-5",
        bedrock: "anthropic.claude-sonnet-5-5",
      },
      released: "2026-09-01",
      current: true,
    },
    {
      uri: "model:tencent/text/core-open:3",
      native: { tencent: "hunyuan-3", huggingface: "tencent/Hunyuan-3" },
      released: "2026-06-01",
      current: true,
    },
    {
      uri: "model:tencent/text/core-open:4preview",
      native: { tencent: "hunyuan-4-preview", huggingface: "tencent/Hunyuan-4-Preview" },
      released: "2026-11-10",
      current: false,
    },
    {
      uri: "model:google/omni/core-translate:3.5",
      native: { google: "gemini-3.5-live-translate-preview" },
      released: "2026-11-01",
      current: true,
    },
  ],
};

describe("resolveModelUri", () => {
  it("resolves unversioned GA slot to current native ID and pinned URI", () => {
    const res = resolveModelUri(SAMPLE_REGISTRY, "model:google/text/light");
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.uri, "model:google/text/light:3.8");
      assert.equal(res.native, "gemini-3.8-flash");
      assert.equal(res.isPreview, false);
    }
  });

  it("resolves pinned historical versions reliably", () => {
    const res = resolveModelUri(SAMPLE_REGISTRY, "model:google/text/light:3.7");
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.uri, "model:google/text/light:3.7");
      assert.equal(res.native, "gemini-3.7-flash");
    }
  });

  it("resolves alternative hosts and includes bedrock inference profile hint", () => {
    const res = resolveModelUri(SAMPLE_REGISTRY, "model:anthropic/text/core@bedrock");
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.uri, "model:anthropic/text/core:5.5@bedrock");
      assert.equal(res.native, "anthropic.claude-sonnet-5-5");
      assert.match(res.hint ?? "", /inference profile/i);
    }
  });

  it("respects ga-only preview policy when GA holds the slot", () => {
    const res = resolveModelUri(SAMPLE_REGISTRY, "model:tencent/text/core-open", {
      previewPolicy: "ga-only",
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.uri, "model:tencent/text/core-open:3");
      assert.equal(res.native, "hunyuan-3");
      assert.equal(res.isPreview, false);
    }
  });

  it("advances to newer preview when previewPolicy is opt-in", () => {
    const res = resolveModelUri(SAMPLE_REGISTRY, "model:tencent/text/core-open", {
      previewPolicy: "opt-in",
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.uri, "model:tencent/text/core-open:4preview");
      assert.equal(res.native, "hunyuan-4-preview");
      assert.equal(res.isPreview, true);
    }
  });

  it("blocks preview-only current slot under ga-only, allows under opt-in", () => {
    const blocked = resolveModelUri(SAMPLE_REGISTRY, "model:google/omni/core-translate", {
      previewPolicy: "ga-only",
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.match(blocked.error, /previewPolicy is "ga-only"/);
    }

    const allowed = resolveModelUri(SAMPLE_REGISTRY, "model:google/omni/core-translate", {
      previewPolicy: "opt-in",
    });
    assert.equal(allowed.ok, true);
    if (allowed.ok) {
      assert.equal(allowed.native, "gemini-3.5-live-translate-preview");
      assert.equal(allowed.isPreview, true);
    }
  });

  it("rejects unregistered specials and unknown hosts", () => {
    const badSpecial = resolveModelUri(SAMPLE_REGISTRY, "model:google/text/core-unknownspecial");
    assert.equal(badSpecial.ok, false);

    const badHost = resolveModelUri(SAMPLE_REGISTRY, "model:google/text/light@nonexistent");
    assert.equal(badHost.ok, false);
  });
});

describe("lookupNativeModel", () => {
  it("reverse-maps native IDs to pinned and unversioned model URIs", () => {
    const matches = lookupNativeModel(SAMPLE_REGISTRY, "gemini-3.7-flash", "google");
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0], {
      pinnedUri: "model:google/text/light:3.7",
      unversionedUri: "model:google/text/light",
      host: "google",
      current: false,
    });
  });

  it("includes @host suffix when host differs from publisher", () => {
    const matches = lookupNativeModel(SAMPLE_REGISTRY, "google/gemini-3.8-flash");
    assert.equal(matches.length, 1);
    assert.equal(matches[0]?.unversionedUri, "model:google/text/light@openrouter");
    assert.equal(matches[0]?.pinnedUri, "model:google/text/light:3.8@openrouter");
  });
});
