import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { OpenCodeAdapter, formatToastForRun } from "../src/adapter.js";
import type { OpencodeClientLike } from "../src/types.js";

describe("OpenCodeAdapter ephemeral smokeTest", () => {
  it("creates temp session, prompts with tools disabled, and ALWAYS deletes session even on error", async () => {
    const events: string[] = [];
    let promptShouldThrow = false;

    const client: OpencodeClientLike = {
      session: {
        async create() {
          events.push("create");
          return { data: { id: "temp-sess-123" } };
        },
        async prompt(opts) {
          events.push(`prompt:${opts.body.model?.providerID}/${opts.body.model?.modelID}`);
          assert.deepEqual(opts.body.tools, {});
          if (promptShouldThrow) {
            throw new Error("HTTP 403 Forbidden: tier does not include model");
          }
          return { data: { ok: true } };
        },
        async delete(opts) {
          events.push(`delete:${opts.path.id}`);
          return { data: true };
        },
      },
    };

    const adapter = new OpenCodeAdapter({ client });

    const ok = await adapter.smokeTest("zai", "glm-5.4[1m]");
    assert.equal(ok.status, "ok");
    assert.deepEqual(events, ["create", "prompt:zai/glm-5.4[1m]", "delete:temp-sess-123"]);

    events.length = 0;
    promptShouldThrow = true;
    const denied = await adapter.smokeTest("zai", "glm-5.4[1m]");
    assert.equal(denied.status, "denied");
    assert.match(denied.reason ?? "", /403/);
    assert.deepEqual(events, ["create", "prompt:zai/glm-5.4[1m]", "delete:temp-sess-123"]);
  });
});

describe("formatToastForRun", () => {
  it("returns null when everything is up-to-date and error toast when reverted", () => {
    assert.equal(
      formatToastForRun({
        mode: "notify",
        registrySource: "modeluri-registry",
        checkedAt: "2026-11-26T00:00:00Z",
        results: [
          {
            provider: "zai",
            trackKey: "model",
            requestedUri: "model:zai/text/core",
            currentModelId: "glm-5.4",
            candidateModelId: "glm-5.4",
            action: "up-to-date",
          },
        ],
        warnings: [],
      }),
      null,
    );

    const revertedToast = formatToastForRun({
      mode: "auto",
      registrySource: "modeluri-registry",
      checkedAt: "2026-11-26T00:00:00Z",
      results: [
        {
          provider: "zai",
          trackKey: "model",
          requestedUri: "model:zai/text/core",
          currentModelId: "glm-5.3",
          candidateModelId: "glm-5.4",
          revertedTo: "glm-5.3",
          error: "HTTP 400 invalid model",
          action: "reverted",
        },
      ],
      warnings: [],
    });

    assert.ok(revertedToast);
    assert.equal(revertedToast.variant, "error");
    assert.match(revertedToast.message, /Reverted zai\/model back to glm-5\.3/);
  });

  it("groups skipped/failed models per provider with normalized error shown once and respects showOnlyUpdates", () => {
    const run = {
      mode: "notify" as const,
      registrySource: "modeluri-registry",
      checkedAt: "2026-12-03T00:00:00Z",
      results: [
        {
          provider: "google",
          trackKey: "models:antigravity-gemini-3.7-flash",
          requestedUri: "model:google/text/light",
          currentModelId: "gemini-3.7-flash",
          candidateModelId: "gemini-3.8-flash",
          smokeTest: {
            status: "denied" as const,
            checkedAt: "2026-12-03T00:00:00Z",
            reason:
              "Cannot initialize google/antigravity-gemini-3.8-flash: This model is unavailable to the enabled Antigravity accounts.",
          },
          action: "skipped-test-failed" as const,
        },
        {
          provider: "google",
          trackKey: "models:antigravity-gemini-3.6-flash",
          requestedUri: "model:google/text/light",
          currentModelId: "gemini-3.6-flash",
          candidateModelId: "gemini-3.8-flash",
          smokeTest: {
            status: "denied" as const,
            checkedAt: "2026-12-03T00:00:00Z",
            reason:
              "Cannot initialize google/antigravity-gemini-3.8-flash: This model is unavailable to the enabled Antigravity accounts.",
          },
          action: "skipped-test-failed" as const,
        },
        {
          provider: "openai",
          trackKey: "models:gpt-5.2",
          requestedUri: "model:openai/text/core",
          currentModelId: "gpt-5.2",
          candidateModelId: "gpt-6.2-sol",
          smokeTest: {
            status: "error" as const,
            checkedAt: "2026-12-03T00:00:00Z",
            reason: "Generation credentials are unavailable",
          },
          action: "skipped-test-failed" as const,
        },
      ],
      warnings: [],
    };

    const full = formatToastForRun(run);
    assert.ok(full);
    assert.equal(
      full.message,
      [
        "Skipped google (2 models): This model is unavailable to the enabled Antigravity accounts.",
        "Skipped openai (1 model): Generation credentials are unavailable",
      ].join("\n"),
    );

    // With showOnlyUpdates: true and no updates/reverts, suppresses dialog completely.
    assert.equal(formatToastForRun(run, { showOnlyUpdates: true }), null);
  });

  it("uses interactive dialog.confirm with OK / Show only updates buttons and persists user choice", async () => {
    let showOnlySelected = false;
    let confirmOpts: unknown;

    const adapter = new OpenCodeAdapter({
      client: {
        ui: {
          dialog: {
            async confirm(opts) {
              confirmOpts = opts;
              return false; // User clicked "Show only updates"
            },
          },
        },
      },
      onShowOnlyUpdatesSelected: () => {
        showOnlySelected = true;
      },
    });

    await adapter.notify({
      mode: "notify",
      registrySource: "modeluri-registry",
      checkedAt: "2026-12-03T00:00:00Z",
      results: [
        {
          provider: "zai-coding-plan",
          trackKey: "model",
          requestedUri: "model:zhipuai/text/ultra",
          currentModelId: "glm-5.3",
          candidateModelId: "glm-5.4",
          action: "notify",
        },
      ],
      warnings: [],
    });

    assert.equal(showOnlySelected, true);
    assert.deepEqual(
      (confirmOpts as { label?: { confirm?: string; cancel?: string } }).label,
      { confirm: "OK", cancel: "Show only updates" },
    );
  });
});
