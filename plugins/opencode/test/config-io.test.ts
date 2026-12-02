import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyOpencodeConfigUpdate,
  applyPreservedSuffix,
  extractOpencodeBindings,
  splitModelSuffix,
} from "../src/config-io.js";
import type { OpencodeConfigFile } from "../src/types.js";

describe("splitModelSuffix & applyPreservedSuffix", () => {
  it("extracts and preserves bracket qualifiers like [1m]", () => {
    assert.deepEqual(splitModelSuffix("glm-5.3[1m]"), {
      base: "glm-5.3",
      suffix: "[1m]",
    });
    assert.equal(applyPreservedSuffix("glm-5.4", "glm-5.3[1m]"), "glm-5.4[1m]");
    assert.equal(applyPreservedSuffix("glm-5.4[2m]", "glm-5.3[1m]"), "glm-5.4[2m]");
    assert.equal(
      applyPreservedSuffix("gemini-3.8-flash", "gemini-3.7-flash"),
      "gemini-3.8-flash",
    );
    assert.equal(
      applyPreservedSuffix("gemini-3.8-flash", "antigravity-gemini-3.7-flash-medium"),
      "antigravity-gemini-3.8-flash-medium",
    );
    assert.equal(
      applyPreservedSuffix("gemini-4-hydrogen", "antigravity-gemini-3.8-flash-high"),
      "antigravity-gemini-4-hydrogen-high",
    );
  });
});

describe("extractOpencodeBindings & applyOpencodeConfigUpdate", () => {
  it("extracts model, small_model, and provider.*.models bindings and updates cleanly", () => {
    const cfg: OpencodeConfigFile = {
      model: "zai/glm-5.3[1m]",
      small_model: "google/gemini-3.7-flash",
      plugin: ["opencode-antigravity-auth@2.1.0"],
      provider: {
        zai: {
          models: {
            "glm-5.3[1m]": { name: "GLM 5.3 1M", limit: { context: 1000000 } },
          },
        },
        google: {
          models: {
            "gemini-3.7-flash": { name: "Gemini 3.7 Flash" },
          },
        },
      },
    };

    const bindings = extractOpencodeBindings(cfg);
    assert.deepEqual(bindings, [
      { provider: "zai", trackKey: "model", currentModelId: "glm-5.3" },
      { provider: "google", trackKey: "small_model", currentModelId: "gemini-3.7-flash" },
      { provider: "zai", trackKey: "models:glm-5.3[1m]", currentModelId: "glm-5.3" },
      {
        provider: "google",
        trackKey: "models:gemini-3.7-flash",
        currentModelId: "gemini-3.7-flash",
      },
    ]);

    const res1 = applyOpencodeConfigUpdate(cfg, "zai", "model", "glm-5.4");
    assert.equal(res1.effectiveNewModelId, "glm-5.4[1m]");
    assert.equal(res1.updated.model, "zai/glm-5.4[1m]");
    assert.deepEqual(res1.updated.plugin, ["opencode-antigravity-auth@2.1.0"]);

    const res2 = applyOpencodeConfigUpdate(
      res1.updated,
      "zai",
      "models:glm-5.3[1m]",
      "glm-5.4",
    );
    assert.equal(res2.effectiveNewModelId, "glm-5.4[1m]");
    assert.equal(res2.updated.provider?.["zai"]?.models?.["glm-5.3[1m]"], undefined);
    assert.deepEqual(res2.updated.provider?.["zai"]?.models?.["glm-5.4[1m]"], {
      name: "GLM 5.3 1M",
      limit: { context: 1000000 },
    });
  });
});
