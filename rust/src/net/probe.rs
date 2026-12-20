//! 设备探测、数据面健康度与公网连通性探测。
//!
//! 只做**观测**，不做任何写操作。三个观测维度对应三类不同性质的故障：
//!
//! | 维度 | 回答的问题 | 典型故障 |
//! |---|---|---|
//! | [`detect_dev`] | 数据网卡还在不在 | USB 重枚举、模组掉电、USB 模式切换 |
//! | [`data_plane_stalled`] | 端点有没有卡死 | 与其它 modem 插件争抢导致的 URB stall |
//! | [`check_connectivity4`] / [`check_connectivity6`] | 真能出公网吗 | 基带附着但核心网承载丢失 |

use super::shell::{real, sq};
use crate::at::{find_usb_attr, looks_like_fm350_usb};
use crate::config::Config;
use crate::warnf;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::time::{Duration, Instant};

/// 可能的 RNDIS / ECM / NCM / MBIM 数据通道驱动。
///
/// 注意这里**没有** `ccmni`：那是模组内部 AP 域的 CCCI 网卡，主机侧不存在
/// （详见 `modem::bind` 的逆向结论）。
pub const DATA_DRIVERS: &[&str] = &["rndis_host", "cdc_ether", "cdc_ncm", "qmi_wwan", "mbim"];

/// 读取网卡对应 USB 设备的 sysfs 属性（逐级向上）。
fn dev_usb_attr(name: &str, attr: &str) -> Option<String> {
    find_usb_attr(
        &PathBuf::from(format!("/sys/class/net/{}/device", name)),
        attr,
    )
}

fn is_fm350_data_dev(name: &str) -> bool {
    let vid = dev_usb_attr(name, "idVendor").unwrap_or_default();
    let pid = dev_usb_attr(name, "idProduct").unwrap_or_default();
    let vendor = dev_usb_attr(name, "manufacturer").unwrap_or_default();
    let product = dev_usb_attr(name, "product").unwrap_or_default();
    looks_like_fm350_usb(&vid, &pid, &vendor, &product)
}

/// 探测数据通道网卡名。
///
/// `data_dev=auto` 只接受 USB 描述符匹配 FM350 的网卡：同机可能挂着
/// 手机 USB 共享网络、其它厂商的 RNDIS/CDC 设备，甚至普通以太网口。旧实现
/// 会退而选择任意 CDC 网卡或按 `eth2/eth3/wwan0/usb0` 猜名，导致无模组时
/// 插件把宿主 WAN/LAN 网口当成 FM350 数据网卡，参与路由守卫/数据面自愈，
/// 反而拖死路由器网络。
///
/// 实机 FM350-GL 枚举为 MediaTek `0e8d:7127`（`product=FM350-GL`，
/// `manufacturer=Fibocom Wireless Inc.`），部分固件为 Fibocom `2cb7`；
/// 两种 VID 都必须识别。明确配置 `data_dev` 时仍要求网卡确实存在。
pub fn detect_dev(cfg: &Config) -> Option<String> {
    if cfg.data_dev != "auto" && !cfg.data_dev.is_empty() {
        let exists = fs::metadata(format!("/sys/class/net/{}", cfg.data_dev)).is_ok();
        return exists.then(|| cfg.data_dev.clone());
    }
    let entries = fs::read_dir("/sys/class/net").ok()?;
    let mut candidates: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let driver = fs::read_link(entry.path().join("device/driver"))
            .map(|p| {
                p.file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .to_string()
            })
            .unwrap_or_default();
        if DATA_DRIVERS.iter().any(|d| driver.contains(d)) && is_fm350_data_dev(&name) {
            candidates.push(name);
        }
    }
    // readdir 顺序不稳定，排序保证同构环境行为可复现
    candidates.sort();
    candidates.into_iter().next()
}

// ---------------------------------------------------------------- 防火墙区

/// 定位 wan 防火墙区的下标。
///
/// 原先硬编码 `firewall.@zone[0]`，但 `@zone[N]` 是**按配置文件出现顺序**取的，
/// 并非一定是 wan 区（实验固件的 `@zone[0]` 就是 lan 区，wan 区在
/// `@zone[1]`）。把蜂窝接口登记进 lan 区会让 fw4 把它并入 LAN 规则
/// （input/forward 全 ACCEPT），既拿不到 masq 又与 wan 区配置自相矛盾。
///
/// 优先匹配 `name='wan'`；少数配置没有 name，则以 network 列表含 `wan`/`wan6` 兜底。
pub fn wan_zone_index() -> Option<usize> {
    let (ok, out) = real("uci show firewall 2>/dev/null | grep -c '=zone$'");
    if !ok {
        return None;
    }
    let n: usize = out.trim().parse().unwrap_or(0);
    let mut fallback: Option<usize> = None;
    for i in 0..n {
        let (ok_name, name) = real(&format!("uci -q get firewall.@zone[{}].name", i));
        if ok_name && name.trim() == "wan" {
            return Some(i);
        }
        if fallback.is_none() {
            let (ok_nets, nets) = real(&format!("uci -q get firewall.@zone[{}].network", i));
            if ok_nets && nets.split_whitespace().any(|x| x == "wan" || x == "wan6") {
                fallback = Some(i);
            }
        }
    }
    fallback
}

