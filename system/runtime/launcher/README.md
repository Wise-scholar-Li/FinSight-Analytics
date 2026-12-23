# system/runtime/launcher/ — opencode 启动器（一键后台启动 / 停止）

> 归属：31-finance 系统运行层 ｜ 建立：2026-11-07 ｜ 版本：**V3 C2**（路径迁入 system/runtime/launcher；安装/卸载归位 release/scripts/launcher-install）
> 定位：**轻量启动器** —— 用 `opencode serve` 一条命令后台起停；默认随包 WebUI 不需要源码构建，`-Ui webui -Source` 才走 `opencode-webui-source` + Vite preview 源码开发模式。
> 与 `release/deploy/webui/` 的关系：`release/deploy/webui/` = 随包 WebUI 宿主/资源/代理线（`server.mjs` + `webui-app.bin` + `preview.config.mjs` + overlay）；本目录 = 启动编排线（唯一启停实现），启动后端 + 前端宿主 + Bridge。
> 所有路径锚 = `$PSScriptRoot` / 项目根上溯 3 级。

---

## 1. 目录

```text
system/runtime/launcher/
├─ start.ps1              # 启动（两种 UI 形态：builtin / webui）
├─ stop.ps1               # 停止（后端 + 前端，PID + 端口双校验）
├─ start-hidden.vbs       # 双击隐藏窗口启动
├─ lib/
│  ├─ ports.ps1           # 随机高位端口探测（IANA 49152–65535）
│  └─ state.ps1           # 实例状态管理（state/instances.json）
├─ state/                 # 运行时（gitignore）
└─ README.md

# 安装/卸载归位（V3 C2）：
# release/scripts/launcher-install/{install-opencode.ps1,uninstall-opencode.ps1,vendor/}
```

---

## 2. 两种 UI 形态（**关键**）

| `-Ui` | 组成 | 打开地址 | 是否需要 CORS | 适用 |
| :--- | :--- | :--- | :--- | :--- |
| `builtin`（默认） | `opencode serve` 自带内嵌 WebUI | `http://127.0.0.1:<随机后端端口>` | ❌ 同源，不需要 | 日常使用、零构建 |
| `webui`（默认随包） | `serve`（后端）+ 随包官方 WebUI 生产归档 `webui-app.bin` + FinSight 面板（`release/deploy/webui/server.mjs` Node 同源宿主）+ `/api` 代理 + Basic 注入；自动启动本机 Bridge | `http://localhost:<随机UI端口>`（`/` 官方 WebUI；标题栏「金融分析台」或 `/finsight/` 面板） | ❌ 同源代理，不需要 | 日常使用官方 OpenCode WebUI + FinSight（无需 Bun/上游源码） |
| `webui -Source`（源码开发） | `serve`（后端）+ `opencode-webui-source/packages/app/dist`（Vite preview）+ `release/deploy/webui/preview.config.mjs`（`/api` 代理 + Basic 注入 + `/bridge` 代理）；首次缺 dist 自动 `bun run build` | `http://localhost:<随机UI端口>`（官方 OpenCode WebUI 源码 UI；用于修改 `opencode-webui-source` 的模型选择/OpenCode 设置等） | ❌ 同源代理，不需要 | 开发/验证官方 OpenCode WebUI 源码（不含生产归档与 FinSight 面板叠加） |

> **为什么不需要 CORS**：官方 UI 生产归档请求走 `location.origin`；`server.mjs` 把 `/api` 与 `/bridge` 同源代理并注入 Basic。源码模式由 `preview.config.mjs` 做同样的同源代理。只有**直连另一个端口**才需要 `--cors` → 用 `-CorsOrigin` 显式传。

---

## 3. 用法

