#!/usr/bin/env node
/**
 * Build script: produces a THIN dist/ui/panel.html (<300KB — loader, asset
 * hooks, bridge, UI glue) plus dist/ui/assets.json. Monaco (~14MB) is NOT
 * inlined: the panel fetches it at boot in small retryable chunks through the
 * `asset_chunk` tool, so a session-instance recycle can't doom a huge single
 * resource read (the 15.8MB inline build always lost that race).
 *
 * Run: node scripts/build.mjs
 */
"use strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const root = path.resolve(__dirname, "..");
const distUi = path.join(root, "dist", "ui");
const monacoSrc = path.join(root, "scripts", "monaco-vs"); // full min/vs tree
const webSrc = path.join(root, "scripts", "web");          // editor front-end sources

const VERSION = JSON.parse(
  fs.readFileSync(path.join(root, ".zcode-plugin", "plugin.json"), "utf8"),
).version;

fs.rmSync(distUi, { recursive: true, force: true });
fs.mkdirSync(distUi, { recursive: true });

/* ------------------------------------------------------------------ */
/* 1. virtual asset map: vpath -> { m: mime, d: base64 }               */
/* ------------------------------------------------------------------ */
const files = new Map();

function addTree(absDir, vDir) {
  for (const name of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, name.name);
    const vpath = vDir + "/" + name.name;
    if (name.isDirectory()) addTree(abs, vpath);
    else files.set(vpath, fs.readFileSync(abs));
  }
}
addTree(monacoSrc, "vs");
addTree(webSrc, "web");

/* Slim down for fast panel boot:
 * - tsWorker.js (5.5MB): TypeScript smart support. Without it monaco falls back
 *   to the editor worker (syntax highlighting/tokens still work, only
 *   cross-file TS intelliSense is lost). Biggest win by far.
 * - css/html/json workers: same fallback logic (workers are optional).
 * - non-zh nls locale bundles. */
for (const key of [...files.keys()]) {
  if (key === "vs/language/typescript/tsWorker.js" ||
      key === "vs/language/css/cssWorker.js" ||
      key === "vs/language/html/htmlWorker.js" ||
      key === "vs/language/json/jsonWorker.js") {
    files.delete(key);
  }
  if (/^vs\/nls\.messages\./.test(key) && !key.startsWith("vs/nls.messages.zh-cn")) {
    files.delete(key);
  }
}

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

/* manifest: vpath -> { m, size, chunks } (chunk payload served by asset_chunk) */
const CHUNK_BYTES = 3_000_000; // ~2.9MB binary per chunk — fewest round-trips
const manifest = {};
for (const [vpath, buf] of files) {
  manifest[vpath] = {
    m: mimeOf(vpath),
    size: buf.length,
    chunks: Math.max(1, Math.ceil(buf.length / CHUNK_BYTES)),
  };
}

fs.writeFileSync(path.join(distUi, "assets.json"),
  JSON.stringify({ version: VERSION, chunkBytes: CHUNK_BYTES, files: manifest }), "utf8");

/* raw asset bytes for the server's chunk reader: single concatenated blob + index */
const index = [];
let offset = 0;
const parts = [];
for (const [vpath, buf] of files) {
  parts.push(buf);
  index.push({ path: vpath, offset, length: buf.length });
  offset += buf.length;
}
fs.writeFileSync(path.join(distUi, "assets.bin"), Buffer.concat(parts));
fs.writeFileSync(path.join(distUi, "assets.index.json"), JSON.stringify(index), "utf8");

/* ------------------------------------------------------------------ */
/* 2. thin panel.html                                                  */
/* ------------------------------------------------------------------ */
const loaderJs = files.get("vs/loader.js");
if (!loaderJs) throw new Error("vs/loader.js missing");

