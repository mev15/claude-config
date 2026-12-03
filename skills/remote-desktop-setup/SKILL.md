---
name: remote-desktop-setup
description: Use when a headless Linux host (cloud VM, VPS, bare server with no monitor) needs a usable graphical desktop reachable over RustDesk — XFCE on a virtual Xorg display, RustDesk as a service, Chrome, and CJK fonts. Triggers on "给 X 装远程桌面", "配置 RustDesk", "部署图形界面", "装个桌面环境", "headless 装桌面", "remote desktop setup", "/remote-desktop-setup <host>"
---

# Remote Desktop Setup for Headless Hosts

把一台没有显示器的 Linux 主机变成可远程操作的图形桌面：XFCE + Xorg dummy 虚拟显示器 + RustDesk 服务 + Chrome + 中日韩字体。

**Announce at start:** "I'm using the remote-desktop-setup skill to provision <host> with a graphical desktop and RustDesk."

## When NOT to Use

- 只需要命令行 → 用 SSH/mosh，不要装桌面。
- 主机已有物理显示器或真实桌面会话 → 只装 RustDesk 即可，跳过 Xorg dummy 部分。
- 目标是 Windows 或 macOS → 官方安装包一键安装，本 skill 只针对 Linux headless。

## Iron Rules

1. **`logind-check-graphical=false` 必须写进 lightdm 配置。** headless 云主机没有真实 seat 硬件，logind 报 `CanGraphical=no`，lightdm 会正常启动但**永远不拉起 Xorg**，且日志里不报错。这是最容易卡住半小时的坑。
2. **绝不在 ssh 命令行里出现 `rustdesk --` 字样。** `rustdesk.service` 的 `ExecStop` 是 `pkill -f "rustdesk --"`，服务重启时会把命令行里含该字符串的**你自己的 SSH 会话**一起杀掉。所有 rustdesk 配置命令写进远端脚本文件再执行。
3. **一律 `--no-install-recommends`。** 完整 xfce4 要拉 ~384 个包，加上 `--no-install-recommends` 只要 ~175 个。云镜像根盘通常只有 7 GB，装完余量不足 1.5 GB。
4. **装完桌面必须补中日韩字体。** `--no-install-recommends` 会导致系统一个 CJK 字体都没有，Chrome 里中文全是方块。用 `fonts-wqy-microhei`（5 MB），**不要** `fonts-noto-cjk`（91 MB，多半装不下）。
5. **X 起来之后必须重启 rustdesk 服务。** 首次安装时服务先于 X 启动，不重启就没有显示器可抓。
6. **每台机器用独立密码。** 不要跨机复用。
7. **磁盘是硬约束，不是内存。** 每步 `apt-get clean`，装完 df 一下再报告。

## Step 1: 确认目标机状态

```bash
ssh -o BatchMode=yes root@<host> 'set +e
  hostname; systemd-detect-virt; grep PRETTY_NAME /etc/os-release; uname -mr; nproc
  free -h | sed -n 2,3p; df -h / | tail -1; swapon --show --noheadings || echo "(no swap)"
  systemctl get-default; pgrep -a "Xorg|xfce4-session" || echo "no display server"
  dpkg -l | awk "/^ii/ {print \$2}" | grep -E "^(xfce4|lightdm|rustdesk|google-chrome-stable)$" || echo "(none installed)"
  curl -s -o /dev/null -w "egress: %{http_code}\n" --max-time 15 https://github.com'
```

判读要点：

| 观察 | 含义 |
|---|---|
| `pgrep Xorg` 无输出 + 无桌面包 | 确认是 headless，本 skill 适用 |
| 根盘可用 < 3 GB | 装不下，先扩盘或设 `SKIP_CHROME=1` |
| 内存 < 2 GB | 能跑但很勉强，桌面+浏览器会吃满 swap，建议升配 |
| egress 非 200 | 下载会失败，先解决出网（路由表/NAT/安全组） |
| `systemctl get-default` 是 graphical.target | 云镜像默认值而已，**不代表**装了图形栈 |

## Step 2: 生成密码并执行

