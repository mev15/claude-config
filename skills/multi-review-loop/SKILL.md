---
name: multi-review-loop
description: "Use when code and/or tests are ready for independent multi-agent blind review. Automatically picks the other 3 external agents (from Claude/Codex/AGY/OpenCode) to blind-review in parallel, de-biased cross-checks missed Critical/Important findings, fixes in a loop, and posts one consolidated round-by-round PR comment. Triggers on 'multi review', '多模型 review', '多 agent review', '会审', '/multi-review-loop'."
metadata:
  version: "1.2.6"
---

# Multi-Review Loop

跨模型多 Agent 独立盲审与修复闭环。根据当前主控 Agent（`claude` / `codex` / `agy` / `opencode`），自动调用**另外 3 个外部 Agent** 使用各自配置的默认模型与 effort 并发只读审查；对漏报的 Critical / Important 做去偏见交叉核实，再由主控回源码硬核取证并终裁修复，全员复审直到通过，最终在 PR 评论一次性归档每轮明细与裁决。

**Announce at start:** "I'm using the multi-review-loop skill for independent multi-agent blind review."

## Core Rules (Iron Laws)

1. **防自审选型**：默认自动排除当前主控 Agent，选用另外 3 个外部 Agent（`claude`、`codex`、`agy`、`opencode` 中除 `--host` 外的 3 个）。主控调用 runner 时必须始终传入 `--host "$HOST"`（即使显式指定 `--reviewers` 也要传 `--host` 以触发防自审校验）。除非用户显式指定单模型（`--reviewers <one>`），禁止只跑 1 个模型。
2. **尊重默认模型与 Effort**：严禁覆写各 reviewer 的默认模型或降低其默认 reasoning effort；实际模型与 effort 由 runner 现场采集并区分来源（`runtime` 运行期确认 vs `config` 配置推断），如实写入 PR 评论。
3. **只读隔离铁律**：
   - Codex 使用原生 `-s read-only` 沙箱；
   - Linux 主机存在可用 `bwrap` 时，runner 自动用 `bwrap --ro-bind` 将目标仓库根目录、`.git` common dir 及 `$REVIEW_DIR` 内核级只读挂载包裹 `claude` / `agy` / `opencode`（并对 `opencode` 注入 `--standalone` 防止工具调用逃逸至宿主机后台守护进程）；
   - 无 `bwrap` 环境（如 macOS 或嵌套沙箱）下，`codex` 与 `claude` 继续以 CLI 只读约束运行，而 `agy` / `opencode` 默认 fail-closed 标记为 `unavailable` 并按最低成功数门禁处理（仅当用户明确传入 `--allow-unsafe-readonly` 时才放行）；
   - 所有平台均由 runner 在前后对 git 仓库身份、`HEAD` 与工作区文件哈希做强快照校验（fail-closed），任何变动立即以退出码 `3` 报错中止；`prepare` 会通过 `.multi-review-session.json` 标识校验目录归属，拒绝在仓库根目录或非空外部目录执行破坏性清理。
   - **会话落盘归档与记忆防污染**：四端外部 reviewer 均保留本地会话落盘（不使用 `--ephemeral` / `--no-session-persistence`），确保本地 Token 用量采集器可完整统计审查消耗；同时 runner 默认向子进程环境注入 `OPENVIKING_AUTO_CAPTURE=0`，防止盲审临时会话触发宿主记忆 Hook 污染长期记忆库。
   - **单点查证边界（禁止全量扫描/重脚本）**：外部 reviewer 仅允许静态源码 / `git` 阅读与针对 diff 涉及对象的**秒级单点只读核验**（如单个合约/区块/交易的 `cast call`、`debug_traceCall` 或窄窗口只读查询），**严禁**执行全量扫链、全历史事件拉取、批量遍历全量合约/市场的重算脚本、运行构建或测试套件（如 `cargo test` / `npm test`），或任何预计耗时超过 30 秒的重型命令；无法通过单点核验覆盖的全量风险，直接基于源码推论标注交由主控取证。
