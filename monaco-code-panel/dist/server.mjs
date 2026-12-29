#!/usr/bin/env node
/**
 * monaco-code-panel MCP server (zero npm dependencies).
 *
 * Serves over stdio:
 *  - MCP resources:  ui://monaco-code-panel/panel.html   (text/html;profile=mcp-app)
 *                    ui://monaco-code-panel/assets/{name} (base64 blobs, from dist/ui/assets.json)
 *  - Tools:          fs_* family used by the panel (list/children/read/save/newFile/newFolder/
 *                    delete/rename/search/quickopen/health), all path-bounded to the workspace
 *                    root taken from ZCODE_WORKSPACE_ROOT (fallback: cwd).
 *
 * Handshake note: the plugin host speaks standard MCP over stdio (initialize →
 * capabilities). We implement the minimal subset: initialize, resources/list,
 * resources/read, tools/list, tools/call, ping, notifications.
 */
"use strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ROOT = path.resolve(process.env.ZCODE_WORKSPACE_ROOT || process.cwd());
const PANEL_NAME = "monaco-code-panel";
const UI_BRIDGE_PROTOCOL_VERSION = "2026-01-26"; // ui/initialize (panel↔host), NOT the stdio revision
const SERVER_VERSION = require(path.join(__dirname, "plugin-version.json")).v;

/* ------------------------------------------------------------------ */
/* tiny JSON-RPC stdio framing (newline-delimited, as used by the SDK) */
/* wiring lives in main() so the file can be imported by the plugin host */
/* ------------------------------------------------------------------ */

function writeMsg(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== "2.0") return;
  if (msg.id === undefined) return; // notifications from host: none needed
  const { method, params } = msg;
  try {
    const result = await dispatch(method, params || {});
    writeMsg({ jsonrpc: "2.0", id: msg.id, result: result === undefined ? {} : result });
  } catch (err) {
    writeMsg({
      jsonrpc: "2.0", id: msg.id,
      error: { code: err.code === "E_TOOL" ? -32000 : -32603, message: String(err.message || err) },
    });
  }
}

/* ------------------------------------------------------------------ */
/* assets map (built by scripts/build.mjs)                             */
/* ------------------------------------------------------------------ */
let ASSETS = null;
try {
  ASSETS = JSON.parse(fs.readFileSync(path.join(__dirname, "ui", "assets.json"), "utf8"));
} catch (e) {
  process.stderr.write("[panel-server] assets.json missing — run scripts/build.mjs first\n");
}
const PANEL_HTML_PATH = path.join(__dirname, "ui", "panel.html");

/* ------------------------------------------------------------------ */
/* workspace fs helpers (mirrors the web server's safety rules)         */
/* ------------------------------------------------------------------ */
const MAX_READ = 8 * 1024 * 1024;
const MAX_WRITE = 8 * 1024 * 1024;
const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv",
  ".gradle", ".mvn", "dist", "build", "target", ".idea", "coverage",
  ".next", ".nuxt", ".cache", "vendor", ".pytest_cache", ".mypy_cache",
]);

class ToolError extends Error {
  constructor(msg) { super(msg); this.code = "E_TOOL"; }
}

function resolveInRoot(rel, { allowRoot = false } = {}) {
  let raw = String(rel || "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  while (raw.startsWith("./")) raw = raw.slice(2);
  if (!raw) {
    if (allowRoot) return ROOT;
    throw new ToolError("路径不能为空");
  }
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith("//")) throw new ToolError("不允许绝对路径");
  if (/[\0\n\r]/.test(raw)) throw new ToolError("路径含非法字符");
  const parts = [];
  for (let seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") throw new ToolError("路径不允许包含 ..");
    const base = /^([A-Za-z]+)(\..*)?$/.exec(seg);
    if (base && ["CON","PRN","AUX","NUL","COM1","COM2","COM3","COM4","COM5","COM6","COM7","COM8","COM9",
                 "LPT1","LPT2","LPT3","LPT4","LPT5","LPT6","LPT7","LPT8","LPT9"].includes(base[1].toUpperCase())) {
      throw new ToolError("路径包含 Windows 保留设备名");
    }
    if (/[. ]$/.test(seg)) {
      seg = seg.replace(/[. ]+$/, "");
      if (!seg) throw new ToolError("非法路径段");
    }
    parts.push(seg);
  }
  let p = ROOT;
  for (const seg of parts) p = path.join(p, seg);
  const rp = path.resolve(p);
  const relToRoot = path.relative(ROOT, rp);
  if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) throw new ToolError("路径越界");
  return rp;
}

