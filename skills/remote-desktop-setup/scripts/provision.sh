#!/bin/bash
# Provision a headless Linux host with XFCE + Xorg dummy + RustDesk + Chrome + CJK fonts.
# Runs ON THE TARGET as root. Idempotent: safe to re-run.
#
# Required env:
#   RD_PASS       RustDesk permanent password (unique per host)
# Optional env:
#   DESK_USER     desktop/autologin user            (default: ubuntu)
#   RD_VER        RustDesk version                  (default: 1.4.9)
#   SWAP_SIZE     swapfile size, "" to skip          (default: 2G)
#   WHITELIST     RustDesk IP whitelist, CIDR ok     (default: 100.64.0.0/10 = Tailscale CGNAT)
#   RESOLUTION    virtual screen size                (default: 1600x900)
#   SKIP_CHROME   set to 1 to skip Chrome           (saves ~440MB)
set -u
export DEBIAN_FRONTEND=noninteractive

: "${RD_PASS:?RD_PASS is required}"
DESK_USER="${DESK_USER:-ubuntu}"
RD_VER="${RD_VER:-1.4.9}"
SWAP_SIZE="${SWAP_SIZE:-2G}"
WHITELIST="${WHITELIST:-100.64.0.0/10}"
RESOLUTION="${RESOLUTION:-1600x900}"
SKIP_CHROME="${SKIP_CHROME:-0}"

step() { echo; echo "===== $* ====="; }
die()  { echo "!!!!! FAILED: $*"; exit 1; }

id "$DESK_USER" >/dev/null 2>&1 || die "user $DESK_USER does not exist (set DESK_USER)"

case "$(dpkg --print-architecture)" in
    arm64) RD_ARCH=aarch64; CHROME_ARCH=arm64 ;;
    amd64) RD_ARCH=x86_64;  CHROME_ARCH=amd64 ;;
    *)     die "unsupported architecture $(dpkg --print-architecture)" ;;
esac
echo "arch=$RD_ARCH user=$DESK_USER rustdesk=$RD_VER res=$RESOLUTION"

step "1. swap ${SWAP_SIZE:-<skipped>}"
if [ -n "$SWAP_SIZE" ]; then
    if [ ! -f /swapfile ]; then
        fallocate -l "$SWAP_SIZE" /swapfile && chmod 600 /swapfile && mkswap -q /swapfile
    fi
    swapon /swapfile 2>/dev/null
    grep -q "^/swapfile" /etc/fstab || echo "/swapfile none swap sw 0 0" >> /etc/fstab
    swapon --show --noheadings
fi

step "2. Xorg dummy + lightdm autologin"
mkdir -p /etc/X11/xorg.conf.d /etc/lightdm/lightdm.conf.d /var/lib/lightdm/data
W="${RESOLUTION%x*}"; H="${RESOLUTION#*x}"
cat > /etc/X11/xorg.conf.d/10-dummy.conf <<EOF
Section "Device"
    Identifier "DummyDevice"
    Driver "dummy"
    VideoRam 256000
EndSection
Section "Monitor"
    Identifier "DummyMonitor"
    HorizSync 28.0-80.0
    VertRefresh 48.0-75.0
    Modeline "1600x900" 118.25 1600 1696 1856 2112 900 903 908 934 -hsync +vsync
    Modeline "1280x720" 74.50 1280 1344 1472 1664 720 723 728 748 -hsync +vsync
EndSection
Section "Screen"
    Identifier "DummyScreen"
    Device "DummyDevice"
    Monitor "DummyMonitor"
    DefaultDepth 24
    SubSection "Display"
        Depth 24
        Virtual $W $H
        Modes "1600x900" "1280x720"
    EndSubSection
EndSection
EOF
# logind reports CanGraphical=no on headless cloud instances (no real GPU/seat hardware).
# Without logind-check-graphical=false, lightdm starts but NEVER launches Xorg -- silent failure.
cat > /etc/lightdm/lightdm.conf.d/50-autologin.conf <<EOF
[Seat:*]
autologin-user=$DESK_USER
autologin-user-timeout=0
autologin-session=xfce
user-session=xfce

[LightDM]
logind-check-graphical=false
EOF
# light-locker locks after X idle timeout (600s) by switching to a greeter VT, which never
# appears on a dummy display -> remote screen stuck black. RustDesk password is the gate instead.
mkdir -p "/home/$DESK_USER/.config/autostart"
printf '[Desktop Entry]\nHidden=true\n' > "/home/$DESK_USER/.config/autostart/light-locker.desktop"
chown -R "$DESK_USER:$DESK_USER" "/home/$DESK_USER/.config"
echo "configs written"

