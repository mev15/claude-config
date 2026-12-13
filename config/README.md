# 全局主动配置对照

> 主动配置项与系统默认值的对照，便于按需合并采用。默认值以官方 settings JSON Schema（`json.schemastore.org/claude-code-settings.json`）为准，核对日期 2026-07-23。

## 一键多机同步（Claude / Codex / AGY / OpenViking）

仓库内置零依赖同步脚本 [scripts/sync-config.mjs](../scripts/sync-config.mjs)，将以下去密钥基线配置以**两阶段预检 + 无损深合并**方式同步到目标机器（保留各机已有的凭据、OAuth、MCP key、`trustedWorkspaces`、`[projects.*]`、`[hooks.state.*]` 与各宿主 `model` 配置；三端基线均不写入 `model`）：

- Claude Code：[claude/settings.base.json](claude/settings.base.json) → `~/.claude/settings.json`（含基础偏好与插件开关，权限统一收紧为 `0600`；状态栏调用全局 `ccstatusline` 二进制，需先安装并在 `PATH` 可见；下方「按需合并的配置片段」中的 `permissions.deny` 递归删除保护、`preferredNotifChannel` 及 `npx -y ccstatusline@latest` 形式保留为按需手动叠加）
- Codex：[codex/base.toml](codex/base.toml) → `~/.codex/config.toml`（注意：包含 `approvals_reviewer = "auto_review"` 与 `sandbox_workspace_write.network_access = true`，并强制收紧为 `0600`；若目标配置已使用 `[approval_policy.granular]` 等冲突表，同步器会拒绝写入并提示）
- Antigravity (`agy`)：[agy/settings.base.json](agy/settings.base.json) & [agy/config.base.json](agy/config.base.json)（注意：包含 `toolPermission = "always-proceed"`，状态栏依赖全局 `jq` 与 `ccstatusline`，权限强制 `0600`，详见 [agy/](agy/)）
- OpenViking：[openviking/plugin.base.json](openviking/plugin.base.json) → `~/.openviking/ovcli.conf` 的 `plugin` 段（仅在文件已存在且非空时合并，并始终收紧权限为 `0600`）

```bash
# 默认 dry-run，预览差异（不修改任何文件，敏感字段与凭据自动脱敏）
node scripts/sync-config.mjs

# 实际合并写入（可选 --backup 生成安全权限 .bak，--only 过滤宿主）
node scripts/sync-config.mjs --apply

# 可选：叠加不入库的本机私有配置（建议权限 chmod 600）
node scripts/sync-config.mjs --apply --local ~/.config/agent-sync/local.json

# 可选：按已安装宿主同步 herdr integration 与 OpenViking 插件更新（不可与非默认 --home 组合）
node scripts/sync-config.mjs --apply --sync-hooks
```

### `--local` 私有叠加文件结构（不入 Git）

`--local` 优先级高于仓库基线（同键以 `--local` 为准）。数组合并区分两类语义：
- **集合型数组**（如 `permissions.allow`、`permissions.deny`、`trustedWorkspaces`、`usageIndicators`）：保留本机已有项，按值去重追加新增项；
- **位置参数数组**（如 `args`、`argv`、`commandArgs`，或包含重复 CLI flag / `--token <val>` 配对的参数数组）：整体替换以保留标志与参数的位置对应关系，在 `--local` 中需提供完整参数列表。

各宿主节点均为普通 JSON 对象，其中 `openviking` 直接对应 `ovcli.conf` 的 `plugin` 段（不要额外再包一层 `plugin`）：

```json
{
  "claude": {
    "model": "<YOUR_CLAUDE_MODEL>",
    "permissions": {
      "deny": ["Bash(rm -rf *)"]
    }
  },
  "codex": {
    "root": {
      "model": "<YOUR_CODEX_MODEL>"
    },
    "features": {
      "memories": false
    }
  },
  "agy": {
    "settings": {
      "model": "<YOUR_AGY_MODEL>",
      "trustedWorkspaces": ["<YOUR_WORKSPACE_DIR>"],
      "permissions": {
        "allow": ["command(git status)"]
      }
    },
    "config": {}
  },
  "openviking": {
    "claude_code": {
      "autoCapture": false
    }
  }
}
```