function decodeBestEffort(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    try { return { text: buf.slice(3).toString("utf8"), enc: "utf-8-sig" }; } catch (e) { /* fall */ }
  }
  try { return { text: buf.toString("utf8"), enc: "utf-8" }; } catch (e) { /* fall */ }
  try { return { text: buf.toString("gbk"), enc: "gbk" }; } catch (e) { /* fall */ }
  return { text: null, enc: null };
}

function encodeOut(text, enc) {
  if (enc === "utf-8-sig") return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
  try { return Buffer.from(text, enc || "utf8"); }
  catch (e) { return Buffer.from(text, "utf8"); }
}

function isLikelyBinary(buf) {
  const head = buf.slice(0, 4096);
  if (!head.length) return false;
  if (head.includes(0)) return true;
  let printable = 0;
  for (const b of head) if (b === 9 || b === 10 || b === 13 || (b >= 32 && b < 127) || b >= 128) printable++;
  return printable / head.length < 0.8;
}

function hashFile(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function statInfo(p, rel) {
  const st = fs.statSync(p);
  return { path: rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
}

/* ---------------------------- fs tools ---------------------------- */
function walk(out, dir, rel, budget) {
  if (budget.n >= 20000) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
  });
  for (const ent of entries) {
    if (budget.n >= 20000) { out.truncated = true; return; }
    const crel = rel ? rel + "/" + ent.name : ent.name;
    const cpath = path.join(dir, ent.name);
    try {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (IGNORE_DIRS.has(ent.name)) continue;
        out.children.push({ name: ent.name, path: crel, type: "dir", children: walk(null, cpath, crel, budget) && undefined, type2: undefined });
        // simplified: directories listed without deep recursion in list()
        out.children[out.children.length - 1] = { name: ent.name, path: crel, type: "dir" };
        budget.n++;
      } else {
        out.children.push({ name: ent.name, path: crel, type: "file", size: fs.statSync(cpath).size });
        budget.n++;
      }
    } catch (e) { /* ignore */ }
  }
  return out.children;
}

