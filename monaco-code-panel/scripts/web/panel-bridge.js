/* Monaco panel bridge: MCP Apps protocol client (reverse-engineered from the
 * official ZCode office panels; protocol version 2026-01-26).
 *
 * Responsibilities:
 *  - JSON-RPC over window.parent postMessage ("*" target origin, like the SDK)
 *  - ui/initialize handshake -> hostCapabilities / hostContext
 *  - ui/notifications/initialized
 *  - handle host->app requests: tools/list (panel tools) + tools/call
 *  - surface state persistence via hostCapabilities.experimental["zcode/surface"].stateKey
 *
 * Exposed as window.McpPanel with .connect(), .hostContext, .onToolResult etc.
 */
"use strict";

(function () {
  const PROTOCOL_VERSION = "2026-01-26";
  const PANEL_NAME = "monaco-code-panel";

  /* ---------- tiny JSON-RPC peers ---------- */
  let nextId = 1;
  const pending = new Map(); // id -> {resolve, reject, timer}

  function sendMessage(msg) {
    window.parent.postMessage(msg, "*");
  }

  function request(method, params, timeoutMs = 30000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("panel request timeout: " + method));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  function notify(method, params) {
    sendMessage({ jsonrpc: "2.0", method, params });
  }

  /* host -> app requests */
  const methodHandlers = new Map(); // method -> async (params, req) => result
  const notificationHandlers = new Map();

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || msg.jsonrpc !== "2.0") return;
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      // response to one of our requests
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method !== undefined && msg.id !== undefined) {
      // host -> app request
      const handler = methodHandlers.get(msg.method);
      if (!handler) {
        sendMessage({
          jsonrpc: "2.0", id: msg.id,
          error: { code: -32601, message: "method not found: " + msg.method },
        });
        return;
      }
      Promise.resolve()
        .then(() => handler(msg.params || {}, msg))
        .then((result) => sendMessage({ jsonrpc: "2.0", id: msg.id, result }))
        .catch((err) => sendMessage({
          jsonrpc: "2.0", id: msg.id,
          error: { code: -32000, message: String(err && err.message || err) },
        }));
      return;
    }
    if (msg.method !== undefined) {
      // notification
      const handler = notificationHandlers.get(msg.method);
      if (handler) handler(msg.params || {});
    }
  });

  /* ---------- panel tools exposed to the host ---------- */
  const panelTools = []; // {name, description, inputSchema, annotations?}

  /* ---------- public API ---------- */
  const McpPanel = {
    hostCapabilities: null,
    hostInfo: null,
    hostContext: null,
    connected: false,
    toolResultListeners: [],   // fn(result, toolName)
    contextListeners: [],

    /** register a tool the HOST may call inside this panel */
    registerTool(def, handler) {
      panelTools.push(def);
      methodHandlers.set("tools/call", async (params) => {
        if (params && params.name === def.name) {
          return await handler(params.arguments || {});
        }
        const other = panelTools.find((t) => t.name === params && params.name);
        throw new Error("no such panel tool");
      });
      // route per-tool properly (multiple registerTool calls):
      const routes = new Map();
      routes.set(def.name, handler);
      methodHandlers.set("tools/call", async (params) => {
        const h = routes.get(params && params.name);
        if (!h) return { isError: true, content: [{ type: "text", text: "no panel tool: " + (params && params.name) }] };
        return await h(params.arguments || {});
      });
      McpPanel._routes = routes;
    },

    /** server tool result pushed by host after a tool with _meta.ui ran */
    onToolResult(fn) { McpPanel.toolResultListeners.push(fn); },
    onHostContext(fn) { McpPanel.contextListeners.push(fn); },

    /** tell the model/user context: injects content into the conversation */
    updateModelContext(content) {
      return notify("ui/update-model-context", { content });
    },

    surfaceState() {
      const exp = McpPanel.hostCapabilities && McpPanel.hostCapabilities.experimental;
      const surf = exp && exp["zcode/surface"];
      return surf || null;
    },

    readSurfaceState() {
      const surf = McpPanel.surfaceState();
      if (!surf || !surf.stateKey) return {};
      try { return JSON.parse(localStorage.getItem(surf.stateKey) || "{}"); }
      catch (e) { return {}; }
    },

    writeSurfaceState(obj) {
      const surf = McpPanel.surfaceState();
      if (!surf || !surf.stateKey) return;
      try { localStorage.setItem(surf.stateKey, JSON.stringify(obj)); } catch (e) { /* quota */ }
    },

    async connect() {
      const result = await request("ui/initialize", {
        appInfo: { name: PANEL_NAME, version: window.MCP_PANEL_VERSION || "0.1.0" },
        appCapabilities: {},
        availableDisplayModes: ["inline", "fullscreen"],
        protocolVersion: PROTOCOL_VERSION,
      });
      McpPanel.hostCapabilities = result && result.hostCapabilities;
      McpPanel.hostInfo = result && result.hostInfo;
      McpPanel.hostContext = result && result.hostContext;
      notify("ui/notifications/initialized", {});
      McpPanel.connected = true;
      return result;
    },
  };

  /* host pushes tool results for ui-attached tools as notifications */
  notificationHandlers.set("ui/notifications/tool-result", (params) => {
    for (const fn of McpPanel.toolResultListeners) {
      try { fn(params, null); } catch (e) { console.error("toolresult listener failed", e); }
    }
  });
  notificationHandlers.set("ui/notifications/tool-input", (params) => { /* ignored */ });
  notificationHandlers.set("ui/notifications/host-context-changed", (params) => {
    McpPanel.hostContext = Object.assign({}, McpPanel.hostContext, params);
    for (const fn of McpPanel.contextListeners) {
      try { fn(params); } catch (e) { /* ignore */ }
    }
  });

  /* tools/list request from host */
  methodHandlers.set("tools/list", async () => ({ tools: panelTools }));

  window.McpPanel = McpPanel;
})();
