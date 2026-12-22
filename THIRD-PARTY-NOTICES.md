# Third-Party Notices

| 组件 | 版本/基线 | 许可证 | 分发方式 |
| :-- | :-- | :-- | :-- |
| OpenCode WebUI（上游 `anomalyco/opencode`） | 2.2.0 源码快照，bun 1.4.4 | MIT | 编译为 `release/deploy/webui/webui-app.bin`；上游 LICENSE 见源码仓库 |
| FinSight 定制面板 / 叠加层 | 本仓库 `webui/`、`overlay/titlebar.tsx` | 随 FinSight | 编译进 `webui-app.bin` / `webui/` |
| OpenCode CLI | v2（安装时由 npm 安装到用户机） | 上游许可 | 不随 ZIP 分发 |
| Python 运行时依赖 | pandas / numpy / pyarrow / duckdb / tushare / requests 等（见 `requirements.lock`） | 各自上游许可（MIT/BSD/Apache 等） | 由 Nuitka Standalone 编译进 `runtime/python/`（随 ZIP 分发）；`requirements.lock` 保留供开发/可选安装 |
| Node.js / Python | 用户机外部运行时 | 各自上游许可 | 不随 ZIP 分发 |
