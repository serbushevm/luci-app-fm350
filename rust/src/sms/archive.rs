//! 本地发件归档：把「发出过什么」留在路由器本地，与模组格位的生命周期解耦。
//!
//! ## 为什么要有它
//!
//! 模组存储的发出短信要么没有（多数运营商不回填 MO 格位）、要么被自动清理；
//! 而「只发出去过、从没收到过」的号码在纯模组视图下整个会话会消失。MT5700
//! 项目的 sms_store 用一套 900 行的归档库验证了这条需求，这里取它的**最小
//! 可用子集**：JSONL 追加写 + 指纹去重 + 按号码/指纹删除。
//!
//! ## 形态
//!
//! 每个号码一个文件：`<dir>/<会话哈希>.jsonl`（哈希避免号码直接出现在
//! 文件名里），一行一条 JSON 记录。写失败**不影响**发送结论 —— 归档是
//! 附带动作，模组已确认收下的短信不能因为写盘失败被报成失败。
//!
//! 与 MT5700 的差异（有意为之）：
//! * 只归档**发出**的短信。收到的短信在模组存储里本来就有权威副本，
//!   再抄一份反而引入两处数据源的一致性问题。
//! * `store_read` / `store_stats` / `store_drop` 的返回形状与 MT5700 前端
//!   的消费契约一致（entries / count,totalBytes,maxBytes,conversations），
//!   这样移植过来的短信中心页不用为两套后端写两套解析。

use std::hash::{Hash, Hasher};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::pdu::conversation_number;

/// 归档目录。持久分区（模组重启不清空）；目录不存在时惰性创建。
pub fn archive_dir() -> PathBuf {
    PathBuf::from("/usr/share/fm350/sms_archive")
}

/// 一条归档记录。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Record {
    /// `sent` / `received`（当前只写 sent，读侧两种都认，便于将来扩展）。
    pub direction: String,
    pub number: String,
    pub content: String,
    /// 写入时刻（本地时区字符串）；发出短信按 TS 23.040 不带时刻，
    /// 前端以 `time_approx` 标注「近似」。
    pub time: Option<String>,
    pub time_approx: bool,
    /// `方向|号码|时间|内容` 的 FNV-1a 64 位哈希（去重与定向删除的依据）。
    ///
    /// 不用 `std::collections::hash_map::DefaultHasher`：标准库不保证其
    /// 算法跨 Rust 版本稳定，升级工具链重编译后旧记录会对不上指纹/文件名。
    pub fingerprint: String,
}

/// 会话元信息（store_stats 的 conversations 项）。
#[derive(Debug, Serialize)]
pub struct ConversationMeta {
    pub number: String,
    pub count: usize,
    pub total_bytes: usize,
    pub last_time: Option<String>,
}

/// 归档统计（store_stats 的 result）。
#[derive(Debug, Default, Serialize)]
pub struct ArchiveStats {
    pub count: usize,
    pub total_bytes: usize,
    pub max_bytes: usize,
    pub conversations: Vec<ConversationMeta>,
}

/// FNV-1a 64 位：实现固定、跨 Rust 版本稳定，适合落盘后再读回比对的标识。
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// 记录指纹：与前端约定的「方向|号码|时间|内容」哈希。
/// 前端删除时回传原始字段，后端算指纹，两端口径单一。
pub fn fingerprint(direction: &str, number: &str, time: Option<&str>, content: &str) -> String {
    let mut buf = Vec::with_capacity(direction.len() + number.len() + content.len() + 32);
    for field in [direction, number, time.unwrap_or(""), content] {
        buf.extend_from_slice(field.as_bytes());
        buf.push(0x1f); // 字段分隔符，避免拼接歧义
    }
    format!("{:016x}", fnv1a64(&buf))
}

/// 旧版 `DefaultHasher` 指纹：仅用于兼容升级前已落盘的归档记录
/// （旧记录 `fingerprint` 字段与文件名都是这个算法算的）。新写记录不再使用。
fn legacy_fingerprint(direction: &str, number: &str, time: Option<&str>, content: &str) -> String {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    (direction, number, time.unwrap_or(""), content).hash(&mut h);
    format!("{:016x}", h.finish())
}

/// 同一会话可能同时有旧哈希文件、8 / 9 开头的文件和新版 7 开头的文件。
/// 按首条有效记录识别归属，读取时合并，升级不改写旧文件。
fn files(dir: &Path) -> impl Iterator<Item = PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "jsonl"))
}

