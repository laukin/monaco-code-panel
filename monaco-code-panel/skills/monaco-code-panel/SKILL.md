---
name: monaco-code-panel
description: Open the Monaco code editor as a native ZCode panel (no web server, no port). Use when the user wants to browse or edit workspace source files in a graphical editor UI inside ZCode — file tree, tabs, multi-language syntax highlighting, smart indent, JSON diagnostics, global search, quick open. Trigger words: 代码编辑器面板, 打开代码面板, 编辑器面板, code panel, Monaco panel.
---

# Monaco Code Panel

A VS Code-kernel (Monaco) code editor that opens **directly inside a ZCode
panel** — implemented as an MCP App: the plugin's stdio MCP server serves the
panel UI as a `ui://` resource and exposes the `fs_*` tool family the panel
uses for workspace file access. No web service, no port; all file operations
are path-bounded to the workspace root by the server.

## When to use

Invoke this skill when the user asks to open the in-panel code editor, e.g.
"打开代码面板", "在面板里编辑代码", "open the code panel". Opening any `fs_*`
tool (especially `fs_list`) with the panel surface attached makes ZCode show
the editor panel.

## Architecture (for maintenance)

- `.zcode-plugin/plugin.json` — declares `mcpServers.monaco-code-panel` (stdio,
  `command: "node.exe"` directly running `dist/server.mjs` — requires Node.js
  18+ on the user's machine; no `.cmd` wrapper: the host's spawn environment
  swallows stdio responses routed through batch files) and `ui.surfaces[0]`
  (`ui://monaco-code-panel/panel.html`).
- `dist/server.mjs` — zero-dependency MCP stdio server (plain Node ESM):
  `initialize` (protocol 2026-01-26), `resources/*` (panel.html + base64
  assets), `tools/*` (fs_health/list/children/read/save/newFile/newFolder/
  delete/rename/search/quickopen). Workspace root from `ZCODE_WORKSPACE_ROOT`.
- `scripts/build.mjs` — builds a THIN `dist/ui/panel.html` (~80KB: boot UI,
  asset hooks, bridge, editor glue) plus `dist/ui/assets.{json,bin}`. Monaco
  (~5MB slimmed) is fetched at panel boot in ~3MB retryable chunks via the
  internal `fs_assetManifest`/`fs_assetChunk` tools (hidden from tools/list),
  assembled into blob URLs, then the AMD loader starts against them.
  Run after any front-end edit: `node scripts/build.mjs`.
- `scripts/web/panel-bridge.js` — MCP Apps client (ui/initialize handshake,
  notifications, panel-tool routing).
- `scripts/web/panel-main.js` — routes app.js's `api(action, payload)` calls to
  `fs_<action>` tools over the bridge (window.__PANEL_API__).
- `scripts/web/app.js` — the editor UI (shared logic with the web-version
  plugin monaco-code-editor; falls back to HTTP api() when not in a panel).

## Constraints

- The panel iframe cannot touch the filesystem; every read/write goes through
  the `fs_*` tools, which enforce the workspace-root boundary (traversal,
  absolute paths, UNC and reserved device names are rejected).
- Text files only (UTF-8 / BOM / GBK detected; saves preserve encoding);
  8 MB per-file cap; binary files refused.
- After editing anything under `scripts/web/`, re-run the build and bump the
  manifest version, then refresh the dev marketplace and update the install.
