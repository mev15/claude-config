#!/usr/bin/env bash
# 在新 herdr tab 中分叉当前会话（支持 Claude Code / Codex / Antigravity CLI）
# 默认先立即返回，由 setsid 脱离后台协程等源 pane 进入 idle 并落盘后再创建新 tab 执行分叉，
# 避免新 tab 读到未闭合的 tool_use 快照（如 Claude 的 Interrupted 提示）。
set -euo pipefail

SELF_PATH="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/$(basename -- "${BASH_SOURCE[0]}")"

notify_err() {
  local title="$1" body="$2"
  echo "错误: $body" >&2
  herdr notification show "$title" --body "$body" --sound request >/dev/null 2>&1 || true
}

run_worker() {
  local agent="$1" session_id="$2" workspace="$3" cwd="$4" label="$5" src_pane="$6" wait_idle="$7" gate="${8:-}" focus_mode="${9:-auto}"

  if [ -n "$gate" ]; then
    if ! ( set -C; echo "started" > "$gate" ) 2>/dev/null; then
      if [ -f "$gate" ]; then
        echo "[$(date -Is)] worker aborted: parent timed out before startup"
        rm -f "$gate"
      else
        echo "[$(date -Is)] worker aborted: failed to claim gate $gate"
      fi
      exit 0
    fi
  fi

  echo "[$(date -Is)] worker start agent=$agent session=${session_id:-<last>} workspace=$workspace cwd=$cwd label=$label src_pane=${src_pane:-<none>} wait_idle=$wait_idle"

  if [ "$wait_idle" = "1" ] && [ -n "$src_pane" ]; then
    echo "[$(date -Is)] waiting for source pane $src_pane to become idle/done..."
    if ! herdr agent wait "$src_pane" --until idle --until done --timeout 30000; then
      echo "[$(date -Is)] warn: wait idle/done timed out or failed, proceeding anyway"
    fi
    # 留出 transcript / SQLite / LS 落盘缓冲，防止读到未闭合的 tool_use
    sleep 0.6
  fi

  local focus_flag="--no-focus"
  case "$focus_mode" in
    focus)
      focus_flag="--focus"
      ;;
    no-focus)
      focus_flag="--no-focus"
      ;;
    auto)
      if [ -n "$src_pane" ]; then
        local pane_json="" src_focused=""
        if pane_json=$(herdr pane current --pane "$src_pane" 2>/dev/null); then
          src_focused=$(printf '%s' "$pane_json" | jq -r '.result.pane.focused // false' 2>/dev/null || true)
          if [ "$src_focused" = "true" ]; then
            focus_flag="--focus"
          fi
        fi
      fi
      ;;
    *)
      notify_err "hfork 失败 [$agent]" "不支持的 focus 模式: $focus_mode"
      exit 1
      ;;
  esac

  local out pane_id
  if ! out=$(herdr tab create --workspace "$workspace" --cwd "$cwd" --label "$label" "$focus_flag" 2>&1); then
    notify_err "hfork 失败 [$agent]" "创建 tab 失败: $out"
    exit 1
  fi
  pane_id=$(printf '%s' "$out" | jq -r '.result.root_pane.pane_id // empty')
  if [ -z "$pane_id" ]; then
    notify_err "hfork 失败 [$agent]" "解析新 pane_id 失败: $out"
    exit 1
  fi
  echo "[$(date -Is)] created tab label=$label pane=$pane_id focus=$focus_flag"

  local start_args=()
  case "$agent" in
    claude)
      start_args=(--kind claude --pane "$pane_id" -- --resume "$session_id" --fork-session)
      ;;
    codex)
      if [ -n "$session_id" ]; then
        start_args=(--kind codex --pane "$pane_id" -- fork "$session_id")
      else
        start_args=(--kind codex --pane "$pane_id" -- fork --last)
      fi
      ;;
    agy)
      start_args=(--kind agy --pane "$pane_id" -- --resume "$session_id")
      ;;
    *)
      notify_err "hfork 失败" "不支持的 agent: $agent"
      exit 1
      ;;
  esac

  # 新 pane 的 shell 初始化需要片刻，busy 时重试（最多 15 秒）
  local i start_out=""
  for i in $(seq 1 30); do
    if start_out=$(herdr agent start "$label" "${start_args[@]}" 2>&1); then
      echo "[$(date -Is)] agent started: $start_out"
      break
    fi
    case "$start_out" in
      *agent_pane_busy*)
        if [ "$i" -eq 30 ]; then
          notify_err "hfork 失败 [$agent]" "等待新 pane shell 就绪超时: $start_out"
          exit 1
        fi
        sleep 0.5
        ;;
      *)
        notify_err "hfork 失败 [$agent]" "agent 启动失败: $start_out"
        exit 1
        ;;
    esac
  done

  if [ "$agent" = "agy" ]; then
    # agy CLI 无 --fork 参数：加载源会话就绪后向新 tab 注入 /fork 切分独立分支
    sleep 0.5
    if ! herdr agent prompt "$pane_id" "/fork"; then
      herdr pane send-text "$pane_id" "/fork"
      sleep 0.2
      herdr pane send-keys "$pane_id" enter
    fi
    echo "[$(date -Is)] sent /fork to agy pane $pane_id"
  fi

  echo "[$(date -Is)] worker done pane=$pane_id"
}

