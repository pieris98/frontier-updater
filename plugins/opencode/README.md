# `@frontier-updater/opencode`

The **OpenCode** plugin variant of [Frontier Updater](../../README.md).

## What It Does

- Hooks into **OpenCode v2** (`setup(ctx)` via `ctx.client.generate.text` + `ctx.ui.toast.show`) and **OpenCode v1** (`server(input)` via ephemeral `session.create` → `prompt` → `delete` + `tui.showToast`).
- Runs **non-blocking** on startup behind a cross-process lockfile (`~/.cache/frontier-updater/run.lock`).
- Supports `opencode.json` and `opencode.jsonc` with **project-local precedence** (`<project>/opencode.json` → `<project>/opencode.jsonc` → `~/.config/opencode/opencode.json` → `~/.config/opencode/opencode.jsonc`).
- Preserves harness affixes (`antigravity-...-medium`, `[1m]`, etc.), refuses to strip JSONC comments in `auto` mode, refuses to clobber existing `provider.<p>.models` entries or mid-flight manual edits, and **reverts byte-for-byte** if post-apply verification fails.

## Setup (Local Alpha)

1. Build the workspace from the repository root:

   ```bash
   npm install && npm run build
   ```

2. Bootstrap `~/.config/frontier-updater/config.json` in safe `notify` mode:

   ```bash
   node packages/cli/dist/src/bin.js init-opencode
   ```

3. Register the plugin directory in OpenCode (or copy/symlink into `~/.config/opencode/plugins/`):
   - OpenCode v2 TUI plugin: point `tui.js` to `@frontier-updater/opencode`'s default export (`{ id: "frontier-updater", setup, server }`).

## Tests

```bash
npm test -w @frontier-updater/opencode
```