step "3. XFCE desktop stack"
apt-get update -qq
# --no-install-recommends is mandatory: full xfce4 pulls ~384 packages vs ~175,
# and these cloud images typically ship a ~7GB root disk.
apt-get install -y --no-install-recommends \
    xfce4 xfce4-terminal xserver-xorg-core xserver-xorg-video-dummy \
    lightdm lightdm-gtk-greeter dbus-x11 xfonts-base || die "desktop install"
apt-get clean
echo "=== DESKTOP OK ==="

step "4. RustDesk $RD_VER"
cd /root
RD_DEB="rustdesk-${RD_VER}-${RD_ARCH}.deb"
[ -f "$RD_DEB" ] || curl -fsSL -o "$RD_DEB" \
    "https://github.com/rustdesk/rustdesk/releases/download/${RD_VER}/${RD_DEB}" || die "rustdesk download"
apt-get install -y "/root/$RD_DEB" || die "rustdesk install"
apt-get clean
echo "=== RUSTDESK OK ==="

if [ "$SKIP_CHROME" != "1" ]; then
    step "5. Google Chrome stable"
    cd /root
    CHROME_DEB="google-chrome-stable_current_${CHROME_ARCH}.deb"
    [ -f "$CHROME_DEB" ] || curl -fsSL -o "$CHROME_DEB" \
        "https://dl.google.com/linux/direct/${CHROME_DEB}" || die "chrome download"
    apt-get install -y "/root/$CHROME_DEB" || die "chrome install"
    apt-get clean
    mkdir -p "/home/$DESK_USER/Desktop"
    cp /usr/share/applications/google-chrome.desktop "/home/$DESK_USER/Desktop/" 2>/dev/null
    chmod +x "/home/$DESK_USER/Desktop/google-chrome.desktop" 2>/dev/null
    chown -R "$DESK_USER:$DESK_USER" "/home/$DESK_USER/Desktop"
    echo "=== CHROME OK ==="
fi

step "6. CJK + emoji fonts"
# --no-install-recommends above leaves ZERO CJK fonts -> every CJK glyph renders as tofu.
# wqy-microhei is 5MB and covers zh/ja/ko; fonts-noto-cjk is 91MB and usually will not fit.
apt-get install -y --no-install-recommends fonts-wqy-microhei fonts-noto-color-emoji
apt-get clean
fc-cache -f >/dev/null 2>&1
echo "zh=$(fc-list :lang=zh | wc -l) ja=$(fc-list :lang=ja | wc -l) emoji=$(fc-list | grep -ci emoji)"
echo "=== FONTS OK ==="

step "7. start lightdm"
systemctl enable lightdm >/dev/null 2>&1
systemctl restart lightdm
sleep 10
systemctl is-active lightdm
pgrep -a Xorg | cut -c1-140 || echo "!!! NO XORG"
pgrep -a xfce4-session | cut -c1-80 || echo "!!! NO XFCE"

step "8. restart rustdesk so it attaches to the new X session"
# The service starts before X exists on first install; without this it has no display to capture.
systemctl restart rustdesk
sleep 8

step "9. rustdesk options"
RD=/usr/bin/rustdesk
$RD --password "$RD_PASS"
$RD --option verification-method use-permanent-password
$RD --option direct-server Y
$RD --option whitelist "$WHITELIST"
sleep 3
for k in verification-method direct-server whitelist; do
    printf "%s = %s\n" "$k" "$($RD --option $k)"
done
echo "id = $($RD --get-id)"

step "10. verification"
ps -eo user,pid,args | grep -E "rustdesk|Xorg" | grep -v grep | cut -c1-110
ss -tlnp 2>/dev/null | grep 21118 || echo "!!! NO 21118 LISTENER"
su - "$DESK_USER" -c "DISPLAY=:0 XAUTHORITY=/var/run/lightdm/root/:0 xdpyinfo 2>/dev/null | grep dimensions" \
    || echo "(xdpyinfo unavailable)"
if [ "$SKIP_CHROME" != "1" ]; then
    google-chrome --version
    timeout 60 su - "$DESK_USER" -c "google-chrome --headless=new --no-sandbox --disable-gpu \
        --hide-scrollbars --window-size=700,160 --screenshot=/tmp/fonttest.png \
        \"data:text/html;charset=utf-8,<body style=margin:20px><h2 style=font-family:sans-serif>中文测试 日本語 한국어 😀 Hello</h2></body>\"" \
        >/dev/null 2>&1
    ls -la /tmp/fonttest.png 2>/dev/null || echo "!!! NO SCREENSHOT"
fi
df -h / | tail -1
free -h | sed -n 2,3p

echo
echo "===== PROVISION COMPLETE ====="