const bootstrap = `
/* monaco-panel boot: pull manifest + chunks via fs_assetChunk tool calls,
 * build blob URLs, then start the AMD loader against them. */
window.addEventListener("error", function (ev) {
  var st = document.getElementById("boot-status");
  if (st && ev && ev.message) st.textContent = "启动错误: " + ev.message;
});
window.addEventListener("unhandledrejection", function (ev) {
  var st = document.getElementById("boot-status");
  var r = ev && ev.reason;
  if (st && r) st.textContent = "启动失败: " + (r.message || r);
});
(function () {
  "use strict";
  var MIME = { ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
               ".ttf": "font/ttf", ".svg": "image/svg+xml", ".html": "text/html" };
  var blobs = new Map();   // vpath -> objectURL
  var ASSET_RX = new RegExp("(?:^|/)assets/(vs|web)/[^?#\s]+");
  window.ASSET_RX = ASSET_RX;
  function stripJsSuffix(s) {
    return s.length > 3 && s.slice(-3) === ".js" ? s.slice(0, -3) : s;
  }
  window.stripJsSuffix = stripJsSuffix;
  window.__MCP_ASSETS_READY = null; // promise
  var path = { ext: function (p) { var i = p.lastIndexOf("."); return i < 0 ? "" : p.slice(i); },
              extname: function (p) { return path.ext(p); } };
  window.__assetUrl = function (vpath) { return blobs.get(vpath) || null; };

  function b64ToBytes(b64) {
    var bin = atob(b64), n = bin.length, bytes = new Uint8Array(n);
    for (var i = 0; i < n; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  function callTool(tool, args) {
    return new Promise(function (resolve, reject) {
      var id = 900000 + Math.floor(Math.random() * 100000);
      function onMsg(ev) {
        var msg = ev.data;
        if (!msg || msg.jsonrpc !== "2.0" || msg.id !== id) return;
        window.removeEventListener("message", onMsg);
        if (msg.error) reject(new Error(msg.error.message || "tool call failed"));
        else resolve(msg.result);
      }
      window.addEventListener("message", onMsg);
      window.parent.postMessage({ jsonrpc: "2.0", id: id, method: "tools/call",
        params: { name: tool, arguments: args } }, "*");
      setTimeout(function () {
        window.removeEventListener("message", onMsg);
        reject(new Error("asset chunk timeout"));
      }, 60000);
    });
  }

  function unwrap(res) {
    if (res && res.isError) {
      var txt = res.content && res.content[0] && res.content[0].text;
      throw new Error(txt || "tool error");
    }
    return res && res.structuredContent !== undefined ? res.structuredContent : res;
  }

  var RETRY = [400, 800, 1600, 3000, 4000, 5000, 5000, 5000, 8000, 8000, 8000, 8000, 8000, 8000, 8000];
  async function callWithRetry(tool, args) {
    var last = null;
    for (var i = 0; i < RETRY.length; i++) {
      try { return await callTool(tool, args); }
      catch (e) {
        last = e;
        var msg = (e && e.message) || "";
        var transient = /abort|unavailable|timeout|closed|failed/i.test(msg) || (e && e.name === "AbortError");
        if (!transient || i === RETRY.length - 1) throw e;
        await new Promise(function (r) { setTimeout(r, RETRY[i]); });
      }
    }
    throw last;
  }

  function progress(pct, text) {
    var el = document.getElementById("boot-status");
    if (el) el.textContent = text;
    var bar = document.getElementById("boot-bar");
    if (bar) bar.style.width = pct + "%";
  }

  window.__MCP_ASSETS_READY = (async function () {
    // 1) manifest (small): file list with chunk counts
    var man = unwrap(await callWithRetry("fs_assetManifest", {})).files;
    var names = Object.keys(man);
    var tasks = [];
    names.forEach(function (n) {
      for (var c = 0; c < man[n].chunks; c++) tasks.push({ path: n, index: c });
    });
    var totalChunks = tasks.length;
    var done = 0;

    // 2) fetch chunks with bounded parallelism (4 in flight, each retryable)
    var chunkBytes = new Map(); // taskKey -> Uint8Array
    var CONCURRENCY = 4;
    var nextTask = 0;
    async function worker() {
      while (nextTask < tasks.length) {
        var t = tasks[nextTask++];
        var r = unwrap(await callWithRetry("fs_assetChunk", { path: t.path, index: t.index }));
        chunkBytes.set(t.path + "#" + t.index, b64ToBytes(r.data));
        done++;
        if (done % 4 === 0 || done === totalChunks) {
          progress(Math.round(done / totalChunks * 100), "加载编辑器内核 " + done + "/" + totalChunks + " 块");
        }
      }
    }
    var workers = [];
    for (var w = 0; w < CONCURRENCY; w++) workers.push(worker());
    await Promise.all(workers);

    // 3) assemble per-file blobs
    var bufs = new Map();
    for (var fi = 0; fi < names.length; fi++) {
      var vpath = names[fi];
      var rec = man[vpath];
      var parts = new Array(rec.chunks);
      for (var c = 0; c < rec.chunks; c++) parts[c] = chunkBytes.get(vpath + "#" + c);
      var total = parts.reduce(function (n, p) { return n + p.length; }, 0);
      var bytes = new Uint8Array(total);
      var off = 0;
      for (var pi = 0; pi < parts.length; pi++) { bytes.set(parts[pi], off); off += parts[pi].length; }
      var blob = new Blob([bytes], { type: MIME[path.ext(vpath)] || "application/octet-stream" });
      blobs.set(vpath, URL.createObjectURL(blob));
      bufs.set(vpath, bytes);
    }
    progress(100, "启动编辑器…");

    // 3) fetch/XHR hooks so monaco's internal loads hit blob URLs
    var pathUtils = { extname: function (p) { var i = p.lastIndexOf("."); return i < 0 ? "" : p.slice(i); } };
    var origFetch = window.fetch && window.fetch.bind(window);
    window.fetch = function (input, init) {
      try {
        var url = typeof input === "string" ? input : (input && input.url) || "";
        var m = ASSET_RX.exec(url);
        if (m) {
          var v = url.slice(url.indexOf("/assets/") + "/assets/".length).split("?")[0];
          var u = blobs.get(v);
          if (u) return origFetch(u, init);
        }
        if (url.indexOf("ui://") === 0) {
          var v2 = url.slice("ui://monaco-code-panel/".length).split("?")[0];
          var u2 = blobs.get(v2);
          if (u2) return origFetch(u2, init);
        }
      } catch (e) { /* fall through */ }
      return origFetch ? origFetch(input, init) : Promise.reject(new Error("no fetch"));
    };
    var OrigXHR = window.XMLHttpRequest;
    function XHRHook() {
      var xhr = new OrigXHR();
      var origOpen = xhr.open;
      xhr.open = function (method, url) {
        var args = [].slice.call(arguments);
        try {
          var m = ASSET_RX.exec(String(url));
          if (m) {
            var v = String(url).slice(String(url).indexOf("/assets/") + "/assets/".length).split("?")[0];
            var u = blobs.get(v);
            if (u) args[1] = u;
          }
        } catch (e) {}
        return origOpen.apply(xhr, args);
      };
      return xhr;
    }
    XHRHook.prototype = OrigXHR.prototype;
    ["UNSENT","OPENED","HEADERS_RECEIVED","LOADING","DONE"].forEach(function (k) {
      try { XHRHook[k] = OrigXHR[k]; } catch (e) {}
    });
    window.XMLHttpRequest = XHRHook;
    // decode every asset to TEXT as well — CSP forbids blob: scripts, so the
    // AMD loader chain must run from strings via new Function (unsafe-inline)
    var texts = new Map();
    var decoder = new TextDecoder("utf-8");
    for (var tk = 0; tk < names.length; tk++) {
      var vp2 = names[tk];
      texts.set(vp2, decoder.decode(bufs.get(vp2)));
    }
    window.__MCP_BUF = bufs;
    window.__MCP_TEXT = texts;

    // 4) AMD loader loads modules via <script src>/<link href> elements —
    //    rewrite those to our blob URLs (fetch/XHR hooks can't see them)
    var origCreate = document.createElement.bind(document);
    document.createElement = function (tag, opts) {
      var el = origCreate(tag, opts);
      try {
        var t = String(tag).toLowerCase();
        var prop = t === "script" ? "src" : (t === "link" ? "href" : null);
        if (prop) {
          var desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), prop);
          if (desc && desc.set) {
            Object.defineProperty(el, prop, {
              set: function (v) {
                try {
                  var m = ASSET_RX.exec(String(v));
                  if (m) {
                    var vp = String(v).slice(String(v).indexOf("/assets/") + "/assets/".length).split("?")[0];
                    var u = blobs.get(vp);
                    if (u) v = u;
                  }
                } catch (e) {}
                desc.set.call(el, v);
              },
              get: function () { return desc.get.call(el); },
              configurable: true,
              enumerable: true,
            });
          }
        }
      } catch (e) { /* leave element untouched */ }
      return el;
    };
    // also cover setAttribute('src'/'href')
    var origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        var n = String(name).toLowerCase();
        if (n === "src" || n === "href") {
          var m = ASSET_RX.exec(String(value));
          if (m) {
            var vp = String(value).slice(String(value).indexOf("/assets/") + "/assets/".length).split("?")[0];
            var u = blobs.get(vp);
            if (u) value = u;
          }
        }
      } catch (e) {}
      return origSetAttr.call(this, name, value);
    };
  })();

})();
`;