```powershell
$d = "<repo>\system\runtime\launcher"
$inst = "<repo>\release\scripts\launcher-install"

# --- 启动（规范入口；旧 launcher\start.ps1 -Ui webui 已迁至 system\runtime\launcher\）---
powershell -ExecutionPolicy Bypass -File "$d\start.ps1"                    # builtin（内嵌 UI）
powershell -ExecutionPolicy Bypass -File "$d\start.ps1" -Ui webui           # 官方 OpenCode WebUI 生产归档 + FinSight 面板 + Bridge（无需 Bun/上游源码）
powershell -ExecutionPolicy Bypass -File "$d\start.ps1" -Ui webui -Source    # 官方 OpenCode WebUI 源码开发模式（opencode-webui-source + vite preview）
powershell -ExecutionPolicy Bypass -File "$d\start.ps1" -ProbeOnly          # 只起后端 + API 闸门，不登记
powershell -ExecutionPolicy Bypass -File "$d\start.ps1" -CorsOrigin "http://localhost:3000"   # 直连场景
... -NoBrowser / -Status

# 兼容包装（等价于 -Ui webui；内部转调本目录 start.ps1/stop.ps1）：
powershell -ExecutionPolicy Bypass -File "<repo>\release\deploy\webui\start.ps1" -NoBrowser
powershell -ExecutionPolicy Bypass -File "<repo>\release\deploy\webui\stop.ps1" -All

# --- 停止 ---
powershell -File "$d\stop.ps1" -Id 20261107-143000-ab12
powershell -File "$d\stop.ps1" -All

# --- 安装 / 卸载（release 归位） ---
powershell -ExecutionPolicy Bypass -File "$inst\install-opencode.ps1"          # 只打印计划
powershell -ExecutionPolicy Bypass -File "$inst\install-opencode.ps1" -Apply
powershell -ExecutionPolicy Bypass -File "$inst\uninstall-opencode.ps1" -Apply [-PurgeData]

# --- 双击（Windows）---
# start-hidden.vbs → 隐藏窗口 → 后台启动 → 自动开浏览器
```

---

## 4. 端口策略

| 项 | 规则 |
| :--- | :--- |
| 后端 | **49152–65535** 随机 + 位移偏移（IANA 动态/私有段） |
| UI（webui 模式） | **45000–49000** 随机（避开后端段与 4444 旧约定） |
| 黑名单 | 4096/4097/4098/4444/28894/8765/8080/3000/5000/5173 + 已登记端口 |
| 回退 | 随机 20 次失败 → 顺序扫描 |
| 失败 | 无空闲 → **非 0 退出 + 中文原因 + 日志路径** |

---

## 5. 健康闸门（三级 · 逐级证明）

1. **后端页面**：`GET http://127.0.0.1:<P>/` → 200
2. **后端 API**：`GET /api/info`（带 Basic）→ **200 且 Content-Type=application/json、响应含 `version`**（OpenCode v2 API）；HTML 200 / 401 不算通过
3. **代理链路**（webui 模式）：`GET http://localhost:<W>/api/info` → **200 JSON（v2，含 version）** ← 这一条才是「独立 UI 真能连上」的证据

> 只测第 1 条或页面 200 会给出**假阳性**（旧版 1.x 或 HTTP 回退 HTML 200 → UI 显示 "isn't responding"）。

---

## 6. 多实例规则

1. 每次启动 = 新实例（新端口 / 新 PID / 新日志）；
2. `stop.ps1` 按「端口反查真实监听者 + 登记 PID」停止（`vite` 会 spawn 子进程，只杀 wrapper 会漏）；
3. 建议同时 ≤ 2~3 个实例（`opencode serve` 单实例 ≈300 MB）；
4. `builtin` 模式密码由 serve 生成（见日志）；`webui` 模式由脚本生成并注入代理（不落盘）。

---

## 7. vendor/ 来源戳（防双真源漂移）

| 副本 | 真源 | sha256（前 16） |
| :--- | :--- | :--- |
| `install-opencode.ps1` | `06-config/opencode-setup/install-opencode.ps1` | `5B73E6684F161B68` |
| `path-plan.ps1` | `06-config/opencode-setup/path-plan.ps1` | `21A374DA7EB3073F` |
| `uninstall-opencode.ps1` | `06-config/opencode-setup/uninstall-opencode.ps1` | `65475D32A9139867` |

不一致 = 上游已更新 → 重新复制（`Get-FileHash` 对比）。

---

## 8. WebUI 生产归档

- Release 已随包官方 WebUI 编译归档 `release/deploy/webui/webui-app.bin`（版本/commit/哈希见同目录 `webui-build.json`），启动即用，无需源码。
- 源码开发：`start.ps1 -Ui webui -Source`（需 `opencode-webui-source/` 与 Bun 1.4.4；使用 `release/deploy/webui/preview.config.mjs`；首次缺 `packages/app/dist` 自动构建）；修改官方 OpenCode WebUI 的模型选择/OpenCode 设置时应使用此模式或重建归档。
- 重新编译归档：`node release/scripts/build.mjs --webui-src <opencode-webui-source>`（Bun 1.4.4；官方源码 `opencode-webui-source/` 已恢复为 v2.2.0 tag commit `1097e266…`；叠加 `webui/` 面板源码与 `release/deploy/webui/overlay/titlebar.tsx`）。
> （现由 `release/deploy/webui/install.ps1` 打印计划、人工执行）。等 `install-webui.ps1` 落地后再纳入。

