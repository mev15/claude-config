# OpenViking 原生记忆插件多机部署指南

> Claude Code / Codex / Antigravity（`agy`）三端接入同一 OpenViking 记忆服务端的单机安装、配置与验证步骤。适用于服务端已就绪、需在各工作机上同步客户端插件的场景。文中地址、路径与密钥一律使用 `<YOUR_*>` 占位符，按实际环境替换。

## 1. 前置检查

- 确认本机已安装基础依赖：`Node.js >= 22`（`node -v`）、`git`、`curl`、`unzip`（Antigravity 归档安装依赖 `unzip`）。
- 确认本机网络可连通 OpenViking 服务端（远程访问建议使用 HTTPS；若使用明文 `http://<HOST>:1933`，**仅限本机回环或已由加密内网隧道承载的链路**，避免明文传输 API Key 与会话内容）：

```bash
curl -sf <YOUR_OV_URL>/health
```

## 2. 安装 OpenViking 原生宿主插件

拉取 [volcengine/OpenViking](https://github.com/volcengine/OpenViking) 仓库并执行共享安装脚本（以下示例固定安装脚本至 commit `3dac91954acd1ea3356e994886a2241f14eb7e77`；注意 `--source archive` 会从官方发布渠道拉取当前最新插件归档包，实际安装版本号以落盘目录为准，例如 `1.0.2`）：

```bash
git clone --depth 1 https://github.com/volcengine/OpenViking.git /tmp/openviking-install
git -C /tmp/openviking-install fetch --depth 1 origin 3dac91954acd1ea3356e994886a2241f14eb7e77
git -C /tmp/openviking-install checkout 3dac91954acd1ea3356e994886a2241f14eb7e77

bash /tmp/openviking-install/examples/memory-plugin-shared/install.sh \
  --yes --lang zh --source archive \
  --harness claude,codex,antigravity \
  --url <YOUR_OV_URL> \
  --api-key '<YOUR_OV_API_KEY>' \
  --no-statusline
```

关键参数说明：

| 参数 | 作用 |
|------|------|
| `--source archive` | 从发布渠道拉取归档包并落盘到永久目录（`~/.openviking/`、`~/.claude/plugins/`、`~/.codex/plugins/`、`~/.gemini/config/plugins/`），不依赖 `/tmp/openviking-install`，安装完成后可清理临时目录 |
| `--harness claude,codex,antigravity` | 按目标机器实际安装的宿主裁剪；不加 `cli` 即跳过 `ov` CLI 安装 |
| `--no-statusline` | 保留 Claude Code 现有状态栏配置（如 [ccstatusline](../ccstatusline/)），不被安装器覆盖 |

已知现象：部分环境下安装脚本最后一步 `[6/6]` 调用 `codex plugin list` 可能长时间阻塞；此时 `[1/6]–[5/6]` 已完成落盘，可中断该步后直接执行第 6 节的体检命令。

## 3. 统一写入 `~/.openviking/ovcli.conf`（权限 `0600`）

三端插件共用 `~/.openviking/ovcli.conf`。在保留连接配置的同时补充 `plugin` 调优段（`<YOUR_OV_URL>` 推荐使用 `https://...`；明文 `http://...` 仅用于回环或加密内网隧道）：

```json
{
  "url": "<YOUR_OV_URL>",
  "api_key": "<YOUR_OV_API_KEY>",
  "plugin": {
    "recallPeerScope": "actor",
    "sessionStartMaxBytes": 0,
    "recallQueryExpansion": "off",
    "skillCatalog": false,
    "autoRecall": false,
    "claude_code": {
      "autoCapture": false
    }
  }
}
```

可直接使用仓库提供的基线文件 [plugin.base.json](plugin.base.json) 与同步脚本自动合并 `plugin` 段（仅更新 `plugin`，保留目标机原有 `url` 与 `api_key`，权限强制 `0600`）：

```bash
node scripts/sync-config.mjs --only openviking --apply
```

确保凭据文件权限最小化：

```bash
chmod 600 ~/.openviking/ovcli.conf
```

`plugin` 各项配置说明：

| 配置项 | 配置值 | 默认值 | 说明 |
|--------|--------|--------|------|
| `recallPeerScope` | `"actor"` | `"all"` | 将召回限定在全局记忆 + 当前工作区 peer，避免跨项目串扰 |
| `sessionStartMaxBytes` | `0` | Claude Code / Codex 为 `9500`，Antigravity 为 `0` | 取消 9,500 字节上限拆半预算导致的提前折叠，改由 `profileTokenBudget`（默认 `10000`）统一控制开场注入预算 |
| `recallQueryExpansion` | `"off"` | `"auto"` | 关闭每轮召回时的同步 VLM 查询扩写（活跃会话下默认会触发服务端意图分析，默认超时上限 5 秒，可能增加每轮延迟） |
| `skillCatalog` | `false` | `true` | 启动时不请求 `GET /api/v1/skills`（Skills 由独立渠道管理时省去多余启动请求） |
| `autoRecall` | `false` | `true` | 关闭每轮提问时的同步自动召回；保留 `SessionStart` 启动注入、后台异步 `Stop` 采集，以及按需调用 OpenViking MCP `find` / `search` / `read` |
| `claude_code.autoCapture` | `false` | `true` | 仅关闭 Claude Code 的自动写记忆 hooks（`Stop` / `PreCompact` / `SessionEnd` / `SubagentStop` 及 `SessionStart` 离线队列重放），保留其读记忆能力；不影响 Codex 与 Antigravity 的自动写入 |

## 4. 关闭宿主原生自动记忆

三端统一改由 OpenViking 承载跨会话记忆后，需关闭各宿主内置的自动记忆功能，避免同一会话内双记忆并行注入、双向写回分裂或内容漂移：

- **Claude Code**：在 `~/.claude/settings.json` 合并写入：

  ```json
  {
    "autoMemoryEnabled": false
  }
  ```

  确认各项目 `.claude/settings.json` / `.claude/settings.local.json` 中不存在 `"autoMemoryEnabled": true` 覆盖（若需通过环境变量在所有作用域强制禁用，可设 `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`）。既有的 `~/.claude/projects/*/memory/` 本地历史文件不会被自动删除，仅停止自动加载与写入；已运行的会话需重启或新开后生效。

- **Codex**：在用户级 `~/.codex/config.toml` 的 `[features]` 段显式关闭：

  ```toml
  [features]
  memories = false
  ```

  Codex 当前默认 `memories` 为 `false`，显式写入可防止后续升级变更默认值时重新启用（`codex features disable memories` 对默认关闭的项不会写入显式行，需直接编辑 `config.toml`）。同时核对已信任项目下的 `.codex/config.toml`、所用 profile 配置（`$CODEX_HOME/<name>.config.toml` 或旧版 `[profiles.<name>.features]`）及启动参数（`--enable memories` / `-c features.memories=true`）中不存在 `memories = true` 覆盖。改完后在默认环境及目标仓库目录下校验：

  ```bash
  codex features list | grep -E '^memories[[:space:]]'
  ```

  预期输出为 `memories ... false`（`codex features list` 不支持 `-p/--profile`，若使用 profile 需直接核对对应配置文件）。

- **Antigravity CLI（`agy`）**：当前无内置跨会话自动记忆功能及对应的 `settings.json` 开关，无需额外配置。

## 5. 检查各仓库 `.git/config` 的 SSH Host Alias

OpenViking 原生插件默认按 `peer.source = "git"` 读取仓库 `.git/config` 中的 `[remote "origin"] url`，经小写化、去 `.git`、将 `/` 转为 `-` 后计算项目 `peer_id`（标准格式为 `github.com-<owner>-<repo>`）。

如果本机某仓库为专用 deploy key 配置了自定义 SSH Host 别名（例如 `git@github.com-<alias>:<OWNER>/<REPO>.git`），OpenViking 会原样保留该别名，算出的 `peer_id` 会变成 `github.com-<alias>-<owner>-<repo>`，导致跨机项目记忆无法共享。

**处理方式（不破坏原 deploy key 鉴权）：**

编辑对应仓库的 `.git/config`（同仓库的多个本地 clone 均需同步；同一仓库下的 git worktree 共享主仓库 `.git/config`）：

```ini
[core]
	sshCommand = ssh -i ~/.ssh/<YOUR_DEPLOY_KEY> -o IdentitiesOnly=yes
[remote "origin"]
	url = git@github.com:<OWNER>/<REPO>.git
```

改完验证 SSH 鉴权仍正常：

```bash
git -C /path/to/<REPO> ls-remote --heads origin main
```

（若不便修改 `.git/config`，也可在仓库根目录放置 `.openviking/config.json` 或本地 `.openviking/config.local.json` 显式固定 `{"version": 1, "peer": {"id": "github.com-<owner>-<repo>"}}`；三端均读取该配置，但未入库的 `config.local.json` 不会自动带入新建的 git worktree。）

## 6. Codex 信任 Hooks 与三端验证

### 6.1 Codex 首次信任 Hooks

Codex 安装插件后不会自动信任其 hooks，未信任前默认启动会跳过 OpenViking `SessionStart` 注入。需在目标机器交互启动一次 `codex`：

- 在首次弹出的 **Hooks need review** 提示中选择 **Trust all and continue**；
- 若此前选了跳过，可在 Codex 会话内输入 `/hooks` 手动信任并启用 `openviking-memory` 条目，然后重启 Codex；
- 插件升级若改变 hooks 定义或捆绑脚本，Codex 会要求重新审阅并信任。

### 6.2 三端在线体检

分别运行已安装宿主的体检脚本（按目标机器实际安装的宿主与版本号执行，先通过 `ls ~/.claude/plugins/cache/openviking/openviking-memory/` / `ls ~/.codex/plugins/cache/openviking/openviking-memory/` 确认实际 `<VERSION>` 目录，例如 `1.0.2`）：

```bash
# Antigravity (agy)
node ~/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs

# Claude Code（将 <VERSION> 替换为实际安装版本目录）
node ~/.claude/plugins/cache/openviking/openviking-memory/<VERSION>/scripts/ov-memory-doctor.mjs claude-code

# Codex（将 <VERSION> 替换为实际安装版本目录）
node ~/.codex/plugins/cache/openviking/openviking-memory/<VERSION>/scripts/ov-memory-doctor.mjs codex
```

预期结果：退出码为 `0`、`0 failure(s)`（因配置了 `autoRecall: false`，体检会提示 1 条关闭注入路径的预期 warning；Codex 体检中 `codex plugin list` 若在 30 秒超时，其余检查仍会正常完成）。

### 6.3 启动注入与项目隔离核验

分别在**已有项目记忆的仓库目录**与**其他仓库 / 非 git 目录**新开会话，检查 `<openviking-context source="session-start">` 中的 `<available-memories>`：

- **项目隔离**：在目标项目目录同时加载 `viking://user/<user>/memories/preferences/`（全局）与 `viking://user/<user>/peers/github.com-<owner>-<repo>/memories/preferences/`（项目）；在其他仓库或非 git 目录仅加载全局 `preferences/`，不出现目标项目的 `peers/` 条目。
- **预算与展开**：`sessionStartMaxBytes: 0` 取消字节上限导致的提前折叠；是否完整展开仍受 `profileTokenBudget` 及各目录子预算限制，出现 `+N more` 本身不代表配置失效。
