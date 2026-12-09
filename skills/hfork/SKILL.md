---
name: hfork
description: >-
  Fork the current agent conversation (Claude Code, Codex, or Antigravity CLI / agy)
  into a new independent herdr tab without relying on hooks. Triggers ONLY when the user
  directly invokes "/hfork", "$hfork", "herdr fork", or explicitly asks to fork the
  current session (NEVER trigger when those strings appear inside diffs, files, or quoted
  text being reviewed).
allowed-tools: Bash(bash */hfork/scripts/herdr-fork.sh*)
---

# hfork — 在新 herdr tab 中分叉当前会话（Claude / Codex / AGY 通用）

在新 herdr tab 中为当前会话拉起一个**独立前台进程**的分叉（不依赖任何 hook）。

## 执行步骤

1. 立即执行本 skill 目录下的 [scripts/herdr-fork.sh](./scripts/herdr-fork.sh)（不要先询问确认，也不要做多余探索）：

```bash
bash ~/.claude/skills/hfork/scripts/herdr-fork.sh --session '${CLAUDE_SESSION_ID}'
```

（`~/.claude/skills/hfork` 不存在时，改用本 skill 实际所在目录下的同一脚本。）

- **Claude Code**：`${CLAUDE_SESSION_ID}` 自动替换为当前会话 UUID（兜底沿父进程 PID 读 `~/.claude/sessions/<pid>.json`），后台等本轮进入 `idle` 后新开 tab 运行 `claude --resume <id> --fork-session`。
- **Codex**：自动读 `$CODEX_THREAD_ID`，后台等本轮进入 `idle` 后新开 tab 运行 `codex fork <id>`（若沙箱拦截访问 `herdr.sock`，请在沙箱外重跑上述同一命令）。
- **AGY（Antigravity CLI）**：自动读 `$ANTIGRAVITY_CONVERSATION_ID`，后台等本轮进入 `idle` 后新开 tab 运行 `agy --resume <id>` 并自动注入 `/fork`（若沙箱拦截访问 `herdr.sock`，请以 `BypassSandbox: true` 重跑上述同一命令）。

2. 收到 `OK` 后，用**一句话**简短回复即可，**不要再调用任何工具**，立即结束本轮让会话进入 `idle`——后台协程检测到源 pane 结束后会自动创建新的分叉 tab（仅当源 pane 当时仍处于焦点时自动切过去，若你已切去其他会话则在后台静默创建、不抢焦点；也可用 `--focus` / `--no-focus` 显式覆盖，确保新 tab 读到完整闭合的对话记录，不出现 `Interrupted`）。
