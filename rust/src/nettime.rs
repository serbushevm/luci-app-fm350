//! 独立权威时间源（NTP v4 客户端）：NTP 优先，失败回退本机设备时钟。
//!
//! ## 为什么需要它
//!
//! 路由器通常没有 RTC 或断电后时钟漂移很大，而短信发件归档、事件时间戳、
//! 任务状态等业务展示都需要可信的墙上时间。本模块与 HTTP / AT / 巡检完全
//! 解耦：由 daemon 启动一个后台 task，周期性向配置的 NTP 服务器发起一次
//! 48 字节 UDP 报文（RFC 5905 客户端模式），用 T1/T2/T3/T4 计算时钟偏差
//! 并维护全局偏移量。业务侧只调用 [`now_ms`] / [`now_ts`] / [`now_local_string`]。
//!
//! ## 口径约定
//!
//! * **墙上时间**（事件时间、任务时间、发件时间、SSH 转发更新时间、NTP 状态）
//!   一律走本模块；禁止再直接裸调 `SystemTime::now()`。未同步时如实回退设备
//!   时钟并标 `synced=false` / `source="device"`，不伪装成已校准。
//! * **间隔 / 超时 / 看门狗 / 缓存 TTL** 使用 `Instant` 或 `tokio::time::Instant`
//!   （单调时钟），不得走本模块 —— NTP 校时会跳变，拿墙上时间算耗时会误判。
//! * NTP 失败**不清空**上一次成功的偏移量：设备时钟仍然错，保留上次校准值
//!   通常远好于直接退回原始错误时间；状态里用 `stale` 提示超过两个周期。
//! * **展示时区**默认莫斯科时间（`Europe/Moscow` / UTC+3），若系统配置了非 UTC
//!   时区（`system.@system[0].zonename` / `timezone`）则优先使用系统时区；
//!   展示只格式化后端权威 epoch，不依赖浏览器或进程自身时区。
//!
//! ## 报文安全与健壮性
//!
//! * 校验响应 minimum 48 字节、mode=4、版本 3/4、LI≠3、stratum 1..=15；
//! * originate timestamp 必须逐字节回显请求的 transmit timestamp，防伪造/串包；
//! * stratum=0（KoD）直接报错并带 kiss code；零时间戳、负往返时延、超大偏差
//!   一律拒收；
//! * 多服务器按配置顺序尝试，第一个合法响应生效；dns 解析与收发都有超时，
//!   全部失败只记录 `lastError`，不影响现有偏移量与主业务。

use std::net::SocketAddr;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::net::UdpSocket;
use tokio::sync::watch;

use crate::config::Config;

/// 从 1970-01-01 到 1900-01-01 的秒数（NTP 纪元起点）。
const NTP_UNIX_OFFSET: f64 = 2_208_988_800.0;
/// NTP 服务器默认端口。
const NTP_PORT: u16 = 123;
/// 单次 NTP 查询（DNS + 收发）的单地址超时。
const QUERY_TIMEOUT: Duration = Duration::from_secs(4);
/// 默认 NTP 服务器列表（逗号分隔，按顺序尝试）：俄罗斯 pool、MSK-IX 公共
/// 服务器，最后是全球 anycast 兜底。原默认值里的腾讯 / 阿里云 NTP 面向
/// 中国大陆网络，从俄罗斯访问要绕到境外节点且未必可用。
pub const DEFAULT_SERVERS: &str = "ru.pool.ntp.org,ntp.msk-ix.ru,time.cloudflare.com";
/// 同步周期允许范围（秒）。
pub const MIN_SYNC_INTERVAL: u64 = 60;
pub const MAX_SYNC_INTERVAL: u64 = 86_400;
/// 配置校验允许的最大服务器数。
const MAX_SERVERS: usize = 8;
/// 合理偏差上限：设备时钟从 1970 起算到当前约 56 年，放宽到 100 年。
const MAX_OFFSET_SECS: f64 = 100.0 * 365.0 * 86_400.0;
/// 插件默认展示时区（莫斯科时间）。OpenWrt 出厂未配置时区（UTC）时用它：
/// 俄罗斯全境不使用夏令时，首都时区是最稳妥的缺省值。
pub const DEFAULT_TIMEZONE: &str = "Europe/Moscow";
/// 莫斯科时间固定 UTC 偏移（分钟）。
pub const DEFAULT_UTC_OFFSET_MINUTES: i32 = 3 * 60;
/// 系统时区配置读取缓存：时区修改不频繁，避免每次状态轮询都 fork `uci`。
const TIMEZONE_CACHE_TTL: Duration = Duration::from_secs(5);

/// 一次成功 NTP 交换得到的样本。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Sample {
    /// 服务器时间 − 设备时间（毫秒，可正可负）。
    pub offset_ms: f64,
    /// 往返时延（毫秒，已钳到 >= 0）。
    pub rtt_ms: f64,
    /// 服务器层级（1..=15）。
    pub stratum: u8,
}