fn records(path: &Path) -> impl Iterator<Item = Record> {
    std::fs::File::open(path)
        .into_iter()
        .flat_map(|f| std::io::BufReader::new(f).lines().map_while(Result::ok))
        .filter_map(|line| serde_json::from_str(&line).ok())
}

fn conversation_files<'a>(dir: &Path, key: &'a str) -> impl Iterator<Item = PathBuf> + 'a {
    files(dir).filter(move |p| {
        records(p)
            .next()
            .is_some_and(|r| conversation_number(&r.number) == key)
    })
}

fn path_for(dir: &Path, number: &str) -> PathBuf {
    dir.join(format!("{:016x}.jsonl", fnv1a64(number.as_bytes())))
}

// 避免删除时的文件替换覆盖同时追加的短信。
static WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 追加一条发出记录。失败不影响调用方主流程（发送结论已由模组确认）。
pub fn record_sent(number: &str, content: &str) {
    let number = conversation_number(number);
    // 发出时间戳盖在权威时间源上（NTP 优先、失败回退设备时钟）：
    // 已同步时是精确时间；未同步时仍标记 approximate，前端如实显示「近似」。
    let time = crate::nettime::now_local_string();
    let time_approx = !crate::nettime::is_synced();
    let time_opt = if time.is_empty() { None } else { Some(time) };
    let rec = Record {
        direction: "sent".into(),
        number: number.to_string(),
        content: content.to_string(),
        time: time_opt.clone(),
        time_approx,
        // 指纹必须带时间：同一号码重复发送相同正文（例如多次发送「108」）
        // 是不同消息，不能按正文去重，否则第二次发送成功后界面因没有再归档
        // 而看不到新气泡，看起来像「发送失败」。
        fingerprint: fingerprint("sent", &number, time_opt.as_deref(), content),
    };
    let _ = append(&archive_dir(), &rec);
}

fn append(dir: &Path, rec: &Record) -> std::io::Result<()> {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    std::fs::create_dir_all(dir)?;
    // 旧指纹可能不含时间，按会话内的原始字段判断同秒重试。
    if conversation_files(dir, &rec.number)
        .flat_map(|p| records(&p))
        .any(|r| r.direction == rec.direction && r.time == rec.time && r.content == rec.content)
    {
        return Ok(());
    }
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path_for(dir, &rec.number))?;
    writeln!(f, "{}", serde_json::to_string(rec)?)
}

/// 读某号码的全部归档记录（文件不存在 = 空会话）。
pub fn read_records(number: &str) -> Vec<Record> {
    read_from(&archive_dir(), number)
}

fn read_from(dir: &Path, number: &str) -> Vec<Record> {
    let key = conversation_number(number);
    let mut recs: Vec<_> = conversation_files(dir, &key)
        .flat_map(|p| records(&p))
        .collect();
    for r in &mut recs {
        r.number.clone_from(&key);
    }
    recs.sort_by(|a, b| a.time.cmp(&b.time));
    recs
}

/// 归档统计按归一化后的会话汇总，避免升级后出现多个同名联系人。
pub fn stats() -> ArchiveStats {
    stats_from(&archive_dir())
}

fn stats_from(dir: &Path) -> ArchiveStats {
    let mut st = ArchiveStats::default();
    let mut conversations = std::collections::BTreeMap::new();
    for path in files(dir) {
        for rec in records(&path) {
            let key = conversation_number(&rec.number);
            let meta = conversations
                .entry(key.clone())
                .or_insert_with(|| ConversationMeta {
                    number: key,
                    count: 0,
                    total_bytes: 0,
                    last_time: None,
                });
            meta.count += 1;
            meta.total_bytes += rec.content.len();
            if rec.time > meta.last_time {
                meta.last_time = rec.time;
            }
            st.count += 1;
            st.total_bytes += rec.content.len();
        }
    }
    st.conversations = conversations.into_values().collect();
    st.conversations
        .sort_by(|a, b| b.last_time.cmp(&a.last_time));
    st.max_bytes = 4 * 1024 * 1024;
    st
}

/// 删除条件（store_drop）：号码必带；指纹列表 / 全部 二选一。
pub fn drop(number: &str, fingerprints: &[String], all: bool) -> std::io::Result<usize> {
    drop_from(&archive_dir(), number, fingerprints, all)
}