const head = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Code Editor</title>
<style>${fs.readFileSync(path.join(webSrc, "app.css"), "utf8")}
#boot { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center;
        justify-content: center; gap: 14px; background: #1e1e1e; color: #cccccc; z-index: 100; }
#boot .t { font-size: 15px; }
#boot .bar { width: 320px; height: 6px; background: #333; border-radius: 3px; overflow: hidden; }
#boot .bar > i { display: block; height: 100%; width: 2%; background: #1177bb; transition: width .2s; }
#boot .st { font-size: 12px; color: #8a99b8; }
</style>
</head>
<body>
<div id="app">
  <header id="titlebar">
    <div class="tb-left">
      <span class="logo">⌘</span>
      <span class="title">Code Editor</span>
      <span class="root-path" id="rootPath" title="">…</span>
    </div>
    <div class="tb-right">
      <button id="btnSave" class="btn primary" title="保存当前文件 (Ctrl+S)">保存</button>
      <button id="btnSaveAll" class="btn" title="保存全部脏文件">全部保存</button>
      <span id="srvStatus" class="srv-status">●</span>
    </div>
  </header>
  <div id="main">
    <aside id="sidebar">
      <div class="side-tabs">
        <button class="side-tab active" data-pane="explorer" title="资源管理器">🗂</button>
        <button class="side-tab" data-pane="search" title="全局搜索 (Ctrl+Shift+F)">🔍</button>
        <button class="side-tab" data-pane="outline" title="大纲">📋</button>
      </div>
      <div class="side-panes">
        <div class="side-pane active" id="pane-explorer">
          <div class="pane-header">
            <span>资源管理器</span>
            <span class="pane-actions">
              <button id="btnNewFile" class="icon-btn" title="新建文件">＋📄</button>
              <button id="btnNewFolder" class="icon-btn" title="新建文件夹">＋📁</button>
              <button id="btnRefresh" class="icon-btn" title="刷新">⟳</button>
            </span>
          </div>
          <div id="fileTree" class="file-tree" role="tree"></div>
        </div>
        <div class="side-pane" id="pane-search">
          <div class="pane-header"><span>全局搜索</span></div>
          <div class="search-form">
            <input id="searchQuery" type="text" placeholder="搜索内容…">
            <div class="search-opts">
              <label><input type="checkbox" id="searchCase"> 区分大小写</label>
              <label><input type="checkbox" id="searchRegex"> .* 正则</label>
            </div>
            <input id="searchInclude" type="text" placeholder="文件过滤,如 *.py,*.md">
            <button id="btnSearch" class="btn primary wide">搜索</button>
          </div>
          <div id="searchResults" class="search-results"></div>
        </div>
        <div class="side-pane" id="pane-outline">
          <div class="pane-header"><span>大纲</span></div>
          <div id="outline" class="outline"></div>
        </div>
      </div>
    </aside>
    <div id="splitter"></div>
    <section id="editorArea">
      <div id="tabbar"><div id="tabs"></div></div>
      <div id="editorHost">
        <div id="editor"></div>
        <div id="welcome" class="welcome">
          <h1>Code Editor</h1>
          <p>VS Code 内核 · ZCode 面板版</p>
          <ul>
            <li>左侧打开文件,或按 <kbd>Ctrl</kbd>+<kbd>P</kbd> 快速打开</li>
            <li><kbd>Ctrl</kbd>+<kbd>S</kbd> 保存 · <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> 全局搜索</li>
            <li>文件读写经 ZCode 工具完成,仅限当前工作区</li>
          </ul>
        </div>
      </div>
      <div id="problemsPanel" class="collapsed">
        <div class="problems-header" id="problemsToggle">
          <span id="problemsCount">问题: 0</span>
          <span class="chevron">▾</span>
        </div>
        <div id="problemsList" class="problems-list"></div>
      </div>
      <footer id="statusbar">
        <span id="stCursor">行 1, 列 1</span>
        <span id="stLang"></span>
        <span id="stEnc"></span>
        <span id="stDirty"></span>
        <span class="spacer"></span>
        <span id="stRoot" class="dim"></span>
      </footer>
    </section>
  </div>