#[derive(Debug, Clone)]
struct TimeState {
    /// 最近一次成功同步的偏移（毫秒）。
    offset_ms: f64,
    /// 是否曾经成功同步过。
    synced: bool,
    server: String,
    stratum: u8,
    rtt_ms: f64,
    /// 最近一次成功同步的权威时间（毫秒，校准后）。
    last_sync_at_ms: u64,
    /// 最近一次尝试的权威时间（毫秒）。
    last_attempt_at_ms: u64,
    /// 最近一次失败原因；成功后清空。
    last_error: String,
    /// 是否正在执行一轮同步（供前端/API 区分「进行中」与「已有结论」）。
    in_progress: bool,
}

impl Default for TimeState {
    fn default() -> Self {
        Self {
            offset_ms: 0.0,
            synced: false,
            server: String::new(),
            stratum: 0,
            rtt_ms: 0.0,
            last_sync_at_ms: 0,
            last_attempt_at_ms: 0,
            last_error: String::new(),
            in_progress: false,
        }
    }
}

static STATE: Mutex<Option<TimeState>> = Mutex::new(None);
static FORCE_SYNC: AtomicBool = AtomicBool::new(false);

fn with_state<R>(f: impl FnOnce(&mut TimeState) -> R) -> R {
    let mut guard = STATE.lock().unwrap_or_else(|p| p.into_inner());
    let st = guard.get_or_insert_with(TimeState::default);
    f(st)
}

fn snapshot_state() -> TimeState {
    with_state(|s| s.clone())
}

/// 原始设备时钟（毫秒）；本模块之外不应再直接调用。
fn device_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 把设备时间按状态里的偏移量换算为权威时间。
fn calibrate_ms(device_ms: u64, st: &TimeState) -> u64 {
    if !st.synced {
        return device_ms;
    }
    let v = device_ms as f64 + st.offset_ms;
    if v.is_finite() && v > 0.0 {
        v.round() as u64
    } else {
        device_ms
    }
}

/// 当前权威墙上时间（Unix 毫秒）。未同步时回退设备时钟。
pub fn now_ms() -> u64 {
    let device = device_now_ms();
    let st = snapshot_state();
    calibrate_ms(device, &st)
}

/// 当前权威墙上时间（Unix 秒）。
pub fn now_ts() -> u64 {
    now_ms() / 1000
}

/// 是否已成功同步过 NTP。
pub fn is_synced() -> bool {
    snapshot_state().synced
}

/// 当前权威本地时间，格式 `YYYY-MM-DD HH:MM:SS`。
///
/// 默认按莫斯科时间（UTC+3）展示；系统配置了非 UTC 时区时优先系统时区。
pub fn now_local_string() -> String {
    let now = now_ms();
    let tz = current_timezone();
    let offset = tz
        .offset_minutes_at(now)
        .unwrap_or(DEFAULT_UTC_OFFSET_MINUTES);
    format_epoch_with_offset(now, offset)
}

/// 解析出的展示时区。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimezoneInfo {
    /// IANA 时区名或系统 POSIX TZ 串（默认 `Europe/Moscow`）。
    pub name: String,
    /// `system` 表示来自系统配置，`default` 表示插件默认莫斯科时间。
    pub source: &'static str,
    /// 固定偏移（分钟）；带夏令时的系统时区为 `None`，按 libc 本地时区计算。
    pub fixed_offset_minutes: Option<i32>,
}

impl TimezoneInfo {
    /// 指定时刻该时区的 UTC 偏移（分钟）。
    pub fn offset_minutes_at(&self, ms: u64) -> Option<i32> {
        self.fixed_offset_minutes
            .or_else(|| system_offset_minutes(ms))
    }
}

#[derive(Debug, Clone, Default)]
struct SystemTimezoneRaw {
    zonename: Option<String>,
    timezone: Option<String>,
}

static TZ_CACHE: Mutex<Option<(Instant, SystemTimezoneRaw)>> = Mutex::new(None);

/// POSIX TZ 字符串（如 `CST-8`、`EST5`、`UTC0`）的固定偏移；带 DST 规则返回 `None`。
fn parse_posix_fixed_offset(raw: &str) -> Option<i32> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    let bytes = s.as_bytes();
    let mut i = 0usize;
    if bytes[0] == b'<' {
        let end = s.find('>')?;
        i = end + 1;
    } else {
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
    }
    if i == 0 || i >= bytes.len() {
        return None;
    }
    let rest = &s[i..];
    // POSIX TZ 的偏移是「本地时间 + offset = UTC」，所以 UTC 偏移要取反。
    let (sign, rest) = if let Some(r) = rest.strip_prefix('-') {
        (-1i32, r)
    } else if let Some(r) = rest.strip_prefix('+') {
        (1i32, r)
    } else {
        (1i32, rest)
    };
    let mut parts = rest.split(':');
    let h: i32 = parts.next()?.parse().ok()?;
    if !(0..=23).contains(&h) {
        return None;
    }
    let m: i32 = match parts.next() {
        Some(v) => {
            let n: i32 = v.parse().ok()?;
            if !(0..=59).contains(&n) {
                return None;
            }
            n
        }
        None => 0,
    };
    let sec: i32 = match parts.next() {
        Some(v) => {
            let n: i32 = v.parse().ok()?;
            if !(0..=59).contains(&n) {
                return None;
            }
            n
        }
        None => 0,
    };
    if parts.next().is_some() || sec != 0 {
        return None;
    }
    Some(-sign * (h * 60 + m))
}