4. **容错底线（单次自动重试 + 至少 2 个成功）与异常可观测**：
   - 单个 reviewer 遇可重试失败（`error` / `429` / `timeout`）时，runner 会在该 reviewer 自身并发分支内先执行 `diffGitSnapshots` 确认工作区零变动、将首次产物备份至 `raw/<prefix>-<agent>.attempt1.*`，再**原地自动重试 1 次**（默认 `--max-retries 1 --retry-delay-ms 3000`，`429` 退避至少 `5000ms`；不可恢复失败如 `sandboxMode === 'unavailable'`、`ENOENT`、磁盘/I/O 错误、非法路径或工作区被改动时**不重试**）。
   - 若 Attempt 2 成功（`ok`），自动自愈并计入成功：不触发 `partial`、`errorsMarkdown` 或 `tg-send` 失败告警，`timing` 在该 Agent 耗时后标注 `(retry 1)`；
   - 若重试 1 次后仍失败，多模型审查下只要其余仍有 ≥2 个成功，**本轮先用其余成功模型降级继续**（`partial: true`），并在 PR 评论对应列明确标注 `⚠️ <原因>` 且在「本轮异常明细」中如实写明两轮失败原因；
   - 若最终成功数 `< 2`（只剩 1 个或 0 个），runner 返回退出码 `2`，**立即报错中止并汇报用户**（绝不静默降级或用内部代理顶替），除非本次明确指定了单模型审查（`--reviewers <one>`）；
   - `review` / `verify` 在重试耗尽后仍存在任意 reviewer 异常（429 / 超时 / error）或工作区改动时，runner 会自动调用本机 `tg-send`（默认 bot）发出报警通知（附两轮失败原因汇总；`tg-send` 缺失或发送失败只打 stderr 警告，不阻断审查；可用 `--no-tg-alert` 或 `MULTI_REVIEW_TG_ALERT=0` 关闭，用 `--tg-bot <name>` 切换 bot）。
5. **默认每轮联合审（`scope=both`）**：
   - 默认每轮同时审查源码与测试，报告拆分为 `Test` 与 `Code` 两区；修复时主控内部遵循「先补/修测试 → 再修源码」，**严禁为让测试通过而放宽断言迁就错代码**。
   - 纯 TDD 阶段（仅写了测试与 case 文档、尚未写实现）或用户明确要求时，使用 `--scope test`（只允许改测试，禁止改源码或跑测试）或 `--scope code`（只允许改源码，禁止改测试）。
6. **主控独立取证，绝不盲从（生产频次门禁 + 反过度补丁 + 反自授豁免铁律）**：对每条发现（无论共识还是独报），主控必须回到源码与调用链核实真伪、区分「本次新引入」与「`origin/main` 既有债」（既有债另建 issue，不阻塞当前 PR）、核查 `Important` 在真实生产入口与运行环境下的可达性与发生频次；对仅靠人工 harness 构造的非生产理论极端窗口，直接驳回或降级备查，严禁为迎合单一 reviewer 反复叠加复杂状态机导致“补丁套补丁”。**反自授豁免铁律**：严禁主控仅凭 PR 正文或代码注释中**无人类明确拍板依据**（例如人类评论链接、显式审批记录或仓库既有架构文档）的 `已确认设计决策` / `Non-Goals` 驳回或降级外部 reviewer 的有效发现；对 `待 Review 重点核验的简化假设` 以及 Agent 自行引入的简化假设、静态白名单、阈值或跳过分支，必须与普通代码同等回源码与业务语义取证核验。

## Runner Location

本 skill 附带零依赖 TypeScript 并发脚本 `scripts/review-runner.ts`（位于本 `SKILL.md` 同级目录下，需 Node ≥ 22.6）：

```bash
RUNNER="<path-to-this-skill>/scripts/review-runner.ts"
RUN_TS="node --experimental-strip-types --no-warnings $RUNNER"
```

根据当前宿主确定 `HOST`：
- Claude Code → `HOST=claude`
- Codex CLI → `HOST=codex`
- Antigravity CLI (AGY) → `HOST=agy`
- OpenCode → `HOST=opencode`

## The Process

```
建独占目录 & 导出 diff
  ↓
Round N:
  Step 1: 并发盲审（另外 3 个外部 Agent，只读 headless）
  Step 2: 根因聚类 → 打包每个 reviewer 漏报的 Critical/Important → 去偏见并发核实 1 次
  Step 3: 主控结合首轮 + 核实意见，回源码硬核取证并终裁（修 / Push back / 既有债建 issue）
  Step 4: 主控修复并 commit，进入 Round N+1 全员 3 reviewer 复审（最多 5 轮）
  ↓
清零或达 5 轮上限 → 一次性发 1 条完整 PR 评论（记录每轮原始明细与裁决）
```

