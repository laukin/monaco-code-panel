/* Monaco Code Editor front-end logic (plain JS, no build step).
 * Panel build: api() is provided by panel-main.js (MCP tools/call bridge);
 * the HTTP fetch version below is kept for standalone browser testing. */
"use strict";

/* ------------------------------------------------------------------ */
/* API helper                                                          */
/* ------------------------------------------------------------------ */
async function api(action, payload = {}) {
  if (window.__PANEL_API__) return window.__PANEL_API__(action, payload);
  const res = await fetch("/api/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(Object.assign({ action }, payload)),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty body */ }
  if (!res.ok) {
    const msg = (data && (data.message || data.error)) || ("HTTP " + res.status);
    throw new Error(msg);
  }
  return data;
}

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

function toast(msg, ms = 3200) {
  let el = $("#toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), ms);
}

/* ------------------------------------------------------------------ */
/* language detection (by extension)                                   */
/* ------------------------------------------------------------------ */
const LANG_BY_EXT = {
  abap: "abap", afr: null, az: null,
  bat: "bat", cmd: "bat",
  bicep: "bicep",
  c: "c", h: "c",
  cpp: "cpp", cxx: "cpp", cc: "cpp", hpp: "cpp", hh: "cpp",
  cs: "csharp", csx: "csharp",
  css: "css", scss: "scss", less: "less",
  dart: "dart",
  dockerfile: "dockerfile",
  go: "go",
  graphql: "graphql", gql: "graphql",
  groovy: "groovy",
  hbs: "handlebars",
  htm: "html", html: "html", xhtml: "html",
  ini: "ini", cfg: "ini", conf: "ini", env: "ini", properties: "ini",
  java: "java",
  js: "javascript", mjs: "javascript", cjs: "javascript",
  jsx: "javascript",
  json: "json", jsonc: "json",
  kt: "kotlin", kts: "kotlin",
  less_: "less",
  lua: "lua",
  md: "markdown", markdown: "markdown", mdx: "markdown",
  msql: "msdax", msdax: "msdax",
  mysql: "mysql",
  m: "objective-c",
  mm: "objective-c",
  pas: "pascal", pascal: "pascal",
  pl: "perl", pm: "perl",
  php: "php", phtml: "php",
  ps1: "powershell", psm1: "powershell",
  properties_: "ini",
  proto: "proto",
  psb: "powershell",
  py: "python", pyi: "python", pyw: "python",
  r: "r",
  razor: "razor", cshtml: "razor",
  rb: "ruby", ruby: "ruby", rake: "ruby", gemspec: "ruby",
  rs: "rust",
  sb: "redshift",
  scala: "scala", sc: "scala",
  scss_: "scss",
  sh: "shell", bash: "shell", zsh: "shell",
  sol: "sol",
  sql: "sql",
  st: "smallbasic",
  sv: "verilog", svh: "verilog", v: "verilog",
  swift: "swift",
  tcl: "tcl",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  twig: "twig",
  txt: "plaintext", log: "plaintext", text: "plaintext",
  vb: "vb",
  vbs: "vb",
  vue: "html",
  wgsl: "wgsl",
  xml: "xml", xsl: "xml", plist: "xml", csproj: "xml", axml: "xml",
  yaml: "yaml", yml: "yaml",
  csv: "plaintext", tsv: "plaintext",
  toml: "ini",
};

const EXT_ICON = {
  py: "🐍", js: "🟨", ts: "🔷", jsx: "⚛️", tsx: "⚛️", json: "📦",
  md: "📝", html: "🌐", css: "🎨", scss: "🎨", less: "🎨",
  java: "☕", go: "🐹", rs: "🦀", rb: "💎", php: "🐘", cs: "🟩",
  sql: "🗄", yml: "⚙️", yaml: "⚙️", xml: "📰", sh: "🐚",
  txt: "📄", log: "📄", csv: "📊", vue: "💚", c: "🔧", h: "🔧",
  cpp: "🔧", hpp: "🔧", dart: "🎯", swift: "🕊", kt: "🟪",
};
const ICON_DIR = "📁", ICON_FILE = "📄";

function extOf(path) {
  const i = path.lastIndexOf(".");
  return i >= 0 ? path.slice(i + 1).toLowerCase() : "";
}
function langOf(path) {
  const ext = extOf(path);
  if (ext === "dockerfile" || path.toLowerCase().endsWith("dockerfile")) return "dockerfile";
  if (path.toLowerCase().endsWith("cmakelists.txt")) return "plaintext";
  const lang = LANG_BY_EXT[ext];
  return lang || "plaintext";
}
function iconOf(node) {
  if (node.type === "dir") return ICON_DIR;
  return EXT_ICON[extOf(node.path)] || ICON_FILE;
}

/* ------------------------------------------------------------------ */
/* state                                                               */
/* ------------------------------------------------------------------ */
const state = {
  root: "",
  tree: null,
  expanded: new Set(),
  activePath: null,
  tabs: new Map(),      // path -> {path, name, model, viewState, baseHash, dirty, encoding, lang}
  order: [],            // tab order (paths)
  quickOpenFiles: null, // cached path list
  saveTimers: new Map(),
};

/* monaco bootstrap
 * Panel build: the boot block already configures paths, registers plugins,
 * and fires "mcp-monaco-ready" once editor.main is loaded AND window.monaco
 * is exposed. Wait for that event (no competing require.config).
 * Web build: fetch-based api() + script-tag loader as before. */
if (window.__PANEL_API__) {
  document.addEventListener("mcp-monaco-ready", () => {
    monaco.editor.defineTheme("zcode-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: { "editor.background": "#1e1e1e" },
    });
    monaco.editor.setTheme("zcode-dark");
    window.editor = monaco.editor.create($("#editor"), {
      model: null,
      theme: "zcode-dark",
      automaticLayout: true,
      fontSize: 14,
      fontLigatures: true,
      minimap: { enabled: true, renderCharacters: false },
      tabSize: 4,
      insertSpaces: true,
      detectIndentation: true,     // VS Code style: learn indent from file
      autoIndent: "advanced",
      formatOnPaste: true,
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: "active", indentation: true },
      renderWhitespace: "selection",
      smoothScrolling: true,
      cursorBlinking: "smooth",
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: true },
    });
    editor.onDidChangeCursorPosition((e) => {
      $("#stCursor").textContent = "行 " + e.position.lineNumber + ", 列 " + e.position.column;
    });
    wireMonacoShortcuts();
    initFirstLoad();
  });
} else {
  require.config({ paths: { vs: "/static/vscode/vs" }});
  require(["vs/editor/editor.main"], () => {
    monaco.editor.defineTheme("zcode-dark", {
      base: "vs-dark",
      inherit: true,
      rules: [],
      colors: { "editor.background": "#1e1e1e" },
    });
    monaco.editor.setTheme("zcode-dark");
    window.editor = monaco.editor.create($("#editor"), {
      model: null,
      theme: "zcode-dark",
      automaticLayout: true,
      fontSize: 14,
      fontLigatures: true,
      minimap: { enabled: true, renderCharacters: false },
      tabSize: 4,
      insertSpaces: true,
      detectIndentation: true,     // VS Code style: learn indent from file
      autoIndent: "advanced",
      formatOnPaste: true,
      bracketPairColorization: { enabled: true },
      guides: { bracketPairs: "active", indentation: true },
      renderWhitespace: "selection",
      smoothScrolling: true,
      cursorBlinking: "smooth",
      scrollBeyondLastLine: false,
      stickyScroll: { enabled: true },
    });
    editor.onDidChangeCursorPosition((e) => {
      $("#stCursor").textContent = "行 " + e.position.lineNumber + ", 列 " + e.position.column;
    });
    wireMonacoShortcuts();
    initFirstLoad();
  });
}