fn is_utc_zone(name: &str) -> bool {
    matches!(
        name,
        "UTC"
            | "Etc/UTC"
            | "GMT"
            | "Etc/GMT"
            | "Etc/GMT0"
            | "Etc/GMT+0"
            | "Etc/GMT-0"
            | "GMT0"
            | "UCT"
            | "Etc/UCT"
            | "Zulu"
            | "Etc/Zulu"
            | "Universal"
            | "Etc/Universal"
    )
}

/// 已知「固定偏移、无夏令时」的 IANA 时区 → UTC 偏移（分钟）。
///
/// 刻意不依赖 `zoneinfo` 数据库：OpenWrt 默认不装 `zoneinfo-*`，libc 的
/// `localtime_r` 在 procd 服务里又拿不到 `TZ`，只会返回 UTC。俄罗斯自 2014
/// 年起全境常年使用固定偏移，按 MSK+n 逐一列出即可覆盖（萨哈林为 MSK+8）；
/// 带夏令时的时区仍交给 POSIX TZ 串或 libc。
fn fixed_zone_offset(name: &str) -> Option<i32> {
    Some(match name {
        // 俄罗斯：MSK-1 … MSK+9
        "Europe/Kaliningrad" => 2 * 60,
        "Europe/Moscow" | "Europe/Volgograd" | "Europe/Kirov" | "Europe/Simferopol" => 3 * 60,
        "Europe/Astrakhan" | "Europe/Saratov" | "Europe/Ulyanovsk" | "Europe/Samara" => 4 * 60,
        "Asia/Yekaterinburg" => 5 * 60,
        "Asia/Omsk" => 6 * 60,
        "Asia/Krasnoyarsk" | "Asia/Novosibirsk" | "Asia/Barnaul" | "Asia/Tomsk"
        | "Asia/Novokuznetsk" => 7 * 60,
        "Asia/Irkutsk" => 8 * 60,
        "Asia/Chita" | "Asia/Yakutsk" | "Asia/Khandyga" => 9 * 60,
        "Asia/Vladivostok" | "Asia/Ust-Nera" => 10 * 60,
        "Asia/Magadan" | "Asia/Sakhalin" | "Asia/Srednekolymsk" => 11 * 60,
        "Asia/Kamchatka" | "Asia/Anadyr" => 12 * 60,
        // 东亚固定偏移时区（兼容保留）
        "Asia/Shanghai" | "Asia/Chongqing" | "Asia/Harbin" | "Asia/Hong_Kong" | "Asia/Macau"
        | "Asia/Taipei" | "Asia/Singapore" | "PRC" => 8 * 60,
        "Asia/Tokyo" | "Asia/Seoul" => 9 * 60,
        _ => return None,
    })
}

/// 纯函数：按「系统时区优先，否则默认莫斯科时间」解析时区。
fn resolve_timezone_parts(zone: Option<&str>, posix: Option<&str>) -> TimezoneInfo {
    let zone = zone.map(str::trim).filter(|s| !s.is_empty());
    let posix = posix.map(str::trim).filter(|s| !s.is_empty());
    if let Some(z) = zone {
        if !is_utc_zone(z) {
            // 依次：内置固定偏移表 → 系统的 POSIX TZ 串 → 把 IANA 名本身当
            // POSIX 串解析。POSIX 串必须排在 libc 前面：procd 服务没有 `TZ`，
            // 未装 zoneinfo 的设备上 `localtime_r` 只会返回 UTC，而 OpenWrt
            // 设置 IANA 时区名时总是同时写入 `timezone`（如 Europe/Moscow ↔
            // MSK-3）。两者都解不出固定偏移（带夏令时）才交给 libc。
            let fixed = fixed_zone_offset(z)
                .or_else(|| posix.and_then(parse_posix_fixed_offset))
                .or_else(|| parse_posix_fixed_offset(z));
            return TimezoneInfo {
                name: z.to_string(),
                source: "system",
                fixed_offset_minutes: fixed,
            };
        }
    }
    if let Some(p) = posix {
        if let Some(off) = parse_posix_fixed_offset(p) {
            if off != 0 {
                return TimezoneInfo {
                    name: p.to_string(),
                    source: "system",
                    fixed_offset_minutes: Some(off),
                };
            }
        } else if !is_utc_zone(p) && !p.starts_with("UTC") && !p.starts_with("GMT") {
            // 带 DST 规则的复杂 POSIX TZ：交给 libc 本地时区计算当前偏移。
            return TimezoneInfo {
                name: p.to_string(),
                source: "system",
                fixed_offset_minutes: None,
            };
        }
    }
    TimezoneInfo {
        name: DEFAULT_TIMEZONE.to_string(),
        source: "default",
        fixed_offset_minutes: Some(DEFAULT_UTC_OFFSET_MINUTES),
    }
}

fn parse_uci_quoted(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
        t[1..t.len() - 1].replace("'\\''", "'")
    } else {
        t.to_string()
    }
}

