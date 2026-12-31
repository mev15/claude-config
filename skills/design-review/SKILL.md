---
name: design-review
description: "Use before writing code when an architecture, feature, refactor, or bug-fix design proposal needs an independent single-round external review by Claude or Codex. Automatically picks a non-self reviewer (Claude -> Codex, Codex -> Claude, AGY/OpenCode -> Claude by default), checks proposal assumptions against repository code in read-only mode, and lets the host agent revise the design once without multi-round loops. Triggers on 'design review', '方案评审', '设计评审', '审一下方案', '让 claude 审方案', '让 codex 审方案', '/design-review'."
metadata:
  version: "1.2.0"
---

# Design Review

写代码前的单模型、单轮外部方案评审。由当前主控 Agent 起草方案后，自动调用另一个异构外部 Agent（`claude` 或 `codex`）以只读模式结合仓库现行源码挑刺 1 轮；主控对每条反馈回源码独立取证后自行修订方案，并将需要人工权衡的 Trade-off 清晰呈现给用户，**不做多轮往返循环**。

**Announce at start:** "I'm using the design-review skill for a single-round external design review."

## Core Rules (Iron Laws)

1. **自动防自审选型**：
   | 当前主控 Agent | 默认审稿 Agent | 备注 |
   |---|---|---|
   | Claude Code | `codex` | 严禁自审 |
   | Codex CLI | `claude` | 严禁自审 |
   | AGY / OpenCode | `claude` | 用户显式指定“用 Codex 审”时切换为 `codex` |
   - 除非用户明确要求，严禁让当前主控 Agent 审自己起草的方案，也严禁在外部 CLI 失败/超时时静默用内部 subagent 顶替。
2. **尊重默认模型与 Effort**：严禁通过命令行参数覆写 `codex` / `claude` 的默认模型或降低其默认 reasoning effort。
3. **只读隔离与单点查证红线**：
   - 审稿 Agent 只能以只读模式运行（`codex` 用 `-s read-only`，`claude` 用 `--permission-mode plan --disallowedTools Edit,Write,NotebookEdit`），严禁修改仓库文件；若在 git 仓库内，主控在调用前后对照 `git status --short` 确认零改动。
   - 仅允许静态源码 / `git` 阅读与针对方案明确涉及对象的**秒级单点只读核验**（如单个合约/地址的 `cast call`），**严禁**全量扫链、批量遍历重算脚本、运行构建/测试套件（如 `cargo test` / `npm test`）或任何预计耗时超过 30 秒的重型命令。
4. **单轮即止（防越审越胖）**：只跑 1 轮外部评审，不进入多轮 re-review 循环；审稿 prompt 强制包含 **YAGNI / 复杂度约束**，抑制过度设计。
5. **主控独立取证，权衡不越权**：主控必须回到源码核实每条硬伤的真伪，绝不盲从误报；客观硬伤与无争议简化由主控直接修订方案，涉及业务范围、接口方向或收益/风险取舍的 Trade-off 若无严格占优解，须列出选项交用户拍板。

## The Process

```text
建独占目录 & 写 proposal.md（含目标 / 约束 / 人类已确认 Non-Goals / 拟议简化假设 / 方案）
  ↓
单次只读调用外部 Agent（claude 或 codex，1 轮；遇可重试异常自动原地重试 1 次）
  ↓
主控读 review.md → 回源码逐条核验 → 修订方案 / 过滤误报 / 提炼待拍板 Trade-off
  ↓
对话交付「评审处置摘要 + 调整后的最终方案」（结束，不循环）
```

### Step 1: Prepare Isolated Proposal Context

每次评审创建随机独占目录（权限 `0700`，避免同机并发会话互相覆盖）：

```bash
mkdir -p -m 0700 /tmp/design-review
REVIEW_DIR=$(mktemp -d "/tmp/design-review/$(basename "$PWD")-$(date +%Y%m%d-%H%M%S)-XXXXXX")
chmod 0700 "$REVIEW_DIR" && echo "$REVIEW_DIR"
```

记住展开后的 `$REVIEW_DIR` 绝对路径（写进 prompt 给外部 reviewer 的路径必须全部展开）。

将待评审方案写入 `$REVIEW_DIR/proposal.md`（若方案参考了外部文档、日志片段或现成草稿，可一并复制到 `$REVIEW_DIR/context/`）。`$REVIEW_DIR/proposal.md` 应简洁包含以下结构——**严格区分「人类已确认的 Non-Goals」与「提案者拟议的简化假设与范围边界」**，绝不把未经人类明确拍板的单方面范围裁切写入 `## 3`：