if [ "${1:-}" = "--_worker" ]; then
  shift
  run_worker "$@"
  exit 0
fi

ARG_SESSION=""
ARG_AGENT=""
ARG_LABEL=""
FOCUS_MODE="auto"
DRY_RUN=0
SYNC_MODE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --session)
      ARG_SESSION="${2:-}"
      shift 2
      ;;
    --session=*)
      ARG_SESSION="${1#*=}"
      shift
      ;;
    --agent)
      ARG_AGENT="${2:-}"
      shift 2
      ;;
    --agent=*)
      ARG_AGENT="${1#*=}"
      shift
      ;;
    --label)
      ARG_LABEL="${2:-}"
      shift 2
      ;;
    --label=*)
      ARG_LABEL="${1#*=}"
      shift
      ;;
    --focus)
      FOCUS_MODE="focus"
      shift
      ;;
    --no-focus)
      FOCUS_MODE="no-focus"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --sync)
      SYNC_MODE=1
      shift
      ;;
    -h|--help)
      echo "用法: herdr-fork.sh [--session <id>] [--agent claude|codex|agy] [--label <name>] [--focus|--no-focus] [--sync] [--dry-run]"
      exit 0
      ;;
    *)
      echo "错误: 未知参数: $1" >&2
      exit 1
      ;;
  esac
done

# 过滤未展开的模板占位符（如在 Codex/AGY 中字面传入 ${CLAUDE_SESSION_ID}）
case "$ARG_SESSION" in
  ""|*'${'*|*'$CLAUDE_'*) ARG_SESSION="" ;;
esac

# 沿父进程 PID 链查找 Claude Code 活跃会话文件 (~/.claude/sessions/<pid>.json)
find_claude_session_by_pid() {
  local sessions_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/sessions"
  [ -d "$sessions_dir" ] || return 1
  local pid="$$"
  local depth=0
  while [ "$pid" -gt 1 ] && [ "$depth" -lt 20 ]; do
    local f="$sessions_dir/${pid}.json"
    if [ -f "$f" ]; then
      local sid
      sid=$(jq -r '.sessionId // empty' "$f" 2>/dev/null || true)
      if [ -n "$sid" ]; then
        printf '%s' "$sid"
        return 0
      fi
    fi
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]' || echo 0)
    [ -n "$pid" ] || break
    depth=$((depth + 1))
  done
  return 1
}

# 识别当前 agent 类型与 session/conversation ID
AGENT="$ARG_AGENT"
SESSION_ID=""