fn read_system_timezone_raw() -> SystemTimezoneRaw {
    let mut raw = SystemTimezoneRaw::default();
    let Ok(out) = Command::new("uci")
        .args(["-q", "show", "system.@system[0]"])
        .output()
    else {
        return raw;
    };
    if !out.status.success() {
        return raw;
    }
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let Some((lhs, rhs)) = line.trim().split_once('=') else {
            continue;
        };
        let key = lhs.trim().rsplit('.').next().unwrap_or("");
        let val = parse_uci_quoted(rhs);
        if val.is_empty() {
            continue;
        }
        match key {
            "zonename" => raw.zonename = Some(val),
            "timezone" => raw.timezone = Some(val),
            _ => {}
        }
    }
    raw
}

fn cached_system_timezone() -> SystemTimezoneRaw {
    let mut guard = TZ_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((at, raw)) = guard.as_ref() {
        if at.elapsed() < TIMEZONE_CACHE_TTL {
            return raw.clone();
        }
    }
    let raw = read_system_timezone_raw();
    *guard = Some((Instant::now(), raw.clone()));
    raw
}

fn current_timezone() -> TimezoneInfo {
    let raw = cached_system_timezone();
    resolve_timezone_parts(raw.zonename.as_deref(), raw.timezone.as_deref())
}

#[cfg(unix)]
#[allow(deprecated)] // musl 目标上 libc::time_t 的弃用提示只涉及未来别名迁移，
                     // 这里按平台真实 time_t 宽度传参，兼容 32/64 位用户态
fn system_offset_minutes(ms: u64) -> Option<i32> {
    let t = (ms / 1000) as libc::time_t;
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() {
            return None;
        }
        Some((tm.tm_gmtoff / 60) as i32)
    }
}

#[cfg(not(unix))]
fn system_offset_minutes(_ms: u64) -> Option<i32> {
    None
}

/// 1970-01-01 起的天数 → 公历 (年, 月, 日)，无时区依赖。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 把权威 epoch 毫秒按固定 UTC 偏移格式化为 `YYYY-MM-DD HH:MM:SS`。
pub fn format_epoch_with_offset(ms: u64, offset_minutes: i32) -> String {
    let secs = (ms / 1000) as i64 + i64::from(offset_minutes) * 60;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        year, month, day, hour, minute, second
    )
}

/// 触发一次尽快同步（供 API 手动同步使用；后台任务在 1 秒内响应）。
pub fn request_sync() {
    FORCE_SYNC.store(true, Ordering::SeqCst);
}

/// 当前时间源状态（供 `/api/time` 与前端展示）。
pub fn status(cfg: &Config) -> Value {
    let st = snapshot_state();
    let now = calibrate_ms(device_now_ms(), &st);
    let interval_ms = cfg
        .ntp_sync_interval
        .clamp(MIN_SYNC_INTERVAL, MAX_SYNC_INTERVAL)
        * 1000;
    let stale = st.synced && now.saturating_sub(st.last_sync_at_ms) > interval_ms.saturating_mul(2);
    let timezone = current_timezone();
    let utc_offset_minutes = timezone
        .offset_minutes_at(now)
        .unwrap_or(DEFAULT_UTC_OFFSET_MINUTES);
    json!({
        "nowMs": now,
        "nowTs": now / 1000,
        "nowLocal": format_epoch_with_offset(now, utc_offset_minutes),
        "timezone": timezone.name,
        "timezoneSource": timezone.source,
        "utcOffsetMinutes": utc_offset_minutes,
        "synced": st.synced,
        "source": if st.synced { "ntp" } else { "device" },
        "server": st.server,
        "offsetMs": st.offset_ms,
        "stratum": st.stratum,
        "rttMs": st.rtt_ms,
        "lastSyncAtMs": st.last_sync_at_ms,
        "lastAttemptAtMs": st.last_attempt_at_ms,
        "lastError": st.last_error,
        "syncing": st.in_progress,
        "stale": stale,
        "enabled": cfg.ntp_enable,
        "servers": parse_servers(&cfg.ntp_servers),
    })
}

// ---------------------------------------------------------------- 服务器配置

/// 解析逗号分隔的服务器列表（去空白、去空项）。
pub fn parse_servers(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn is_valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return true;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    })
}

/// 拆分 `host[:port]`；IPv6 必须写 `[addr]:port` 或直接裸地址（用默认端口）。
fn split_server(raw: &str) -> Result<(String, u16), String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("Адрес сервера пуст".into());
    }
    let (host, port) = if let Some(rest) = s.strip_prefix('[') {
        let Some((h, tail)) = rest.split_once(']') else {
            return Err(format!("В IPv6-адресе не хватает ']': {}", s));
        };
        let port = if tail.is_empty() {
            NTP_PORT
        } else if let Some(p) = tail.strip_prefix(':') {
            p.parse::<u16>()
                .ok()
                .filter(|n| *n > 0)
                .ok_or_else(|| format!("Недопустимый порт: {}", s))?
        } else {
            return Err(format!("Недопустимый формат адреса сервера: {}", s));
        };
        (h.to_string(), port)
    } else if s.parse::<std::net::Ipv6Addr>().is_ok() {
        (s.to_string(), NTP_PORT)
    } else if let Some((h, p)) = s.rsplit_once(':') {
        let port = p
            .parse::<u16>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or_else(|| format!("Недопустимый порт: {}", s))?;
        (h.to_string(), port)
    } else {
        (s.to_string(), NTP_PORT)
    };
    if !is_valid_host(&host) {
        return Err(format!("Недопустимый адрес сервера: {}", raw.trim()));
    }
    Ok((host, port))
}