## 可直接合并的配置片段（权威内容）

将以下键**合并**进 `~/.claude/settings.json`（注意是合并不是覆盖——`permissions` 下已有的 `allow` 等键保持不动）：

```json
{
  "permissions": {
    "defaultMode": "auto",
    "deny": [
      "Bash(rm -rf *)",
      "Bash(rm -rf)",
      "Bash(* rm -rf *)",
      "Bash(rm * -rf *)"
    ]
  },
  "alwaysThinkingEnabled": true,
  "language": "Chinese",
  "statusLine": {
    "type": "command",
    "command": "npx -y ccstatusline@latest",
    "padding": 0
  },
  "preferredNotifChannel": "terminal_bell",
  "outputStyle": "Concise",
  "env": {
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  }
}
```

前置依赖：`statusLine` 需要机器上有 `npx`（Node.js）。

## 逐项说明

| # | 配置项 | 配置值 | 系统默认 | 说明 |
|---|--------|--------|----------|------|
| 1 | `permissions.defaultMode` | `"auto"` | `"default"`（逐次询问） | 分类器自动放行常规操作、拦截风险操作 |
| 2 | `permissions.deny` | `Bash(rm -rf *)`<br>`Bash(rm -rf)`<br>`Bash(* rm -rf *)`<br>`Bash(rm * -rf *)` | `[]` | 硬禁递归删除（删除一律走 trash-cli）；deny 恒胜 allow 与分类器 |
| 3 | `alwaysThinkingEnabled` | `true` | 缺省即开 \* | 每轮带 extended thinking |
| 4 | `language` | `"Chinese"` | 未设置（英文） | 回复语言 + 语音听写 + 终端标签标题生成 |
| 5 | `statusLine` | `{"type":"command",`<br>`"command":"npx -y ccstatusline@latest",`<br>`"padding":0}` | 无状态栏 | 第三方状态栏 [ccstatusline](https://github.com/sirmalloc/ccstatusline)；其自身配置与安装见 [ccstatusline/](ccstatusline/) |
| 6 | `preferredNotifChannel` | `"terminal_bell"` \*\* | `"auto"` | 默认 auto 仅在 iTerm2/Ghostty/Kitty 发桌面通知、其余终端静默；bell 字符可穿透远程/多路复用终端，任何环境下可靠 |
| 7 | `outputStyle` | `"Concise"` | `"default"` | 简洁风格（结果先行、省略过程叙述），置于用户全局层对所有项目生效 |
| 8 | `env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `"1"` | 未设置（全开） | 关闭非必要联网：遥测指标、错误报告、自动更新、`/feedback`、release notes、feature flag 拉取等；代价是 Remote Control 等依赖 feature flag 的功能不可用。设为 `0`/`false` 同样生效，恢复只能删除该键 |

\* 当前版本语义为「缺省或 `true` 均开启」，显式 `true` 属与默认一致的意图声明（历史版本默认为关）。

\*\* `preferredNotifChannel` 在 `~/.claude.json` 另有一份同值副本（CLI 两处存储），以 settings.json 为准。

## 全局 CLAUDE.md

编码行为准则可参考 [andrej-karpathy-skills](https://github.com/multica-ai/andrej-karpathy-skills)（Karpathy 对 LLM 编码通病观察的提炼：Think Before Coding / Simplicity First / Surgical Changes / Goal-Driven Execution），按自己的偏好放入全局 `~/.claude/CLAUDE.md` 即可。

## MCP 与 Plugin

全局启用的 MCP server 与 plugin 清单及安装方式见 [mcp-plugin/](mcp-plugin/)。

## Codex

同机另一 harness（OpenAI Codex CLI）的审批与沙箱配置见 [codex/](codex/)——`approvals_reviewer` 把审批人交给模型，对应 Claude Code 的 `permissions.defaultMode: "auto"`。

## Antigravity CLI (`agy`)

同机 Antigravity CLI 的主题、状态栏、工具权限与插件开关见 [agy/](agy/)。

## OpenViking

Claude Code / Codex / Antigravity 三端原生记忆插件的多机安装、宿主原生记忆关闭、延迟与项目隔离配置及验证见 [openviking/](openviking/)。
