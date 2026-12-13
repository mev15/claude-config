# Antigravity CLI (`agy`) 通用配置

> Antigravity CLI 的脱敏基线配置，配合 `scripts/sync-config.mjs` 跨机合并同步。

## 托管文件

| 仓库基线 | 目标路径 | 同步内容 |
| :--- | :--- | :--- |
| [settings.base.json](settings.base.json) | `~/.gemini/antigravity-cli/settings.json` | 主题、状态栏（需预先安装 `jq` 与全局 `ccstatusline`）、`toolPermission`（设为 `always-proceed`，自动放行工具调用）、`usageIndicators`、通用 `permissions.allow`（OpenViking MCP 工具、`cp`、`gh`），权限收紧为 `0600` |
| [config.base.json](config.base.json) | `~/.gemini/config/config.json` | `plugins.swarm.enabled` |

## 保留在目标机本地（不入库）

- `~/.gemini/antigravity-cli/settings.json` 中的 `model`、`trustedWorkspaces` 及含本机绝对路径的 `permissions.allow` 条目（合并时原样保留，如需跨机叠加可通过 `--local <path>` 私有文件传入）。
- `~/.gemini/config/mcp_config.json` 与 OAuth 登录态。
- `~/.gemini/config/hooks.json` 与 `~/.gemini/config/hooks/`（由 `herdr integration install antigravity-cli` 生成）及 `~/.gemini/config/plugins/openviking-memory/`（由 OpenViking 官方安装器生成）。

## 同步命令

```bash
# 预览差异（不写盘）
node scripts/sync-config.mjs --only agy

# 合并写入目标配置
node scripts/sync-config.mjs --only agy --apply
```