### Step 0: Prepare Isolated Review Context

每次 review 会话必须使用随机独占目录且权限限定为 `0700`（产物文件 `0600`），避免同机并发会话互相覆盖或向其他本地用户泄露源码：

```bash
mkdir -p -m 0700 /tmp/multi-review
REVIEW_DIR=$(mktemp -d "/tmp/multi-review/$(basename "$PWD")-$(git branch --show-current 2>/dev/null | tr '/' '-')-$(date +%Y%m%d-%H%M%S)-XXXXXX")
chmod 0700 "$REVIEW_DIR" && echo "$REVIEW_DIR"
```

记住展开后的 `$REVIEW_DIR` 绝对路径（写进 prompt 给外部 reviewer 的路径必须全部展开）。

**非代码 / 纯文档 Diff 前置跳过检查**（除非用户显式要求审查文档）：先运行 `git diff --name-only <BASE_REF>...HEAD` 检查全部变更文件路径。若变更列表为空，或**所有文件均为纯非代码/文档/素材文件**（如 `.md`、`.mdx`、`.txt`、`.rst`、`.adoc`、`.pdf`、`.png`、`.jpg`、`.jpeg`、`.gif`、`.svg`、`.webp`、`.ico`、`.canvas`、`.excalidraw`，且不包含任何源代码、测试、合约、脚本、SQL、CI/工作流或构建/运行配置），**直接跳过本次多模型审查并结束**——不调用外部 3 个 reviewer、不改代码、不发噪音 PR 评论。

探测本机 4 个 agent 的配置并导出 diff（默认 `--scope both`；若有未提交改动可加 `--include-working-tree`）：

```bash
$RUN_TS detect --host "$HOST"
$RUN_TS prepare \
  --review-dir "$REVIEW_DIR" \
  --base "<BASE_REF>" \
  --head "HEAD" \
  --scope both
```

- 若 `prepare` 输出 `untrackedFiles` 非空，先 `git add -N` 或 commit，避免遗漏新建文件。
- 若 `largeDiffWarning: true`（>3000 行），按模块拆分 diff 分批审查后再汇总。

### Step 1: Concurrent Blind Review (Round N)

将本轮审查 prompt 写入 `$REVIEW_DIR/round-<N>/prompt-blind.txt`。

#### Round 1 盲审 Prompt 模板（`scope=both`；单侧审查时仅保留对应区）

```text
你是一名独立的高级代码与测试审查专家。请对以下 git diff 进行彻底、客观的只读审查。
严禁修改任何文件，只输出审查报告。

工具与查证红线（严格执行，避免超时）：
- **允许**：读取仓库源码 / `git` 历史，以及针对 diff 明确涉及的个别合约/区块/交易做**秒级单点只读接口与状态核验**（如单个地址的只读查询 `cast call` / `debug_traceCall` / 窄窗口 `eth_getLogs`）。
- **严禁**：全量扫链（如拉取全历史事件、扫描全量市场/合约/oracle 列表）、自写脚本批量遍历或重算全量数据、执行构建或测试套件（如 `cargo test` / `npm test`），或任何预计耗时超过 30 秒的重型命令。无法在单点核验内证实的全量假设，直接基于源码推理写明前提与依据，交由主控取证，绝不自行跑批量扫描。

- Diff 文件（展开后的绝对路径）：<REVIEW_DIR>/input.diff
- Case 文档目录（如有）：<REVIEW_DIR>/cases/

请将报告明确分为 `## Test Findings` 和 `## Code Findings` 两区。
每个问题按以下固定字段输出，便于机器与人工聚合：

- **ID**: T1 / C1 ...
- **Severity**: Critical | Important | Minor
- **Origin**: new（本次 diff 引入）| pre-existing（base 分支既有问题）
- **Location**: `path/to/file:line`
- **Root Cause**: 一句话说明根因
- **Trigger & Evidence**: 真实调用入口、触发条件、预估生产发生频次、源码依据与边界输入用例（禁止无依据臆测；必要时直接读取仓库源码核对调用方与不变量）
- **Suggested Fix**: 简明修复方向

