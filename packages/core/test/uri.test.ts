import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isPreviewVersion,
  parseModelUri,
  slotOf,
  unversionedUriOf,
} from "../src/uri.js";

describe("parseModelUri", () => {
  it("parses standard unversioned and versioned URIs", () => {
    const unversioned = parseModelUri("model:google/text/light");
    assert.deepEqual(unversioned, {
      publisher: "google",
      scope: "text",
      tier: "light",
    });

    const pinned = parseModelUri("model:anthropic/text/core:5.5@bedrock");
    assert.deepEqual(pinned, {
      publisher: "anthropic",
      scope: "text",
      tier: "core",
      version: "5.5",
      host: "bedrock",
    });
  });

  it("treats :latest as unversioned per SPEC 3.6", () => {
    const latest = parseModelUri("model:google/text/light:latest");
    assert.ok(latest);
    assert.equal(latest.version, undefined);
  });

  it("parses specials, weights, size, quant, and self-hosted @local", () => {
    const parsed = parseModelUri(
      "model:alibaba/text/light-code-open/30b-a3b/q4km:3.2507@local",
    );
    assert.deepEqual(parsed, {
      publisher: "alibaba",
      scope: "text",
      tier: "light",
      special: "code",
      weights: "open",
      size: "30b-a3b",
      quant: "q4km",
      version: "3.2507",
      host: "local",
    });
  });

  it("rejects closed models with @local or @edge", () => {
    assert.equal(parseModelUri("model:anthropic/text/core@local"), null);
    assert.equal(parseModelUri("model:google/text/light@edge"), null);
  });

  it("rejects malformed URIs and URIs longer than 128 chars", () => {
    assert.equal(parseModelUri("google/text/light"), null);
    assert.equal(parseModelUri("model:google/unknown/light"), null);
    assert.equal(parseModelUri("model:google/text/super"), null);
    assert.equal(parseModelUri(`model:google/text/light:${"a".repeat(120)}`), null);
  });
});

describe("slotOf and unversionedUriOf", () => {
  it("groups versions and hosts into the same slot, but separates license/weights", () => {
    const v1 = parseModelUri("model:deepseek/text/core-open:3.0324")!;
    const v2 = parseModelUri("model:deepseek/text/core-open:3.1@openrouter")!;
    const weights = parseModelUri("model:deepseek/text/core-weights:3")!;

    assert.equal(slotOf(v1), slotOf(v2));
    assert.notEqual(slotOf(v1), slotOf(weights));
    assert.equal(unversionedUriOf(v2), "model:deepseek/text/core-open");
  });
});

describe("isPreviewVersion", () => {
  it("detects preview tokens in modeluri version and native IDs", () => {
    assert.equal(isPreviewVersion("4preview"), true);
    assert.equal(isPreviewVersion("2.5preview"), true);
    assert.equal(isPreviewVersion("3.5", "gemini-3.5-live-translate-preview"), true);
    assert.equal(isPreviewVersion("3.8", "gemini-3.8-flash"), false);
    assert.equal(isPreviewVersion("4.1", "deepseek-v4.1-flash-1017"), false);
  });
});