---

## 9. 已知限制

1. `builtin` 模式密码由 serve 自行生成，脚本**不解析横幅**（需看日志/终端）；
2. 关闭浏览器 ≠ 停止服务 → 需 `stop.ps1`；
3. 本机 PS 5.1 → 本目录 `.ps1` 一律 **UTF-8 带 BOM**（否则中文被读成 GBK → 语法错误）；
4. 本机 deny 规则拦 `Invoke-WebRequest` / `Start-Process` 等命令 → **AI 会话内**不能代跑，需人工执行或显式授权。

---

## 10. OpenCode v2 CLI 与 WebUI 排障（FIN-V1-P2）

- **WebUI 2.x 需要 OpenCode v2 CLI**（v2 API `/api/info` + `serve`/`service` 子命令）。`start.ps1 -Ui webui` 会按候选顺序解析可用 v2 CLI：
  1. 环境变量 `FINSIGHT_OPENCODE_BIN`（指向 `opencode.exe`）
  2. npm 全局 `@opencode/cli` 的平台二进制（`%APPDATA%\npm\node_modules\@opencode\cli\node_modules\@opencode\cli-windows-x64\bin\opencode.exe` 等）
  3. PATH 中的 `opencode.exe`（旧 1.x / 损坏 shim 会被跳过）
- **常见故障 1：`opencode --version` 报“不是有效的应用程序”** → npm `@opencode/cli` 的 `bin/opencode.exe` 仍是 postinstall 占位脚本（229 字节文本，非 exe）。修复：把平台包里的真实 `opencode.exe` 复制到 `@opencode/cli/bin/opencode.exe`（先备份占位文件），或用 `FINSIGHT_OPENCODE_BIN` 指向真实 exe。
- **常见故障 2：面板/页面能打开但 UI 连不上（isn't responding）** → 后端是旧版 winget `opencode 1.x`（如 1.18.33），`/api/info` 返回 HTML 200。脚本现在会拒绝 v1 并给出明确错误，不再假阳性。
- **单 opencode 服务复用（修复“连接服务器/输入密码”连接屏）**：复用全局 `opencode service`（如 28894）时不再因默认目录为主目录而另起第二个后端；`server.mjs` 自动为 `/api/location` 补 `location[directory]=项目目录`，让桥接与 WebUI 绑定当前项目。复用密码读取失败时不再生成不匹配的新密码，而是改为启动本项目后端。
- **本地傻瓜登录**：启动器打开 WebUI 时自动附带官方 `auth_token`（`base64(opencode:<实例密码>)`，WebUI 启动后自行从地址栏清除；密码不打印、不落盘）；同时代理继续注入 Basic，所以裸地址/书签也能直接进入，不出现登录屏。`server.mjs` 只作为本地桥接与文件网关，后端只保留一个 opencode 服务。
- **本地文件链接**：`server.mjs` 新增只读 `/files/<相对路径>` 网关（限 `data/reports/`、`data/research/`、`analysts/`）；TUI/浏览器链接改用 `http://localhost:<webPort>/files/...`，避免 `file://` 被 OpenCode/浏览器 `openUrl` 拒绝。
- **单实例复用（防 opencode 服务累积）**：`start.ps1 -Ui webui` 先检查 `system/runtime/launcher/state/instances.json` 中本项目已登记的实例；若前端代理 `/api/info` 为 v2 JSON 且 `/api/location` = 当前项目 → **直接复用并打开 UI（0 新进程、约 0s 返回）**；本项目失效/冗余登记实例会被清理（只停本项目自启的后端/前端），不会每次启动新增 opencode 服务。日常只需使用 UI 地址（如 `http://localhost:<webPort>`），内部后端端口仅由代理访问，横幅不再打印后端地址与密码。
- 自检：`powershell -ExecutionPolicy Bypass -File system\runtime\launcher\start.ps1 -Ui webui -SelfTest`；状态 `-Status`；停止 `stop.ps1 -Id <id>`（`Reused-Backend` 实例只停前端，不杀既有服务；停掉 Main-Backend 实例可释放其专属后端内存）。
