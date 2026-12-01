#!/bin/bash
# Install only the pinned standalone CLI from Google's release, without a shell setup step.
set -euo pipefail
umask 077

version=1.5.21
digest=e16448a245531879074e2959eb03b181defa25f5b8e70dfb5b2d7a0e9fac1342
url="https://github.com/google-antigravity/antigravity-cli/releases/download/$version/agy_cli_mac_arm64.tar.gz"
bin_dir="$HOME/.local/bin"
dest="$bin_dir/agy"
die() { echo "$*" >&2; exit 1; }

[[ "$(/usr/bin/uname -sm)" == "Darwin arm64" ]] || die '需要 Apple Silicon Mac。'
[[ "$(/usr/bin/id -u)" != 0 ]] || die '请以当前普通用户运行。'
[[ ! -e "$dest" && ! -L "$dest" ]] || die "$dest 已存在，已停止以保留原文件。"

stage=$(/usr/bin/mktemp -d -t agy-cli-install)
pending=''
cleanup() {
  [[ -z "$pending" ]] || /bin/rm -f "$pending"
  /bin/rm -rf "$stage"
}
trap cleanup EXIT
cd "$stage"
/usr/bin/curl --disable --proto '=https' --proto-redir '=https' --fail --location --silent --show-error \
  --connect-timeout 10 --max-time 240 --output release.tar.gz "$url"
printf '%s  release.tar.gz\n' "$digest" | /usr/bin/shasum -a 256 -c -

# Read only the CLI member into a regular staging file. Archive paths are never used as destinations.
/usr/bin/tar -tzf release.tar.gz > members
member=$(/usr/bin/awk -F/ '$NF == "agy" || $NF == "antigravity" {n++; name=$0} END {if(n==1) print name; else exit 1}' members) || die '官方归档的二进制布局与预期不符。'
[[ "$member" != -* ]] || die '无效归档条目。'
/usr/bin/tar -xOzf release.tar.gz -- "$member" > verified-agy
/usr/bin/file verified-agy | /usr/bin/grep -Eq 'Mach-O .*executable arm64' || die '发布包中没有预期的 arm64 可执行文件。'

/bin/mkdir -p "$bin_dir"
pending=$(/usr/bin/mktemp "$bin_dir/.agy-install.XXXXXXXX")
/bin/cp verified-agy "$pending"
/bin/chmod 0755 "$pending"
# Publish atomically and never replace a file installed concurrently.
/bin/ln -h "$pending" "$dest"
printf '安装路径：%s\n' "$dest"
/usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin TERM=dumb "$dest" --version </dev/null
/usr/bin/env -i HOME="$HOME" PATH=/usr/bin:/bin:/usr/sbin:/sbin TERM=dumb "$dest" acp --help </dev/null