if [ -z "$AGENT" ]; then
  if [ -n "${ANTIGRAVITY_CONVERSATION_ID:-}" ] || [ "${ANTIGRAVITY_AGENT:-}" = "1" ]; then
    AGENT="agy"
  elif [ -n "${CODEX_THREAD_ID:-}" ] || [ -n "${CODEX_SESSION_ID:-}" ]; then
    AGENT="codex"
  elif [ -n "$ARG_SESSION" ] || [ -n "${CLAUDE_CODE_SESSION_ID:-}" ]; then
    AGENT="claude"
  elif sid=$(find_claude_session_by_pid); then
    AGENT="claude"
    SESSION_ID="$sid"
  elif command -v herdr >/dev/null 2>&1 && [ "${HERDR_ENV:-}" = "1" ]; then
    AGENT=$(herdr pane current --current 2>/dev/null | jq -r '.result.pane.agent // empty' 2>/dev/null || true)
  fi
fi

case "$AGENT" in
  claude)
    if [ -z "$SESSION_ID" ]; then
      SESSION_ID="${ARG_SESSION:-${CLAUDE_CODE_SESSION_ID:-}}"
    fi
    if [ -z "$SESSION_ID" ]; then
      SESSION_ID=$(find_claude_session_by_pid || true)
    fi
    [ -n "$SESSION_ID" ] || { echo "错误: [claude] 拿不到当前 session id" >&2; exit 1; }
    ;;
  codex)
    SESSION_ID="${CODEX_THREAD_ID:-${CODEX_SESSION_ID:-$ARG_SESSION}}"
    ;;
  agy)
    SESSION_ID="${ANTIGRAVITY_CONVERSATION_ID:-$ARG_SESSION}"
    [ -n "$SESSION_ID" ] || { echo "错误: [agy] 拿不到当前 ANTIGRAVITY_CONVERSATION_ID" >&2; exit 1; }
    ;;
  *)
    echo "错误: 无法识别当前 agent（仅支持 claude / codex / agy，检测到: '${AGENT:-空}'）" >&2
    exit 1
    ;;
esac

label="${ARG_LABEL:-fork-$(date +%H%M%S)}"

if [ "$DRY_RUN" -eq 1 ]; then
  mode="async(wait-idle)"
  [ "$SYNC_MODE" -eq 1 ] && mode="sync"
  echo "DRY_RUN mode=$mode focus=$FOCUS_MODE agent=$AGENT session_id=${SESSION_ID:-<--last>} label=$label cwd=$PWD workspace=${HERDR_WORKSPACE_ID:-<unset>} pane=${HERDR_PANE_ID:-<unset>}"
  case "$AGENT" in
    claude) echo "CMD: herdr agent start $label --kind claude --pane <pane_id> -- --resume $SESSION_ID --fork-session" ;;
    codex)
      if [ -n "$SESSION_ID" ]; then
        echo "CMD: herdr agent start $label --kind codex --pane <pane_id> -- fork $SESSION_ID"
      else
        echo "CMD: herdr agent start $label --kind codex --pane <pane_id> -- fork --last"
      fi
      ;;
    agy) echo "CMD: herdr agent start $label --kind agy --pane <pane_id> -- --resume $SESSION_ID (+ 发送 /fork)" ;;
  esac
  exit 0
fi

