# Frontier Updater — Architecture & Development Plan

> **Goal**: Automatically track, verify, and optionally update agent harness model configs to the latest frontier/tier versions using the `modeluri` specification, starting with **OpenCode** as the MVP adapter.

---

## 1. Format Decision: Harness Plugin + Shared Core

| Format | Startup Hook | In-Harness Ephemeral Test | Config Read/Write | Startup Popup/Toast | Verdict |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Skill** | No | No (pollutes LLM context) | No | No | Rejected |
| **Standalone MCP** | No | No (LLM-invoked only) | Unsafe/hacky | No | Rejected as primary format |
| **Plugin + Core** | **Yes** | **Yes** (uses harness auth/SDK) | **Yes** (atomic + safe mode) | **Yes** | **Selected** |

### Why this split?
- **Shared Core (`@frontier-updater/core`, TypeScript / Node >= 18)**: Harness-agnostic logic for `modeluri` resolution, caching, diffing, user preferences, and update planning.
- **Thin Harness Adapters (`@frontier-updater/opencode`, later `claude-code`, `pi`, `hermes`)**: Each harness has different config paths, auth storage, SDK clients, and UI notification APIs. Keeping adapters thin avoids duplicating resolution logic while letting each harness run smoke tests *internally* with its own credentials.

---

## 2. Integration with `modeluri`

`modeluri` (`modeluri/spec`) provides three integration surfaces:
1. **`registry.json`** (CC0 public domain static JSON)
2. **CLI / JS resolver** (`cli/model-uri.mjs`, Node >= 18, zero external dependencies)
3. **Read-only MCP server** (`https://modeluri.org/mcp` via Streamable HTTP, or local `cli/mcp.mjs` via stdio)

### Recommended Strategy: Cached `registry.json` + MCP Fallback
- **Primary**: Fetch `registry.json` with HTTP conditional caching (`ETag` / `If-None-Match`) and a local TTL cache (e.g., 6–12 hours) at `~/.cache/frontier-updater/registry.json`. Resolve URIs locally in-process using the `modeluri` resolution rules.
  - *Why*: Sub-millisecond startup resolution, works offline (stale-while-revalidate), and zero per-startup network dependency.
- **Optional / Fallback**: Query `https://modeluri.org/mcp` (`resolve_model_uri`, `lookup_native_model`) when the local cache is missing/stale and a quick single-URI lookup is preferred, or when testing against the live endpoint.
- **Reverse Mapping (Native ID → ModelURI)**: On initial setup (or when a user already has native IDs like `gemini-3.7-flash` in their config), use `lookup_native_model` / registry reverse-index to suggest the corresponding unversioned `modeluri` slot (e.g., `model:google/text/light`).

---

## 3. Core Workflow & Data Flow

```text
Harness Startup (e.g., OpenCode plugin init)
  │
  ├─► 1. Read Plugin Config (~/.config/frontier-updater/config.json)
  │      └─ Filter to enabled subscriptions/providers only
  │
  ├─► 2. Read Harness Config (active providers + current model IDs)
  │      └─ Never read or transmit raw API keys outside the harness
  │
  ├─► 3. Core Engine: Resolve latest ModelURI → Native Provider ID
  │      ├─ Uses cached registry.json (or modeluri MCP)
  │      ├─ Applies preview policy (GA-only default; opt-in per provider)
  │      └─ Compares resolved native ID vs. currently configured native ID
  │
  ├─► 4. If new candidate ID found (and not already test-cached):
  │      └─ Harness Adapter runs Ephemeral Smoke Test inside harness
  │         ├─ Uses harness's own provider client / auth
  │         ├─ Minimal call (max_tokens: 1, persist: false / temp session)
  │         └─ Cache pass/fail result per (provider, model_id, ttl)
  │
  └─► 5. Apply Mode & Notify User
         ├─ mode = "notify" (default/safe): No config write; show startup popup
         │  with old → new ID + test status
         └─ mode = "auto" (and smoke test passed): Atomic write + backup of
            harness config; show startup popup summarizing what updated
```

---

## 4. Security & Privacy Guarantees

1. **Zero Secret Exfiltration**:
   - The core engine **never** reads, stores, or accepts API keys or OAuth tokens.
   - All outbound network requests (fetching `registry.json` or calling `https://modeluri.org/mcp`) contain **only** public model URIs/names—never user IDs, subscription tiers, provider keys, or local file paths.