async function initFirstLoad() {
  try {
    const h = await api("health");
    state.root = h.root;
    $("#rootPath").textContent = h.root;
    $("#rootPath").title = h.root;
    $("#stRoot").textContent = h.root;
    await refreshTree();
    setupQuickOpen();
    handleOpenFragment();
  } catch (e) {
    $("#rootPath").textContent = "服务异常: " + e.message;
  }
}

/* deep link: #open=path[:line[:col]] — reveal in tree, open, jump to position */
async function handleOpenFragment() {
  const raw = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (!raw.startsWith("open=")) return;
  let rest = raw.slice(5);
  let line = null, col = null;
  const mm = /^(.*?):(\d+)(?::(\d+))?$/.exec(rest);
  if (mm) { rest = mm[1]; line = parseInt(mm[2], 10); col = mm[3] ? parseInt(mm[3], 10) : null; }
  const path = rest;
  history.replaceState(null, "", location.pathname + location.search);
  try {
    await revealInTree(path);
    await openFile(path);
    if (line) {
      const pos = { lineNumber: line, column: col || 1 };
      editor.revealPositionInCenter(pos);
      editor.setPosition(pos);
    }
    editor.focus();
  } catch (e) {
    toast("打开链接失败: " + e.message, 5000);
  }
}

/* expand ancestor dirs so the file row is visible; toggleDir needs the row
   element for DOM updates, so look it up fresh at every level */
async function revealInTree(path) {
  const dirs = path.split("/").slice(0, -1);
  if (!dirs.length) return;
  const rootRow = document.querySelector('.tree-row[data-path=""]');
  if (rootRow && !state.expanded.has("")) await toggleDir("", rootRow);
  for (let i = 0; i < dirs.length; i++) {
    const dir = dirs.slice(0, i + 1).join("/");
    const row = document.querySelector('.tree-row[data-path="' + CSS.escape(dir) + '"]');
    if (!row) break;
    if (!state.expanded.has(dir)) await toggleDir(dir, row);
  }
}

/* ------------------------------------------------------------------ */
/* file tree                                                           */
/* ------------------------------------------------------------------ */
async function refreshTree() {
  const data = await api("list", { depth: 2 });
  state.tree = data.tree;
  renderTree();
}

function renderTree() {
  const host = $("#fileTree");
  host.innerHTML = "";
  if (!state.tree) return;
  host.appendChild(renderDirNode(state.tree, 0));
}