/// 校验配置里的服务器列表（写入配置前调用）。
pub fn validate_servers(raw: &str) -> Result<(), String> {
    let list = parse_servers(raw);
    if list.is_empty() {
        return Err("Список NTP-серверов не может быть пустым".into());
    }
    if list.len() > MAX_SERVERS {
        return Err(format!("Не более {} NTP-серверов", MAX_SERVERS));
    }
    for s in &list {
        split_server(s)?;
    }
    Ok(())
}

// ---------------------------------------------------------------- NTP 报文

fn unix_to_ntp(unix_secs: f64) -> f64 {
    unix_secs + NTP_UNIX_OFFSET
}

fn device_now_ntp() -> f64 {
    unix_to_ntp(device_now_ms() as f64 / 1000.0)
}

fn write_ntp_ts(dst: &mut [u8], t: f64) {
    let secs = t.floor();
    let frac = ((t - secs).clamp(0.0, 0.999_999_999) * 4_294_967_296.0) as u32;
    dst[..4].copy_from_slice(&(secs as u32).to_be_bytes());
    dst[4..8].copy_from_slice(&frac.to_be_bytes());
}

fn read_ntp_ts(src: &[u8]) -> Option<f64> {
    if src.len() < 8 {
        return None;
    }
    let secs = u32::from_be_bytes([src[0], src[1], src[2], src[3]]);
    let frac = u32::from_be_bytes([src[4], src[5], src[6], src[7]]);
    if secs == 0 && frac == 0 {
        return None;
    }
    // 返回值保持 NTP 纪元（1900 起算），与 encode_request / device_now_ntp 一致；
    // 偏差计算只做差值，纪元偏移会自然抵消。
    Some(secs as f64 + frac as f64 / 4_294_967_296.0)
}

/// 构造 NTP v4 客户端请求（48 字节，LI=0 VN=4 Mode=3，transmit=T1）。
fn encode_request(t1_ntp: f64) -> [u8; 48] {
    let mut pkt = [0u8; 48];
    pkt[0] = 0x23;
    write_ntp_ts(&mut pkt[40..48], t1_ntp);
    pkt
}

/// 解析服务器响应并按 T1/T2/T3/T4 计算偏差与时延。
fn parse_response(req: &[u8; 48], resp: &[u8], t4_ntp: f64) -> Result<Sample, String> {
    if resp.len() < 48 {
        return Err(format!("Слишком короткий ответ NTP ({} байт)", resp.len()));
    }
    let li = resp[0] >> 6;
    let vn = (resp[0] >> 3) & 0x07;
    let mode = resp[0] & 0x07;
    if !(3..=4).contains(&vn) {
        return Err(format!("Неподдерживаемая версия NTP: {}", vn));
    }
    if mode != 4 {
        return Err(format!("Ответ не от NTP-сервера (mode={})", mode));
    }
    if li == 3 {
        return Err("NTP-сервер не синхронизирован (LI=3)".into());
    }
    let stratum = resp[1];
    if stratum == 0 {
        let kiss = String::from_utf8_lossy(&resp[12..16]).trim().to_string();
        return Err(if kiss.is_empty() {
            "NTP-сервер отказывает в обслуживании (stratum=0)".into()
        } else {
            format!("NTP-сервер отказывает в обслуживании (KoD: {})", kiss)
        });
    }
    if stratum > 15 {
        return Err(format!("Недопустимый стратум NTP-сервера: {}", stratum));
    }
    // originate timestamp 必须回显请求的 transmit timestamp。
    if resp[24..32] != req[40..48] {
        return Err("Поле originate в ответе NTP не совпадает с запросом".into());
    }
    let t1 = read_ntp_ts(&req[40..48])
        .ok_or_else(|| "Недопустимая метка времени запроса".to_string())?;
    let t2 = read_ntp_ts(&resp[32..40])
        .ok_or_else(|| "Недопустимая метка времени приёма сервером".to_string())?;
    let t3 = read_ntp_ts(&resp[40..48])
        .ok_or_else(|| "Недопустимая метка времени отправки сервером".to_string())?;
    if !t4_ntp.is_finite() {
        return Err("Недопустимая локальная метка времени приёма".into());
    }
    let delay = (t4_ntp - t1) - (t3 - t2);
    if delay < -1.0 || !delay.is_finite() {
        return Err(format!(
            "Аномальное время прохождения NTP туда-обратно: {:.3}s",
            delay
        ));
    }
    let offset = ((t2 - t1) + (t3 - t4_ntp)) / 2.0;
    if !offset.is_finite() || offset.abs() > MAX_OFFSET_SECS {
        return Err(format!("Аномальное смещение времени NTP: {:.3}s", offset));
    }
    Ok(Sample {
        offset_ms: offset * 1000.0,
        rtt_ms: delay.max(0.0) * 1000.0,
        stratum,
    })
}