fn drop_from(
    dir: &Path,
    number: &str,
    fingerprints: &[String],
    all: bool,
) -> std::io::Result<usize> {
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let key = conversation_number(number);
    let mut removed = 0;
    for path in conversation_files(dir, &key) {
        if all {
            std::fs::remove_file(&path)?;
            removed = usize::MAX;
            continue;
        }
        if fingerprints.is_empty() {
            continue;
        }
        // 前端按会话键回传；旧文件内可能仍是原号码、旧哈希或不含时间的指纹。
        let data = std::fs::read_to_string(&path)?;
        let mut keep = String::new();
        for line in data.split_inclusive('\n') {
            let matches = serde_json::from_str::<Record>(line).is_ok_and(|r| {
                let t = r.time.as_deref();
                fingerprints.contains(&r.fingerprint)
                    || fingerprints.contains(&fingerprint(&r.direction, &key, t, &r.content))
                    || fingerprints.contains(&legacy_fingerprint(
                        &r.direction,
                        &r.number,
                        t,
                        &r.content,
                    ))
            });
            if matches {
                removed += 1;
            } else {
                keep.push_str(line);
            }
        }
        if keep.is_empty() {
            std::fs::remove_file(&path)?;
        } else if keep.len() != data.len() {
            let tmp = path.with_extension("tmp");
            std::fs::write(&tmp, keep)?;
            std::fs::rename(tmp, path)?;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_is_stable_and_order_sensitive() {
        let a = fingerprint("sent", "10001", Some("t"), "108");
        let b = fingerprint("sent", "10001", Some("t"), "108");
        let c = fingerprint("sent", "10001", Some("t"), "109");
        let d = fingerprint("sent", "10001", Some("2026-12-19 01:46:19"), "108");
        let e = fingerprint("sent", "10001", Some("2026-12-19 01:56:03"), "108");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_ne!(d, e, "同一正文不同发送时刻必须是两条独立记录");
    }

    #[test]
    fn russian_aliases_share_history_without_rewriting_legacy_files() {
        let dir = std::env::temp_dir().join(format!("fm350-archive-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let key = "79000000000";
        let record = |number: &str, time: &str| Record {
            direction: "sent".into(),
            number: number.into(),
            content: "OK".into(),
            time: Some(time.into()),
            time_approx: false,
            fingerprint: fingerprint("sent", number, Some(time), "OK"),
        };
        let mut old = record("89000000000", "01");
        old.fingerprint = legacy_fingerprint("sent", &old.number, None, "OK");
        let legacy = dir.join("old.jsonl");
        let retained = serde_json::to_string(&record("89000000000", "00")).unwrap();
        let data = format!("{}\n{}\n", serde_json::to_string(&old).unwrap(), retained);
        std::fs::write(&legacy, &data).unwrap();
        for (number, time) in [("9000000000", "02"), ("+79000000000", "03"), ("1000", "04")] {
            std::fs::write(
                path_for(&dir, number),
                serde_json::to_string(&record(number, time)).unwrap(),
            )
            .unwrap();
        }
        append(&dir, &record(key, "01")).unwrap();
        append(&dir, &record(key, "05")).unwrap();
        assert_eq!(std::fs::read_to_string(&legacy).unwrap(), data);
        for alias in [key, "89000000000", "+79000000000", "9000000000"] {
            let recs = read_from(&dir, alias);
            assert_eq!(recs.len(), 5);
            assert!(recs.iter().all(|r| r.number == key));
        }
        let stats = stats_from(&dir);
        assert_eq!(
            (stats.count, stats.total_bytes, stats.conversations.len()),
            (6, 12, 2)
        );
        let meta = &stats.conversations[0];
        assert_eq!(
            (meta.number.as_str(), meta.count, meta.last_time.as_deref()),
            (key, 5, Some("05"))
        );
        let fp = fingerprint("sent", key, Some("01"), "OK");
        assert_eq!(drop_from(&dir, key, &[fp], false).unwrap(), 1);
        assert_eq!(read_from(&dir, key).len(), 4);
        assert_eq!(
            std::fs::read_to_string(&legacy).unwrap(),
            format!("{retained}\n")
        );
        drop_from(&dir, "9000000000", &[], true).unwrap();
        assert!(read_from(&dir, key).is_empty());
        assert!(!legacy.exists());
        assert_eq!(read_from(&dir, "1000").len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn path_for_hashes_number_instead_of_embedded_plaintext() {
        let p = path_for(&archive_dir(), "+8613800138000");
        assert!(p.to_string_lossy().ends_with(".jsonl"));
        assert!(!p.to_string_lossy().contains("13800"));
    }
}