/// 判断某个 uci 列表是否已包含指定项（用于让 add_list 幂等）。
pub fn uci_list_contains(key: &str, item: &str) -> bool {
    let (ok, out) = real(&format!("uci -q get {}", key));
    ok && out.split_whitespace().any(|x| x == item)
}

/// 找出同样绑定在该数据网卡上的**非本插件** uci 接口。
///
/// 典型场景：设备上另装了其它 modem 管理插件（如 ModemManager），它们也会
/// 在同一个网卡上建接口并周期性拨号、改写接口。两个守护同时操作一块模组会
/// 互相打断（接口反复 down/up、AT 口争用），最终把数据端点打到 stall ——
/// 表现为「配置全对却就是上不了网」。
pub fn foreign_ifaces_on_dev(cfg: &Config, dev: &str) -> Vec<String> {
    let script = format!(
        "for s in $(uci -q show network 2>/dev/null | sed -n 's/^network\\.\\([^.=]*\\)=interface$/\\1/p'); do \
         d=$(uci -q get network.$s.device 2>/dev/null); \
         [ -z \"$d\" ] && d=$(uci -q get network.$s.ifname 2>/dev/null); \
         [ \"$d\" = {} ] && echo \"$s\"; \
         done",
        sq(dev)
    );
    let (_, out) = real(&script);
    out.lines()
        .map(|l| l.trim().to_string())
        .filter(|n| !n.is_empty() && n != &cfg.iface && n != &cfg.iface_v6)
        .collect()
}

// ---------------------------------------------------------------- 数据面健康

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DataHealth {
    pub rx_packets: u64,
    pub tx_packets: u64,
    pub tx_errors: u64,
    /// 本次采样前是否**主动发过**探测包。
    ///
    /// 只有它为 true 时，才允许判定「冻结」形态的 stall —— 详见
    /// [`data_plane_stalled`] 对两种形态的说明。
    pub probe_sent: bool,
}

/// 读取数据网卡收发统计（走 sysfs，成本极低，可每轮调用）。
///
/// `probe_target = Some(addr)` 时先向该探测目标发一个 ICMP 再采样，制造一次
/// **确定的发包尝试**。冻结形态的 stall 在计数上与「链路空闲」长得一模一样
/// （两个计数器都不动），不主动发包就无法区分；而漏判的代价是整条链路持续
/// 不通，一个包的开销可以忽略。目标取 IPv4 探测列表的第一项（见
/// [`probe_targets4`]）。
pub fn data_health(dev: &str, probe_target: Option<IpAddr>) -> Option<DataHealth> {
    let mut sent = false;
    if let Some(target) = probe_target {
        // 只发一个包、短超时：目的是制造一次 xmit 尝试，不关心是否收到回应。
        let _ = real(&format!(
            "ping -c 1 -W 2 -I {} {} >/dev/null 2>&1",
            sq(dev),
            target
        ));
        sent = true;
    }
    let rd = |n: &str| -> Option<u64> {
        fs::read_to_string(format!("/sys/class/net/{}/statistics/{}", dev, n))
            .ok()
            .and_then(|s| s.trim().parse().ok())
    };
    Some(DataHealth {
        rx_packets: rd("rx_packets")?,
        tx_packets: rd("tx_packets")?,
        tx_errors: rd("tx_errors")?,
        probe_sent: sent,
    })
}

/// 判定数据面是否卡死。
///
/// USB 数据端点 stall 有两种形态，都必须覆盖 —— 只认第一种会在故障**最严重**
/// 的阶段反而检测不到：
///
/// | 形态 | 表现 | 成因 |
/// |---|---|---|
/// | A 挣扎期 | `tx_errors` 涨而 `tx_packets` 不动 | 端点 halted，每次提交 URB 都记一次错误、包却发不出去 |
/// | B 冻结期 | `tx_errors` 与 `tx_packets` **同时**不再变化 | 队列已被 `netif_stop_queue` 永久停止，连提交机会都没有 |
///
/// 实机（FM350-GL）连续观测到的演进：A 阶段 `tx_packets` 停在 1、`tx_errors`
/// 从百级涨到 787；随后进入 B 阶段，两个计数器 30 秒内全部零增量，此时
/// `rx_packets` 恒为 0、ARP 停在 INCOMPLETE。旧判据只认 A，于是 B 阶段
/// `data_guard` 全程静默（日志零条），只能靠 `net_guard` 反复重拨，而重拨
/// 根本不碰 USB 层，最终一路升到第 7 级仍无效。
///
/// 形态 B 的判定**必须**以 `cur.probe_sent` 为前提：不先制造发包尝试，它与
/// 「链路空闲」在数值上无法区分，会把空闲误判成卡死。
///
/// 不用「RX 不增长」作判据：空闲链路上本来就没有下行流量。
pub fn data_plane_stalled(prev: &DataHealth, cur: &DataHealth) -> bool {
    let struggling = cur.tx_errors > prev.tx_errors && cur.tx_packets <= prev.tx_packets;
    let frozen =
        cur.probe_sent && cur.tx_packets <= prev.tx_packets && cur.tx_errors <= prev.tx_errors;
    struggling || frozen
}