定级硬标准（严格执行，禁止将理论极端窗口抬级为 Important）：
- **Critical**：真实生产主路径可触发的崩溃、数据损坏、资金/状态不可逆错乱、服务停摆或状态与权限不变量严重偏差。
- **Important**：必须**同时满足**以下两条——(1) 实质性功能/数据/资源持续泄漏缺陷，或导致核心回归失效的关键测试假阳性；(2) **在仓库真实生产调用路径与运行环境下可达**，且在 `Trigger & Evidence` 中写明真实生产入口及发生频次。以下情形**不得定级为 Important，必须降为 Minor**（或省略）：
  - 仅靠自定义测试 harness 构造出仓库实际不存在的用法（例如生产明确为单实例或仅退出时释放，却假设共享连接多实例并发交错或毫秒级反复启停）；
  - 依赖本仓库实际不使用的回退实现或极罕见多重叠加窗口（如连续异常数千次叠加）。
- **Minor**：低频理论极端窗口、可维护性建议或次要测试增强，不阻塞合并。

审查维度：
- [Test 区] 对照源码变更与 case 文档：核心分支/边界/错误路径是否覆盖、断言是否精确测到真实行为而非 mock、测试隔离性
- [Code 区] 正确性与边界条件、并发/竞态/状态机、错误处理（无静默失败）、类型安全与外部输入校验、状态与权限不变量校验、性能与内存泄漏、架构侵入度与 YAGNI

若某区无问题，明确写 `None`。请保持高信噪比，不要凑数。
```

#### Round 2+ 全员复审 Prompt 模板（范围冻结）

```text
你是一名独立的高级代码与测试审查专家。这是 Round <N> 全员复审（只读，严禁修改任何文件）。
严守工具与查证红线：仅允许源码 / `git` 阅读与针对 diff 涉及对象的秒级单点只读接口与状态核验（如单个地址的只读查询 `cast call` / `debug_traceCall`），**严禁全量扫链、批量遍历全量合约/市场的重算脚本、执行构建/测试套件或任何超过 30 秒的重型命令**；全量假设直接基于源码标注交由主控取证。

- 最新 Diff 文件：<REVIEW_DIR>/input.diff
- 上轮已修复摘要：
<列出上轮认可修复的 ID、位置、commit SHA 与改动概要>
- 上轮已 Push back / 既有债建 Issue 摘要（供参考，勿重复刷同一已驳回论点，除非发现新的源码依据）：
<简列上轮 Push back ID 与源码依据>

本轮复审任务（严格聚焦）：
1. 逐项验证上轮已修复的问题是否修复到位；
2. 检查这些修复本身是否引入了新的回归、边界条件偏差或关键测试假阳性；
3. 若发现此前未暴露的真实 Critical / Important 问题，按相同字段格式报告；**严守 Round 1 定级硬标准**——`Important` 必须真实生产调用路径可达且附生产触发前提/频次，仅靠自定义 harness 构造的非生产假设或极罕见叠加窗口必须降为 `Minor`（不要为了凑数提出主观风格、过度重构或理论多实例假设）。

输出格式同 Round 1（分为 `## Test Findings` 与 `## Code Findings`，每项含 ID / Severity / Origin / Location / Root Cause / Trigger & Evidence / Suggested Fix）。
```

执行并发盲审（所有 3 个外部 reviewer 并发跑，默认单模型 2400s 超时；单模型遇可重试异常时 runner 默认在其自身并发分支内原地自动重试 1 次，可通过 `--max-retries <N>` / `--retry-delay-ms <ms>` 调整）：

```bash
$RUN_TS review \
  --host "$HOST" \
  --review-dir "$REVIEW_DIR" \
  --round <N> \
  --prompt-file "$REVIEW_DIR/round-<N>/prompt-blind.txt" \
  --timeout-sec 2400
