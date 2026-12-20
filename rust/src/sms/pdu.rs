//! PDU 解析与构造（SMS-DELIVER / SMS-SUBMIT）。
//!
//! ## 为什么要读懂 PDU
//!
//! 模组在 PDU 模式下只吐十六进制串，`AT+CMGL` 的每一行都要自己拆字段。
//! 常见故障不是「解不出来」，而是**解出来是错的** —— 号码少一位、中文变问号、
//! 时间戳差十年，都是字段边界算错的症状。因此这里的每个偏移都写了依据。
//!
//! ## 字段布局（SMS-DELIVER，不含 UDH 时）
//!
//! ```text
//! [SMSC 长度][SMSC...][PDU-Type][发件人位数][地址类型][号码(半字节交换)]
//! [TP-PID][TP-DCS][时间戳 7B][UDL][UD...]
//! ```
//!
//! 编码（UCS2 / 8bit / 7bit）由 **TP-DCS 的 bit3-2** 决定，不由字符集命令决定。

use super::gsm7;
use super::{Concat, Sms, Storage};

// ---------------------------------------------------------------- 十六进制

/// 十六进制串 → 字节。容忍空格/换行（模组回显常带缩进）。
pub fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    let s: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if !s.len().is_multiple_of(2) {
        return Err("Длина PDU нечётная".to_string());
    }
    if !s.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("PDU содержит не-шестнадцатеричные символы".to_string());
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| e.to_string()))
        .collect()
}

/// 字节 → 大写十六进制串（模组只认大写）。
pub fn hex_encode(b: &[u8]) -> String {
    b.iter().map(|x| format!("{:02X}", x)).collect()
}

// ---------------------------------------------------------------- 字段解码

/// 半字节交换：把 PDU 中的压缩 BCD 号码还原成数字串。
///
/// 每个字节存**两位数字，低半字节在前**；奇数位时末字节高半字节填 `0xF`。
pub fn swap_digits(b: &[u8], digits: usize) -> String {
    let mut out = String::new();
    for byte in b {
        out.push(to_digit(byte & 0x0F));
        if out.len() >= digits {
            break;
        }
        out.push(to_digit(byte >> 4));
        if out.len() >= digits {
            break;
        }
    }
    out.truncate(digits);
    out
}

/// 半字节 → 字符。`0x0A/0x0B/0x0C-0x0E` 是 `* # a b c`，其余按 `F` 处理
/// （填充位，不该出现在有效号码里）。
pub fn to_digit(n: u8) -> char {
    match n {
        0..=9 => (b'0' + n) as char,
        0x0A => '*',
        0x0B => '#',
        0x0C => 'a',
        0x0D => 'b',
        0x0E => 'c',
        _ => 'F',
    }
}

/// 地址类型 → 号码前缀：`0x91` 为国际格式（带 `+`），其余不加。
pub fn ton_prefix(t: u8) -> &'static str {
    if t == 0x91 {
        "+"
    } else {
        ""
    }
}

/// 解析后的收件地址。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedAddress {
    /// 是否按国际号码（E.164，TON=0x91）下发。
    pub international: bool,
    /// 纯数字：国际号码是「国家码 + 用户码」，不带 `+`。
    pub digits: String,
}

/// 解析收件号码 / 短信中心号码，得到下发用的地址。
///
/// 与前端 `parse.js::normalizePhoneNumber` 同一口径（前端先用它归一化会话
/// 键，这里再用它构造 PDU，两边必须得到同一串数字）：
///
/// * `+` 开头：国际号码，去掉 `+`；
/// * 俄罗斯拨号计划（不带 `+` 时）：
///   `8XXXXXXXXXX`（城际前缀）与 `9XXXXXXXXX`（省略前缀的手机号）都折成
///   `7XXXXXXXXXX`，`7XXXXXXXXXX` 本身就是国际写法；
/// * 其余保持原样，按国内 / 短号码下发（TON=0x81）—— 运营商短号码
///   （如 `900`）必须走这一档。
///
/// 旧实现把「`86` 开头」当成国际号码，这是中国的拨号计划；俄罗斯的 `+7` /
/// `8` 两种写法因此会按国内格式下发，同一联系人的归档也会分裂成两个会话。
pub fn parse_address(raw: &str) -> Result<ParsedAddress, String> {
    let raw = raw.trim();
    let (plus, body) = match raw.strip_prefix('+') {
        Some(rest) => (true, rest),
        None => (false, raw),
    };
    if body.is_empty() || !body.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Недопустимый формат номера получателя".to_string());
    }
    if body.len() > 20 {
        return Err("Номер получателя слишком длинный (не более 20 цифр)".to_string());
    }
    let (international, digits) = if plus {
        (true, body.to_string())
    } else if body.len() == 11 && body.starts_with('8') {
        (true, format!("7{}", &body[1..]))
    } else if body.len() == 10 && body.starts_with('9') {
        (true, format!("7{body}"))
    } else if body.len() == 11 && body.starts_with('7') {
        (true, body.to_string())
    } else {
        (false, body.to_string())
    };
    Ok(ParsedAddress {
        international,
        digits,
    })
}