2. **In-Harness Credential Isolation**:
   - The smoke test is executed strictly by the harness adapter using the harness's own internal provider/auth layer.
3. **Safe Config Writes**:
   - `notify` mode is the default (read-only).
   - In `auto` mode, write atomically (temp file + rename) and keep a timestamped backup (`.bak`) before modifying harness config.
   - Never auto-apply a model whose ephemeral smoke test failed (e.g., `403`/`404`/tier-locked).

---

## 5. Ephemeral In-Harness Testing (No Visible Session)

- **Purpose**: A model appearing in `registry.json` may still be gated by the user's subscription tier, regional availability, or organization allowlist.
- **Execution**:
  - Run asynchronously in the background on startup (non-blocking UI) or with a short timeout so startup isn't delayed.
  - Send the smallest possible completion request (`max_tokens: 1`, trivial prompt) using an **in-memory / non-persisted** client call (or an isolated temporary session directory that is immediately deleted) so nothing appears in the user's session history.
- **Test Result Caching**:
  - Cache `(provider, native_model_id) → { status: "ok" | "denied" | "error", checked_at }` locally (e.g., 24h TTL for `ok`, 6h TTL for `denied` so newly rolled-out access is picked up).
  - Prevents redundant API calls and token spend on every harness launch.

---

## 6. Plugin Configuration Design

Stored at `~/.config/frontier-updater/config.json` (XDG-compliant):

```json
{
  "mode": "notify",
  "cacheTtlHours": 12,
  "testCacheTtlHours": 24,
  "defaultPreviewPolicy": "ga-only",
  "subscriptions": {
    "google": {
      "enabled": true,
      "previewPolicy": "ga-only",
      "tracks": {
        "fast": "model:google/text/light",
        "flagship": "model:google/text/core"
      }
    },
    "anthropic": {
      "enabled": true,
      "previewPolicy": "ga-only",
      "tracks": {
        "core": "model:anthropic/text/core"
      }
    },
    "zai": {
      "enabled": false
    }
  }
}
```

### Key Config Features
- **Per-subscription toggle (`enabled`)**: Users can disable checking for specific providers without removing them from their harness.
- **Update mode (`notify` | `auto`)**: Safe notification-only mode vs. automatic config update.
- **Preview policy (`ga-only` | `opt-in`)**: Defaults to `ga-only` (unversioned URIs never auto-advance to research previews unless `opt-in` is explicitly set for that provider).
- **Pinned URI tracking**: Record the last resolved pinned URI (e.g., `model:google/text/light:3.8`) in state so changelogs/popups clearly show `3.7 → 3.8`.

---

## 7. Phased Implementation Plan

### Phase 1: Shared Core (`@frontier-updater/core`)
- Set up TypeScript monorepo (`pnpm` / `npm` workspaces) with Node >= 18.
- Implement `RegistryClient`: conditional fetch + local cache for `modeluri` `registry.json` (plus optional MCP client for `https://modeluri.org/mcp`).
- Implement `Resolver`: resolve unversioned `modeluri` URIs respecting `ga-only` vs. `opt-in` preview policy, and reverse-lookup native IDs to `modeluri` slots.
- Implement `ConfigStore` & `TestCache`: load/validate `~/.config/frontier-updater/config.json`, manage per-subscription toggles, and persist smoke-test cache.
- Unit tests with mocked `registry.json` snapshots (covering GA updates, preview gating, and dated weight snapshots).

### Phase 2: OpenCode MVP Adapter (`@frontier-updater/opencode`)
- Implement OpenCode plugin entry point hooking into startup.
- Map OpenCode's configured providers & active model IDs to tracked `frontier-updater` subscriptions.
- Implement OpenCode ephemeral smoke test (non-persisted provider call with `max_tokens: 1`).
- Implement OpenCode startup notification/toast (showing available updates or applied updates) and atomic `opencode.json` update (when `mode: "auto"`).
- End-to-end test with a mocked OpenCode config & provider response.

### Phase 3: Additional Harness Adapters
- **Claude Code**: `SessionStart` hook script invoking `@frontier-updater/core` + headless ephemeral check.
- **Pi**: Pi extension using its startup hook, provider client, and UI notification API.
- **Hermes**: Hermes plugin/hook adapter following the same `HarnessAdapter` interface.