```

检查退出码与输出的 `blind-manifest.json`：
- 退出码 `0` 且 `partial: false`：3/3 全部成功（含单个模型经自动 retry 1 自愈成功的情形，该模型不触发 `partial` 或 `tg-send` 告警，首次日志保留于 `raw/blind-<agent>.attempt1.*`，`timing` 标注 `(retry 1)`），继续 Step 2。
- 退出码 `0` 且 `partial: true`：2/3 成功（1 个模型经自动重试 1 次后仍 429/超时/异常，或属不可恢复失败），**本轮先用其余 2 个继续**（runner 已自动触发 `tg-send` 报警，汇总两轮失败原因），并在 PR 评论同时写入缺席状态与 `timing` 提取的具体错误原因。
- 退出码 `2`：重试耗尽后有效 reviewer 仍 `< 2`（多模型模式下），**立即停止并向用户报错汇报**，附上 `blind-manifest.json` 中的两轮具体错误原因。
- 退出码 `3`：检测到工作区文件被改动（发起重试前同样会立即中止不重试），**立即停止并向用户汇报 `mutatedFiles`**。

读取全部成功 reviewer 的原始报告：`$REVIEW_DIR/round-<N>/blind-<agent>.md`。

### Step 2: Root-Cause Clustering & De-biased Cross-Verification

1. **按根因聚类**：主控阅读所有成功的盲审报告，把**修改同一处逻辑即可同时消除**的发现合并为同一条 Finding ID（如 `R1-1`, `R1-2`），记录每个 reviewer 首轮是否命中及其定级（`🎯 严重` / `🎯 重要` / `🎯 轻微`）。
2. **筛选需要核实的漏报项**：只取**边界内、且至少有 1 个模型判为 Critical 或 Important、且未全票命中**的条目（**跳过 Minor 和越界建议**）。
   - 如果全部 Critical / Important 都是全票共识（或本轮零 Critical / Important），跳过 Step 2 直接进入 Step 3。
3. **为每个有漏报的 reviewer 生成脱敏核实文件**：写入 `$REVIEW_DIR/round-<N>/verify-prompts/<agent>.txt`（只给本轮 Step 1 成功且存在漏报项的 reviewer 写文件；文件名必须严格为 `<agent>.txt`）。

**去偏见铁律（严禁泄露来源和票数）：**
- ❌ 禁止写：“Codex 报了第 88 行有 bug”、“另外两个模型都认为这里会 panic”。
- ✅ 必须写成中立命题清单：

```text
请以只读方式回到仓库源码，逐条独立核实以下假设是否成立（严禁修改任何文件）。
不要臆测，必须结合**仓库真实生产调用入口、实际运行环境与类型约束**给出结论：既要核实逻辑是否存在，也要核实生产路径是否可达及发生频次。
严守工具与查证红线：仅允许源码 / `git` 阅读与针对待核实对象的秒级单点只读接口与状态核验（如单个地址的只读查询 `cast call` / `debug_traceCall`），**严禁全量扫链、批量遍历全量合约/市场的重算脚本、执行构建/测试套件或任何超过 30 秒的重型命令**；全量假设直接基于源码标注交由主控核实。

待核实清单：
1. [ID: R1-2] 位置：`src/state.rs:80-110`
   待核实问题：在跨块切换条件 X 下，旧缓存是否可能未失效从而读到陈旧储备？
2. [ID: R1-4] 位置：`tests/router.test.ts:45`
   待核实问题：零流动性分支是否缺少对应断言覆盖？

对每一条请严格按以下格式回复：
- **ID**: R1-2
- **Verdict**: `CONFIRMED`（真实生产路径可达且具实质影响，应修复）| `REFUTED`（不成立，给出源码依据）| `LOW_PRIORITY`（逻辑成立但属 Minor / 脱离真实生产调用路径或仅极罕见理论窗口）
- **Suggested Severity**: Critical | Important | Minor | N/A
- **Evidence**: 必须引用具体源码 `file:line`、真实调用入口及发生频次分析
```

执行 1 轮并发核实（仅 1 次，不打多轮辩论赛）：

```bash
$RUN_TS verify \
  --host "$HOST" \
  --review-dir "$REVIEW_DIR" \
  --round <N> \
  --prompts-dir "$REVIEW_DIR/round-<N>/verify-prompts" \
  --timeout-sec 2400