const FS = {
  health() {
    return { ok: true, root: ROOT, version: SERVER_VERSION, pid: process.pid };
  },
  list({ depth = 2 } = {}) {
    const out = { root: ROOT, tree: { name: path.basename(ROOT), path: "", type: "dir", children: [] } };
    const budget = { n: 0 };
    const fill = (node, dir, rel, d) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
      });
      for (const ent of entries) {
        if (budget.n >= 20000) { node.truncated = true; return; }
        const crel = rel ? rel + "/" + ent.name : ent.name;
        try {
          if (ent.isSymbolicLink()) continue;
          if (ent.isDirectory()) {
            if (IGNORE_DIRS.has(ent.name)) continue;
            const child = { name: ent.name, path: crel, type: "dir", children: [] };
            node.children.push(child);
            budget.n++;
            if (d > 0) fill(child, path.join(dir, ent.name), crel, d - 1);
          } else {
            node.children.push({ name: ent.name, path: crel, type: "file", size: fs.statSync(path.join(dir, ent.name)).size });
            budget.n++;
          }
        } catch (e) { /* ignore */ }
      }
    };
    fill(out.tree, ROOT, "", Math.max(0, Math.min(6, Number(depth) || 2)));
    return out;
  },
  children({ path: rel } = {}) {
    const p = resolveInRoot(rel, { allowRoot: true });
    if (!fs.statSync(p).isDirectory()) throw new ToolError("不是目录: " + rel);
    const children = [];
    let entries;
    try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return { path: rel, children: [] }; }
    entries.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1;
    });
    for (const ent of entries) {
      try {
        if (ent.isSymbolicLink()) continue;
        const crel = (rel ? rel.replace(/\/$/, "") + "/" : "") + ent.name;
        if (ent.isDirectory()) {
          if (!IGNORE_DIRS.has(ent.name)) children.push({ name: ent.name, path: crel, type: "dir" });
        } else {
          children.push({ name: ent.name, path: crel, type: "file", size: fs.statSync(path.join(p, ent.name)).size });
        }
      } catch (e) { /* ignore */ }
    }
    return { path: rel || "", children };
  },
  read({ path: rel } = {}) {
    const p = resolveInRoot(rel);
    const st = fs.statSync(p);
    if (st.size > MAX_READ) throw new ToolError("文件超过 8MB 读取上限");
    const buf = fs.readFileSync(p);
    if (isLikelyBinary(buf)) throw new ToolError("疑似二进制文件,仅支持编辑文本文件");
    const { text, enc } = decodeBestEffort(buf);
    if (text === null) throw new ToolError("无法解码为文本文件");
    if (text.length > 2 * 1024 * 1024) throw new ToolError("文件超过 200 万字符编辑上限");
    return Object.assign({ content: text, encoding: enc, hash: hashFile(p) }, statInfo(p, rel));
  },
  save({ path: rel, content, baseHash, encoding } = {}) {
    if (typeof content !== "string") throw new ToolError("缺少 content 字段");
    const p = resolveInRoot(rel);
    const existed = fs.existsSync(p);
    let current = null;
    if (existed) {
      if (!fs.statSync(p).isFile()) throw new ToolError("目标路径不是普通文件");
      current = hashFile(p);
      if (baseHash != null && baseHash !== current) {
        throw new ToolError("文件已被外部修改,请在编辑器中重新加载后再保存");
      }
    } else if (baseHash != null && baseHash !== "") {
      throw new ToolError("文件已被删除,无法保存");
    }
    const data = encodeOut(content, encoding || "utf-8");
    if (data.length > MAX_WRITE) throw new ToolError("保存内容超过 8MB 写入上限");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + ".monaco-tmp";
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, p);
    return Object.assign({ created: !existed, hash: hashFile(p) }, statInfo(p, rel));
  },
  newFile({ path: rel } = {}) {
    const p = resolveInRoot(rel);
    if (fs.existsSync(p)) throw new ToolError("文件已存在: " + rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "");
    return { path: rel, created: true };
  },
  newFolder({ path: rel } = {}) {
    const p = resolveInRoot(rel);
    if (fs.existsSync(p)) throw new ToolError("文件夹已存在: " + rel);
    fs.mkdirSync(p, { recursive: true });
    return { path: rel, created: true };
  },
  delete({ path: rel } = {}) {
    const p = resolveInRoot(rel);
    if (p === ROOT) throw new ToolError("不能删除根目录");
    fs.rmSync(p, { recursive: true, force: false });
    return { path: rel, deleted: true };
  },
  rename({ from, to } = {}) {
    const src = resolveInRoot(from);
    const dst = resolveInRoot(to);
    if (src === ROOT) throw new ToolError("不能重命名根目录");
    if (fs.existsSync(dst)) throw new ToolError("目标已存在: " + to);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(src, dst);
    return { from, to };
  },
  search({ query, isRegex, caseSensitive, include, maxResults } = {}) {
    if (!query) throw new ToolError("搜索词不能为空");
    let rx;
    try {
      rx = new RegExp(isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
                      caseSensitive ? "" : "i");
    } catch (e) { throw new ToolError("正则表达式无效: " + e.message); }
    let includeParts = null;
    if (include) {
      includeParts = include.split(/[,;]/).map((s) => s.trim().toLowerCase().replace(/^\*/, "")).filter(Boolean);
    }
    const results = [];
    let truncated = false;
    const stack = [ROOT];
    while (stack.length && !truncated) {
      const d = stack.pop();
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
      for (const ent of entries) {
        try {
          if (ent.isSymbolicLink()) continue;
          const cpath = path.join(d, ent.name);
          if (ent.isDirectory()) {
            if (!IGNORE_DIRS.has(ent.name)) stack.push(cpath);
            continue;
          }
          if (includeParts && !includeParts.some((sfx) => ent.name.toLowerCase().endsWith(sfx))) continue;
          if (fs.statSync(cpath).size > MAX_READ) continue;
          const buf = fs.readFileSync(cpath);
          if (isLikelyBinary(buf)) continue;
          const { text } = decodeBestEffort(buf);
          if (!text) continue;
          const rel2 = path.relative(ROOT, cpath).replace(/\\/g, "/");
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const m = rx.exec(lines[i]);
            if (m) {
              results.push({
                path: rel2, line: i + 1, lineText: lines[i].slice(0, 400),
                matchStart: m.index, matchEnd: m.index + m[0].length,
              });
              if (results.length >= (Number(maxResults) || 300)) { truncated = true; break; }
            }
          }
          if (truncated) break;
        } catch (e) { /* ignore */ }
      }
    }
    return { results, truncated };
  },
  quickopen() {
    const files = [];
    const stack = [ROOT];
    while (stack.length && files.length < 10000) {
      const d = stack.pop();
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { continue; }
      for (const ent of entries) {
        try {
          if (ent.isSymbolicLink()) continue;
          if (ent.isDirectory()) {
            if (!IGNORE_DIRS.has(ent.name)) stack.push(path.join(d, ent.name));
          } else {
            if (fs.statSync(path.join(d, ent.name)).size <= MAX_READ) {
              files.push(path.relative(ROOT, path.join(d, ent.name)).replace(/\\/g, "/"));
            }
          }
        } catch (e) { /* ignore */ }
      }
    }
    return { files };
  },
};