/// 俄罗斯号码的国际属性可由 7 加十位数字还原；其他国际号码必须保留
/// 加号，避免归档、回复或再次解析时按国内号码处理。
pub fn conversation_number(raw: &str) -> String {
    match parse_address(raw) {
        Ok(a) if a.international && !(a.digits.len() == 11 && a.digits.starts_with('7')) => {
            format!("+{}", a.digits)
        }
        Ok(a) => a.digits,
        Err(_) => raw.trim().to_string(),
    }
}

/// 用地址后的 PID、DCS、七字节时间戳、UDL 和正文判断地址边界。
/// 完全匹配优先于 GSM-7 末尾多一个填充字节，截短的正文不能算填充。
fn tail_rank(rest: &[u8], octets: usize) -> Option<u8> {
    let tail = rest.get(octets..)?;
    let udl = *tail.get(9)? as usize;
    let gsm7 = matches!(tail[1] & 0x0c, 0 | 0x0c);
    let need = if gsm7 { (udl * 7).div_ceil(8) } else { udl };
    match tail.len() - 10 {
        n if n == need => Some(2),
        n if gsm7 && n == need + 1 => Some(1),
        _ => None,
    }
}

/// TON=101 的长度字段在网有 septet 数、半字节数两种写法。
/// 同分时取 TS 23.040 §9.1.2.5 的半字节写法；地址值最多占十个八位组。
fn decode_alphanumeric(rest: &[u8], len: usize) -> Option<(usize, String)> {
    let candidates = [((len * 7).div_ceil(8), len), (len.div_ceil(2), len * 4 / 7)];
    let (_, octets, septets) = candidates
        .into_iter()
        .filter(|&(octets, septets)| octets <= 10 && septets > 0)
        .filter_map(|(octets, septets)| Some((tail_rank(rest, octets)?, octets, septets)))
        .max_by_key(|&(rank, _, _)| rank)?;
    let text = gsm7::gsm7_to_string(&gsm7::unpack7(&rest[..octets], septets));
    Some((octets, text))
}

/// 解析 TP-OA 的占用字节数和可读地址。截断的报文交由列表解析器跳过。
fn decode_address(rest: &[u8], len: usize, type_of_address: u8) -> Option<(usize, String)> {
    if (type_of_address & 0x70) == 0x50 && len > 0 {
        return decode_alphanumeric(rest, len);
    }
    let octets = len.div_ceil(2);
    let digits = swap_digits(rest.get(..octets)?, len);
    Some((octets, format!("{}{}", ton_prefix(type_of_address), digits)))
}

/// 时间戳（7 字节，半字节交换）→ `20YY-MM-DD HH:MM:SS`。
pub fn decode_timestamp(b: &[u8]) -> String {
    if b.len() < 7 {
        return String::new();
    }
    let d = |x: u8| -> String { format!("{}{}", x & 0x0F, x >> 4) };
    format!(
        "20{}-{}-{} {}:{}:{}",
        d(b[0]),
        d(b[1]),
        d(b[2]),
        d(b[3]),
        d(b[4]),
        d(b[5])
    )
}

/// 估算 7-bit 负载的 septet 数：UDL 直接给出，这里只做上限保护，
/// 防止越界 `slice` panic（PDU 被截断时 UDL 可能大于实际负载）。
fn pack_count(ud: &[u8], udl: usize) -> usize {
    let cap = ud.len() * 8 / 7 + 1;
    udl.min(cap)
}

/// 从 UDH（首字节为 UDHL）提取长短信拼接信息。
///
/// 只看 3GPP 标准 IE：
/// - IEI 0x00：8-bit 参考号（[ref, total, seq]，共 3 字节）
/// - IEI 0x08：16-bit 参考号（[ref_hi, ref_lo, total, seq]，共 4 字节）
///
/// 其它 IE（端口寻址、SC 时间戳等）按长度跳过，避免把非拼接 UDH 误判为长短信。
fn decode_udh_concat(udh: &[u8]) -> Option<Concat> {
    let udhl = *udh.first()? as usize;
    if udh.len() < 1 + udhl || udhl == 0 {
        return None;
    }
    let end = 1 + udhl;
    let mut p = 1usize;
    while p + 2 <= end {
        let iei = udh[p];
        let len = udh[p + 1] as usize;
        p += 2;
        if p + len > end {
            break;
        }
        let val = &udh[p..p + len];
        let concat = match iei {
            0x00 if len == 3 => Some(Concat {
                reference: u16::from(val[0]),
                parts_count: val[1],
                part_number: val[2],
            }),
            0x08 if len == 4 => Some(Concat {
                reference: u16::from_be_bytes([val[0], val[1]]),
                parts_count: val[2],
                part_number: val[3],
            }),
            _ => None,
        };
        if let Some(c) = concat {
            // 段数/段号非法（0 或段号大于段数）时不透传，避免前端拼出错误气泡。
            if c.parts_count >= 1 && c.part_number >= 1 && c.part_number <= c.parts_count {
                return Some(c);
            }
        }
        p += len;
    }
    None
}