/// 判定「模组侧 RNDIS 未绑定」形态：**主机确实在发包，却从未收到任何下行帧**。
///
/// 与 [`data_plane_stalled`] 的区别：stall 是主机 USB 端点卡死（TX 发不出去，
/// `tx_errors` 涨或 TX 冻结）；本判据是 TX 稳定增长、`tx_errors` 不动，但
/// `rx_packets` 恒为 0 —— 帧已经送到模组，MD 侧没有把 PDN 绑定到 RNDIS
/// 实例上。逆向 `modem.img` 可见 D2RM 绑定状态机（`state = bind, ignore`、
/// `action_going`、`can not bind, drop`），绑定结果由 `+EMBIND: %d` URC 上报。
///
/// 这类故障在主机侧无解：重建接口、去激活重拨、复位 USB 端点都不触碰 MD
/// 内部绑定，实机表现为 `net_guard` 反复升级、`fm350v6` 每 40 秒刷新却始终
/// 无下行。必须由固件侧 `atproxy` 在模组内部下发 `AT+EMBIND`。
///
/// 但「主机侧自愈无解」只成立于**已刷配套固件**的设备：本判据只说明当前
/// 没有下行帧，无法证明设备刷了会自动绑定的 rootfs。插件侧因此保留
/// [`crate::daemon::guard::UnboundPolicy`] 兜底（`auto` 超时回落 /
/// `legacy` 不抑制），让未刷配套固件的设备继续按冷却分级自愈。
///
/// 判据要求 `cur.probe_sent`（本轮确实主动发过一个探测包）且连续两轮
/// `rx_packets == 0`，避免把空闲链路误判为未绑定；一旦出现任何下行帧即解除。
pub fn downlink_unbound(prev: &DataHealth, cur: &DataHealth) -> bool {
    cur.probe_sent
        && cur.rx_packets == 0
        && prev.rx_packets == 0
        && cur.tx_packets > prev.tx_packets
        && cur.tx_errors <= prev.tx_errors
}

// ---------------------------------------------------------------- 公网连通性

/// 默认探测目标（IPv4，逗号分隔的 IP 字面量）：俄罗斯境内 anycast
/// （Yandex DNS）加一个全球 anycast，任一可达即判定该栈连通。
///
/// 选型依据不变：两个**互相独立**的目标同时失联，才基本可断定是本机链路
/// 问题而非目标故障。原默认值是中国的 AliDNS / DNSPod anycast，从俄罗斯
/// 运营商网络访问要绕到境外节点，且它们是否回应 ICMP 并不受本插件控制；
/// 全部目标失联会一路升级到重拨，所以目标改为可配置
/// （`net_check_targets4` / `net_check_targets6`），默认值面向俄罗斯。
pub const DEFAULT_TARGETS_V4: &str = "77.88.8.8,8.8.8.8";

/// 默认探测目标（IPv6），与 IPv4 同构：Yandex DNS IPv6 加 Google DNS IPv6。
pub const DEFAULT_TARGETS_V6: &str = "2a02:6b8::feed:0ff,2001:4860:4860::8888";

/// 每个地址族最多允许的探测目标数。
pub const MAX_TARGETS: usize = 8;

/// 单次 ICMP 探测等待应答的秒数（BusyBox `ping -W`）。
const ICMP_TIMEOUT_SECS: u32 = 3;
/// DNS 兜底探测的单目标超时：正常应答在百毫秒内，再长只会拖慢「真断网」
/// 时的判定（每个目标最多多等这么久）。
const DNS_PROBE_TIMEOUT: Duration = Duration::from_millis(2000);
const DNS_PORT: u16 = 53;

/// 把一个探测目标规范化为地址字面量；非法返回 `None`。
///
/// IPv6 走 `addr::normalize_ipv6`（接受 `[...]`、zone id、点分十进制形态，
/// 输出统一的冒号形式），再交给标准库严格解析。
fn canonical_target(raw: &str, ipv4: bool) -> Option<String> {
    let s = raw.trim();
    if ipv4 {
        if !crate::addr::is_valid_ipv4(s) {
            return None;
        }
        s.parse::<Ipv4Addr>().ok().map(|a| a.to_string())
    } else {
        crate::addr::normalize_ipv6(s)?
            .parse::<Ipv6Addr>()
            .ok()
            .map(|a| a.to_string())
    }
}

/// 解析逗号分隔的探测目标列表：去空白、丢弃非法项、去重，最多
/// [`MAX_TARGETS`] 个。
///
/// 返回的是解析后的 `IpAddr` 而不是原始字符串：它们随后会被拼进
/// `ping` 命令，用 `Display` 形态输出可以从结构上杜绝 shell 注入
/// （UCI 文件可能被绕过配置校验手工改过）。
pub fn parse_targets(raw: &str, ipv4: bool) -> Vec<IpAddr> {
    let mut out: Vec<IpAddr> = Vec::new();
    for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        if out.len() >= MAX_TARGETS {
            break;
        }
        if let Some(addr) = canonical_target(item, ipv4).and_then(|s| s.parse().ok()) {
            if !out.contains(&addr) {
                out.push(addr);
            }
        }
    }
    out
}

