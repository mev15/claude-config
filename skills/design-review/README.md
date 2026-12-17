# design-review

> A lightweight, single-round external design review skill across Claude Code, Codex CLI, AGY, and OpenCode.

写代码前的轻量级外部方案评审 skill：主控 Agent 起草设计方案后，自动选出另一个异构外部 Agent（`codex` 或 `claude`）以只读模式结合仓库源码挑刺 **1 轮**；主控回源码逐条取证后自行修订方案，并将需要人工定夺的 Trade-off 提炼给用户，不跑多轮往返循环。

## 特性

- **多宿主自动防自审**：Claude Code 主控自动调 `codex`，Codex CLI 主控自动调 `claude`，AGY / OpenCode 默认调 `codex`（支持显式指定 `claude`），严禁自审与静默内部替代。
- **单模型、单轮、零脚本依赖**：纯 `SKILL.md` 驱动，无需额外 runner 脚本，也支持非 git 目录评审；只审 1 轮，防止多轮讨论把方案越审越重。
- **基于仓库源码核验 + YAGNI 约束**：要求外部 reviewer 回源码验证方案前提（接口、调用链、并发、已有通用能力），并限制仅做秒级单点只读核验、严禁全量扫链或运行构建测试套件。
- **三区分流输出**：将反馈严格拆分为 `Hard Flaws`（客观硬伤）、`Simplifications`（可简化/反过度设计）与 `Trade-offs`（需人类拍板的取舍），主控自动吸收硬伤与简化、过滤误报、不越权替人拍板业务取舍。
- **独占临时目录隔离**：每次评审在独立的 `/tmp/design-review/...`（`0700`）目录下保存方案稿、prompt 与报告，同机多会话并发互不干扰。

## 依赖

- 已安装并登录外部审稿 CLI 之一（或两者）：
  - [Codex CLI](https://github.com/openai/codex)（`codex exec -s read-only`）
  - [Claude Code](https://docs.anthropic.com/en/docs/claude-code)（`claude -p --permission-mode plan`）

## 安装

本 skill 是 [claude-config](https://github.com/mev15/claude-config) 配置库的一部分，通过仓库根目录的 `install.sh` 统一安装（属于双平台名单，同时软链到 `~/.claude/skills/` 与 `~/.codex/skills/`），或手动软链：

```bash
git clone https://github.com/mev15/claude-config.git
cd claude-config && ./install.sh
```

单装：

```bash
ln -s "$PWD/skills/design-review" ~/.claude/skills/design-review
```

## 使用

在写代码前的方案讨论阶段说 `"design review"`、`"方案评审"`、`"设计评审"`、`"让 codex 审方案"`、`"让 claude 审方案"`，或显式调用：

```text
/design-review
```