/// 解析一条 SMS-DELIVER PDU。
pub fn decode_pdu(index: i64, status: i64, pdu: &str) -> Result<Sms, String> {
    let b = hex_decode(pdu)?;
    if b.is_empty() {
        return Err("PDU пуст".to_string());
    }
    let mut i = 0usize;

    // SMSC 信息（长度字节 + 内容）
    let smsc_len = b[i] as usize;
    i += 1 + smsc_len;
    if i + 3 > b.len() {
        return Err("PDU слишком короткий".to_string());
    }

    let pdu_type = b[i];
    i += 1;
    let addr_len = b[i] as usize;
    i += 1;
    let addr_type = b[i];
    i += 1;
    // 号码按半字节计长；字母数字发件人（TON=101）的长度字段另有含义，
    // 由 decode_address 结合报文结构判定（见函数注释）。
    let (addr_octets, sender) = decode_address(&b[i..], addr_len, addr_type)
        .ok_or_else(|| "Некорректный адрес отправителя или длина PDU".to_string())?;
    i += addr_octets;
    if i + 10 > b.len() {
        return Err("PDU слишком короткий".to_string());
    }
    let tp_dcs = b[i + 1];
    let timestamp = decode_timestamp(&b[i + 2..i + 9]);
    let udl = b[i + 9] as usize;
    i += 10;

    // UDH：仅当 PDU-Type 的 UDHI 位（bit6）置位时存在
    let mut udh_octets = 0usize;
    let mut concat = None;
    if pdu_type & 0x40 != 0 && i < b.len() {
        let udhl = b[i] as usize;
        udh_octets = (1 + udhl).min(b.len() - i);
        let udh_end = (i + udh_octets).min(b.len());
        concat = decode_udh_concat(&b[i..udh_end]);
        i = udh_end;
    }

    let ud = &b[i..];

    // 编码由 TP-DCS 的 bit3-2 决定：0x08=UCS2，0x04=8bit，其余=7bit。
    // 注意 TP-UDL 是含 UDH 的总长度（UCS2/8BIT 按字节计），正文必须扣掉
    // UDH 字节，否则会把后面的字节（或下一段残留）当正文多解出乱码。
    let body_octets = udl.saturating_sub(udh_octets);
    let (text, encoding) = match tp_dcs & 0x0C {
        0x08 => (
            gsm7::ucs2_to_string(&ud[..ud.len().min(body_octets)]),
            "UCS2".to_string(),
        ),
        0x04 => (
            String::from_utf8_lossy(&ud[..ud.len().min(body_octets)]).to_string(),
            "8BIT".to_string(),
        ),
        _ => {
            let skip_bits = (udh_octets * 8).div_ceil(7);
            let septets = pack_count(ud, udl);
            let all = gsm7::unpack7(ud, septets);
            let body = if skip_bits < all.len() {
                all[skip_bits..].to_vec()
            } else {
                Vec::new()
            };
            (gsm7::gsm7_to_string(&body), "GSM7".to_string())
        }
    };

    Ok(Sms {
        index,
        status,
        sender,
        timestamp,
        text,
        encoding,
        raw_pdu: pdu.to_string(),
        concat,
    })
}

/// 解析 `AT+CMGL=4` 的整段响应。
///
/// 形态是「`+CMGL:` 头行 + 紧随其后的 PDU 负载行」交替出现；头行里的第 1
/// 个字段是序号、第 2 个是状态。解析失败的单条**跳过而非整批失败** ——
/// 一条坏短信不该让整个列表打不开。
pub fn parse_list(resp: &str) -> Vec<Sms> {
    let mut out = Vec::new();
    let mut cur_index: Option<i64> = None;
    let mut cur_status: i64 = 0;

    for line in resp.lines() {
        let l = line.trim();
        if l.is_empty() || l == "OK" || l.starts_with("ERROR") {
            continue;
        }
        if let Some(rest) = l.strip_prefix("+CMGL:") {
            let v: Vec<&str> = rest.split(',').map(|x| x.trim()).collect();
            if let Some(ix) = v.first().and_then(|x| x.parse().ok()) {
                cur_index = Some(ix);
            }
            cur_status = v.get(1).and_then(|x| x.parse().ok()).unwrap_or(0);
            continue;
        }
        if let Some(ix) = cur_index {
            if let Ok(sms) = decode_pdu(ix, cur_status, l) {
                out.push(sms);
            }
            cur_index = None;
        }
    }
    out
}