```

读取 `$REVIEW_DIR/round-<N>/verify-<agent>.md`，将每个未报 reviewer 的核实结果填回该条 Finding 的矩阵（统一使用「阶段 emoji + 级别文字」格式）：
- `CONFIRMED` → 按 `Suggested Severity` 填 `🔍 严重` / `🔍 重要` / `🔍 轻微`
- `REFUTED` → `🔍 ❌`
- `LOW_PRIORITY` → `🔍 轻微`
- 本步异常（429/超时）→ `⚠️ 质询失败(<status>)`
- 首轮未报且未触发质询（如 Minor 项）→ `➖ 未发现`

### Step 3: Host Source-Code Verification & Final Verdict

主控拿齐「Step 1 首轮报告 + Step 2 全员核实意见」后，**必须亲自回源码取证**，按以下门禁逐条拍板：

1. **共识命中（≥2 模型首轮命中，或首轮 + 质询确认 ≥2）**：高置信度优先处理；仍须核对 `git blame` / `origin/main` 归属以及**真实生产调用路径与运行环境**——若双方仅在脱离生产用法的理论假设下确认，主控仍应降级为轻微（备查）而非盲目加复杂补丁。
2. **单模型独报（核实后仍仅 1 模型坚持）**：主控读源码与调用链核查：
   - 确认为真实生产路径可达的实质缺陷（逻辑错/崩溃/数据损坏/资源持续泄漏/关键测试假阳性）→ **认可修复**；
   - 源码铁证不成立、或 `Important` 脱离仓库真实调用入口（如生产明确单实例却假设多实例并发、仅依赖不使用的回退实现或极罕见叠加窗口）→ **驳回或降级备查**（记明源码 `file:line` 与生产调用链依据）；
   - 确认是 `origin/main` 既有问题 → **另建独立 issue**，不阻塞当前 PR。
3. **反自授豁免铁律（严禁拿 Agent 自拟决策挡枪）**：主控在评估 Push back 或降级备查时，**严禁仅凭 PR 正文或代码注释中无人类明确拍板依据的 `已确认设计决策` / `Non-Goals` 驳回或降级外审有效发现**。仅当该条目附有明确的人类拍板依据（例如人类评论链接、显式审批记录或仓库既有架构文档）时才构成范围豁免；对 PR 正文中的 `待 Review 重点核验的简化假设` 以及 Agent 自拟的简化假设、静态白名单、阈值或跳过分支，必须与普通代码同等回到源码与业务语义取证核验。
4. **反过度补丁原则（保持简单）**：修复须直击核心问题并保持最小侵入度。**严禁为了消掉单个 reviewer 基于自定义 harness 构造的非生产理论挑刺，而在核心路径反复叠加复杂状态机/缓存表/兜底定时器**——这类过度补丁不仅拉高维护成本，还会在下一轮复审中引发真实交互回归（“补丁套补丁”）。
5. **Minor 与越界建议**：不阻塞当前轮次，记录备查并在汇总中列出。
6. **争议项（主控拿不准或涉及重大业务取舍）**：暂停并与用户讨论决定，不要擅自妥协。

### Step 4: Fix, Commit & Enter Round N+1

1. 主控按优先级修复本轮所有认可的边界内 **Critical → Important** 问题：
   - `scope=both` 时，内部按「先补/修测试确认暴露问题 → 再修源码变绿」执行，跑相关测试确认通过；
   - `scope=test` / `scope=code` 时，严守对应修改边界。
2. **提交独立 commit**（例如 `fix: address multi-review round N findings`），保留每次修复的完整 commit 追溯记录。
3. 重新运行 `$RUN_TS prepare` 导出最新 diff，进入 **Round N+1 全员 3 reviewer 复审**（回到 Step 1，使用 Round 2+ 复审模板）。

**通过条件**：当前轮无任何边界内未关闭的 Critical 且无未关闭的 Important。
**最大轮次**：5 轮。超过 5 轮仍有未关闭的 Critical/Important，停止并向用户汇报。

### Step 5: Publish Consolidated PR Comment (Once at End)

整个 review loop 结束后（通过或达到 5 轮上限），先运行 `timing` 子命令汇总各轮及各 Agent 精确用时：

```bash
$RUN_TS timing --review-dir "$REVIEW_DIR"
```

再将 **Round 1 ~ Round N 的全部明细、用时与裁决**合并生成 `$REVIEW_DIR/pr-comment.md`，并在对话中直接展示，同时：
- 若当前分支已有 PR：用 `gh pr comment <PR_NUMBER> --body-file "$REVIEW_DIR/pr-comment.md"`（跨 fork 仓库按项目要求加 `-R <owner>/<repo>`）一次性发出 **1 条完整评论**；
- 若尚未开 PR：保存 `$REVIEW_DIR/pr-comment.md` 并在对话汇报中提示，待 `gh pr create` 后立即补发该评论。
- **版本号、用时与异常明细来源**：评论顶部的 `Skill 版本`（`skillVersion`）、`审查用时`（`timing` 输出的 `summaryLine`）以及每轮标题下的 `本轮用时`（对应 `rounds[].markdownLine`，异常步自动附带 `429` / `timeout` / `error` 标记）必须从 runner 输出原样抄录，严禁手写或自行换算毫秒。**凡某轮存在异常（`rounds[].errorsMarkdown` 非空），必须紧跟该轮 `本轮用时` 原样贴出 `rounds[].errorsMarkdown`（逐条说明异常 Agent、状态、耗时、退出码及具体 error 文本），严禁只标 `⚠️ error` / `⚠️ 429` / `⚠️ timeout` 而不交代具体原因。**

#### PR 评论格式（无模型战绩统计表；表格仅放短字段与各 Agent 结论，位置与根因详述放在表格下方逐条列出）

```markdown
## Multi-Agent Review Report

