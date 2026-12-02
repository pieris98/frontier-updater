# Contributing to Frontier Updater

Thank you for your interest in contributing to **Frontier Updater**! This project is open source under the **GNU Lesser General Public License v3.0 or later (`LGPL-3.0-or-later`)**.

---

## Architecture Overview

Frontier Updater is an npm workspaces monorepo written in strict TypeScript (Node.js >= 18, zero third-party runtime dependencies):

- `packages/core` (`@frontier-updater/core`): Harness-agnostic engine — `modeluri` URI parsing/resolution, cached `registry.json` & MCP `2026-07-28` clients, config store, smoke-test cache, lockfiles, and transactional `UpdateEngine`.
- `packages/cli` (`@frontier-updater/cli`): CLI helper for bootstrapping and managing user configs.
- `plugins/opencode` (`@frontier-updater/opencode`): Dedicated OpenCode v2/v1 plugin variant implementing `HarnessAdapter`.
- `plugins/<harness>` *(future)*: Additional harness-specific plugin variants (Claude Code, Pi, Hermes).

---

## Development Setup

```bash
git clone https://github.com/pieris98/frontier-updater.git
cd frontier-updater
npm install
npm run build
npm run typecheck
npm test
```

All tests use Node's built-in `node:test` runner and `node:assert/strict`.

---

## Non-Negotiable Production Invariants

When contributing code or adding a new harness adapter, please preserve these core safety guarantees:

1. **Zero Secret Leakage**: API keys and OAuth tokens must **never** enter `@frontier-updater/core` or be transmitted to any external registry/MCP endpoint. Smoke tests must run inside the harness using its own credentials.
2. **Never Break User Configs**:
   - `notify` mode must never write to harness config files.
   - `auto` mode must test candidates ephemerally *before* writing, write atomically with a rotated `.bak` backup, verify after writing, and **revert byte-for-byte** if anything fails.
   - Never clobber external/manual edits made while checks are in flight, and never strip comments from JSONC files.
3. **Offline & Startup Resilience**: Network failures, malformed upstream responses, or hung providers must never crash or block harness startup.
4. **Zero Runtime Bloat**: Keep `@frontier-updater/core` and harness adapters free of unnecessary runtime dependencies.

---

## Adding a New Harness Adapter

To support a new agent harness (e.g., Claude Code, Pi, Hermes):

1. Create a new workspace package under `plugins/<harness-name>/`.
2. Implement the `HarnessAdapter` interface from `@frontier-updater/core`:
   - `getConfiguredModels()` — read configured provider/model bindings without touching secrets.
   - `smokeTest(provider, candidateModelId, signal, trackKey)` — run an ephemeral, non-visible check using the harness's own provider runtime and respect `AbortSignal`.
   - `applyUpdate(provider, trackKey, newModelId)` — atomically update config with a backup and hash guard.
   - `verifyApplied(...)` & `revertUpdate(...)` — verify the reloaded config and restore the exact pre-edit snapshot on failure.
   - `notify(result)` — surface a concise startup popup/toast/message.
3. Add unit and isolated end-to-end tests covering `notify`, `auto`, error handling, and automatic revert.

---

## Submitting a Pull Request

1. Fork the repository and create a descriptive feature or bugfix branch.
2. Make sure `npm run build && npm run typecheck && npm test` passes with zero errors.
3. Keep PRs focused and include tests for new behavior or bug fixes.
4. Open a pull request against `main` describing the motivation, changes, and verification steps.

---

## Reporting Security Issues

If you discover a security issue (especially involving credential isolation or config corruption), please do **not** open a public issue with exploit details. Instead, report it privately via GitHub Security Advisories on the repository.
