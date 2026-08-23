# Google Antigravity CLI — adapter readiness findings

调查日期：2026-08（本机环境，无外网可查，结论基于本机证据与已知信息）

## 结论：暂不实现 Antigravity 适配器

Paperclip 的需求是在「确认它有稳定的非交互 CLI、session resume 和结构化输出」
之前不伪造适配器。当前证据不满足这三个条件，因此只保留调查结果，不写代码。

## 逐项证据

### 1. 非交互 CLI
- 本机没有 `antigravity`/`antigravity-cli` 可执行文件（`which` 无结果）。
- 无公开的稳定「headless / non-interactive」命令行契约（与 `gemini --prompt`、
  `codex exec` 不同——这两个有稳定的 `--output-format json` 式非交互模式）。
- Google 官方未发布类似 `gemini` CLI 的稳定自动化铺面；现有资料多为 IDE
  集成（VS Code 扩展、Google UI），缺乏可脚本化的稳定参数集。

### 2. Session resume
- 未发现任何稳定、文档化的 `--resume <session>` 类参数（对比：
  Gemini CLI `--resume`、Codex、Claude Code `--resume`）。
- UI 内的会话概念不暴露为命令行可跨进程恢复的会话 ID。

### 3. 结构化输出
- 无稳定的 machine-readable 输出模式（JSONL / JSON / stream）文档。
- 交互式 TUI 为主，依赖 ANSI/终端渲染，解析脆弱且易受版本漂移破坏。

## 何时应重新评估
- 官方发布稳定的非交互子命令（如 `--exec` / `--output json`）或 headless API；
- 提供会话 ID 持久化与 `--resume`；
- 出现社区广泛使用的稳定 CLI 封装并被官方认可。

届时可按 `packages/adapters/dsh-local` 的同一外部适配器结构快速实现：
`type = "antigravity_local"`，`createServerAdapter()` 提供服务端
execute/testEnvironment/sessionCodec 与浏览器端 ui-parser。
