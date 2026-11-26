# Frontier Updater — Live OpenCode v2.3.2 Test Report

All **7 live scenarios** executed inside `opencode v2.3.2 --standalone` using your real **Z.AI Coding Plan** and **Antigravity Google** credentials (with isolated temporary copies of `opencode.json` — your live `~/.config/opencode/opencode.json` was never modified).

## Live OpenCode TUI Popup Screenshots

![Info toast popup: Update available for Z.AI Coding Plan and Antigravity Google](./tui-notify-popup.png)

![Error toast popup: Automatic revert back to glm-5.3 after post-apply verification failure](./tui-revert-popup.png)

## Live Test Matrix

| # | Scenario | Backend / Mode | Live Verification Result | Latency | Status |
| :-: | :--- | :--- | :--- | :-: | :-: |
| 1 | **Z.AI Coding Plan** (`glm-5.3` → `glm-5.4`) | `registry.json` / `notify` | Verified live via `ctx.client.generate.text`; config untouched; `info` toast shown | 2.89s | PASS |
| 2 | **Z.AI Coding Plan** (`glm-5.3` → `glm-5.4`) | `https://modeluri.org/mcp` / `auto` | Resolved via live stateless MCP `2026-07-28`; verified live; updated to `zai-coding-plan/glm-5.4` + `.bak`; `success` toast | 3.61s | PASS |
| 3 | **Antigravity Google Light** (`antigravity-gemini-3.7-flash-medium` → `antigravity-gemini-3.8-flash-medium`) | `registry.json` / `auto` | Preserved `antigravity-` prefix & `-medium` suffix; verified live; updated cleanly | 2.50s | PASS |
| 4 | **Antigravity Google High** (`gemini-4-neon`) + **Disabled Z.AI Sub** | `registry.json` / `notify` | `google` resolved & verified `gemini-4-neon`; disabled `zai-coding-plan` skipped (`skipped-disabled`, 0 API calls) | 5.96s | PASS |
| 5 | **Preview Policy (`ga-only` vs. `opt-in`)** | Live `registry.json` | `model:google/omni/core-translate` blocked under `ga-only`, resolves to `gemini-3.5-live-translate-preview` under `opt-in` | 2ms | PASS |
| 6 | **Live Error Case** (`zai-coding-plan/glm-99-nonexistent-model`) | `auto` | Rejected live (`Model not found`); classified as `denied`; config untouched; `warning` toast | 4ms | PASS |
| 7 | **Live Auto-Revert** (post-apply verification failure on `glm-5.4`) | `registry.json` / `auto` | Atomically restored `opencode.json` **byte-for-byte** back to `zai-coding-plan/glm-5.3`; `error` toast shown | 6.00s | PASS |

## Real-World OpenCode v2.3.2 Bugs Caught & Fixed During Live Testing

1. **OpenCode v2 Plugin Contract**: OpenCode v2 validates `{ id, setup }` and passes `ctx.client.generate.text({ model: { providerID, id }, prompt, maxOutputTokens })` — completely stateless with **zero visible sessions created**.
2. **OpenCode v2 TUI Toast API**: `ctx.ui.toast` is an object exposing `ctx.ui.toast.show(...)` (not a bare function). Caught immediately by checking our first TUI capture and fixed in `OpenCodeAdapter`.
3. **Antigravity Affix Preservation**: Preserved both `antigravity-` prefixes and reasoning suffixes (`-medium`, `-high`, etc.) alongside `[1m]` bracket qualifiers so smoke tests and config writes target the exact effective OpenCode model ID.
