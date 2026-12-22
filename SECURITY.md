# Security Policy

## 凭据与数据

- 发行包**不包含**任何 API Key、Token、`.env` 文件、用户研究数据或 `.venv`。
- 用户凭据只保存在本地 `config/secrets/.env`（或系统环境变量 / 本机 OpenCode `auth.json`）。
- 卸载程序不会删除系统级 Node.js / Python / OpenCode CLI 或全局 OpenCode 凭据。
- 安装脚本不会覆盖已有 `.env`、`data/` 或 `.venv`（除显式 `-RebuildPythonEnv` 并经确认）。

## 报告问题

请勿在公开 Issue 中粘贴 API Key、Token、`.env` 内容或研究数据。请通过私有渠道联系作者。