function renderDirNode(node, depth) {
  const wrap = document.createElement("div");
  wrap.className = "tree-node";
  wrap.appendChild(renderRow(node, depth, true));

  const childrenWrap = document.createElement("div");
  childrenWrap.className = "tree-children" + (state.expanded.has(node.path) ? "" : " collapsed");
  childrenWrap.dataset.path = node.path;
  wrap.appendChild(childrenWrap);

  if (state.expanded.has(node.path)) {
    loadChildrenInto(node.path, childrenWrap, depth + 1);
  }
  return wrap;
}

async function loadChildrenInto(path, container, depth) {
  container.innerHTML = "";
  try {
    let children;
    const cached = container._children;
    if (cached) {
      children = cached;
    } else {
      const data = await api("children", { path });
      children = data.children;
      container._children = children;
    }
    for (const child of children) {
      container.appendChild(child.type === "dir" ? renderDirNode(child, depth) : renderRow(child, depth, false));
    }
  } catch (e) {
    container.innerHTML = '<div class="ol-empty">加载失败: ' + esc(e.message) + "</div>";
  }
}

function renderRow(node, depth, isDir) {
  const row = document.createElement("div");
  row.className = "tree-row" + (node.path === state.activePath ? " active" : "");
  row.dataset.path = node.path;
  row.dataset.type = node.type;
  row.style.paddingLeft = (8 + depth * 14) + "px";
  row.draggable = true;

  const twisty = document.createElement("span");
  twisty.className = "twisty";
  twisty.textContent = isDir ? (state.expanded.has(node.path) ? "▾" : "▸") : "";
  row.appendChild(twisty);

  const icon = document.createElement("span");
  icon.className = "icon";
  icon.textContent = iconOf(node);
  row.appendChild(icon);

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = node.name;
  name.title = node.path;
  row.appendChild(name);

  const actions = document.createElement("span");
  actions.className = "row-actions";
  actions.innerHTML =
    '<button class="icon-btn" data-act="rename" title="重命名 / 移动">✏️</button>' +
    '<button class="icon-btn" data-act="delete" title="删除">🗑</button>';
  row.appendChild(actions);

  row.addEventListener("click", (ev) => {
    if (ev.target.closest(".row-actions")) return;
    if (isDir) toggleDir(node.path, row);
    else openFile(node.path);
  });
  for (const btn of actions.querySelectorAll(".icon-btn")) {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const act = btn.dataset.act;
      if (act === "rename") promptRename(node);
      else if (act === "delete") promptDelete(node);
    });
  }
  row.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    showCtxMenu(ev.clientX, ev.clientY, node);
  });
  row.addEventListener("dragstart", (ev) => {
    ev.dataTransfer.setData("text/zcode-path", node.path);
    ev.dataTransfer.effectAllowed = "move";
  });
  if (isDir) {
    row.addEventListener("dragover", (ev) => {
      ev.preventDefault();
      row.classList.add("drop-target");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drop-target"));
    row.addEventListener("drop", async (ev) => {
      ev.preventDefault();
      row.classList.remove("drop-target");
      const src = ev.dataTransfer.getData("text/zcode-path");
      if (!src || src === node.path) return;
      const name = src.split("/").pop();
      const target = node.path + "/" + name;
      if (target === src) return;
      try {
        await api("rename", { from: src, to: target });
        await refreshTree();
        toast("已移动: " + name);
      } catch (e) { toast("移动失败: " + e.message, 5000); }
    });
  }
  return row;
}

function rowDepth(rowEl) {
  const px = parseInt(rowEl && rowEl.style.paddingLeft, 10) || 8;
  return Math.max(0, Math.round((px - 8) / 14));
}

async function toggleDir(path, rowEl) {
  if (state.expanded.has(path)) {
    state.expanded.delete(path);
    if (rowEl) {
      rowEl.querySelector(".twisty").textContent = "▸";
      const kids = rowEl.parentElement.querySelector(".tree-children");
      if (kids) kids.classList.add("collapsed");
    }
  } else {
    state.expanded.add(path);
    if (rowEl) {
      rowEl.querySelector(".twisty").textContent = "▾";
      const kids = rowEl.parentElement.querySelector(".tree-children");
      if (kids) {
        kids.classList.remove("collapsed");
        await loadChildrenInto(path, kids, rowDepth(rowEl) + 1);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* tabs & editor                                                       */
/* ------------------------------------------------------------------ */
async function openFile(path) {
  if (state.tabs.has(path)) {
    activateTab(path);
    return;
  }
  try {
    const data = await api("read", { path });
    const lang = langOf(path);
    const model = monaco.editor.createModel(data.content, lang,
      monaco.Uri.parse("inmemory://" + encodeURI(path)));
    const tab = {
      path, name: path.split("/").pop(),
      model, viewState: null,
      baseHash: data.hash, dirty: false, encoding: data.encoding, lang,
    };
    model.onDidChangeContent(() => {
      if (tab._loading) return;
      setDirty(tab, true);
      scheduleLint(tab);
    });
    state.tabs.set(path, tab);
    state.order.push(path);
    renderTabs();
    activateTab(path);
  } catch (e) {
    toast("打开失败: " + e.message, 5000);
  }
}

function activateTab(path) {
  const tab = state.tabs.get(path);
  if (!tab) return;
  state.activePath = path;
  if (editor.getModel() !== tab.model) {
    editor.setModel(tab.model);
  }
  if (tab.viewState) editor.restoreViewState(tab.viewState);
  editor.focus();
  $("#welcome").classList.add("hidden");
  renderTabs();
  updateStatus(tab);
  runLint(tab);
  updateOutline(tab);
  markTreeActive(path);
}

function renderTabs() {
  const host = $("#tabs");
  host.innerHTML = "";
  for (const path of state.order) {
    const tab = state.tabs.get(path);
    if (!tab) continue;
    const el = document.createElement("div");
    el.className = "tab" + (path === state.activePath ? " active" : "") + (tab.dirty ? " dirty" : "");
    el.dataset.path = path;
    el.innerHTML =
      '<span class="t-icon">' + iconOf({ type: "file", path }) + "</span>" +
      '<span class="t-name">' + esc(tab.name) + "</span>" +
      '<button class="t-close" title="关闭">✕</button>';
    el.addEventListener("click", (ev) => {
      if (ev.target.closest(".t-close")) { closeTab(path); return; }
      activateTab(path);
    });
    el.addEventListener("auxclick", (ev) => { if (ev.button === 1) closeTab(path); });
    host.appendChild(el);
  }
  const dirtyCount = [...state.tabs.values()].filter((t) => t.dirty).length;
  $("#stDirty").textContent = dirtyCount ? ("● " + dirtyCount + " 个未保存") : "";
  $("#btnSave").disabled = !state.activePath;
}

function setDirty(tab, dirty) {
  if (tab.dirty !== dirty) {
    tab.dirty = dirty;
    renderTabs();
  } else {
    const el = document.querySelector('.tab[data-path="' + CSS.escape(tab.path) + '"]');
    if (el) el.classList.toggle("dirty", dirty);
  }
  const dirtyCount = [...state.tabs.values()].filter((t) => t.dirty).length;
  $("#stDirty").textContent = dirtyCount ? ("● " + dirtyCount + " 个未保存") : "";
}

async function closeTab(path, force) {
  const tab = state.tabs.get(path);
  if (!tab) return;
  if (tab.dirty && !force) {
    if (!(await askConfirm("「" + tab.name + "」有未保存修改,关闭将丢弃。确定关闭?", { okText: "关闭" }))) return;
  }
  clearTimeout(state.saveTimers.get(path));
  state.tabs.delete(path);
  state.order = state.order.filter((p) => p !== path);
  tab.model.dispose();
  if (state.activePath === path) {
    state.activePath = null;
    if (state.order.length) activateTab(state.order[state.order.length - 1]);
    else {
      editor.setModel(null);
      $("#welcome").classList.remove("hidden");
      renderTabs();
      $("#stLang").textContent = "";
      $("#stCursor").textContent = "行 1, 列 1";
      $("#outline").innerHTML = "";
      setProblems([]);
    }
  } else {
    renderTabs();
  }
}

async function saveTab(tab) {
  if (!tab) return;
  try {
    const content = tab.model.getValue();
    const res = await api("save", {
      path: tab.path, content,
      baseHash: tab.baseHash, encoding: tab.encoding,
    });
    tab.baseHash = res.hash;
    setDirty(tab, false);
    updateStatus(tab);
  } catch (e) {
    if (e.message.includes("已被外部修改")) {
      if (await askConfirm(e.message + "\n\n确定用编辑器内容覆盖外部修改?", { title: "保存冲突", okText: "覆盖" })) {
        const res = await api("save", { path: tab.path, content: tab.model.getValue(), encoding: tab.encoding });
        tab.baseHash = res.hash;
        setDirty(tab, false);
        toast("已覆盖外部修改并保存");
      }
    } else {
      toast("保存失败: " + e.message, 5000);
    }
  }
}

async function saveAll() {
  for (const tab of state.tabs.values()) {
    if (tab.dirty) await saveTab(tab);
  }
  toast("全部已保存");
}

/* auto refresh tab bar on external change check is manual: Ctrl+Alt+R reload */
async function reloadActive() {
  const tab = state.tabs.get(state.activePath);
  if (!tab) return;
  if (tab.dirty && !(await askConfirm("放弃未保存修改并重新加载?", { okText: "重新加载" }))) return;
  const data = await api("read", { path: tab.path });
  tab._loading = true;
  tab.model.setValue(data.content);
  tab._loading = false;
  tab.baseHash = data.hash;
  setDirty(tab, false);
  toast("已重新加载");
}

/* ------------------------------------------------------------------ */
/* lint (JSON + basic heuristics)                                      */
/* ------------------------------------------------------------------ */
function scheduleLint(tab) {
  clearTimeout(tab._lintTimer);
  tab._lintTimer = setTimeout(() => runLint(tab), 400);
}

function runLint(tab) {
  if (!tab) return;
  const markers = [];
  const lang = tab.model.getLanguageId();
  if (lang === "json") {
    try {
      JSON.parse(tab.model.getValue());
    } catch (e) {
      const m = /position (\d+)/.exec(e.message);
      let pos = tab.model.getPositionAt(m ? Number(m[1]) : 0);
      markers.push({
        severity: monaco.MarkerSeverity.Error,
        message: "JSON 语法错误: " + e.message,
        startLineNumber: pos.lineNumber, startColumn: pos.column,
        endLineNumber: pos.lineNumber, endColumn: pos.column + 1,
        source: "json",
      });
    }
  } else if (lang === "css" || lang === "scss" || lang === "less") {
    // brace balance check
    const text = tab.model.getValue();
    let depth = 0, line = 1, firstNeg = null;
    for (const ch of text) {
      if (ch === "\n") line++;
      else if (ch === "{") depth++;
      else if (ch === "}") { depth--; if (depth < 0 && !firstNeg) firstNeg = line; }
    }
    if (firstNeg) {
      markers.push({
        severity: monaco.MarkerSeverity.Error,
        message: "多余的 }", startLineNumber: firstNeg, startColumn: 1,
        endLineNumber: firstNeg, endColumn: 2, source: "brackets",
      });
    } else if (depth > 0) {
      markers.push({
        severity: monaco.MarkerSeverity.Warning,
        message: "缺少 " + depth + " 个 }",
        startLineNumber: line, startColumn: 1,
        endLineNumber: line, endColumn: 2, source: "brackets",
      });
    }
  }
  monaco.editor.setModelMarkers(tab.model, "zcode-lint", markers);
  const rows = markers.map((m) => ({
    path: tab.path, line: m.startLineNumber, col: m.startColumn,
    message: m.message, source: m.source,
    severity: m.severity === monaco.MarkerSeverity.Error ? "error" : "warning",
  }));
  setProblems(rows);
}

function setProblems(rows) {
  const list = $("#problemsList");
  const nErr = rows.filter((r) => r.severity === "error").length;
  const nWarn = rows.length - nErr;
  $("#problemsCount").textContent =
    "问题: " + rows.length + (rows.length ? " (" + nErr + " 错误, " + nWarn + " 警告)" : "");
  list.innerHTML = "";
  for (const r of rows) {
    const el = document.createElement("div");
    el.className = "pb-item";
    el.innerHTML =
      '<span class="sev">' + (r.severity === "error" ? "⛔" : "⚠️") + "</span>" +
      "<span>" + esc(r.message) + "</span>" +
      '<span class="src">' + esc(r.path) + ":" + r.line + ":" + r.col + "</span>";
    el.addEventListener("click", () => {
      openFile(r.path).then(() => {
        const tab = state.tabs.get(r.path);
        if (tab) {
          editor.revealLineInCenter(r.line);
          editor.setPosition({ lineNumber: r.line, column: r.col });
          editor.focus();
        }
      });
    });
    list.appendChild(el);
  }
}

/* ------------------------------------------------------------------ */
/* outline (simple symbol scan)                                        */
/* ------------------------------------------------------------------ */
const OUTLINE_PATTERNS = [
  { kind: "def", rx: /^\s*def\s+([A-Za-z_]\w*)/, label: "def" },
  { kind: "class", rx: /^\s*class\s+([A-Za-z_]\w*)/, label: "class" },
  { kind: "func", rx: /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/, label: "fn" },
  { kind: "var", rx: /^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/, label: "let" },
  { kind: "head", rx: /^(#{1,3})\s+(.+)/, label: "md" },
];

function updateOutline(tab) {
  const host = $("#outline");
  host.innerHTML = "";
  if (!tab) return;
  const lang = tab.model.getLanguageId();
  const lines = tab.model.getLinesContent();
  let count = 0;
  lines.forEach((line, i) => {
    for (const p of OUTLINE_PATTERNS) {
      if (p.label === "md" && lang !== "markdown") continue;
      if (p.label !== "md" && lang === "markdown") continue;
      const m = p.rx.exec(line);
      if (m) {
        count++;
        const el = document.createElement("div");
        el.className = "ol-item";
        el.innerHTML = '<span class="kind">' + p.label + "</span><span>" +
          esc(p.label === "md" ? m[2] : m[1]) + "</span>";
        el.addEventListener("click", () => {
          editor.revealLineInCenter(i + 1);
          editor.setPosition({ lineNumber: i + 1, column: 1 });
          editor.focus();
        });
        host.appendChild(el);
        break;
      }
    }
  });
  if (!count) host.innerHTML = '<div class="ol-empty">当前文件无可识别符号</div>';
}

/* ------------------------------------------------------------------ */
/* global search                                                       */
/* ------------------------------------------------------------------ */
async function doSearch() {
  const q = $("#searchQuery").value.trim();
  if (!q) return;
  const btn = $("#btnSearch");
  btn.disabled = true;
  btn.textContent = "搜索中…";
  try {
    const res = await api("search", {
      query: q,
      caseSensitive: $("#searchCase").checked,
      isRegex: $("#searchRegex").checked,
      include: $("#searchInclude").value.trim(),
      maxResults: 300,
    });
    renderSearchResults(res);
  } catch (e) {
    $("#searchResults").innerHTML = '<div class="ol-empty">' + esc(e.message) + "</div>";
  } finally {
    btn.disabled = false;
    btn.textContent = "搜索";
  }
}

function renderSearchResults(res) {
  const host = $("#searchResults");
  host.innerHTML = "";
  if (!res.results.length) {
    host.innerHTML = '<div class="ol-empty">无匹配结果</div>';
    return;
  }
  const byFile = new Map();
  for (const r of res.results) {
    if (!byFile.has(r.path)) byFile.set(r.path, []);
    byFile.get(r.path).push(r);
  }
  for (const [path, items] of byFile) {
    const head = document.createElement("div");
    head.className = "sr-file";
    head.innerHTML = iconOf({ type: "file", path }) + " <b>" + esc(path) + "</b> (" + items.length + ")";
    host.appendChild(head);
    for (const item of items) {
      const el = document.createElement("div");
      el.className = "sr-item";
      const before = item.lineText.slice(0, item.matchStart);
      const match = item.lineText.slice(item.matchStart, item.matchEnd);
      const after = item.lineText.slice(item.matchEnd);
      el.innerHTML = '<span class="ln">' + item.line + "</span><span>" +
        esc(before) + "<mark>" + esc(match) + "</mark>" + esc(after) + "</span>";
      el.addEventListener("click", () => {
        openFile(path).then(() => {
          editor.revealLineInCenter(item.line);
          editor.setPosition({ lineNumber: item.line, column: item.matchStart + 1 });
          editor.focus();
        });
      });
      host.appendChild(el);
    }
  }
}

/* ------------------------------------------------------------------ */
/* quick open (Ctrl+P)                                                 */
/* ------------------------------------------------------------------ */
async function setupQuickOpen() {
  const overlay = $("#quickOpen");
  const input = $("#qoInput");
  const list = $("#qoList");
  let sel = 0, items = [];

  function render() {
    list.innerHTML = "";
    items.slice(0, 50).forEach((it, i) => {
      const el = document.createElement("div");
      el.className = "qo-item" + (i === sel ? " sel" : "");
      el.innerHTML = '<span class="qo-name">' + iconOf({ type: "file", path: it }) + " " +
        esc(it.split("/").pop()) + '</span><span class="qo-dir">' + esc(it) + "</span>";
      el.addEventListener("click", () => pick(it));
      list.appendChild(el);
    });
    if (!items.length) list.innerHTML = '<div class="qo-empty">无匹配文件</div>';
  }

  async function ensureFiles() {
    if (!state.quickOpenFiles) {
      try {
        const res = await api("quickopen");
        state.quickOpenFiles = res.files;
      } catch (e) {
        state.quickOpenFiles = [];
      }
    }
  }

  function filter() {
    const q = input.value.toLowerCase().replace(/\s/g, "");
    const files = state.quickOpenFiles || [];
    if (!q) { items = files.slice(0, 100); return; }
    items = [];
    for (const f of files) {
      const name = f.split("/").pop().toLowerCase();
      const path = f.toLowerCase();
      let ni = 0, pi = 0;
      // subsequence match: name chars in order, then path chars in order
      for (const ch of name) {
        ni = path.indexOf(ch, ni);
        if (ni < 0) break;
        ni++;
      }
      if (ni >= 0) {
        for (const ch of q) {
          pi = path.indexOf(ch, pi);
          if (pi < 0) break;
          pi++;
        }
        if (pi >= 0) items.push(f);
      }
      if (items.length > 400) break;
    }
    // prefer basename matches
    items.sort((a, b) => {
      const an = a.split("/").pop().toLowerCase().startsWith(q) ? 0 : 1;
      const bn = b.split("/").pop().toLowerCase().startsWith(q) ? 0 : 1;
      return an - bn || a.length - b.length;
    });
  }

  async function open() {
    await ensureFiles();
    filter();
    sel = 0;
    render();
    overlay.classList.remove("hidden");
    input.value = "";
    input.focus();
  }

  function pick(path) {
    overlay.classList.add("hidden");
    openFile(path);
  }

  input.addEventListener("input", () => { filter(); sel = 0; render(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { sel = Math.min(sel + 1, Math.min(items.length, 50) - 1); render(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { sel = Math.max(sel - 1, 0); render(); e.preventDefault(); }
    else if (e.key === "Enter") { if (items.length) pick(items[sel]); }
    else if (e.key === "Escape") overlay.classList.add("hidden");
  });
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay || e.target === list) overlay.classList.add("hidden");
  });
  state._quickOpenOpen = open;
}

/* ------------------------------------------------------------------ */
/* context menu                                                        */
/* ------------------------------------------------------------------ */
function showCtxMenu(x, y, node) {
  const menu = $("#ctxMenu");
  const items = [];
  if (node.type === "dir") {
    items.push({ label: "新建文件", act: () => promptNew("file", node.path) });
    items.push({ label: "新建文件夹", act: () => promptNew("folder", node.path) });
    items.push({ sep: true });
    if (node.path) {
      items.push({ label: "在此目录打开终端(复制路径)", act: () => { navigator.clipboard.writeText(state.root + "/" + node.path); toast("路径已复制"); } });
    }
  } else {
    items.push({ label: "打开", act: () => openFile(node.path) });
    items.push({ label: "复制路径", act: () => { navigator.clipboard.writeText(state.root + "/" + node.path); toast("路径已复制"); } });
  }
  if (node.path) {
    items.push({ sep: true });
    items.push({ label: "重命名 / 移动", act: () => promptRename(node) });
    items.push({ label: "删除", danger: true, act: () => promptDelete(node) });
  }
  menu.innerHTML = "";
  for (const it of items) {
    if (it.sep) {
      const s = document.createElement("div");
      s.className = "ctx-sep";
      menu.appendChild(s);
      continue;
    }
    const el = document.createElement("div");
    el.className = "ctx-item" + (it.danger ? " danger" : "");
    el.textContent = it.label;
    el.addEventListener("click", () => { menu.classList.add("hidden"); it.act(); });
    menu.appendChild(el);
  }
  menu.classList.remove("hidden");
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, window.innerWidth - rect.width - 6) + "px";
  menu.style.top = Math.min(y, window.innerHeight - rect.height - 6) + "px";
}

document.addEventListener("click", (e) => {
  if (!e.target.closest("#ctxMenu")) $("#ctxMenu").classList.add("hidden");
});

/* single modal dialog used by both askInput and askConfirm; rebuilt on every
 * open so no state leaks between invocations (sandboxed iframes have no
 * window.prompt/confirm, so this replaces both) */
function askDialog({ title, message, value, multiline, okText, cancelText, danger }) {
  return new Promise((resolve) => {
    let overlay = document.getElementById("dlgOverlay");
    if (overlay) overlay.remove(); // rebuild from scratch each time
    overlay = document.createElement("div");
    overlay.id = "dlgOverlay";
    const isInput = value !== undefined;
    overlay.innerHTML =
      '<div id="dlgBox">' +
      '<div id="dlgTitle"></div>' +
      (isInput
        ? '<input id="dlgInput" type="text" spellcheck="false">'
        : '<div id="dlgMsg"></div>') +
      '<div id="dlgBtns">' +
      '<button id="dlgCancel" class="btn"></button>' +
      '<button id="dlgOk" class="btn primary"></button>' +
      "</div></div>";
    document.body.appendChild(overlay);
    const box = overlay.querySelector("#dlgBox");
    const done = (val) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(val);
    };
    const ok = () => done(isInput ? overlay.querySelector("#dlgInput").value.trim() : true);
    const cancel = () => done(isInput ? null : false);
    const onKey = (e) => {
      if (!document.getElementById("dlgOverlay")) return;
      if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); ok(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
    };
    overlay.querySelector("#dlgTitle").textContent = title || "";
    if (isInput) {
      const input = overlay.querySelector("#dlgInput");
      input.value = value || "";
    } else {
      const msg = overlay.querySelector("#dlgMsg");
      msg.textContent = message || "";
      if (multiline) msg.style.whiteSpace = "pre-wrap";
    }
    overlay.querySelector("#dlgOk").textContent = okText || "确定";
    const okBtn = overlay.querySelector("#dlgOk");
    if (danger) { okBtn.style.background = "#a1260d"; okBtn.style.borderColor = "#a1260d"; }
    overlay.querySelector("#dlgCancel").textContent = cancelText || "取消";
    overlay.classList.remove("hidden");
    (isInput ? overlay.querySelector("#dlgInput") : okBtn).focus();
    if (isInput) overlay.querySelector("#dlgInput").select();
    overlay.onclick = (e) => { if (!box.contains(e.target)) cancel(); };
    overlay.querySelector("#dlgOk").onclick = ok;
    overlay.querySelector("#dlgCancel").onclick = cancel;
    document.addEventListener("keydown", onKey, true);
  });
}

function askInput(title, value) {
  return askDialog({ title, value });
}

function askConfirm(message, opts = {}) {
  return askDialog({
    title: opts.title || "确认",
    message,
    multiline: true,
    okText: opts.okText || "确定",
    cancelText: opts.cancelText || "取消",
    danger: opts.danger,
  });
}

async function promptNew(kind, dirPath) {
  const base = dirPath ? dirPath + "/" : "";
  const name = await askInput(
    kind === "file" ? "新文件名(可含子目录):" : "新文件夹名:",
    kind === "file" ? "untitled.py" : "新建文件夹",
  );
  if (!name) return;
  try {
    await api(kind === "file" ? "newFile" : "newFolder", { path: base + name });
    await refreshTree();
    if (kind === "file") openFile(base + name);
  } catch (e) { toast("创建失败: " + e.message, 5000); }
}

async function promptRename(node) {
  // default: same directory — plain rename; editing the directory part moves
  // the file/folder (fs_rename handles both)
  const dir = node.path.includes("/") ? node.path.slice(0, node.path.lastIndexOf("/") + 1) : "";
  const target = await askDialog({
    title: "重命名或移动(工作区相对路径)",
    value: node.path,
    okText: "应用",
  });
  if (!target || target === node.path) return;
  try {
    await api("rename", { from: node.path, to: target });
    // refresh open tab if renamed
    if (state.tabs.has(node.path)) {
      const tab = state.tabs.get(node.path);
      clearTimeout(state.saveTimers.get(node.path));
      state.tabs.delete(node.path);
      state.order = state.order.filter((p) => p !== node.path);
      tab.model.dispose();
      state.quickOpenFiles = null;
      await openFile(target);
    }
    state.quickOpenFiles = null;
    await refreshTree();
    toast(target.slice(0, dir.length) === dir && dir ? "已重命名" : "已移动");
  } catch (e) { toast("重命名失败: " + e.message, 5000); }
}

async function promptDelete(node) {
  if (!(await askConfirm("确定删除「" + node.path + "」?" + (node.type === "dir" ? "\n文件夹及其全部内容将被删除!" : ""), { title: "删除", okText: "删除", danger: true }))) return;
  try {
    await api("delete", { path: node.path });
    if (state.tabs.has(node.path)) closeTab(node.path, true);
    // close child tabs of deleted dir
    for (const p of [...state.order]) {
      if (p.startsWith(node.path + "/")) closeTab(p, true);
    }
    state.quickOpenFiles = null;
    await refreshTree();
    toast("已删除");
  } catch (e) { toast("删除失败: " + e.message, 5000); }
}

/* ------------------------------------------------------------------ */
/* status bar                                                          */
/* ------------------------------------------------------------------ */
function updateStatus(tab) {
  if (!tab) return;
  $("#stLang").textContent = tab.lang;
  $("#stEnc").textContent = tab.encoding === "utf-8-sig" ? "UTF-8 BOM" : (tab.encoding || "utf-8").toUpperCase();
}

function markTreeActive(path) {
  document.querySelectorAll(".tree-row.active").forEach((el) => el.classList.remove("active"));
  const row = document.querySelector('.tree-row[data-path="' + CSS.escape(path) + '"]');
  if (row) {
    row.classList.add("active");
    row.scrollIntoView({ block: "nearest" });
  }
}

/* ------------------------------------------------------------------ */
/* shortcuts                                                           */
/* ------------------------------------------------------------------ */
function wireMonacoShortcuts() {
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    const tab = state.tabs.get(state.activePath);
    if (tab) saveTab(tab);
  });
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => {
    if (state._quickOpenOpen) state._quickOpenOpen();
  });
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS, () => saveAll());
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyR, () => reloadActive());
}

