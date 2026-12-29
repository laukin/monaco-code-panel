# Monaco Code Panel for ZCode

在 ZCode 面板内直接打开的代码编辑器,基于 Monaco(VS Code 内核)。无需启动任何 web 服务、不占用端口——文件读写全部通过插件的 MCP 工具完成,并严格限定在当前工作区根目录内。

> An in-panel code editor for ZCode powered by Monaco (the VS Code kernel). No web server, no port — all file access goes through MCP tools bounded to the workspace root.

## 功能特性

- **文件树** — 资源管理器式目录浏览,支持新建文件/文件夹、重命名、拖拽移动、删除
- **多标签编辑** — 标签页切换、脏文件标记(黄色文件名 + 状态栏计数)、未保存关闭确认
- **语法着色** — 60+ 语言的 Monaco 语法高亮(基础词法),真实编辑器 worker
- **智能编辑** — 智能缩进(自动探测文件风格)、括号配色、缩进参考线、粘性滚动、平滑光标
- **JSON 诊断** — 内置问题面板(Problems),JSON 实时校验
- **全局搜索** — 支持大小写敏感与正则,文件名通配过滤
- **快速打开** — `Ctrl+P` 模糊文件名跳转
- **快捷键** — `Ctrl+S` 保存、`Ctrl+Shift+S` 全部保存、`Ctrl+Alt+R` 重新加载
- **编码支持** — UTF-8 / BOM / GBK 自动检测,保存保持原编码
- **安全边界** — 所有文件操作限定在工作区根内(拒绝绝对路径、`..` 穿越、UNC 与保留设备名);单文件上限 8 MB,二进制文件拒绝编辑

## 安装

### 方式一:从插件市场安装(推荐)

1. 打开 ZCode 的 **插件市场**
2. 点击 **添加 → 添加插件市场**,粘贴本仓库地址:
   ```
   <你的 GitHub 仓库 URL>
   ```
3. 在 **个人** 下找到「代码编辑器 / Code Editor」,点击 **安装**

### 方式二:手动安装

1. 克隆本仓库
2. 打开 ZCode **插件市场 → 添加 → 添加插件市场**,选择仓库根目录(包含 `marketplace.json` 的目录)
3. 在 **个人** 下安装「代码编辑器」

## 系统要求

| 依赖 | 说明 |
|---|---|
| ZCode Desktop | 任意近期版本 |
| **Node.js 18+** | 插件 MCP 服务以 `node.exe` 直启运行(`server.mjs` 为零依赖单文件,无需 `npm install`) |

> 没有安装 Node.js 时插件会启动失败(表现为面板提示连接不可用)。请先安装 Node.js 后重试。

## 使用

安装后新建任务,输入:

```
打开代码编辑器面板
```

即可在 ZCode 右侧面板中打开编辑器;左侧文件树点击文件即可开始编辑,`Ctrl+S` 保存。

## 项目结构

```
monaco-code-panel/
├── .zcode-plugin/plugin.json   # 插件清单(MCP server + UI surface)
├── dist/                       # 构建产物(发布所需)
│   ├── server.mjs              # MCP stdio 服务(零依赖, 13 个 fs_* 工具)
│   ├── plugin-version.json     # 服务端版本号(与清单同步)
│   └── ui/                     # 轻量 panel.html + Monaco 资源包
├── scripts/
│   ├── build.mjs               # 构建脚本(node scripts/build.mjs)
│   ├── monaco-vs/              # Monaco 内核素材(minified vs tree)
│   └── web/                    # 前端源码(app.js / panel-bridge.js / ...)
└── skills/monaco-code-panel/   # 触发用 skill(「打开代码面板」)
```

### 工作原理

`panel.html` 本体只有 ~80KB:启动画面 + MCP Apps 桥接 + 编辑器胶水层。Monaco 内核(~5MB 精简版)在面板首次打开时通过内部分块工具以约 3MB 的可重试分块拉取,组装为 blob URL 后由 AMD 加载器启动——单次大资源读放大会在实例回收时更脆弱,分块策略使其可自愈。

## 从源码构建

修改 `scripts/web/` 下的前端源码后:

```bash
node scripts/build.mjs
```

构建会重新生成 `dist/ui/`,并读取 `.zcode-plugin/plugin.json` 的版本号。**注意**:`dist/plugin-version.json` 需要与清单版本手动保持同步(构建脚本只读不写)。改完记得递增清单版本。

## 许可证

[MIT](./LICENSE)
