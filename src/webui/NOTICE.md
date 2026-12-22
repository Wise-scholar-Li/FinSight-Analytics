# FinSight Custom WebUI Panel · 来源与版本固定

- 面板来源：`opencode-webui-source`（上游 OpenCode Web App，`package.json` version `2.2.0`，分支 `dev`）
- 固定基线 commit：`f09b8b73`（`feat(app): 金融分析台 UI（六入口/90-92设定/报告生成超链接）`）
- 本目录（项目根 `webui/`）：`index.html`、`preset.js`，为项目定制的 FinSight 面板（含独立交付模式：直接对接 Bridge 任务接口）。
- 上游许可：MIT（OpenCode 项目）；Release 仅分发定制面板源码与官方 WebUI 生产编译归档（`webui-app.bin`，无上游开发源码/node_modules）。
- 用途：`release/scripts/build-webui.mjs` 将本面板与 `release/deploy/webui/overlay/titlebar.tsx` 叠加进锁定上游源码后执行官方生产构建；运行时由 `release/deploy/webui/server.mjs` 从 `webui-app.bin` 按需提供 `/finsight/` 与官方 WebUI（`/`）。