async fn query_addr(addr: SocketAddr, timeout: Duration) -> Result<Sample, String> {
    let bind = if addr.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    };
    let sock = UdpSocket::bind(bind)
        .await
        .map_err(|e| format!("Не удалось создать UDP-сокет: {}", e))?;
    sock.connect(addr)
        .await
        .map_err(|e| format!("Не удалось подключиться к NTP-серверу: {}", e))?;
    let req = encode_request(device_now_ntp());
    sock.send(&req)
        .await
        .map_err(|e| format!("Не удалось отправить NTP-запрос: {}", e))?;
    let mut buf = [0u8; 68];
    let n = tokio::time::timeout(timeout, sock.recv(&mut buf))
        .await
        .map_err(|_| format!("Тайм-аут ответа NTP ({} мс)", timeout.as_millis()))?
        .map_err(|e| format!("Не удалось получить ответ NTP: {}", e))?;
    let t4 = device_now_ntp();
    parse_response(&req, &buf[..n], t4)
}

/// 向单个服务器发起一次 NTP 查询（测试可直接调用；不修改全局状态）。
pub async fn query_server(server: &str, timeout: Duration) -> Result<Sample, String> {
    let (host, port) = split_server(server)?;
    let addrs: Vec<SocketAddr> =
        tokio::time::timeout(timeout, tokio::net::lookup_host((host.as_str(), port)))
            .await
            .map_err(|_| format!("Тайм-аут разрешения {}", host))?
            .map_err(|e| format!("Не удалось разрешить {}: {}", host, e))?
            .collect();
    if addrs.is_empty() {
        return Err(format!("Для {} нет доступных адресов", host));
    }
    let mut last_err = String::new();
    for addr in addrs {
        match tokio::time::timeout(timeout, query_addr(addr, timeout)).await {
            Ok(Ok(sample)) => return Ok(sample),
            Ok(Err(e)) => last_err = e,
            Err(_) => last_err = format!("Тайм-аут запроса NTP ({} мс)", timeout.as_millis()),
        }
    }
    Err(last_err)
}

fn apply_sample(server: &str, sample: Sample) {
    let device = device_now_ms();
    with_state(|st| {
        st.offset_ms = sample.offset_ms;
        st.synced = true;
        st.server = server.to_string();
        st.stratum = sample.stratum;
        st.rtt_ms = sample.rtt_ms;
        st.last_error.clear();
        st.in_progress = false;
        st.last_sync_at_ms = calibrate_ms(device, st);
    });
}

fn mark_attempt() {
    let now = now_ms();
    with_state(|st| {
        st.last_attempt_at_ms = now;
        st.in_progress = true;
    });
}

fn mark_error(err: String) {
    with_state(|st| {
        st.last_error = err;
        st.in_progress = false;
    });
}

/// 按顺序尝试服务器，第一个合法响应生效并更新全局状态。
pub async fn sync_from_servers(servers: &[String], timeout: Duration) -> Result<Sample, String> {
    mark_attempt();
    let mut errs = Vec::new();
    for server in servers {
        match query_server(server, timeout).await {
            Ok(sample) => {
                apply_sample(server, sample);
                return Ok(sample);
            }
            Err(e) => errs.push(format!("{}: {}", server, e)),
        }
    }
    let msg = if errs.is_empty() {
        "NTP-серверы не настроены".to_string()
    } else {
        errs.join("; ")
    };
    mark_error(msg.clone());
    Err(msg)
}

/// 可被关闭信号或手动同步打断的睡眠（1 秒粒度，无 `select!` 宏依赖）。
async fn wait_or_force(secs: u64, shutdown: &watch::Receiver<bool>) -> bool {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    loop {
        if *shutdown.borrow() {
            return false;
        }
        if FORCE_SYNC.swap(false, Ordering::SeqCst) {
            return true;
        }
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        let remain = deadline.saturating_duration_since(now);
        tokio::time::sleep(remain.min(Duration::from_secs(1))).await;
    }
}