/* internal (panel-boot) asset tools: served by runTool but NOT listed in
 * tools/list — the Agent never needs them */
let ASSET_INDEX = null; // [{path, offset, length}]
try {
  ASSET_INDEX = JSON.parse(fs.readFileSync(path.join(__dirname, "ui", "assets.index.json"), "utf8"));
} catch (e) { /* build not run */ }
let ASSET_BIN = null;
try {
  ASSET_BIN = fs.readFileSync(path.join(__dirname, "ui", "assets.bin"));
} catch (e) { /* build not run */ }

FS.assetManifest = function () {
  if (!ASSET_INDEX) throw new ToolError("assets 未构建 — 先运行 scripts/build.mjs");
  const files = {};
  for (const entry of ASSET_INDEX) files[entry.path] = { chunks: Math.max(1, Math.ceil(entry.length / ASSET_CHUNK_BYTES)) };
  return { files, chunkBytes: ASSET_CHUNK_BYTES };
};

FS.assetChunk = function ({ path: vpath, index: chunk } = {}) {
  if (!ASSET_BIN || !ASSET_INDEX) throw new ToolError("assets 未构建 — 先运行 scripts/build.mjs");
  const entry = ASSET_INDEX.find((e) => e.path === vpath);
  if (!entry) throw new ToolError("未知资产: " + vpath);
  const chunks = Math.max(1, Math.ceil(entry.length / ASSET_CHUNK_BYTES));
  const idx = Number(chunk);
  if (!Number.isInteger(idx) || idx < 0 || idx >= chunks) throw new ToolError("分块序号越界: " + chunk);
  const start = entry.offset + idx * ASSET_CHUNK_BYTES;
  const slice = ASSET_BIN.slice(start, Math.min(start + ASSET_CHUNK_BYTES, entry.offset + entry.length));
  return { path: vpath, index: idx, chunks, mime: mimeOf(vpath), data: slice.toString("base64") };
};

const ASSET_CHUNK_BYTES = 1_500_000;

function mimeOf(vpath) {
  const ext = path.extname(vpath).toLowerCase();
  return ext === ".js" ? "text/javascript" :
    ext === ".css" ? "text/css" :
    ext === ".json" ? "application/json" :
    ext === ".ttf" ? "font/ttf" :
    ext === ".svg" ? "image/svg+xml" :
    ext === ".html" ? "text/html" :
    "application/octet-stream";
}