- **Skill 版本**：`multi-review-loop v<skillVersion>`
- **审查范围**：`<BASE_SHA_SHORT>..<HEAD_SHA_SHORT>`（`scope=both`，共 <K> 轮，最终状态：✅ 通过 / ⚠️ 达上限）
- **审查用时**：外部墙钟合计 `4m08s`（各 Agent 累计：`<agent1>` `2m29s` · `<agent2>` `3m20s` · `<agent3>` `3m27s`）
- **参与模型与默认 Effort**（按 manifest 中的 `modelSource` / `effortSource` 标明 `runtime` 或 `config`）：
  - 主控：`<host>` · `<exact_model>` · `effort=<effort>`
  - Reviewer 1：`<agent1>` · `<model>` (`<modelSource>`) · `effort=<effort>` (`<effortSource>`)
  - Reviewer 2：`<agent2>` · `<model>` (`<modelSource>`) · `effort=<effort>` (`<effortSource>`)
  - Reviewer 3：`<agent3>` · `<model>` (`<modelSource>`) · `effort=<effort>` (`<effortSource>`)

### Round 1（基线 `<sha>`）

- **本轮用时**：盲审 `2m15s`（`<agent1>` `1m12s 429` · `<agent2>` `2m15s` · `<agent3>` `1m48s`）｜质询 `48s`（`<agent2>` `35s` · `<agent3>` `48s`）

#### 本轮异常明细
（仅本轮 `rounds[].errorsMarkdown` 非空时原样粘贴；全成功时省略本小节）
- **盲审 · `<agent1>`**（`429 (rate_limited)`，用时 `1m12s`，`exit=1`）：`HTTP 429 Too Many Requests: quota exceeded`

