#!/bin/sh
# 用临时文件模拟 UCI 的暂存区和持久化配置，不访问系统 UCI。
set -eu
script="$(dirname "$0")/../root/etc/uci-defaults/98-fm350-ru-defaults"
work="$(mktemp -d)"
trap 'rm -f "$work/config" "$work/commits" "$work/delta"; rmdir "$work"' EXIT

logger() { :; }

uci() {
	[ "$1" = -q ] && shift
	stage=
	if [ "$1" = -t ]; then
		stage="$2/fm350"
		printf '%s\n' "$2" > "$work/delta"
		shift 2
	fi
	case "$1" in
		changes) printf '%s' "${pending_changes:-}" ;;
		get) sed -n "s/^$2=//p" "$work/config" | tail -n 1 ;;
		set)
			[ -n "$stage" ] && [ "${2%%=*}" != "${fail_key:-}" ] || return 1
			printf '%s\n' "$2" >> "$stage"
			;;
		commit)
			[ "$2" = fm350 ] && [ -s "$stage" ] && [ "${fail_commit:-0}" = 0 ] || return 1
			cat "$stage" >> "$work/config"
			echo commit >> "$work/commits"
			;;
		*) return 1 ;;
	esac
}

run_migration() (
	fail_key=${1:-}
	fail_commit=${2:-0}
	pending_changes=${3:-}
	. "$script"
)

old='fm350.main.apn=ctnet
fm350.main.dns4_primary=119.29.29.29
fm350.main.dns4_secondary=223.5.5.5
fm350.main.dns6_primary=2402:4e00::
fm350.main.dns6_secondary=2400:3200::1
fm350.main.ntp_servers=ntp.tencent.com,time.cloudflare.com,ntp.aliyun.com'
printf '%s\n' "$old" > "$work/config"

# 写到一半、提交失败、已有其他修改都必须保留脚本，下次还能完整重试。
if run_migration fm350.main.dns6_primary; then exit 1; fi
[ ! -d "$(cat "$work/delta")" ]
if run_migration '' 1; then exit 1; fi
[ ! -d "$(cat "$work/delta")" ]
if run_migration '' 0 pending; then exit 1; fi
[ "$(cat "$work/config")" = "$old" ]
[ ! -e "$work/commits" ]

run_migration
run_migration
[ "$(cat "$work/commits")" = commit ]
[ "$(uci -q get fm350.main.apn)" = internet ]
[ "$(uci -q get fm350.main.dns4_primary)" = 77.88.8.8 ]
[ "$(uci -q get fm350.main.dns4_secondary)" = 77.88.8.1 ]
[ "$(uci -q get fm350.main.dns6_primary)" = 2a02:6b8::feed:0ff ]
[ "$(uci -q get fm350.main.dns6_secondary)" = 2a02:6b8:0:1::feed:0ff ]
[ "$(uci -q get fm350.main.ntp_servers)" = ru.pool.ntp.org,ntp.msk-ix.ru,time.cloudflare.com ]

# 自定义任一 DNS 即保留整组。APN 和 NTP 单独判断。
custom="$(printf '%s\n' "$old" | sed 's/ctnet/custom/;s/119.29.29.29/192.0.2.1/;s/ntp.tencent.com/ntp.example.org/')"
printf '%s\n' "$custom" > "$work/config"
run_migration
[ "$(cat "$work/config")" = "$custom" ]
echo 'UCI 默认值迁移回归测试通过'