/// 后台时间同步循环：启动立即尝试一次，之后按 `ntp_sync_interval` 周期执行。
///
/// 生命周期：由 daemon 在主循环启动时 `tokio::spawn`，通过 `shutdown`
/// watch 在 1 秒内感知退出信号并结束；失败只写状态不清空旧偏移量。
pub async fn run_sync_loop(shutdown: watch::Receiver<bool>) {
    loop {
        if *shutdown.borrow() {
            break;
        }
        FORCE_SYNC.store(false, Ordering::SeqCst);
        let cfg = tokio::task::spawn_blocking(crate::config::load)
            .await
            .unwrap_or_default();
        let mut wait_secs = 30;
        if cfg.ntp_enable {
            let servers = parse_servers(&cfg.ntp_servers);
            if servers.is_empty() {
                mark_attempt();
                mark_error("Список NTP-серверов пуст".into());
            } else {
                let _ = sync_from_servers(&servers, QUERY_TIMEOUT).await;
            }
            wait_secs = cfg
                .ntp_sync_interval
                .clamp(MIN_SYNC_INTERVAL, MAX_SYNC_INTERVAL);
        }
        // 等待期间若收到手动同步请求则立即开始下一轮。
        if wait_or_force(wait_secs, &shutdown).await {
            continue;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn block<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }

    fn synthetic_response(req: &[u8; 48], t2: f64, t3: f64, stratum: u8) -> [u8; 48] {
        let mut r = [0u8; 48];
        r[0] = 0x24; // LI=0 VN=4 Mode=4
        r[1] = stratum;
        r[24..32].copy_from_slice(&req[40..48]);
        write_ntp_ts(&mut r[32..40], t2);
        write_ntp_ts(&mut r[40..48], t3);
        r
    }

    #[test]
    fn timestamp_round_trip() {
        let t = unix_to_ntp(1_700_000_000.125);
        let mut buf = [0u8; 8];
        write_ntp_ts(&mut buf, t);
        let back = read_ntp_ts(&buf).unwrap();
        assert!((back - t).abs() < 1e-5, "back={back} t={t}");
        assert!(read_ntp_ts(&[0u8; 8]).is_none());
    }

    #[test]
    fn response_computes_offset_and_rtt() {
        // 设备时间 100s（unix），服务器比设备快 5s；往返 20ms，服务端处理 2ms。
        let t1 = unix_to_ntp(100.0);
        let req = encode_request(t1);
        let t2 = t1 + 5.010;
        let t3 = t2 + 0.002;
        let t4 = t1 + 0.022;
        let resp = synthetic_response(&req, t2, t3, 2);
        let sample = parse_response(&req, &resp, t4).unwrap();
        assert!(
            (sample.offset_ms - 5000.0).abs() < 0.01,
            "offset={}",
            sample.offset_ms
        );
        assert!((sample.rtt_ms - 20.0).abs() < 0.01, "rtt={}", sample.rtt_ms);
        assert_eq!(sample.stratum, 2);
    }

    #[test]
    fn response_rejects_bad_packets() {
        let t1 = unix_to_ntp(100.0);
        let req = encode_request(t1);
        let good = synthetic_response(&req, t1 + 1.0, t1 + 1.001, 2);

        assert!(parse_response(&req, &good[..47], t1 + 0.002).is_err());

        let mut bad = good;
        bad[0] = 0x23; // mode=3（客户端），不是服务器响应
        assert!(parse_response(&req, &bad, t1 + 0.002).is_err());

        let mut bad = good;
        bad[0] = 0xE4; // LI=3
        assert!(parse_response(&req, &bad, t1 + 0.002).is_err());

        let mut bad = good;
        bad[1] = 0;
        bad[12..16].copy_from_slice(b"RATE");
        let err = parse_response(&req, &bad, t1 + 0.002).unwrap_err();
        assert!(err.contains("RATE"), "err={err}");

        let mut bad = good;
        bad[1] = 16;
        assert!(parse_response(&req, &bad, t1 + 0.002).is_err());

        let mut bad = good;
        bad[24] ^= 0xFF; // originate 不回显
        assert!(parse_response(&req, &bad, t1 + 0.002).is_err());

        let mut bad = good;
        bad[32..40].fill(0);
        assert!(parse_response(&req, &bad, t1 + 0.002).is_err());
    }

    #[test]
    fn calibrate_uses_offset_only_when_synced() {
        let unsynced = TimeState::default();
        assert_eq!(calibrate_ms(1_000, &unsynced), 1_000);

        let synced = TimeState {
            offset_ms: -250.4,
            synced: true,
            ..Default::default()
        };
        assert_eq!(calibrate_ms(1_000, &synced), 750);

        let mut recovered = synced.clone();
        recovered.offset_ms = -500_000.0; // 结果 <= 0 时回退设备时钟，不产生溢出
        assert_eq!(calibrate_ms(1_000, &recovered), 1_000);
    }

    #[test]
    fn server_list_validation() {
        assert_eq!(parse_servers(" a.com , b.com ,, "), vec!["a.com", "b.com"]);
        // 默认列表：俄罗斯 pool + MSK-IX + 全球兜底，不再包含中国的 NTP 服务器
        assert_eq!(
            DEFAULT_SERVERS,
            "ru.pool.ntp.org,ntp.msk-ix.ru,time.cloudflare.com"
        );
        assert!(validate_servers(DEFAULT_SERVERS).is_ok());
        assert!(validate_servers("ru.pool.ntp.org,ntp.msk-ix.ru,time.cloudflare.com").is_ok());
        assert!(validate_servers("192.0.2.1:123").is_ok());
        assert!(validate_servers("[2001:db8::1]:123").is_ok());
        assert!(validate_servers("").is_err());
        assert!(validate_servers("bad host").is_err());
        assert!(validate_servers("host:0").is_err());
        assert!(validate_servers("host:99999").is_err());
        assert!(validate_servers("-bad.example").is_err());
        let too_many = (0..9)
            .map(|i| format!("n{}.example", i))
            .collect::<Vec<_>>()
            .join(",");
        assert!(validate_servers(&too_many).is_err());
        assert_eq!(
            split_server("ntp.msk-ix.ru").unwrap(),
            ("ntp.msk-ix.ru".into(), 123)
        );
        assert_eq!(
            split_server("127.0.0.1:12345").unwrap(),
            ("127.0.0.1".into(), 12345)
        );
    }

    #[test]
    fn timezone_defaults_to_moscow_and_system_takes_priority() {
        let def = resolve_timezone_parts(None, None);
        assert_eq!(def.name, DEFAULT_TIMEZONE);
        assert_eq!(def.name, "Europe/Moscow");
        assert_eq!(def.source, "default");
        assert_eq!(def.fixed_offset_minutes, Some(180));

        // OpenWrt 出厂的 UTC 不算「用户配置了时区」：仍按默认莫斯科时间展示
        let utc = resolve_timezone_parts(Some("UTC"), Some("UTC0"));
        assert_eq!(utc.name, DEFAULT_TIMEZONE);
        assert_eq!(utc.source, "default");
        assert_eq!(utc.fixed_offset_minutes, Some(180));

        // 俄罗斯各时区：只需 IANA 名就能得到固定偏移，不依赖 zoneinfo / TZ
        for (zone, off) in [
            ("Europe/Kaliningrad", 120),
            ("Europe/Moscow", 180),
            ("Europe/Samara", 240),
            ("Asia/Yekaterinburg", 300),
            ("Asia/Omsk", 360),
            ("Asia/Novosibirsk", 420),
            ("Asia/Irkutsk", 480),
            ("Asia/Yakutsk", 540),
            ("Asia/Vladivostok", 600),
            ("Asia/Magadan", 660),
            ("Asia/Sakhalin", 660),
            ("Asia/Kamchatka", 720),
        ] {
            let tz = resolve_timezone_parts(Some(zone), Some(""));
            assert_eq!(tz.name, zone);
            assert_eq!(tz.source, "system");
            assert_eq!(tz.fixed_offset_minutes, Some(off), "{zone}");
        }

        // 表里没有的固定偏移时区：用系统的 POSIX TZ 串，而不是回落到 libc
        let by_posix = resolve_timezone_parts(Some("Asia/Bangkok"), Some("ICT-7"));
        assert_eq!(by_posix.name, "Asia/Bangkok");
        assert_eq!(by_posix.fixed_offset_minutes, Some(420));
        // 新版 tzdata 的尖括号写法同样认得
        let bracketed = resolve_timezone_parts(Some("Asia/Bangkok"), Some("<+07>-7"));
        assert_eq!(bracketed.fixed_offset_minutes, Some(420));

        // 原有行为保持：东亚固定偏移时区照旧；带夏令时的交给 libc
        let cn = resolve_timezone_parts(Some("Asia/Shanghai"), Some("CST-8"));
        assert_eq!(cn.name, "Asia/Shanghai");
        assert_eq!(cn.source, "system");
        assert_eq!(cn.fixed_offset_minutes, Some(480));

        let ny = resolve_timezone_parts(Some("America/New_York"), Some("EST5EDT,M3.2.0,M11.1.0"));
        assert_eq!(ny.name, "America/New_York");
        assert_eq!(ny.source, "system");
        assert_eq!(ny.fixed_offset_minutes, None);

        let posix = resolve_timezone_parts(None, Some("CST-8"));
        assert_eq!(posix.source, "system");
        assert_eq!(posix.fixed_offset_minutes, Some(480));
        assert_eq!(parse_posix_fixed_offset("EST5"), Some(-300));
        assert_eq!(parse_posix_fixed_offset("IST-5:30"), Some(330));
        assert_eq!(parse_posix_fixed_offset("UTC0"), Some(0));
        assert_eq!(parse_posix_fixed_offset("CST-8DST"), None);
    }

    #[test]
    fn format_epoch_uses_selected_offset() {
        assert_eq!(format_epoch_with_offset(0, 0), "1970-01-01 00:00:00");
        assert_eq!(
            format_epoch_with_offset(1_700_000_000_000, 0),
            "2023-11-14 22:13:20"
        );
        assert_eq!(
            format_epoch_with_offset(1_700_000_000_000, 480),
            "2023-11-15 06:13:20"
        );
    }

    #[test]
    fn query_local_udp_server() {
        block(async {
            let server = UdpSocket::bind("127.0.0.1:0").await.unwrap();
            let addr = server.local_addr().unwrap();
            let fake = tokio::spawn(async move {
                let mut req = [0u8; 48];
                let (n, peer) = server.recv_from(&mut req).await.unwrap();
                assert_eq!(n, 48);
                let t1 = read_ntp_ts(&req[40..48]).unwrap();
                let t2 = t1 + 5.010;
                let t3 = t2 + 0.002;
                let resp = synthetic_response(&req, t2, t3, 2);
                server.send_to(&resp, peer).await.unwrap();
            });

            let started = Instant::now();
            let sample = query_server(
                &format!("127.0.0.1:{}", addr.port()),
                Duration::from_secs(2),
            )
            .await
            .unwrap();
            fake.await.unwrap();
            assert!(started.elapsed() < Duration::from_secs(2));
            assert!(
                (sample.offset_ms - 5000.0).abs() < 50.0,
                "offset={}",
                sample.offset_ms
            );
            assert!(sample.rtt_ms >= 0.0);
            assert_eq!(sample.stratum, 2);
        });
    }
}
