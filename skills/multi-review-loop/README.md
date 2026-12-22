# multi-review-loop

> A multi-agent blind review loop skill across Claude Code, Codex CLI, AGY, and OpenCode with de-biased cross-verification and consolidated PR reporting.

跨模型多 Agent 代码与测试审查 skill：根据当前主控 Agent 自动选出另外 3 个外部 Agent，以只读 headless 模式并发盲审；对未全票命中的 Critical / Important 做一轮去偏见定向核实，由主控回源码硬核取证并终裁修复，随后全员复审直到清零，最终一次性发布 1 条完整 PR 评论记录每轮发现明细与裁决。

## 特性

- **四端通用、自动防自审**：支持 `claude`、`codex`、`agy`、`opencode` 任意一方担任主控，自动排除主控并调用另外 3 个外部 Agent。
- **尊重默认模型与 Effort**：不覆写各 CLI 自身默认配置，自动采集模型与 effort 并诚实标注来源（`runtime` 运行期确认 vs `config` 配置推断），写入 PR 评论。
- **分层只读隔离 + 工作区强快照兜底**：Codex 使用原生 `-s read-only`；Linux 下可用 `bwrap` 时自动对 `claude` / `agy` / `opencode --standalone` 实施仓库与 `.git` 内核级只读挂载（`os-bwrap-ro`）；无 `bwrap` 环境下 `codex`/`claude` 仍以 CLI 只读参数运行，`agy`/`opencode` 默认 fail-closed 拒跑（需显式 `--allow-unsafe-readonly` 才放行）。四端外部审查会话均正常落盘供本地用量统计归档，同时默认注入 `OPENVIKING_AUTO_CAPTURE=0` 防止盲审子会话污染长期记忆库；审查产物权限收紧为 `0700`/`0600`，前后校验仓库根、`HEAD` 与工作区文件哈希，任何改动均以退出码 `3` 中止。
- **清晰容错底线、流式可观测与实时报警**：默认单模型超时 `2400s`；多模型审查下允许单模型 429/超时/异常时用其余 2 个继续（PR 评论同时标注缺席状态与具体错误原因明细），但至少需要 2 个模型成功；仅剩 1 个成功时报错中止（显式指定单模型审查除外）。`review`/`verify` 出现任何 429、超时、异常或工作区改动时，runner 自动调用 `tg-send`（默认 bot）发出含当前主机名（`os.hostname()`）的报警（可通过 `--no-tg-alert` / `MULTI_REVIEW_TG_ALERT=0` 关闭，`--tg-bot` 切换 bot）。`claude` 采用 `--output-format stream-json --verbose` 实时落盘，超时时可直接定位进度而非 0 字节黑盒；`opencode` 未配置 `websearch` 时 runner 自动注入无头 `websearch.provider=random` 兜底以避免交互表单中止。
- **生产频次分级、单点查证红线与反过度补丁**：盲审与质询模板均要求 `Important` 附带真实生产调用入口与发生频次，并明确限制外部 reviewer 仅做秒级单点只读核验、严禁全量扫链/批量重算脚本或运行构建测试套件（防超时拖慢整轮）；主控终裁拦截非生产理论极端窗口，避免“补丁套补丁”。
- **每轮联合审（`scope=both`）+ 可选单侧审**：默认同轮审查源码与测试（报告分 Test / Code 两区），保留 `--scope test` / `--scope code` 满足纯 TDD 场景。
- **去偏见交叉核实**：将每个 reviewer 首轮漏报的 Critical / Important 打包成脱敏、中立的核实清单并发追问 1 次，查明漏检确认 vs 源码反证，供主控终裁。
- **版本、用时与异常明细可追溯**：版本号以 [SKILL.md](SKILL.md) frontmatter 的 `metadata.version` 为单一事实源，runner 在 `detect`/`prepare`/`review`/`verify`/`timing` 输出及 manifest 中自动附带 `skillVersion`（每次变更 skill 规则或 runner 行为时按 SemVer 递增 `metadata.version`）；每个 manifest 以单调时钟记录步骤墙钟耗时与单 Agent 耗时，`timing` 子命令可一键聚合每轮盲审/质询耗时、各 Agent 累计用时及结构化异常明细（`errors` / `errorsMarkdown`），直接写入 PR 评论。
- **零依赖 TypeScript Runner**：[scripts/review-runner.ts](scripts/review-runner.ts) 基于 Node 22+ 原生类型剥离运行，无需 `npm install` 或构建步骤，附带 [scripts/review-runner.test.ts](scripts/review-runner.test.ts) 单元测试。

## 依赖

- **Node.js ≥ 22.6**（支持 `--experimental-strip-types`）
- 本机已安装并登录所需 CLI：`claude`、`codex`、`agy`、`opencode`
- 推荐（Linux）：`bwrap`（bubblewrap），用于对 `claude` / `agy` / `opencode` 提供内核级只读仓库挂载隔离
- 可选：`gh` CLI（用于自动发布 PR 评论）、`tg-send`（用于审查遇 429/超时/异常时自动发 Telegram 报警）

## 安装

通过仓库根目录的 `install.sh` 统一安装（或手动软链到对应 Agent 的 skills 目录）：

```bash
./install.sh
```

## 运行测试

```bash
node --experimental-strip-types --no-warnings --test skills/multi-review-loop/scripts/review-runner.test.ts
```

## 使用

在任意支持的 Agent 对话中说 `"multi review"`、`"多模型 review"`、`"多 agent review"`、`"会审"`，或显式调用：

```text
/multi-review-loop
```