/// 校验配置里的探测目标列表（写入配置前调用）。
///
/// 与 [`parse_targets`] 的差别：这里**任何一项非法都算失败**，而不是静默
/// 丢弃 —— 用户填错了要当场知道，否则实际生效的探测目标会比界面上看到的少。
pub fn validate_target_list(raw: &str, ipv4: bool) -> Result<(), String> {
    let items: Vec<&str> = raw.split(',').map(str::trim).collect();
    if items.iter().all(|s| s.is_empty()) {
        return Err("список не может быть пустым".into());
    }
    if items.len() > MAX_TARGETS {
        return Err(format!("не более {} адресов в списке", MAX_TARGETS));
    }
    let mut seen: Vec<String> = Vec::new();
    for item in items {
        // 读取历史配置可兼容模组的特殊写法；新配置与 LuCI 一样只接受 IP 字面量。
        let addr = canonical_target(item, ipv4)
            .filter(|_| ipv4 || item.bytes().all(|b| b.is_ascii_hexdigit() || b == b':'))
            .ok_or_else(|| {
                format!(
                    "«{}» не является допустимым {}-адресом",
                    item,
                    if ipv4 { "IPv4" } else { "IPv6" }
                )
            })?;
        if seen.contains(&addr) {
            return Err(format!("адрес повторяется: {}", item));
        }
        seen.push(addr);
    }
    Ok(())
}

/// IPv4 探测目标：配置优先；配置为空或全部非法时回落默认值。
///
/// 兜底不能省：空的探测列表会让 `net_guard` 把每一轮都判成「断网」。
pub fn probe_targets4(cfg: &Config) -> Vec<IpAddr> {
    let list = parse_targets(&cfg.net_check_targets4, true);
    if list.is_empty() {
        parse_targets(DEFAULT_TARGETS_V4, true)
    } else {
        list
    }
}

/// IPv6 探测目标，规则同 [`probe_targets4`]。
pub fn probe_targets6(cfg: &Config) -> Vec<IpAddr> {
    let list = parse_targets(&cfg.net_check_targets6, false);
    if list.is_empty() {
        parse_targets(DEFAULT_TARGETS_V6, false)
    } else {
        list
    }
}

/// 探测单个目标：ICMP echo，绑定数据网卡发出。
///
/// 为什么绑定 `-I <dev>`：多 WAN 场景下 IPv4 默认路由可能指向别的接口
/// （metric 更优），不绑定网卡会把「别的 WAN 通」误判成蜂窝链路通。
/// BusyBox ping 的 `-I` 接受网卡名；IPv6 目标优先走 `ping`，老固件的
/// BusyBox 未合并 ping6 应用时回退 `ping6`。
fn ping_iface(dev: &str, target: &IpAddr, timeout: u32) -> bool {
    let v4 = real(&format!(
        "ping -c 1 -W {} -I {} {} >/dev/null 2>&1",
        timeout,
        sq(dev),
        target
    ));
    if v4.0 {
        return true;
    }
    if target.is_ipv6() {
        return real(&format!(
            "ping6 -c 1 -W {} -I {} {} >/dev/null 2>&1",
            timeout,
            sq(dev),
            target
        ))
        .0;
    }
    false
}

/// 同一阶段的目标共享等待时间，避免八个无应答地址把巡检拖长八倍。
/// 只在阻塞池内调用。首个目标很快成功时不再发包；否则并发探测其余
/// 目标，离开 scope 前回收所有线程，下一阶段不会与本阶段重叠。
fn probe_any(targets: &[IpAddr], probe: impl Fn(IpAddr) -> bool + Sync) -> bool {
    let Some((&first, rest)) = targets.split_first() else {
        return false;
    };
    if rest.is_empty() {
        return probe(first);
    }
    std::thread::scope(|scope| {
        let probe = &probe;
        let (tx, rx) = std::sync::mpsc::channel();
        for (i, &addr) in targets.iter().take(MAX_TARGETS).enumerate() {
            let result = tx.clone();
            let worker = std::thread::Builder::new().spawn_scoped(scope, move || {
                let _ = result.send(probe(addr));
            });
            if let Err(e) = worker {
                warnf!(format_args!("公网探测线程创建失败：{}", e));
                if i == 0 {
                    return probe(first);
                }
                break;
            }
            if i == 0 && rx.recv_timeout(Duration::from_millis(150)) == Ok(true) {
                return true;
            }
        }
        drop(tx);
        rx.into_iter().any(|ok| ok)
    })
}

fn icmp_any(dev: &str, targets: &[IpAddr]) -> bool {
    probe_any(targets, |t| ping_iface(dev, &t, ICMP_TIMEOUT_SECS))
}

// ---------------------------------------------------------------- DNS 兜底

