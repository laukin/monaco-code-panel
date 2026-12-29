/* Panel glue: replaces the web version's HTTP api() with MCP tools/call over
 * the panel bridge, plus startup logic (connect -> workspace root -> tree).
 * app.js provides the UI logic and calls api(action, payload). */
"use strict";

(function () {
  let seq = 1;
  const pendingCalls = new Map(); // id -> {resolve, reject, timer}

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || msg.jsonrpc !== "2.0" || msg.id === undefined) return;
    const p = pendingCalls.get(msg.id);
    if (!p) return;
    pendingCalls.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message || "tool call failed"));
    else p.resolve(msg.result);
  });

  function callTool(tool, args, timeoutMs = 60000) {
    const id = 50000 + (seq++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        reject(new Error("工具调用超时: " + tool));
      }, timeoutMs);
      pendingCalls.set(id, { resolve, reject, timer });
      window.parent.postMessage({
        jsonrpc: "2.0", id,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }, "*");
    });
  }

  function unwrap(res) {
    if (res && res.isError) {
      const txt = res.content && res.content[0] && res.content[0].text;
      throw new Error(txt || "工具执行失败");
    }
    return res && res.structuredContent !== undefined ? res.structuredContent : res;
  }

  /* The host connects plugin MCP servers lazily, and for dev-market plugins it
   * forces "session" isolation (official-market only honors workspace) — so
   * instances get recycled when scopes change. Both surface as transient
   * errors: "connection unavailable" (not connected yet) and AbortError
   * (instance recycled mid-call). Retry through both with backoff. */
  const CONNECT_ERR = /connection is unavailable|connection is no longer|not configured|MCP is disabled|abort/i;
  const RETRY_MS = [500, 1000, 2000, 3000, 4000, 5000, 5000, 5000, 5000, 5000, 8000, 8000, 8000, 8000, 8000];
  let connectBanner = null;

  function showConnectBanner(text, spinning) {
    if (!connectBanner) {
      connectBanner = document.createElement("div");
      connectBanner.id = "connect-banner";
      connectBanner.style.cssText =
        "position:fixed;top:40px;left:50%;transform:translateX(-50%);z-index:400;" +
        "background:#24314a;color:#cfe1ff;border:1px solid #3d5a8a;border-radius:4px;" +
        "padding:6px 16px;font-size:12.5px;box-shadow:0 4px 14px rgba(0,0,0,.4);";
      document.body.appendChild(connectBanner);
    }
    connectBanner.textContent = text;
  }

  function hideConnectBanner() {
    if (connectBanner) { connectBanner.remove(); connectBanner = null; }
  }

  async function callToolWithConnectRetry(tool, args) {
    for (let attempt = 0; attempt < RETRY_MS.length; attempt++) {
      try {
        const r = await callTool(tool, args);
        hideConnectBanner();
        if (window.__onReconnected && attempt > 0) { try { window.__onReconnected(); } catch (e) { /* ui */ } }
        return r;
      } catch (err) {
        const msg = (err && err.message) || "";
        const aborted = (err && err.name === "AbortError") || /abort/i.test(msg);
        if ((!CONNECT_ERR.test(msg) && !aborted) || attempt === RETRY_MS.length - 1) {
          hideConnectBanner();
          throw err;
        }
        showConnectBanner(aborted
          ? "服务实例切换中,正在重试…(第 " + (attempt + 1) + " 次)"
          : "正在连接代码编辑器服务…(第 " + (attempt + 1) + " 次)", true);
        await new Promise((r) => setTimeout(r, RETRY_MS[attempt]));
      }
    }
    throw new Error("unreachable");
  }

  /* Same shape as the web version's api(action, payload) — app.js unchanged. */
  window.__PANEL_API__ = async function api(action, payload = {}) {
    return unwrap(await callToolWithConnectRetry("fs_" + action, payload));
  };

  /* after a transient instance switch succeeded, reload the tree so the UI
   * recovers by itself */
  window.__onReconnected = async function () {
    try { await refreshTree(); } catch (e) { /* next call retries anyway */ }
  };

  /* Startup: connect handshake, then let app.js init run. */
  (async function boot() {
    try {
      await McpPanel.connect();
      const ctx = McpPanel.hostContext || {};
      // workspace root: prefer explicit context fields, then walk common shapes
      const ws = (ctx.workspaceRoot || ctx.workspace ||
        (ctx.hostContext && (ctx.hostContext.workspaceRoot || ctx.hostContext.workspace)) ||
        (McpPanel.hostInfo && McpPanel.hostInfo.workspaceRoot) || "").replace(/\\/g, "/");
      const el = document.getElementById("rootPath");
      if (el && ws) { el.textContent = ws; el.title = ws; }
      document.title = "Code Editor — " + (ws.split("/").pop() || "workspace");
    } catch (e) {
      const el = document.getElementById("rootPath");
      if (el) el.textContent = "面板连接失败: " + e.message;
    }
  })();
})();