```markdown
# <方案标题>

## 1. 背景与目标
- 要解决的核心问题与验收标准

## 2. 硬约束与项目红线
- 必须遵守的架构不变量、兼容性/性能/安全底线、依赖约束

## 3. 人类已确认的 Non-Goals（须附用户原话/Issue 链接；无则填 None）
- 仅限写入附有明确人类确认依据（用户原话、Issue/评论链接、显式审批记录或仓库既有架构文档）的排除项；无人类确认时填 `None`

## 3b. 提案者拟议的简化假设与范围边界（待审稿人重点挑战）
- 凡提案者自行引入的简化假设、静态列表/白名单、阈值/步频、过滤或跳过分支及拟议排除范围，均列于此处接受审稿人核验与挑战

## 4. 拟定方案（及备选）
- 核心数据流 / 状态机 / 接口与数据结构变更
- 拟改动文件与模块边界
- 失败处理、回滚与验证策略
- （如有）已知备选方案与当前倾向理由
```

### Step 2: Single-Round Read-Only External Review

将完整审查 prompt 写入 `$REVIEW_DIR/prompt.txt`（将 `<REVIEW_DIR>` 替换为展开后的绝对路径）：

```text
你是一名独立的高级架构与方案评审专家。请对以下技术设计方案进行客观、务实的单轮只读评审。
严禁修改任何文件，只输出评审报告。

- 方案文档（绝对路径）：<REVIEW_DIR>/proposal.md
- 补充上下文目录（如有）：<REVIEW_DIR>/context/

工具与查证红线（严格执行，避免超时）：
- **必须查证**：回当前仓库源码核验方案引用的文件路径、结构体/接口签名、调用链、并发模型、已有通用能力与隐藏约束，禁止纸上谈兵。
- **允许**：读取仓库源码 / `git` 历史，以及针对方案明确涉及的个别对象做秒级单点只读核验（如单个合约地址的 `cast call`）。
- **严禁**：全量扫链、批量遍历全量数据的重算脚本、执行构建或测试套件（如 `cargo test` / `npm test`），或任何预计耗时超过 30 秒的重型命令。

评审纪律（保持高信噪比）：
- 仅尊重 `## 3` 中**附有人类明确确认依据**的 `Non-Goals` 与 `## 2` 中的硬约束，不要针对人类已确认排除的范围重复挑刺。
- **主动挑战 `## 3b`**：对 `## 3b` 中提案者拟议的简化假设、静态列表、阈值、跳过分支与范围边界，必须回到仓库源码与业务语义主动核查是否存在以偏概全、误杀有效场景、遗漏主路径或违反项目红线；若发现未经人类授权的实质性范围收窄或潜在缺陷，直接写入 `Hard Flaws` 或 `Trade-offs` 交人类拍板。
- 严守 YAGNI：同等正确性下优先简单方案；禁止以“未来可能扩展”为由建议增加抽象层、通用框架或重型状态机。
- 严重度标尺：`Blocker` / `Major` 必须基于当前仓库真实生产路径与具体源码证据，不得把脱离生产调用入口的假想极端窗口标为硬伤。

请严格按以下三个分区输出报告（某区无内容时明确写 `None`，不要凑数）：

## 1. Hard Flaws（客观硬伤）
每条包含：
- **ID**: H1 / H2 ...
- **Severity**: Blocker（方案不可行 / 必现缺陷 / 违背红线 / 数据损坏或不可回滚）| Major（真实生产路径下的重要边界、并发、状态机、错误恢复或安全漏洞）
- **Basis**: 引用的具体仓库 `file:line` 或明确逻辑反例
- **Issue**: 一句话说明硬伤根因
- **Fix Direction**: 最小侵入度的修正方向

## 2. Simplifications（可简化 / 反过度设计）
每条包含：
- **ID**: S1 / S2 ...
- **Current Proposal**: 方案中可简化的设计点
- **Simpler Alternative**: 同等正确性下更简单、侵入度更低的替代方案（附仓库已有可复用能力 `file:line`，如有）

## 3. Trade-offs（需人类拍板的取舍）
仅列出无客观对错、涉及范围/接口/架构方向或收益风险权衡的问题：
- **ID**: T1 / T2 ...
- **Decision Point**: 需要决定的取舍点
- **Options & Trade-offs**: 备选方向与各自核心利弊
```

若当前目录在 git 仓库内，先记录调用前的 `git status --short` 作为基线，再按选定的外部 Agent 执行单次只读调用（Bash 超时设为 **600 秒 / 10 分钟**）：

**使用 Claude：**

```bash
OPENVIKING_AUTO_CAPTURE=0 claude -p \
  --permission-mode plan \
  --disallowedTools Edit,Write,NotebookEdit \
  --add-dir "$REVIEW_DIR" \
  < "$REVIEW_DIR/prompt.txt" \
  > "$REVIEW_DIR/review.md"
```

**使用 Codex：**

```bash
OPENVIKING_AUTO_CAPTURE=0 codex exec \
  -s read-only \
  --skip-git-repo-check \
  -o "$REVIEW_DIR/review.md" \
  - < "$REVIEW_DIR/prompt.txt"