/// 构造 DNS 查询（根域 NS）：
/// `ID | flags(RD=1) | QDCOUNT=1 | AN/NS/AR=0 | QNAME="" | QTYPE=NS | QCLASS=IN`。
///
/// 选根域 NS 是因为它最短（17 字节）、任何递归服务器都必须回应；兜底探测
/// 只关心「有没有应答包」，不解析应答内容（SERVFAIL / REFUSED 也算有应答）。
fn dns_query(id: u16) -> [u8; 17] {
    let mut q = [0u8; 17];
    q[..2].copy_from_slice(&id.to_be_bytes());
    q[2] = 0x01; // flags: RD=1
    q[5] = 0x01; // QDCOUNT = 1
    q[12] = 0x00; // QNAME：零长度标签（根）
    q[14] = 0x02; // QTYPE = NS
    q[16] = 0x01; // QCLASS = IN
    q
}

/// 应答是否可采信：事务 ID 回显且 QR=1（是对查询的应答，不是别的查询包）。
fn dns_reply_ok(buf: &[u8], id: u16) -> bool {
    buf.len() >= 12 && buf[..2] == id.to_be_bytes() && buf[2] & 0x80 != 0
}

/// 事务 ID：套接字本身使用随机临时端口，ID 只需让来自同一目标的旧应答、
/// 杂散包无法冒充本次应答。
fn dns_txid() -> u16 {
    (crate::nettime::now_ms() as u16) ^ (std::process::id() as u16)
}

/// 把套接字绑定到数据网卡（`SO_BINDTODEVICE`），与 `ping -I <dev>` 同一机制：
/// 多 WAN 场景下默认路由可能指向别的接口，不绑定会把「别的 WAN 通」误判成
/// 蜂窝链路通 —— 经过别的 WAN 的 NAT 改写源地址后，查询同样能得到应答。
///
/// 需要 `CAP_NET_RAW`（daemon 以 root 运行，与 `ping -I` 的前提一致）。
/// 无权限或非 Linux 平台返回 `false`：此时**不做** DNS 兜底，判定退回
/// 「仅 ICMP」，绝不退化为不绑定网卡的探测。
#[cfg(target_os = "linux")]
fn bind_to_device(sock: &UdpSocket, dev: &str) -> bool {
    use std::os::fd::AsRawFd;
    let Ok(name) = std::ffi::CString::new(dev) else {
        return false;
    };
    let bytes = name.as_bytes_with_nul();
    // SAFETY: 指针指向以 NUL 结尾的合法缓冲区，长度含结尾 NUL；
    // sock 在调用期间存活，fd 有效。
    let rc = unsafe {
        libc::setsockopt(
            sock.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_BINDTODEVICE,
            bytes.as_ptr() as *const libc::c_void,
            bytes.len() as libc::socklen_t,
        )
    };
    rc == 0
}

#[cfg(not(target_os = "linux"))]
fn bind_to_device(_sock: &UdpSocket, _dev: &str) -> bool {
    false
}

/// 向单个目标发一次 DNS 查询并等待匹配的应答；`port` 仅供测试替换。
fn dns_probe(dev: &str, target: IpAddr, port: u16, timeout: Duration) -> bool {
    let local = if target.is_ipv4() {
        "0.0.0.0:0"
    } else {
        "[::]:0"
    };
    let Ok(sock) = UdpSocket::bind(local) else {
        return false;
    };
    if !bind_to_device(&sock, dev) {
        return false;
    }
    if sock.connect(SocketAddr::new(target, port)).is_err() {
        return false;
    }
    let id = dns_txid();
    if sock.send(&dns_query(id)).is_err() {
        return false;
    }
    let deadline = Instant::now() + timeout;
    let mut buf = [0u8; 512];
    loop {
        let remain = deadline.saturating_duration_since(Instant::now());
        if remain.is_zero() || sock.set_read_timeout(Some(remain)).is_err() {
            return false;
        }
        match sock.recv_from(&mut buf) {
            Ok((n, peer)) if peer.ip() == target && dns_reply_ok(&buf[..n], id) => return true,
            // 其它来源或 ID 不符的包：丢弃，继续等到截止时刻
            Ok(_) => continue,
            Err(_) => return false,
        }
    }
}

fn dns_any(dev: &str, targets: &[IpAddr]) -> bool {
    probe_any(targets, |t| dns_probe(dev, t, DNS_PORT, DNS_PROBE_TIMEOUT))
}

/// 上一轮的判定路径：0 未知 / 1 ICMP / 2 DNS 兜底 / 3 不通。
///
/// 只用于「只在状态变化时记一次日志」，不参与任何判定。
static REACH4: AtomicU8 = AtomicU8::new(0);
static REACH6: AtomicU8 = AtomicU8::new(0);

/// 先 ICMP，全部目标无应答再用 DNS 查询兜底。
///
/// 为什么需要兜底：目标是第三方的公共递归服务器，是否回应 ICMP 是对方的
/// 策略（限速、过滤、跨网绕行）—— 而回应 DNS 查询正是它们的本职。只认
/// ICMP 时，目标一旦不回 ping，`net_guard` 就会把一条正常的链路判成断网，
/// 重建接口乃至重拨。DNS 应答同样要求报文从绑定的数据网卡往返，所以
/// 「DNS 通」与「ICMP 通」一样能证明三层可达，不会把断掉的链路判成好。
fn reachability(
    stack: &str,
    slot: &AtomicU8,
    key: &str,
    icmp: bool,
    dns: impl Fn() -> bool,
) -> bool {
    if icmp {
        slot.store(1, Ordering::Relaxed);
        return true;
    }
    let by_dns = dns();
    let now = if by_dns { 2 } else { 3 };
    // 只在「首次落到 DNS 兜底」时记一次，避免每轮巡检刷屏
    if by_dns && slot.swap(now, Ordering::Relaxed) != now {
        warnf!(format_args!(
            "net_guard: {} 探测目标均不回应 ICMP，但 DNS 查询有应答，按连通处理；\
             ICMP 可能被目标限速或过滤，可考虑更换 {}",
            stack, key
        ));
    } else if !by_dns {
        slot.store(now, Ordering::Relaxed);
    }
    by_dns
}

