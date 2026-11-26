# Plugin Intent Summary

Extracted from [modeluri/spec#1](https://github.com/modeluri/spec/issues/1) (opened by `pieris98`).

## Problem Statement

- Provider model naming is inconsistent and hard to track across releases.
- Maintaining agent harness configurations requires tedious manual updates whenever a provider ships a new flagship or tier update for an existing subscription (e.g., `gemini-3.7-flash` → `gemini-3.8-flash`, `glm-5.3[1m]` → `glm-5.4[1m]`).

## Core Plugin Intent

- **Target Harnesses**: A cross-harness plugin supporting agent tools such as `opencode`, `hermes`, `claude code`, `pi`, and similar harnesses.
- **Automatic Startup Resolution**: On agent startup, automatically fetch and resolve the latest model variants (e.g., `high` / `ultra` or unversioned tier URIs) for each provider configured in the user's harness config, removing the need for manual config edits.
- **Registry-Backed Mapping**: Rely on an automatically updated mapping from seed registries to the `modeluri` convention so the workflow works immediately without waiting for model providers to adopt the spec natively.

## Edge Cases & Open Design Questions

1. **Research Preview Models**
   - *User observation*: Preview models are rarer and users usually opt in manually (e.g., via a UI popup).
   - *Design decision needed*: Determine whether the plugin should offer an opt-in floating preview slot, or keep unversioned URIs strictly on GA releases (never auto-advancing to a preview).

2. **Weights Revisions & Dated Snapshots**
   - *User question*: How revisions like `deepseekv4.1-flash-1017` should be handled when both old and new versions remain available—specifically whether they replace the older revision for that variant.
   - *Spec behavior noted in reply*: Actual new weights receive a new version in the same slot and become `current` (while older pinned versions remain resolvable); dated snapshots with identical weights fold into the existing `current` entry.

## Relevant Implementation Context (from Maintainer Reply)

- **Resolution Endpoints**: Can resolve unversioned URIs (e.g., `model:google/text/light`, `model:anthropic/text/core`) against `registry.json` or the read-only MCP endpoint at `https://modeluri.org/mcp`.
- **Auditability**: Each resolution reports the exact pinned URI it resolved to, allowing the plugin/harness to log what model actually ran.
