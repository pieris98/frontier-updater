# Frontier Updater

> **Version `0.1.0-alpha`** · Licensed under [LGPL-3.0-or-later](./LICENSE)

**Frontier Updater** is a cross-harness plugin and CLI that automatically tracks, verifies, and optionally updates AI model identifiers in your coding agent harness configs using the [Model URI (`modeluri`)](https://github.com/modeluri/spec) specification.

Stop manually editing agent configs every time a provider ships a new flagship or tier release (e.g. `gemini-3.7-flash` → `gemini-3.8-flash`, `glm-5.3[1m]` → `glm-5.4[1m]`).

---

## Key Features

- **Zero-Secret Architecture**: API keys and OAuth tokens never leave your agent harness. All outbound lookups (`registry.json` or `https://modeluri.org/mcp`) contain only public model URIs over HTTPS with zero auth or user-identifying headers.
- **Dual `modeluri` Backends**:
  - `registry` (default): Cached `registry.json` with HTTP `ETag` (`If-None-Match` / `304`), atomic disk caching, and offline stale-while-revalidate fallback.
  - `mcp`: Live stateless MCP (`2026-07-28`) client against `https://modeluri.org/mcp`.
- **In-Harness Ephemeral Smoke Testing**: Before recommending or applying a new model, Frontier Updater tests it *inside* the harness using your active subscription credentials—without creating visible sessions (`ctx.client.generate.text` on OpenCode v2, or temp-session + guaranteed `delete` on v1). Results are cached locally (`ok`: 24h, `denied`: 6h, `error`: 15m).
- **Never-Break Guarantee (`notify` & `auto` modes)**:
  - `mode: "notify"` (safe default): Never writes to your harness config; shows a startup popup with verified updates.
  - `mode: "auto"`: Atomic write + `.bak` backup (pruned to last 5), followed by post-apply verification. If anything fails, your config is **automatically reverted byte-for-byte** and an error toast informs you what happened.
- **Fine-Grained Controls**:
  - Per-subscription `enabled` toggle so you can pause checks for specific providers.
  - `previewPolicy: "ga-only"` by default, with per-provider `"opt-in"` for research previews.
  - Preserves harness affixes like `antigravity-...-medium` and bracket qualifiers like `[1m]`.
  - JSONC-aware (`opencode.json` and `opencode.jsonc`), project-local precedence, cross-process lockfile, and mid-flight manual-edit protection.

---

## Live OpenCode v2.3.2 Preview

Verified live against **Z.AI Coding Plan** and **Antigravity Google** — see [reports/live-test-report.md](./reports/live-test-report.md) for the full 7-scenario live test matrix.

![OpenCode TUI Update Available Toast](./reports/tui-notify-popup.png)

![OpenCode TUI Auto-Revert Error Toast](./reports/tui-revert-popup.png)

---

## Repository Structure

Shared packages live in `packages/`, while harness-specific plugin variants live in `plugins/`:

| Path | Package | Description | Runtime Deps |
| :--- | :--- | :--- | :---: |
| [`packages/core`](./packages/core) | `@frontier-updater/core` | `modeluri` v0.2.0 parser/resolver, cached registry & MCP clients, config store, smoke-test cache, and transactional `UpdateEngine` | `0` |
| [`packages/cli`](./packages/cli) | `@frontier-updater/cli` | `frontier-updater` CLI helper to bootstrap configs, toggle subscriptions, switch modes/backends, and clear caches | `@frontier-updater/core`, `@frontier-updater/opencode` |
| [`plugins/opencode`](./plugins/opencode) | `@frontier-updater/opencode` | **OpenCode** plugin variant (v2/v1 adapter, JSONC config I/O, ephemeral smoke tests, TUI toast notifications) — see [OpenCode README](./plugins/opencode/README.md) | `@frontier-updater/core` |

---

## Quick Start (OpenCode One-Line Install)

Requires **Node.js >= 18** and `git`. Installs into `~/.local/share/frontier-updater`, registers the OpenCode v2 plugin at `~/.config/opencode/plugins/frontier-updater/tui.js`, installs `~/.local/bin/frontier-updater`, and bootstraps `~/.config/frontier-updater/config.json` in safe **`notify`** mode:

```bash
curl -fsSL https://raw.githubusercontent.com/pieris98/frontier-updater/main/scripts/install-opencode.sh | sh
```

To uninstall cleanly at any time (leaves your `opencode.json` untouched):

```bash
curl -fsSL https://raw.githubusercontent.com/pieris98/frontier-updater/main/scripts/install-opencode.sh | sh -s -- --uninstall
```

### From Source (Development)

```bash
git clone https://github.com/pieris98/frontier-updater.git
cd frontier-updater
npm install
npm run build
npm test
```

### Bootstrap & Manage Config with the CLI

```bash
# Reverse-map models in your opencode.json / opencode.jsonc into ~/.config/frontier-updater/config.json (safe notify mode)
node packages/cli/dist/src/bin.js init-opencode

# Inspect current config & tracked subscriptions
node packages/cli/dist/src/bin.js status

# Toggle update mode (notify = safe read-only, auto = atomic write + revert guard)
node packages/cli/dist/src/bin.js mode notify
node packages/cli/dist/src/bin.js mode auto

# Switch resolution backend (cached registry.json vs live https://modeluri.org/mcp)
node packages/cli/dist/src/bin.js backend registry
node packages/cli/dist/src/bin.js backend mcp

# Toggle individual subscriptions on/off
node packages/cli/dist/src/bin.js disable zai-coding-plan
node packages/cli/dist/src/bin.js enable zai-coding-plan

# Opt in to research previews for a specific provider (default is ga-only)
node packages/cli/dist/src/bin.js preview google opt-in

# Manually track a modeluri slot
node packages/cli/dist/src/bin.js track zai-coding-plan model model:zhipuai/text/ultra@zaicodingplan

# Clear cached smoke-test results (e.g. after upgrading a subscription tier)
node packages/cli/dist/src/bin.js cache-clear
```

### Example `~/.config/frontier-updater/config.json`

```json
{
  "mode": "notify",
  "resolverBackend": "registry",
  "cacheTtlHours": 12,
  "testCacheTtlHours": 24,
  "deniedTestCacheTtlHours": 6,
  "defaultPreviewPolicy": "ga-only",
  "registryUrl": "https://raw.githubusercontent.com/modeluri/spec/main/registry.json",
  "mcpUrl": "https://modeluri.org/mcp",
  "subscriptions": {
    "zai-coding-plan": {
      "enabled": true,
      "tracks": {
        "model": "model:zhipuai/text/ultra@zaicodingplan"
      }
    },
    "google": {
      "enabled": true,
      "previewPolicy": "ga-only",
      "tracks": {
        "small_model": "model:google/text/light"
      }
    }
  }
}
```

---

## Roadmap

- **Phase 1** *(Complete)*: `@frontier-updater/core` (zero-dep TypeScript core, cached `registry.json` + MCP `2026-07-28`, transactional apply-verify-revert engine)
- **Phase 2** *(Complete)*: `@frontier-updater/opencode` + `@frontier-updater/cli` (live-verified on OpenCode v2.3.2)
- **Phase 3** *(Planned)*: Additional harness adapters for **Claude Code** (`SessionStart` hook), **Pi**, and **Hermes**, plus optional `models.dev` composite registry source.

---

## Contributing & License

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.

This project is licensed under the **GNU Lesser General Public License v3.0 or later (`LGPL-3.0-or-later`)** — see [LICENSE](./LICENSE).