/// IPv4 公网连通性探测：全部目标不可达才返回 false。
///
/// 判据是「真正能出去」，而不是「模组侧有地址」——PDP 激活、CGPADDR 有值
/// 甚至 ARP 网关可解析都不代表运营商侧会话健康（基带附着但核心网承载丢失
/// 时模组仍会代理 ARP 应答）。
pub fn check_connectivity4(cfg: &Config, dev: &str) -> bool {
    let targets = probe_targets4(cfg);
    reachability(
        "IPv4",
        &REACH4,
        "net_check_targets4",
        icmp_any(dev, &targets),
        || dns_any(dev, &targets),
    )
}

/// IPv6 公网连通性探测：与 v4 完全独立，任一目标可达即判定 v6 连通。
pub fn check_connectivity6(cfg: &Config, dev: &str) -> bool {
    let targets = probe_targets6(cfg);
    reachability(
        "IPv6",
        &REACH6,
        "net_check_targets6",
        icmp_any(dev, &targets),
        || dns_any(dev, &targets),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stalled_judges_tx_errors_not_idle_rx() {
        let a = DataHealth {
            rx_packets: 0,
            tx_packets: 2,
            tx_errors: 100,
            probe_sent: true,
        };
        // 形态 A（挣扎期）：包发不出去（tx_packets 不动），错误计数却在涨
        let stalled = DataHealth {
            rx_packets: 0,
            tx_packets: 2,
            tx_errors: 145,
            probe_sent: true,
        };
        assert!(data_plane_stalled(&a, &stalled));

        // 正常链路：tx_packets 在涨（即便同时有零星错误）
        let healthy = DataHealth {
            rx_packets: 0,
            tx_packets: 30,
            tx_errors: 101,
            probe_sent: true,
        };
        assert!(!data_plane_stalled(&a, &healthy));

        // 空闲链路：计数完全不变且**没发过探测包**，不算 stall（没流量是正常的）
        let idle = DataHealth {
            rx_packets: 0,
            tx_packets: 2,
            tx_errors: 100,
            probe_sent: false,
        };
        assert!(!data_plane_stalled(&a, &idle));
    }

    #[test]
    fn stalled_detects_frozen_queue_when_probe_sent() {
        // 形态 B（冻结期）：队列被 netif_stop_queue 永久停止后，两个计数器
        // 同时不再变化（实机：tx=1 / rx=0 / tx_err 冻结在 787）。只要本帧
        // 确实发过探测包，就应判 stall —— 这是旧判据漏掉、导致 data_guard
        // 全程静默的形态。
        let prev = DataHealth {
            rx_packets: 0,
            tx_packets: 1,
            tx_errors: 787,
            probe_sent: false,
        };
        let frozen = DataHealth {
            rx_packets: 0,
            tx_packets: 1,
            tx_errors: 787,
            probe_sent: true,
        };
        assert!(data_plane_stalled(&prev, &frozen));

        // 同样的计数，但没有发过探测包：无法与空闲区分，不能判 stall。
        assert!(!data_plane_stalled(&prev, &prev));
    }

    #[test]
    fn detect_dev_requires_existing_explicit_device() {
        let cfg = Config {
            data_dev: "fm350-test-nonexistent0".into(),
            ..Default::default()
        };
        assert_eq!(detect_dev(&cfg), None);
    }

    #[test]
    fn detect_dev_auto_does_not_guess_unrelated_eth2() {
        let cfg = Config::default();
        // 自动模式只认描述符匹配 FM350（2cb7 或 0e8d:7127）的 USB 网卡，
        // 不再按 eth2/eth3 等常见名猜测；CI/沙箱无模组时必须返回 None。
        if std::path::Path::new("/sys/class/net/eth2").exists() && is_fm350_data_dev("eth2") {
            return; // 带真实模组的开发机跳过
        }
        assert_eq!(detect_dev(&cfg), None);
    }

    #[test]
    fn data_drivers_exclude_ap_side_ccmni() {
        // ccmni 属于模组内部 AP 域，主机侧永远不该把它选作数据网卡
        assert!(!DATA_DRIVERS.iter().any(|d| d.contains("ccmni")));
        assert!(DATA_DRIVERS.contains(&"rndis_host"));
        assert!(DATA_DRIVERS.contains(&"cdc_ether"));
    }
}

#[cfg(test)]
mod downlink_tests {
    use super::{downlink_unbound, DataHealth};

    fn h(rx: u64, tx: u64, err: u64, sent: bool) -> DataHealth {
        DataHealth {
            rx_packets: rx,
            tx_packets: tx,
            tx_errors: err,
            probe_sent: sent,
        }
    }

    #[test]
    fn unbound_when_tx_grows_without_any_rx() {
        let prev = h(0, 100, 0, true);
        let cur = h(0, 108, 0, true);
        assert!(downlink_unbound(&prev, &cur));
    }

    #[test]
    fn any_rx_clears_unbound() {
        let prev = h(0, 100, 0, true);
        let cur = h(3, 108, 0, true);
        assert!(!downlink_unbound(&prev, &cur));
        let prev2 = h(7, 100, 0, true);
        let cur2 = h(7, 108, 0, true);
        assert!(!downlink_unbound(&prev2, &cur2));
    }

    #[test]
    fn idle_and_stall_are_not_unbound() {
        // 空闲：本轮没主动发包
        assert!(!downlink_unbound(&h(0, 100, 0, true), &h(0, 108, 0, false)));
        // TX 冻结（端点 stall 形态 B），交给 data_plane_stalled
        assert!(!downlink_unbound(&h(0, 100, 0, true), &h(0, 100, 0, true)));
        // tx_errors 增长（端点 stall 形态 A）
        assert!(!downlink_unbound(&h(0, 100, 3, true), &h(0, 108, 9, true)));
    }
}

#[cfg(test)]
mod connectivity_tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    /// 默认目标必须是两个互相独立、地址族正确的合法地址，且不再是中国的 anycast：
    /// 本分支面向俄罗斯运营商。
    #[test]
    fn defaults_are_two_independent_targets_per_family() {
        assert_eq!(
            parse_targets(DEFAULT_TARGETS_V4, true),
            vec![ip("77.88.8.8"), ip("8.8.8.8")]
        );
        assert_eq!(
            parse_targets(DEFAULT_TARGETS_V6, false),
            vec![ip("2a02:6b8::feed:0ff"), ip("2001:4860:4860::8888")]
        );
        assert!(validate_target_list(DEFAULT_TARGETS_V4, true).is_ok());
        assert!(validate_target_list(DEFAULT_TARGETS_V6, false).is_ok());
    }

    #[test]
    fn parse_targets_drops_invalid_dedups_and_caps() {
        assert_eq!(
            parse_targets(" 8.8.8.8 , bogus , 8.8.8.8,1.1.1.1;reboot,9.9.9.9 ", true),
            vec![ip("8.8.8.8"), ip("9.9.9.9")]
        );
        // 地址族不得混用：IPv6 列表不接受 IPv4，反之亦然
        assert!(parse_targets("8.8.8.8", false).is_empty());
        assert!(parse_targets("2a02:6b8::feed:0ff", true).is_empty());
        // 压缩与展开写法规范化为同一地址，重复被去掉
        assert_eq!(parse_targets("::1,0:0:0:0:0:0:0:1", false), vec![ip("::1")]);
        assert_eq!(parse_targets("[2606:4700:4700::1111]", false).len(), 1);
        // 上限 MAX_TARGETS 个
        let many: String = (1..=12).map(|i| format!("192.0.2.{i},")).collect();
        assert_eq!(parse_targets(&many, true).len(), MAX_TARGETS);
    }

    /// 配置为空或全部非法时必须回落默认值：空列表会让 net_guard 永远判「断网」。
    #[test]
    fn probe_targets_fall_back_to_defaults_when_config_is_unusable() {
        let c = Config {
            net_check_targets4: String::new(),
            net_check_targets6: "garbage".into(),
            ..Config::default()
        };
        assert_eq!(probe_targets4(&c), parse_targets(DEFAULT_TARGETS_V4, true));
        assert_eq!(probe_targets6(&c), parse_targets(DEFAULT_TARGETS_V6, false));
        // 部分非法：只保留合法项
        let c = Config {
            net_check_targets4: "1.1.1.1,bogus".into(),
            ..c
        };
        assert_eq!(probe_targets4(&c), vec![ip("1.1.1.1")]);
    }

    #[test]
    fn validate_target_list_reports_the_offending_item() {
        assert!(validate_target_list("8.8.8.8,8.8.4.4", true).is_ok());
        assert_eq!(
            validate_target_list("", true).unwrap_err(),
            "список не может быть пустым"
        );
        let err = validate_target_list("8.8.8.8,8.8.4.4,8.8.8.8", true).unwrap_err();
        assert!(err.contains("8.8.8.8"), "err={err}");
        let err = validate_target_list("8.8.8.8,999.8.8.8", true).unwrap_err();
        assert!(
            err.contains("999.8.8.8") && err.contains("IPv4"),
            "err={err}"
        );
        let err = validate_target_list("8.8.8.8", false).unwrap_err();
        assert!(err.contains("IPv6"), "err={err}");
    }

    #[test]
    fn target_validation_agrees_with_luci() {
        for raw in [
            "0.0.0.0",
            "192.0.2.1 192.0.2.2",
            "192.0.2.1,",
            ",192.0.2.1",
            "192.0.2.1,,192.0.2.2",
        ] {
            assert!(validate_target_list(raw, true).is_err(), "{raw}");
        }
        for raw in [
            "::",
            "0::0000",
            "0:0:0:0:0:0:0:0",
            "::1 ::2",
            "::1, ,::2",
            "[::1]",
            "fe80::1%wan",
        ] {
            assert!(validate_target_list(raw, false).is_err(), "{raw}");
        }
    }

    #[test]
    fn probe_stops_on_fast_success_and_overlaps_slow_targets() {
        let targets: Vec<_> = (1..=MAX_TARGETS)
            .map(|i| ip(&format!("192.0.2.{i}")))
            .collect();
        let started = AtomicU8::new(0);
        assert!(probe_any(&targets, |_| {
            started.fetch_add(1, Ordering::Relaxed);
            true
        }));
        assert_eq!(started.load(Ordering::Relaxed), 1);
        assert!(!probe_any(&targets, |_| false));
        // 最后一项要能在第一项仍然等待时启动。超时仅防止串行回归卡死测试。
        let (tx, rx) = std::sync::mpsc::channel();
        let rx = std::sync::Mutex::new(rx);
        assert!(probe_any(&targets, |addr| {
            if addr == targets[0] {
                return rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(3))
                    .is_ok();
            }
            if addr == targets[MAX_TARGETS - 1] {
                tx.send(()).unwrap();
            }
            false
        }));
    }

    #[test]
    fn dns_query_is_a_root_ns_lookup() {
        let q = dns_query(0x1234);
        assert_eq!(q.len(), 17);
        assert_eq!(&q[..2], &[0x12, 0x34]);
        assert_eq!(&q[2..4], &[0x01, 0x00], "flags: RD=1");
        assert_eq!(&q[4..6], &[0x00, 0x01], "QDCOUNT=1");
        // ANCOUNT / NSCOUNT / ARCOUNT 全 0
        assert_eq!(&q[6..12], &[0u8; 6]);
        // QNAME=根（零长度标签）| QTYPE=NS | QCLASS=IN
        assert_eq!(&q[12..], &[0x00, 0x00, 0x02, 0x00, 0x01]);
    }

    #[test]
    fn dns_reply_must_echo_id_and_be_a_response() {
        let q = dns_query(0xBEEF);
        let mut r = q;
        r[2] |= 0x80;
        assert!(dns_reply_ok(&r, 0xBEEF));
        assert!(!dns_reply_ok(&q, 0xBEEF), "查询本身（QR=0）不是应答");
        assert!(!dns_reply_ok(&r, 0xBEE0), "ID 不符");
        assert!(!dns_reply_ok(&r[..11], 0xBEEF), "过短");
    }

    /// 本测试进程能否把套接字绑定到网卡：需要 Linux 与 CAP_NET_RAW。
    /// 不满足时回环用例跳过（macOS 开发机、非 root 的 CI）。
    fn can_bind_device() -> bool {
        UdpSocket::bind("0.0.0.0:0")
            .map(|s| bind_to_device(&s, "lo"))
            .unwrap_or(false)
    }

    fn responder(f: impl FnOnce(&[u8]) -> Option<Vec<u8>> + Send + 'static) -> u16 {
        let server = UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let mut buf = [0u8; 128];
            let _ = server.set_read_timeout(Some(Duration::from_secs(5)));
            if let Ok((n, peer)) = server.recv_from(&mut buf) {
                if let Some(reply) = f(&buf[..n]) {
                    let _ = server.send_to(&reply, peer);
                }
            }
        });
        port
    }

    #[test]
    fn dns_probe_accepts_a_matching_reply() {
        if !can_bind_device() {
            eprintln!("skip: в этом окружении нельзя привязать сокет к интерфейсу");
            return;
        }
        let port = responder(|req| {
            assert_eq!(
                req,
                dns_query(u16::from_be_bytes([req[0], req[1]])).as_slice()
            );
            let mut r = req.to_vec();
            r[2] |= 0x80;
            Some(r)
        });
        let started = Instant::now();
        assert!(dns_probe(
            "lo",
            ip("127.0.0.1"),
            port,
            Duration::from_secs(3)
        ));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    /// ID 不符的应答不得采信，最终按超时判「不通」。
    #[test]
    fn dns_probe_ignores_mismatched_reply_and_times_out() {
        if !can_bind_device() {
            eprintln!("skip: в этом окружении нельзя привязать сокет к интерфейсу");
            return;
        }
        let port = responder(|req| {
            let mut r = req.to_vec();
            r[0] ^= 0xFF;
            r[2] |= 0x80;
            Some(r)
        });
        let started = Instant::now();
        assert!(!dns_probe(
            "lo",
            ip("127.0.0.1"),
            port,
            Duration::from_millis(800)
        ));
        assert!(started.elapsed() >= Duration::from_millis(700));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn dns_probe_reports_unreachable_when_nobody_answers() {
        if !can_bind_device() {
            eprintln!("skip: в этом окружении нельзя привязать сокет к интерфейсу");
            return;
        }
        // 端口 1（tcpmux）在回环上通常无人监听：要么 ICMP 不可达，要么静默超时
        let started = Instant::now();
        assert!(!dns_probe(
            "lo",
            ip("127.0.0.1"),
            1,
            Duration::from_millis(500)
        ));
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