</div>
<div id="quickOpen" class="hidden">
  <input id="qoInput" type="text" placeholder="输入文件名…">
  <div id="qoList"></div>
</div>
<div id="ctxMenu" class="hidden"></div>
<div id="boot">
  <div class="t">Code Editor</div>
  <div class="bar"><i id="boot-bar"></i></div>
  <div class="st" id="boot-status">连接服务…</div>
</div>
<script>${bootstrap}</script>
<script>
/* After assets are ready: eval loader.js into the page (it is a virtual asset,
 * not a network file), point AMD at blob URLs, disable the optional language
 * workers we stripped (monaco degrades to inline tokenization), then boot the
 * editor. */
window.__MCP_ASSETS_READY.then(function () {
  function st(t) { var el = document.getElementById("boot-status"); if (el) el.textContent = t; }

  /* real worker */
  window.MonacoEnvironment = {
    getWorkerUrl: function () {
      return URL.createObjectURL(new Blob(
        [window.__MCP_TEXT.get("vs/base/worker/workerMain.js")],
        { type: "text/javascript" }));
    },
  };

  /* loader.js boots from its blob; then:
   *  - register vs/css + vs/nls AMD plugins with in-memory implementations
   *  - patch loader scriptLoader.load to serve ANY requested module from our
   *    in-memory blob map (single chokepoint - no element interception)
   *  - require editor.main: deps resolve via plugins + redirected blobs */
  var s = document.createElement("script");
  s.src = window.__assetUrl("vs/loader.js");
  s.onload = function () {
    st("loader loaded, wiring plugins...");
    window.require.config({ paths: { vs: "assets/vs" } });

    // real CSS styling
    window.__MCP_TEXT.forEach(function (txt, id) {
      if (id.slice(-4) === ".css") {
        var se = document.createElement("style");
        se.textContent = txt;
        document.head.appendChild(se);
      }
    });

    // AMD plugin: vs/css - content already applied; resolve instantly
    window.define("vs/css", [], function () {
      return { load: function (name, req, onLoad, onError) { onLoad({}); } };
    });
    // AMD plugin: vs/nls - localization. The loader injects this object into
    // modules that call nls.localize(...); provide a working no-op surface.
    window.define("vs/nls", [], function () {
      var table = {};
      function localize(key, message) {
        for (var i = 1; i < arguments.length; i++) {
          message = message.split("{" + (i - 1) + "}").join(String(arguments[i]));
        }
        return message;
      }
      localize.pick = function (data) { return data && data["zh-cn"] ? data["zh-cn"] : (data && data.en) || ""; };
      function localize2(idx, fallback) {
        return { value: fallback || "", original: fallback || "", localized: fallback || "" };
      }
      var exportsSurface = {
        load: function (name, req, onLoad, onError) {
          req(["vs/nls/messages.zh-cn"], function (t) {
            table = t && t.contents ? t.contents : (t || {});
            onLoad(exportsSurface);
          }, function () { onLoad(exportsSurface); });
        },
        localize: localize,
        localize2: localize2,
        getNLSLanguage: function () { return "zh-cn"; },
        getNLSMessages: function () { return table && table.messages ? table.messages : []; },
        create: function (suffix, defaults) {
          return {
            localize: localize,
            localize2: localize2,
            getIndexedLocalization: function () { return this; },
            getIndex: function () { return 0; },
          };
        },
        getDefaultLocalization: function () { return table; },
      };
      return exportsSurface;
    });

    // redirect every module script the loader wants to our blob map.
    // The scriptLoader may nest differently across loader versions; find the
    // object whose prototype owns load (defensive), patch it there.
    var mm = window.require.moduleManager;
    var target = null;
    var cands = [mm._scriptLoader, mm._scriptLoader && mm._scriptLoader._scriptLoader];
    for (var ci = 0; ci < cands.length && !target; ci++) {
      var c = cands[ci];
      if (!c) continue;
      var p = c;
      var hops = 0;
      while (p && hops < 4) {
        if (typeof p.load === "function") { target = p; break; }
        p = Object.getPrototypeOf(p);
        hops++;
      }
    }
    if (!target && typeof window.require.toUrl === "undefined") {
      // last resort: watch first require error via loader's errorback is
      // complex; surface clearly instead
      st("编辑器加载器初始化失败,请重试或重启面板");
    }
    if (target) {
      var origLoad = target.load;
      target.load = function (script, callback, errorback) {
        try {
          var srcStr = String(script.src || "");
          var i = srcStr.indexOf("/assets/");
          if (i >= 0) {
            var vp = srcStr.slice(i + "/assets/".length).split("?")[0];
            var u = window.__assetUrl(vp);
            if (u) script.src = u;
          }
        } catch (e) {}
        return origLoad.call(this, script, callback, errorback);
      };
    }

    st("modules ready, starting editor...");
    window.require(["vs/editor/editor.main"], function (m) {
      window.monaco = m; // module exports ARE the monaco namespace in AMD world
      var b = document.getElementById("boot");
      if (b) b.remove();
      document.dispatchEvent(new Event("mcp-monaco-ready"));
    }, function (err) {
      st("editor load failed: " + ((err && err.message) || err));
    });
  };
  s.onerror = function () { st("loader blob script failed"); };
  document.head.appendChild(s);
});
</script>
<script>${fs.readFileSync(path.join(webSrc, "panel-bridge.js"), "utf8")}</script>
<script>${fs.readFileSync(path.join(webSrc, "panel-main.js"), "utf8")}</script>
<script>${fs.readFileSync(path.join(webSrc, "app.js"), "utf8")}</script>
</body>
</html>`;

fs.writeFileSync(path.join(distUi, "panel.html"), head, "utf8");

const totalRaw = [...files.values()].reduce((n, b) => n + b.length, 0);
console.log("panel.html (thin):", (head.length / 1024).toFixed(0) + " KB");
console.log("assets:", files.size, "files,", (totalRaw / 1048576).toFixed(1) + " MB raw, chunked at", CHUNK_BYTES, "B");