| ID | 分类 | <Agent1> | <Agent2> | <Agent3> | 终裁 |
|---|---|---|---|---|---|
| R1-1 | 代码 | 🎯 严重 | 🎯 严重 | 🎯 严重 | 已修复 (`<commit_sha>`) |
| R1-2 | 代码 | 🎯 严重 | 🔍 严重 | 🔍 ❌ | 已修复 (`<commit_sha>`) |
| R1-3 | 测试 | ⚠️ 429 | 🎯 重要 | 🔍 重要 | 已修复 (`<commit_sha>`) |
| R1-4 | 代码 | 🔍 ❌ | 🔍 ❌ | 🎯 重要 | 驳回 |
| R1-5 | 代码 | 🎯 重要 | 🎯 轻微 | 🔍 轻微 | 既有债 (#<issue>) |
| R1-6 | 代码 | 🎯 轻微 | ➖ 未发现 | ➖ 未发现 | 备查 |

#### 本轮问题明细
- **R1-1**（`src/router.rs:142`）：零余额池未过滤导致除零 panic。
- **R1-2**（`src/state.rs:88`）：跨块切换旧缓存未失效。
- **R1-3**（`tests/router.test.ts:45`）：缺少零流动性边界断言。
- **R1-4**（`src/pool.rs:210`）：并发写 map 竞态风险 → **驳回依据**：`engine.rs:55` 持有 `&mut self`，无并发路径。
- **R1-5**（`src/feed.rs:301`）：重连退避无上限（`origin/main` 既有问题）→ 已建 `#<issue>`，不阻塞本 PR。
- **R1-6**（`src/pool.rs:12`）：注释残留，不阻塞。

> 阶段：`🎯` 首发盲审｜`🔍` 质询核实｜`➖` 未发现｜`⚠️` 缺席  
> 级别：**严重**（硬伤必改）｜**重要**（实质缺陷，应改或给源码铁证驳回）｜**轻微**（细节建议，不阻塞）｜`❌` 驳回（反证不成立）

### Round 2（复审 `<sha>`）

- **本轮用时**：盲审 `1m05s`（`<agent1>` `42s` · `<agent2>` `1m05s` · `<agent3>` `51s`）

3 个 reviewer 均确认 Round 1 修复到位，无新增严重/重要问题，审查通过。
（若 Round 2 有新增或残留问题，继续按同结构列出表格与本轮问题明细。）

<details>
<summary>驳回与争议项详细源码证据</summary>

- **R1-4** (`src/pool.rs:210`): 调用链 `engine.rs:55` → `pool.rs:210` 全程独占 `&mut self`，且结构体未实现 `Sync`，编译期即排除并发写。

</details>

🤖 Generated with [<Host Agent>] · <exact model ID> · effort=<value>
```

## Red Flags

**Never:**
- 让当前主控 Agent 参与审查自己写的代码（除显式 `--allow-self` 调试外）
- 覆写外部 reviewer 的默认模型或私自降低 reasoning effort
- 当多模型审查有效 reviewer 只剩 1 个时硬着头皮继续（必须报错中止）
- 擅自用内部 subagent 顶替失败/429 的外部模型
- 在 Step 2 去偏见核实 prompt 中透露「是谁报的」或「有几个模型报了」
- 跳过主控源码取证直接盲修或无证据 Push back
- `scope=both` 时为了过测试而放宽断言迁就错代码；`scope=test` 时改源码或跑测试；`scope=code` 时改测试
- 跳过 Round N+1 全员复审就宣布通过
- 忽略 runner 的工作区改动告警（退出码 `3`）
- 跨会话复用固定 `/tmp` 路径（必须每次使用独占 `$REVIEW_DIR`）

## Troubleshooting

| 问题 | 处理 |
|---|---|
| 1 个 reviewer 遇 429 / 超时 / 异常 | runner 会先核验工作区零变动、将首次原始产物备份至 `raw/<prefix>-<agent>.attempt1.*`，并在该并发分支内自动原地重试 1 次（不可恢复失败如 `unavailable`/`ENOENT`/I/O 错/工作区被改不重试）。重试成功则自愈计入成功（`partial: false`、零失败告警、`timing` 标注 `(retry 1)`）；重试仍失败才按 2/3 降级返回退出码 `0` 且 `partial: true`，自动通过 `tg-send`（默认 bot）报警并在 `rounds[].errorsMarkdown` 中汇总两轮错误原因；`claude` 已采用 `stream-json` 实时落盘，可在 `raw/blind-claude.stdout`（及 `.attempt1.stdout`）直接排查超时进度 |
| 有效 reviewer 仅剩 1 个或 0 个 | 重试耗尽后 runner 返回退出码 `2`，立即停止并汇报用户两轮具体失败原因（不降级替代） |
| 检测到工作区文件被改动 | runner 返回退出码 `3`，立即停止，检查 `git diff` 与 `mutatedFiles` 汇报用户 |
| `opencode` 报 401 或走错模型 | 检查 `~/.config/opencode/opencode.json` 中的默认 `model` 与凭证配置；runner 始终尊重各 CLI 自身默认配置 |
| diff 超过 3000 行 | 按模块或目录拆分为多个 diff 分别审查，最后合并到同一份 PR 评论 |
| 尚未创建 PR | 先保存 `$REVIEW_DIR/pr-comment.md` 并在对话输出，开 PR 后用 `gh pr comment --body-file` 补发 |