[ "${HERDR_ENV:-}" = "1" ] || { echo "错误: 不在 herdr 环境中（HERDR_ENV!=1）" >&2; exit 1; }
[ -n "${HERDR_WORKSPACE_ID:-}" ] || { echo "错误: 拿不到 HERDR_WORKSPACE_ID" >&2; exit 1; }
command -v herdr >/dev/null 2>&1 || { echo "错误: PATH 中找不到 herdr" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || { echo "错误: PATH 中找不到 jq" >&2; exit 1; }

# 去重锁: 15 秒窗口内同一源会话只 fork 一次
lock="/tmp/herdr-hfork-${AGENT}-${SESSION_ID:-last}.lock"
now=$(date +%s)
last=$(cat "$lock" 2>/dev/null || echo 0)
if [ $((now - last)) -lt 15 ]; then
  echo "跳过: ${last} 已 fork 过，${now} 重复触发"
  exit 0
fi
echo "$now" > "$lock"

src_pane="${HERDR_PANE_ID:-}"
log_file="/tmp/herdr-hfork-${AGENT}-${label}.log"

if [ "$SYNC_MODE" -eq 1 ]; then
  run_worker "$AGENT" "$SESSION_ID" "$HERDR_WORKSPACE_ID" "$PWD" "$label" "$src_pane" 0 "" "$FOCUS_MODE"
  echo "OK [$AGENT]: 新 tab \"$label\" 已启动分叉会话，源 session ${SESSION_ID:-latest}"
  exit 0
fi

# 脱离当前进程组启动后台协程：先让本工具立刻返回、源会话收尾落盘进入 idle，再拉起新 tab
# 先同步清空日志，并通过每调用独立的原子 gate 文件（O_CREAT|O_EXCL）与 worker 握手：
# 1) 父进程退出前确认 worker 已进入 run_worker（即已完成 setsid 切入独立 PGID/SID），
#    避免像 AGY run_command 这样在主命令退出瞬间 SIGKILL 原进程组时误杀后台 worker；
# 2) 若启动超时，父进程先原子抢占 gate 再删去重锁，迟到 worker 见到已占位 gate 会直接退出，不会重复建 tab。
: > "$log_file"
gate_file="${log_file}.$$.gate"
rm -f "$gate_file"
if command -v setsid >/dev/null 2>&1; then
  if setsid -f true </dev/null >/dev/null 2>&1; then
    setsid -f bash "$SELF_PATH" --_worker "$AGENT" "$SESSION_ID" "$HERDR_WORKSPACE_ID" "$PWD" "$label" "$src_pane" 1 "$gate_file" "$FOCUS_MODE" </dev/null >>"$log_file" 2>&1
  else
    setsid bash "$SELF_PATH" --_worker "$AGENT" "$SESSION_ID" "$HERDR_WORKSPACE_ID" "$PWD" "$label" "$src_pane" 1 "$gate_file" "$FOCUS_MODE" </dev/null >>"$log_file" 2>&1 &
    disown 2>/dev/null || true
  fi
else
  nohup bash "$SELF_PATH" --_worker "$AGENT" "$SESSION_ID" "$HERDR_WORKSPACE_ID" "$PWD" "$label" "$src_pane" 1 "$gate_file" "$FOCUS_MODE" </dev/null >>"$log_file" 2>&1 &
  disown 2>/dev/null || true
fi

worker_ready=0
for _ in $(seq 1 60); do
  if [ "$(cat "$gate_file" 2>/dev/null || true)" = "started" ]; then
    worker_ready=1
    break
  fi
  sleep 0.05
done
if [ "$worker_ready" -ne 1 ]; then
  if ( set -C; echo "aborted" > "$gate_file" ) 2>/dev/null; then
    rm -f "$lock"
    echo "错误: [$AGENT] 后台分叉 worker 启动超时（日志: $log_file）" >&2
    [ -s "$log_file" ] && cat "$log_file" >&2
    exit 1
  fi
  # set -C 失败可能是 worker 刚在超时边界占位，也可能是文件系统错误；
  # 仅当确认本次 gate_file 确实包含 started 时才视作启动成功，否则保留锁并报告状态未确认。
  for _ in $(seq 1 10); do
    if [ "$(cat "$gate_file" 2>/dev/null || true)" = "started" ]; then
      worker_ready=1
      break
    fi
    sleep 0.02
  done
  if [ "$worker_ready" -ne 1 ]; then
    echo "错误: [$AGENT] 后台分叉 worker 状态未确认（已保留去重锁以防重复建 tab，日志: $log_file）" >&2
    [ -s "$log_file" ] && cat "$log_file" >&2
    exit 1
  fi
fi
rm -f "$gate_file"

echo "OK [$AGENT]: 已排入分叉，本轮回复结束后将自动打开新 tab \"$label\"（源 session ${SESSION_ID:-latest}，日志: $log_file）"