document.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "s") {
    e.preventDefault();
    if (e.shiftKey) saveAll();
    else {
      const tab = state.tabs.get(state.activePath);
      if (tab) saveTab(tab);
    }
  } else if (mod && e.key.toLowerCase() === "p" && !e.shiftKey) {
    e.preventDefault();
    if (state._quickOpenOpen) state._quickOpenOpen();
  } else if (mod && e.shiftKey && e.key.toLowerCase() === "f") {
    e.preventDefault();
    switchPane("search");
    $("#searchQuery").focus();
  } else if (mod && e.key.toLowerCase() === "r" && e.altKey) {
    e.preventDefault();
    reloadActive();
  }
});

/* ------------------------------------------------------------------ */
/* sidebar panes & misc wiring                                         */
/* ------------------------------------------------------------------ */
function switchPane(name) {
  document.querySelectorAll(".side-tab").forEach((t) =>
    t.classList.toggle("active", t.dataset.pane === name));
  document.querySelectorAll(".side-pane").forEach((p) =>
    p.classList.toggle("active", p.id === "pane-" + name));
}

document.querySelectorAll(".side-tab").forEach((t) =>
  t.addEventListener("click", () => switchPane(t.dataset.pane)));

$("#btnNewFile").addEventListener("click", () => promptNew("file", ""));
$("#btnNewFolder").addEventListener("click", () => promptNew("folder", ""));
$("#btnRefresh").addEventListener("click", async () => {
  state.quickOpenFiles = null;
  await refreshTree();
  toast("已刷新");
});
$("#btnSave").addEventListener("click", () => {
  const tab = state.tabs.get(state.activePath);
  if (tab) saveTab(tab);
});
$("#btnSaveAll").addEventListener("click", saveAll);
$("#btnSearch").addEventListener("click", doSearch);
$("#searchQuery").addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
$("#problemsToggle").addEventListener("click", () => {
  $("#problemsPanel").classList.toggle("collapsed");
  if (window.editor) editor.layout();
});

/* sidebar resize */
(() => {
  const sb = $("#sidebar"), sp = $("#splitter");
  let dragging = false;
  sp.addEventListener("mousedown", (e) => { dragging = true; e.preventDefault(); });
  document.addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const w = Math.max(180, Math.min(480, e.clientX));
    sb.style.width = w + "px";
    if (window.editor) editor.layout();
  });
  document.addEventListener("mouseup", () => { dragging = false; });
})();

/* beforeunload guard */
window.addEventListener("beforeunload", (e) => {
  if ([...state.tabs.values()].some((t) => t.dirty)) {
    e.preventDefault();
    e.returnValue = "";
  }
});