```bash
RD_PASS=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)
scp scripts/provision.sh root@<host>:/root/provision.sh
ssh root@<host> "chmod +x /root/provision.sh && RD_PASS='$RD_PASS' setsid /root/provision.sh \
  > /root/provision.log 2>&1 < /dev/null; echo exit=\$?"
```

脚本路径：本 skill 目录下的 `scripts/provision.sh`。

- **`setsid` + 重定向 + `</dev/null` 是必须的**，否则 rustdesk 重启会连带影响 SSH 会话（见 Iron Rule 2）。
- 全程 3-5 分钟，用后台任务跑，不要前台干等。
- 可调环境变量：`DESK_USER`（默认 ubuntu）、`RD_VER`、`SWAP_SIZE`、`WHITELIST`、`RESOLUTION`、`SKIP_CHROME`。

## Step 3: 验证

```bash
ssh root@<host> 'sed -n "/===== 7\./,\$p" /root/provision.log'
scp root@<host>:/tmp/fonttest.png /tmp/ && echo fetched
```

用 Read 工具看一眼 `fonttest.png`，中日韩和 emoji 都要正常显示。逐项核对：

- `lightdm` active，`Xorg` 和 `xfce4-session` 进程都在
- `21118` 有监听
- `verification-method / direct-server / whitelist` 三项回读正确
- `xdpyinfo` 报出预期分辨率
- 截图里没有方块字

任何一项不符 → 不要报告完成，先排查。

## Step 4: 打通网络路径

RustDesk 默认注册到官方 rendezvous 服务器，但 `whitelist` 会拒绝所有非白名单来源的连接。走 Tailscale 时：

- **Tailscale ACL 要放行 21118**，在 `dst` 里给对应 tag 加 `tag:xxx:21118`。这是最常见的最后一道卡点。
- **云厂商安全组不需要开 21118。** 流量在 WireGuard 隧道内部，安全组只看到出站 UDP 41641，有状态回包自动放行。开了反而白白暴露端口。
- Tailscale 走 DERP 中继（`tailscale ping` 显示 `direct connection not established`）时画面会明显卡。放行**出站 UDP 41641** 通常能建立直连。

不走 Tailscale 就自建 hbbs/hbbr，或用 SSH 隧道 `-L 21118:127.0.0.1:21118` 并把 `127.0.0.1` 加进白名单。

## Step 5: 汇报

给用户这几项，缺一不可：

- 连接地址 + 密码 + RustDesk ID
- 已装组件及版本
- 磁盘和内存余量（这是后续能否再装东西的依据）
- 还需用户手动做的事（ACL、安全组、升配）

## 常见故障

| 现象 | 原因 | 处理 |
|---|---|---|
| lightdm active 但没有 Xorg 进程 | `CanGraphical=no` | 加 `logind-check-graphical=false` 后重启 lightdm |
| 闲置约 10 分钟后连上全黑，客户端约 30 秒自动断开 | light-locker 锁屏，dummy 显示上切不出 greeter（Ubuntu 24.04 的 `xfce4-session` 依赖会强制拉入，26.04 不会） | `loginctl unlock-session <id>` 解锁；`~/.config/autostart/light-locker.desktop` 写 `Hidden=true` 后 `pkill -u <user> -x light-locker`（脚本已内置） |
| SSH 会话在配置 rustdesk 时突然断开 | ExecStop 的 pkill 误杀 | 见 Iron Rule 2，改用远端脚本 |
| Chrome 中文显示方块 | 没有 CJK 字体 | 装 `fonts-wqy-microhei` 后 `fc-cache -f`，**Chrome 要完全退出重开** |
| 画面卡顿 | DERP 中继 / 内存不足 | 放行出站 UDP 41641；或升配 |
| apt 装到一半没空间 | 根盘太小 | `SKIP_CHROME=1`，或扩盘后重跑（脚本幂等） |
| 连不上且无任何响应 | 网络层 | 先查路由表有无 `0.0.0.0/0 → igw`，再查 NACL，最后才是安全组 |

## 批量部署

多台机器串行执行，每台独立密码。全部完成后给一张汇总表：主机、地址、密码、ID、余量。不要并行——共享的 apt 镜像和 GitHub 下载并发容易触发限速，而且出错难定位。