```

> 注：保留默认本地会话落盘（不加 `--ephemeral` / `--no-session-persistence`），以便本地 Token 用量统计工具完整采集外部方案评审消耗；前置 `OPENVIKING_AUTO_CAPTURE=0` 避免外部只读审稿子会话触发宿主记忆插件自动入库。

执行完成后检查：
1. 若在 git 仓库内，先跑一次 `git status --short` 与基线对比，确认工作区零改动；若有意外改动**立即停止并汇报用户**（严禁重试）。
2. 检查命令退出码为 `0` 且 `$REVIEW_DIR/review.md` 非空；
   - 若外部 CLI 返回非 0 退出码、遇 429 限流、超时或 `$REVIEW_DIR/review.md` 为空（且工作区确认零改动、非命令不存在/本地凭证缺失等确定性不可恢复错误）：将首次失败产物备份为 `$REVIEW_DIR/review.attempt1.md`（及对应 stderr 日志 `$REVIEW_DIR/review.attempt1.stderr`），随后**强制原地自动重试同一外部 CLI 1 次**；
   - 若重试后仍失败，**直接停止并向用户报错**（附两轮错误详情），**绝不切换替补模型、自审或用内部 subagent 顶替**。
3. 重试完成后（若触发了重试），再次核对 `git status --short` 确认工作区零改动。

### Step 3: Host Verification, Revision & Delivery

读取 `$REVIEW_DIR/review.md`，主控**逐条回到仓库源码核验**，再做分流处理：

1. **Hard Flaws（`H*`）**：
   - 源码核实成立（真实生产路径可达、前提冲突或真实边界漏洞）→ **采纳并直接修订方案**；
   - 源码反证不成立、脱离生产调用路径或撞上 `## 3` 中**人类已确认的 `Non-Goals`** → **跳过并记明 `file:line` 或人类确认依据**（严禁以 `## 3b` 中提案者自拟的简化假设/范围边界跳过外审有效发现）。
2. **Simplifications（`S*`）**：
   - 核实不损正确性且确实更简洁 → **采纳并简化方案**；
   - 遗漏关键约束导致简化不成立 → **跳过并说明原因**。
3. **Trade-offs（`T*`）**：
   - 有严格占优解 → 主控直接采纳并说明理由；
   - 无严格占优解（涉及业务取舍、核心结构体/接口方向或范围变化）→ **保留为待拍板决策点**，绝不静默折中。
4. **反过度补丁**：修正硬伤时保持最小侵入度，不要为了迎合边缘假设堆砌复杂状态机或抽象层。

完成后将修订版方案保存到 `$REVIEW_DIR/proposal-final.md`（若原方案本身是仓库内/指定路径的文档，则按用户意图同步更新或等待确认后更新），并在对话中直接交付以下格式汇报（不跑第 2 轮）：

```markdown
## Design Review 汇总（外部审稿：<claude | codex>）

| ID | 类别 | 评审要点 | 处置 | 核验依据 / 处理说明 |
|---|---|---|---|---|
| H1 | Hard Flaw (Blocker) | ... | ✅ 已采纳修订 | `src/foo.rs:42` 确实未暴露该接口，已改为... |
| H2 | Hard Flaw (Major) | ... | 🚫 误报跳过 | `src/bar.rs:88` 入口单线程独占，无并发写路径 |
| S1 | Simplification | ... | ✅ 已采纳简化 | 复用现有 `src/common.rs:15`，移除新增适配层 |
| T1 | Trade-off | ... | ⏸️ 待拍板 | 见下方决策点 |

### 调整后的方案
<给出修订后的完整精简方案，或标明关键变更处与文档路径>

### 待拍板决策点（如有）
1. **T1**：<问题 → 备选方案与核心取舍 → 推荐项>
```

## Red Flags

**Never:**
- 让当前主控 Agent 自审自己起草的方案（除非用户显式要求）
- 覆写 `codex` / `claude` 的默认模型或降低默认 reasoning effort
- 外部 CLI 超时、429 或报错时静默降级为内部 subagent 顶替
- 对审稿报告盲从照改（必须回源码核实每条结论）
- 为单轮方案评审开启多轮往返循环，导致方案越审越重
- 在存在重大 Trade-off 分歧时静默替用户拍板
- 使用固定 `/tmp` 路径覆盖并发会话的方案稿或报告

## Troubleshooting

| 问题 | 处理 |
|---|---|
| 外部 CLI 报非 0 退出 / 429 / 超时 / `review.md` 为空 | 确认 `git status --short` 零改动并备份 `review.attempt1.md` / stderr 后，原地自动重试同一外部 CLI 1 次；重试仍失败（或属命令不存在/认证失败）则停止并向用户汇报两轮具体错误，绝不静默切替补模型、自审或用内部 subagent 顶替 |
| 调用连续超过 600 秒超时 | 精简 `$REVIEW_DIR/proposal.md` 或拆分过大方案，并检查是否触发了重型外部命令 |
| `review.md` 格式未按三区分段 | 直接读取原始输出人工整理处置表，必要时汇报原始报错；不凭空编造评审结论 |
| 仓库内有意外文件改动 | 立即停止，运行 `git status` / `git diff` 汇报用户，不继续修订方案 |