/// 解析 `AT+CPMS?` 响应。
pub fn parse_storage(resp: &str) -> Storage {
    let v = crate::at::fields(resp, "+CPMS");
    Storage {
        // 实机 `AT+CPMS=?` 只返回 ("SM")，解析不出时回落 SM
        mem: v.first().cloned().unwrap_or_else(|| "SM".to_string()),
        used: v.get(1).and_then(|x| x.parse().ok()).unwrap_or(0),
        total: v.get(2).and_then(|x| x.parse().ok()).unwrap_or(0),
    }
}

// ---------------------------------------------------------------- PDU 构造

/// 构造 SMS-SUBMIT PDU（SMSC 长度置 0 → 使用模组内默认短信中心）。
///
/// 返回 `(十六进制 PDU, TPDU 字节数)`。注意 `AT+CMGS=<n>` 要的是 **TPDU
/// 字节数**，不含前导的 SMSC 长度字节 —— 多算一个字节模组会一直等数据。
pub fn build_submit_pdu(number: &str, text: &str) -> Result<(String, usize), String> {
    // 国际号码（含俄罗斯拨号计划的 8… / 9… 写法）用 0x91，其余国内格式（0x81）
    let addr = parse_address(number)?;
    let addr_type = if addr.international { 0x91u8 } else { 0x81u8 };
    let digits = addr.digits;

    // 地址按数字成对交换，奇数位末字节高半字节填 0xF
    let chars: Vec<char> = digits.chars().collect();
    let mut addr_bytes = Vec::new();
    let mut k = 0usize;
    while k < chars.len() {
        let hi = chars[k].to_digit(10).unwrap_or(0) as u8;
        let lo = chars.get(k + 1).and_then(|c| c.to_digit(10)).unwrap_or(0xF) as u8;
        addr_bytes.push((lo << 4) | hi);
        k += 2;
    }

    let mut tpdu: Vec<u8> = vec![
        0x01,               // SMS-SUBMIT，无有效期、无 UDH
        0x00,               // TP-MR
        digits.len() as u8, // 地址长度（数字个数）
        addr_type,
    ];
    tpdu.extend_from_slice(&addr_bytes);
    tpdu.push(0x00); // TP-PID

    // 能全部塞进 GSM 7-bit 表就用 7-bit（更省、单条能发 160 字符），
    // 否则回落 UCS2（中文必然走这条）。
    //
    // 本实现只发单条短信（无 UDH 拼接），必须在这里硬性限制长度：
    // UDL 是 1 字节，超过 255 会被 `as u8` 静默截断，模组收到的长度与
    // 实际数据不符 —— 表现是发送成功但内容残缺。单条上限分别是
    // GSM-7 160 septets、UCS2 140 字节（70 个 UTF-16 码元）。
    if let Some(septets) = gsm7::string_to_gsm7(text) {
        if septets.len() > 160 {
            return Err(
                "Текст не помещается в одну SMS. Сократите сообщение до 160 единиц GSM-7. Некоторые знаки занимают две единицы.".to_string(),
            );
        }
        tpdu.push(0x00); // TP-DCS: 7-bit
        tpdu.push(septets.len() as u8); // UDL = septet 数
        tpdu.extend_from_slice(&gsm7::pack7(&septets));
    } else {
        let ucs2 = gsm7::utf8_to_ucs2(text);
        if ucs2.len() > 140 {
            return Err(
                "Текст не помещается в одну SMS. Сократите сообщение до 140 байт в кодировке UCS-2.".to_string(),
            );
        }
        tpdu.push(0x08); // TP-DCS: UCS2
        tpdu.push(ucs2.len() as u8); // UDL = 字节数
        tpdu.extend_from_slice(&ucs2);
    }

    // 最终 PDU = 00（SMSC 长度 0） + TPDU
    let mut full = vec![0x00u8];
    full.extend_from_slice(&tpdu);
    Ok((hex_encode(&full), tpdu.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_roundtrip() {
        let b = vec![0x01u8, 0xAB, 0xFF];
        assert_eq!(hex_encode(&b), "01ABFF");
        assert_eq!(hex_decode("01ABFF").unwrap(), b);
    }

    #[test]
    fn hex_tolerates_whitespace_and_rejects_bad_input() {
        assert_eq!(hex_decode("01 AB\nFF").unwrap(), vec![0x01, 0xAB, 0xFF]);
        assert!(hex_decode("ABC").is_err(), "奇数长度必须报错");
        assert!(hex_decode("ZZ").is_err(), "非十六进制必须报错");
    }

    #[test]
    fn swap_digits_works() {
        // 8613800138000 -> 68 31 08 10 83 00 F0
        let b = [0x68u8, 0x31, 0x08, 0x10, 0x83, 0x00, 0xF0];
        assert_eq!(swap_digits(&b, 13), "8613800138000");
    }

    #[test]
    fn timestamp_is_decoded_by_nibble_swap() {
        // 2021-10-12 04:16:38 在 PDU 里存成半字节交换的形式（首个数字在低半
        // 字节）：21→0x12, 10→0x01, 12→0x12, 04→0x40, 16→0x61, 38→0x83，
        // 末字节为时区
        let b = [0x12u8, 0x01, 0x21, 0x40, 0x61, 0x83, 0x00];
        assert_eq!(decode_timestamp(&b), "2021-10-12 04:16:38");
    }

    #[test]
    fn timestamp_requires_seven_bytes() {
        assert_eq!(decode_timestamp(&[0x12, 0x10]), "");
    }

    #[test]
    fn ton_prefix_marks_international_numbers() {
        assert_eq!(ton_prefix(0x91), "+");
        assert_eq!(ton_prefix(0x81), "");
    }

    /// 收件号码归一化：俄罗斯拨号计划的几种写法都必须按国际号码下发，
    /// 运营商短号码与其余号码保持国内格式。结果须与前端
    /// `parse.js::normalizePhoneNumber` 逐项一致（归档按这串数字分会话）。
    #[test]
    fn parse_address_follows_russian_numbering_plan() {
        for (input, international, digits) in [
            ("+79161234567", true, "79161234567"),
            ("79161234567", true, "79161234567"),
            ("89161234567", true, "79161234567"),
            ("9161234567", true, "79161234567"),
            ("+78005553535", true, "78005553535"),
            ("88005553535", true, "78005553535"),
            ("900", false, "900"),
            ("1000", false, "1000"),
            ("1045", false, "1045"),
            ("12345678901", false, "12345678901"),
            ("+8613800138000", true, "8613800138000"),
            ("12345678901234567890", false, "12345678901234567890"),
        ] {
            let a = parse_address(input).unwrap();
            assert_eq!(
                (a.international, a.digits.as_str()),
                (international, digits),
                "input={input}"
            );
        }
    }

    #[test]
    fn parse_address_rejects_malformed_input() {
        for bad in [
            "",
            " ",
            "+",
            "+abc",
            "8916a",
            "8 916 123 45 67",
            "89161234567;reboot",
        ] {
            assert!(parse_address(bad).is_err(), "{bad:?} 必须被拒");
        }
        assert!(parse_address(&"8".repeat(21)).is_err());
    }

    /// 俄罗斯号码的 SMS-SUBMIT：地址类型 0x91，号码为 7 + 10 位；
    /// 短号码保持国内格式（0x81），不得被折成 +7…。
    #[test]
    fn build_submit_pdu_russian_numbers_use_international_ton() {
        for input in ["+79161234567", "89161234567", "79161234567", "9161234567"] {
            let (pdu, _len) = build_submit_pdu(input, "Ok").unwrap();
            // SMSC 长度 00 | SUBMIT 01 | MR 00 | 号长 0B | TON 91 | 79161234567 半字节交换
            assert!(
                pdu.starts_with("0001000B919761214365F7"),
                "input={input} pdu={pdu}"
            );
        }
        let (pdu, _) = build_submit_pdu("900", "Ok").unwrap();
        assert!(pdu.starts_with("0001000381"), "pdu={pdu}");
    }

    #[test]
    fn conversation_numbers_preserve_international_ton_on_resend() {
        for (input, key) in [
            ("+12025550123", "+12025550123"),
            ("+82000000000", "+82000000000"),
            ("+9000000000", "+9000000000"),
            ("+79000000000", "79000000000"),
            ("89000000000", "79000000000"),
            ("9000000000", "79000000000"),
            ("900", "900"),
        ] {
            assert_eq!(conversation_number(input), key);
            assert_eq!(conversation_number(key), key);
            assert_eq!(parse_address(input), parse_address(key));
        }
        let (pdu, _) = build_submit_pdu(&conversation_number("+82000000000"), "Hi").unwrap();
        assert!(pdu.starts_with("0001000B9128"));
    }

    #[test]
    fn decode_wire_addresses_without_using_the_encoder() {
        let sms = decode_pdu(1, 0, "00040ED05371592E0EBBD70008622102100000210400480069").unwrap();
        assert_eq!(sms.sender, "Sberbank");
        assert_eq!(sms.text, "Hi");
        // 若把 06 当成 septet 数，错误边界后的正文恰好少一个字节。
        let sms = decode_pdu(1, 0, "000406D04DEA1400086221021000002106041A043E0434").unwrap();
        assert_eq!(sms.sender, "MTS");
        assert_eq!(sms.text, "Код");
        assert_eq!(sms.timestamp, "2026-12-20 01:00:00");
    }

    #[test]
    fn accept_gsm_padding_but_skip_truncated_messages() {
        let pdu = deliver_with_sender(3, 0xd0, &[0x4d, 0xea, 0x14]);
        let sms = decode_pdu(1, 0, &format!("{pdu}00")).unwrap();
        assert_eq!((sms.sender.as_str(), sms.text.as_str()), ("MTS", "Hi"));
        for bad in ["000406", "0004048100", &pdu[..pdu.len() - 2]] {
            assert!(decode_pdu(1, 0, bad).is_err());
        }
    }

    /// 构造 SMS-DELIVER：发件人地址按给定的长度字节与类型写入，正文为 GSM-7 "Hi"。
    fn deliver_with_sender(addr_len: u8, type_of_address: u8, addr: &[u8]) -> String {
        let septets = gsm7::string_to_gsm7("Hi").unwrap();
        let ud = gsm7::pack7(&septets);
        let mut pdu: Vec<u8> = vec![0x00, 0x04, addr_len, type_of_address];
        pdu.extend_from_slice(addr);
        pdu.push(0x00); // PID
        pdu.push(0x00); // DCS: 7-bit
        pdu.extend_from_slice(&[0x21, 0x40, 0x13, 0x06, 0x91, 0x80, 0x30]);
        pdu.push(septets.len() as u8);
        pdu.extend_from_slice(&ud);
        hex_encode(&pdu)
    }

    /// 字母数字发件人（俄罗斯银行、госуслуги 等）：长度字段为 septet 数的写法。
    /// 旧实现按数字解码会得到 `351795c2` 这样的乱码。
    #[test]
    fn decode_alphanumeric_sender_with_septet_length() {
        let septets = gsm7::string_to_gsm7("Sberbank").unwrap();
        let addr = gsm7::pack7(&septets);
        let pdu = deliver_with_sender(septets.len() as u8, 0xD0, &addr);
        let sms = decode_pdu(1, 0, &pdu).unwrap();
        assert_eq!(sms.sender, "Sberbank");
        assert_eq!(sms.text, "Hi", "地址长度判错会让正文错位");
        assert_eq!(sms.encoding, "GSM7");
    }

    /// 同一发件人、长度字段为半字节数（TS 23.040 §9.1.2.5 的字面写法）时同样能解。
    #[test]
    fn decode_alphanumeric_sender_with_semi_octet_length() {
        let septets = gsm7::string_to_gsm7("Sberbank").unwrap();
        let addr = gsm7::pack7(&septets);
        let pdu = deliver_with_sender((addr.len() * 2) as u8, 0xD0, &addr);
        let sms = decode_pdu(1, 0, &pdu).unwrap();
        assert_eq!(sms.sender, "Sberbank");
        assert_eq!(sms.text, "Hi");
    }

    /// 西里尔正文 + 字母数字发件人：地址解码不能影响 UCS-2 正文的起点。
    #[test]
    fn decode_alphanumeric_sender_with_ucs2_body() {
        let septets = gsm7::string_to_gsm7("Gosuslugi").unwrap();
        let addr = gsm7::pack7(&septets);
        let body = gsm7::utf8_to_ucs2("Код: 1234");
        let mut pdu: Vec<u8> = vec![0x00, 0x04, septets.len() as u8, 0xD0];
        pdu.extend_from_slice(&addr);
        pdu.push(0x00);
        pdu.push(0x08); // DCS: UCS2
        pdu.extend_from_slice(&[0x21, 0x40, 0x13, 0x06, 0x91, 0x80, 0x30]);
        pdu.push(body.len() as u8);
        pdu.extend_from_slice(&body);
        let sms = decode_pdu(3, 1, &hex_encode(&pdu)).unwrap();
        assert_eq!(sms.sender, "Gosuslugi");
        assert_eq!(sms.text, "Код: 1234");
    }

    /// 长度字段为 0 的字母数字地址：没有可用候选，退回数字解码得到空地址，
    /// 不 panic，正文仍按结构解析。
    #[test]
    fn decode_alphanumeric_sender_with_zero_length_does_not_panic() {
        let pdu = deliver_with_sender(0, 0xD0, &[]);
        let sms = decode_pdu(1, 0, &pdu).unwrap();
        assert_eq!(sms.sender, "");
        assert_eq!(sms.text, "Hi");
    }

    #[test]
    fn build_submit_pdu_chinese() {
        let (pdu, len) = build_submit_pdu("+8613800138000", "测试").unwrap();
        assert!(pdu.starts_with("00"), "SMSC 长度字节必须是 00");
        assert_eq!(pdu.len(), (len + 1) * 2);
    }

    /// `AT+CMGS` 要的是 TPDU 字节数（不含 SMSC 长度字节），这里必须自洽。
    #[test]
    fn cmgs_length_excludes_smsc_byte() {
        let (pdu, len) = build_submit_pdu("+8613800138000", "Hi").unwrap();
        assert_eq!(pdu.len() / 2, len + 1);
    }

    #[test]
    fn build_rejects_malformed_number() {
        assert!(build_submit_pdu("", "x").is_err());
        assert!(build_submit_pdu("+8613800abc", "x").is_err());
        // 号码长度超过 1 字节长度域的安全上限
        assert!(build_submit_pdu(&"1".repeat(21), "x").is_err());
    }

    /// 单条短信长度上限：超限必须报错，不能把 UDL 截断后照发。
    #[test]
    fn build_rejects_overlong_text() {
        assert!(build_submit_pdu("+8613800138000", &"A".repeat(160)).is_ok());
        assert!(build_submit_pdu("+8613800138000", &"A".repeat(161)).is_err());
        // UCS2：70 个汉字刚好 140 字节，71 个超限
        assert!(build_submit_pdu("+8613800138000", &"你".repeat(70)).is_ok());
        assert!(build_submit_pdu("+8613800138000", &"你".repeat(71)).is_err());
    }

    #[test]
    fn submit_limit_counts_gsm7_escapes_and_utf16_units() {
        // 与前端计数器一致：扩展字符消耗两个 septet，非 BMP 字符消耗两个码元。
        for (ch, max) in [("€", 80), ("Я", 70), ("🙂", 35)] {
            assert!(build_submit_pdu("00000", &ch.repeat(max)).is_ok());
            assert!(build_submit_pdu("00000", &ch.repeat(max + 1)).is_err());
        }
        // 遇到西里尔字母后，整条按 UCS-2 计数，包括此前的 GSM-7 扩展字符。
        assert!(build_submit_pdu("00000", &"€Я".repeat(35)).is_ok());
    }

    #[test]
    fn decode_deliver_pdu() {
        let septets = gsm7::string_to_gsm7("Hi").unwrap();
        let ud = gsm7::pack7(&septets);
        let mut pdu: Vec<u8> = vec![
            0x00, // SMSC len 0
            0x04, // SMS-DELIVER
            13,   // 号码位数（8613800138000）
            0x91,
        ];
        pdu.extend_from_slice(&[0x68u8, 0x31, 0x08, 0x10, 0x83, 0x00, 0xF0]);
        pdu.push(0x00); // PID
        pdu.push(0x00); // DCS 7bit
        pdu.extend_from_slice(&[0x21, 0x40, 0x13, 0x06, 0x91, 0x80, 0x30]);
        pdu.push(2); // UDL
        pdu.extend_from_slice(&ud);
        let s = hex_encode(&pdu);
        let sms = decode_pdu(1, 0, &s).unwrap();
        assert_eq!(sms.text, "Hi");
        assert_eq!(sms.encoding, "GSM7");
        assert_eq!(sms.sender, "+8613800138000");
    }

    /// UCS2 短信：TP-DCS = 0x08，UDL 是**字节数**不是字符数。
    #[test]
    fn decode_ucs2_deliver_pdu() {
        let body = gsm7::utf8_to_ucs2("你好");
        let mut pdu: Vec<u8> = vec![0x00, 0x04, 13, 0x91];
        pdu.extend_from_slice(&[0x68u8, 0x31, 0x08, 0x10, 0x83, 0x00, 0xF0]);
        pdu.push(0x00); // PID
        pdu.push(0x08); // DCS UCS2
        pdu.extend_from_slice(&[0x21, 0x40, 0x13, 0x06, 0x91, 0x80, 0x30]);
        pdu.push(body.len() as u8);
        pdu.extend_from_slice(&body);
        let sms = decode_pdu(2, 1, &hex_encode(&pdu)).unwrap();
        assert_eq!(sms.encoding, "UCS2");
        assert_eq!(sms.text, "你好");
    }

    /// 长短信 UDH：8-bit 参考号（IEI 0x00）必须解出 ref/总数/段号，
    /// 且 UCS2 正文不能把 UDH 字节算进内容。
    #[test]
    fn decode_ucs2_concatenated_deliver_8bit_ref() {
        let body = gsm7::utf8_to_ucs2("你好");
        let mut pdu: Vec<u8> = vec![0x00, 0x44, 5, 0x81, 0x01, 0x00, 0xF1];
        pdu.push(0x00); // PID
        pdu.push(0x08); // DCS UCS2
        pdu.extend_from_slice(&[0x21, 0x40, 0x13, 0x06, 0x91, 0x80, 0x30]);
        // UDH: UDHL=5, IEI=00, IEDL=3, ref=0x68, total=4, seq=1
        let udh = [0x05u8, 0x00, 0x03, 0x68, 0x04, 0x01];
        pdu.push((udh.len() + body.len()) as u8);
        pdu.extend_from_slice(&udh);
        pdu.extend_from_slice(&body);
        let sms = decode_pdu(1, 0, &hex_encode(&pdu)).unwrap();
        assert_eq!(sms.text, "你好");
        assert_eq!(sms.encoding, "UCS2");
        let c = sms.concat.expect("应解析出长短信拼接信息");
        assert_eq!(c.reference, 0x68);
        assert_eq!(c.parts_count, 4);
        assert_eq!(c.part_number, 1);
    }

    #[test]
    fn decode_ucs2_concatenated_deliver_16bit_ref() {
        let body = gsm7::utf8_to_ucs2("好");
        let mut pdu: Vec<u8> = vec![0x00, 0x44, 5, 0x81, 0x01, 0x00, 0xF1];
        pdu.push(0x00);
        pdu.push(0x08);
        pdu.extend_from_slice(&[0x21, 0x40, 0x13, 0x06, 0x91, 0x80, 0x30]);
        // UDH: UDHL=6, IEI=08, IEDL=4, ref=0x1234, total=2, seq=2
        let udh = [0x06u8, 0x08, 0x04, 0x12, 0x34, 0x02, 0x02];
        pdu.push((udh.len() + body.len()) as u8);
        pdu.extend_from_slice(&udh);
        pdu.extend_from_slice(&body);
        let sms = decode_pdu(2, 0, &hex_encode(&pdu)).unwrap();
        assert_eq!(sms.text, "好");
        let c = sms.concat.expect("16-bit 参考号应被解析");
        assert_eq!(c.reference, 0x1234);
        assert_eq!(c.parts_count, 2);
        assert_eq!(c.part_number, 2);
    }

    #[test]
    fn concat_rejects_invalid_sequence() {
        // seq=5 > total=4 的非法 IE 不应被当成可拼接长短信
        let udh = [0x05u8, 0x00, 0x03, 0x68, 0x04, 0x05];
        assert!(decode_udh_concat(&udh).is_none());
        // 非拼接 UDH（仅端口寻址 IE）也不应误判
        let port = [0x06u8, 0x05, 0x04, 0x0B, 0x84, 0x23, 0xF0];
        assert!(decode_udh_concat(&port).is_none());
    }

    #[test]
    fn parse_list_pairs_header_with_payload() {
        let septets = gsm7::string_to_gsm7("Hi").unwrap();
        let ud = gsm7::pack7(&septets);
        let mut pdu: Vec<u8> = vec![0x00, 0x04, 13, 0x91];
        pdu.extend_from_slice(&[0x68u8, 0x31, 0x08, 0x10, 0x83, 0x00, 0xF0]);
        pdu.push(0x00);
        pdu.push(0x00);
        pdu.extend_from_slice(&[0x21, 0x40, 0x13, 0x06, 0x91, 0x80, 0x30]);
        pdu.push(2);
        pdu.extend_from_slice(&ud);
        // 实机形态：头行给出 PDU 字节数，PDU 十六进制串在**下一行**
        let resp = format!("+CMGL: 1,0,,{}\r\n{}\r\nOK", pdu.len(), hex_encode(&pdu));
        let list = parse_list(&resp);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].index, 1);
        assert_eq!(list[0].text, "Hi");
    }

    /// 一条坏 PDU 不能让整个列表打不开。
    #[test]
    fn parse_list_skips_undecodable_entries() {
        let resp = "+CMGL: 3,0,,ZZZZ\r\n+CMGL: 4,0,,00\r\nOK";
        assert!(parse_list(resp).is_empty());
    }

    #[test]
    fn parse_storage_falls_back_to_sm() {
        let s = parse_storage("+CPMS: \"SM\",3,50\r\nOK");
        assert_eq!(s.mem, "SM");
        assert_eq!(s.used, 3);
        assert_eq!(s.total, 50);
        let empty = parse_storage("");
        assert_eq!(empty.mem, "SM");
    }
}