/* ------------------------------------------------------------------ */
/* MCP dispatch                                                        */
/* ------------------------------------------------------------------ */
const FS_TOOLS = [
  ["fs_health", "Check the code editor panel backend and report the editable workspace root", { type: "object", properties: {}, additionalProperties: false }, true],
  ["fs_list", "List the workspace tree (bounded depth, ignores node_modules/.git/build dirs)", { type: "object", properties: { depth: { type: "integer", minimum: 0, maximum: 6, default: 2 } }, additionalProperties: false }, true],
  ["fs_children", "List one directory's immediate children (lazy tree loading)", { type: "object", properties: { path: { type: "string" } }, additionalProperties: false }, true],
  ["fs_read", "Read a text file under the workspace root. Returns content, encoding, sha256 hash.", { type: "object", properties: { path: { type: "string", description: "Workspace-relative path" } }, required: ["path"], additionalProperties: false }, true],
  ["fs_save", "Save a text file. Optimistic locking via baseHash; preserves detected encoding.", { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, baseHash: { type: "string" }, encoding: { type: "string", enum: ["utf-8", "utf-8-sig", "gbk", "gb18030"] } }, required: ["path", "content"], additionalProperties: false }, false],
  ["fs_newFile", "Create an empty file (parents auto-created)", { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false }, false],
  ["fs_newFolder", "Create a directory", { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false }, false],
  ["fs_delete", "Delete a file or directory (recursive)", { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false }, false],
  ["fs_rename", "Rename or move a file/directory", { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"], additionalProperties: false }, false],
  ["fs_search", "Search file contents across the workspace", { type: "object", properties: { query: { type: "string" }, isRegex: { type: "boolean" }, caseSensitive: { type: "boolean" }, include: { type: "string", description: "e.g. *.py,*.md" }, maxResults: { type: "integer" } }, required: ["query"], additionalProperties: false }, true],
  ["fs_quickopen", "Flat list of workspace file paths for quick open", { type: "object", properties: {}, additionalProperties: false }, true],
  // internal panel-boot tools: declared so the host's UI visibility check finds
  // them; annotations + description tell the model not to call them directly
  ["fs_assetManifest", "INTERNAL: panel asset manifest (editor kernel chunks). Do not call from chat.", { type: "object", properties: {}, additionalProperties: false }, true],
  ["fs_assetChunk", "INTERNAL: one base64 chunk of an editor kernel asset. Do not call from chat.", { type: "object", properties: { path: { type: "string" }, index: { type: "integer", minimum: 0 } }, required: ["path", "index"], additionalProperties: false }, true],
];

function toolSchemaFor([name, description, inputSchema, readOnly]) {
  const internal = INTERNAL_TOOLS.has(name.replace(/^fs_/, ""));
  return {
    name,
    title: name.replace(/^fs_/, "Editor: "),
    description,
    inputSchema,
    annotations: {
      readOnlyHint: readOnly,
      idempotentHint: readOnly,
      ...(internal ? { "x-zcode": "panel-internal" } : {}),
    },
    _meta: {
      // internal tools are app-only (never offered to the model);
      // regular tools are app-only too: the Agent edits via chat skills instead
      ui: { resourceUri: "ui://" + PANEL_NAME + "/panel.html", surface: PANEL_NAME, visibility: ["app"] },
    },
  };
}

/* internal panel-boot tools */
const INTERNAL_TOOLS = new Set(["assetManifest", "assetChunk"]);

function runTool(name, args) {
  const key = name.replace(/^fs_/, "");
  const fn = FS[key];
  if (!fn) throw new ToolError("未知工具: " + name);
  return fn(args || {});
}

function textResult(text, structured) {
  return {
    content: [{ type: "text", text: typeof text === "string" ? text : JSON.stringify(text, null, 1) }],
    ...(structured !== undefined ? { structuredContent: structured } : {}),
  };
}

async function dispatch(method, params) {
  switch (method) {
    case "initialize": {
      // stdio MCP revision negotiation: echo the client's version when we
      // support it, else fall back to the newest revision we know.
      // (UI-bridge protocol 2026-01-26 is a DIFFERENT protocol layer — do not
      // return it here; the host rejects unknown MCP revisions.)
      const SUPPORTED = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
      const requested = String(params.protocolVersion || "");
      return {
        protocolVersion: SUPPORTED.includes(requested) ? requested : "2025-06-18",
        capabilities: {
          resources: {},
          tools: { listChanged: false },
        },
        serverInfo: { name: PANEL_NAME, version: SERVER_VERSION },
      };
    }
    case "ping": return {};
    case "resources/list": {
      const entries = [
        { uri: "ui://" + PANEL_NAME + "/panel.html", name: "panel", mimeType: "text/html;profile=mcp-app" },
      ];
      if (ASSETS) {
        for (const vpath of Object.keys(ASSETS)) {
          entries.push({
            uri: "ui://" + PANEL_NAME + "/assets/" + vpath,
            name: vpath.replace(/\//g, "_"),
            mimeType: ASSETS[vpath].m || "application/octet-stream",
          });
        }
      }
      return { resources: entries };
    }
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read": {
      const uri = String(params.uri || "");
      if (uri === "ui://" + PANEL_NAME + "/panel.html") {
        let html;
        try { html = fs.readFileSync(PANEL_HTML_PATH, "utf8"); }
        catch (e) { throw new ToolError("panel.html missing — run scripts/build.mjs"); }
        return {
          contents: [{
            uri,
            mimeType: "text/html;profile=mcp-app",
            text: html,
            _meta: { "zcode/csp": { wasmUnsafeEval: true, eval: true, "blob-urls": true, "data-urls": true } },
          }],
        };
      }
      const prefix = "ui://" + PANEL_NAME + "/assets/";
      if (uri.startsWith(prefix)) {
        const vpath = decodeURIComponent(uri.slice(prefix.length)).split("?")[0];
        if (!ASSETS || !ASSETS[vpath]) throw new ToolError("未知资源: " + vpath);
        return {
          contents: [{
            uri,
            mimeType: ASSETS[vpath].m || "application/octet-stream",
            blob: ASSETS[vpath].d,
          }],
        };
      }
      throw new ToolError("不支持的资源 URI: " + uri);
    }
    case "tools/list": {
      return { tools: FS_TOOLS.map(toolSchemaFor) };
    }
    case "tools/call": {
      const { name, arguments: args } = params;
      try {
        const structured = runTool(name, args);
        return textResult(describeToolResult(name, structured), structured);
      } catch (err) {
        const msg = err && err.message || String(err);
        if (err && err.code === "E_TOOL") return { isError: true, content: [{ type: "text", text: msg }] };
        throw err;
      }
    }
    default:
      throw Object.assign(new Error("method not found: " + method), { code: "E_TOOL" });
  }
}

function describeToolResult(name, s) {
  switch (name) {
    case "fs_health": return "Editor backend OK. Workspace root: " + s.root;
    case "fs_list": return "Workspace tree listed (" + countNodes(s.tree) + " entries). The panel renders it; the user sees the file tree.";
    case "fs_children": return "Directory listed: " + (s.path || "(root)") + " (" + s.children.length + " entries).";
    case "fs_read": return "Loaded " + s.path + " (" + s.size + " bytes, " + s.encoding + "). The user sees it in the panel editor.";
    case "fs_save": return "Saved " + s.path + (s.created ? " (new file)" : "") + ", " + s.size + " bytes. The user sees the updated content.";
    case "fs_newFile": return "Created file " + s.path;
    case "fs_newFolder": return "Created folder " + s.path;
    case "fs_delete": return "Deleted " + s.path;
    case "fs_rename": return "Renamed " + s.from + " → " + s.to;
    case "fs_search": return s.results.length + " matches" + (s.truncated ? " (truncated)" : "") + ". The panel shows them in the search pane.";
    case "fs_quickopen": return s.files.length + " files indexed for quick open.";
    default: return "OK";
  }
}

function countNodes(node) {
  let n = 0;
  for (const c of node.children || []) n += c.type === "dir" ? 1 + countNodes(c) : 1;
  return n;
}

/* ------------------------------------------------------------------ */
/* entry point: plugin host requires export main(); bare node also works */
/* ------------------------------------------------------------------ */
import { pathToFileURL } from "node:url";

async function main() {
  process.stderr.write("[monaco-code-panel] server ready, root=" + ROOT + "\n");
  let readBuf2 = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    readBuf2 += chunk;
    let idx;
    while ((idx = readBuf2.indexOf("\n")) >= 0) {
      const line = readBuf2.slice(0, idx).trim();
      readBuf2 = readBuf2.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (e) { continue; }
      handleMessage(msg).catch((err) => {
        process.stderr.write("[panel-server] handler error: " + (err && err.stack || err) + "\n");
      });
    }
  });
  // stdin end = host closed the transport (session-instance recycle or shutdown).
  // Give a short grace window instead of dying instantly: an in-flight panel
  // request may still complete, and the pool may hand the same config a new
  // lease before the process is killed. Exit by ourselves if nobody comes back.
  process.stdin.on("end", () => {
    if (main._exiting) return;
    main._exiting = true;
    process.stderr.write("[monaco-code-panel] stdin closed, grace before exit\n");
    setTimeout(() => process.exit(0), 3000).unref?.();
  });
  const stop = () => process.exit(0);
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
export { main };
