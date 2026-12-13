/*!
 * 直播源解析（对应原 Electron 版 server.js 里的解析部分）
 *
 * 兼容：
 *   1. m3u / m3u8（含 #EXTVLCOPT 自定义 UA / Referer）
 *   2. TVBox 通用 txt（分组,#genre# / 频道名,地址#备用地址）
 *   3. TVBox / FongMi / OK影视 / 影视仓 的 JSON 配置（"lives":[{name,type,url,ua,...}]）
 * 只做直播，不含点播（sites / parses 一律忽略）。
 */
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;

pub const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/// 目录里可以当直播源打开的文件后缀
pub const LIVE_EXT: [&str; 4] = [".m3u", ".m3u8", ".txt", ".json"];

pub type Headers = HashMap<String, String>;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Alt {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Headers>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Channel {
    pub name: String,
    #[serde(default)]
    pub logo: String,
    #[serde(default)]
    pub group: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Headers>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alts: Option<Vec<Alt>>,
    #[serde(rename = "srcName", skip_serializing_if = "Option::is_none")]
    pub src_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub src: Option<String>,
}

impl Channel {
    fn new(name: &str, logo: &str, group: &str, url: &str) -> Self {
        Channel {
            name: name.to_string(),
            logo: logo.to_string(),
            group: group.to_string(),
            url: url.to_string(),
            headers: None,
            alts: None,
            src_name: None,
            src: None,
        }
    }
}

#[derive(Default, Clone)]
pub struct Acc {
    pub skipped: usize,
    pub errors: Vec<String>,
    pub lives: Vec<LiveInfo>,
}

#[derive(Serialize, Clone, Default)]
pub struct LiveInfo {
    pub name: String,
    pub count: usize,
    #[serde(rename = "type")]
    pub kind: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Serialize)]
pub struct SourceData {
    pub name: String,
    pub kind: String,
    pub channels: Vec<Channel>,
    pub skipped: usize,
    pub errors: Vec<String>,
    pub lives: Vec<LiveInfo>,
}

/* ------------------------------------------------------------ 工具 */

fn is_http(u: &str) -> bool {
    let l = u.to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://")
}

fn has_scheme(u: &str) -> bool {
    if let Some(p) = u.find("://") {
        let head = &u[..p];
        !head.is_empty()
            && head
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '.' || c == '-')
    } else {
        false
    }
}

pub fn is_unplayable(u: &str) -> bool {
    let l = u.to_ascii_lowercase();
    [
        "rtmp:", "rtmps:", "rtsp:", "rtp:", "udp:", "igmp:", "mms:", "mmsh:", "p3p:", "p2p:",
        "pcast:", "mitv:",
    ]
    .iter()
    .any(|p| l.starts_with(p))
}

pub fn abs_url(u: &str, base: &str) -> String {
    if u.is_empty() {
        return String::new();
    }
    if has_scheme(u) {
        return u.to_string();
    }
    if has_scheme(base) {
        if let Ok(b) = url::Url::parse(base) {
            if let Ok(joined) = b.join(u) {
                return joined.to_string();
            }
        }
    }
    u.to_string()
}

/// "地址|User-Agent=xx&Referer=yy" → (url, headers)
pub fn split_url_headers(raw: &str) -> (String, Option<Headers>) {
    let s = raw.trim();
    let i = match s.find('|') {
        Some(i) => i,
        None => return (s.to_string(), None),
    };
    let url = s[..i].trim().to_string();
    let mut headers = Headers::new();
    for pair in s[i + 1..].split(|c| c == '&' || c == ',' || c == ';') {
        if let Some(eq) = pair.find('=') {
            if eq == 0 {
                continue;
            }
            let k = pair[..eq].trim();
            let v = pair[eq + 1..].trim();
            if v.is_empty() {
                continue;
            }
            let kl = k.to_ascii_lowercase();
            let key = if kl == "ua" || kl == "user-agent" || kl == "useragent" {
                "User-Agent".to_string()
            } else if kl == "referer" || kl == "referrer" {
                "Referer".to_string()
            } else if kl == "origin" {
                "Origin".to_string()
            } else {
                k.to_string()
            };
            headers.insert(key, v.to_string());
        }
    }
    let h = if headers.is_empty() { None } else { Some(headers) };
    (url, h)
}

/// 一条频道可能有多地址（# 或 , 分隔，地址后可用 | 带头信息）
fn pick_urls(rest: &str) -> Vec<(String, Option<Headers>)> {
    let mut out = Vec::new();
    for seg in rest.split(|c| c == '#' || c == ',') {
        let t = seg.trim();
        if t.is_empty() {
            continue;
        }
        let (u, h) = split_url_headers(t);
        if has_scheme(&u) {
            out.push((u, h));
        }
    }
    out
}

fn parse_attrs(line: &str) -> HashMap<String, String> {
    let b: Vec<char> = line.chars().collect();
    let mut out: HashMap<String, String> = HashMap::new();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == '=' {
            let mut j = i;
            while j > 0 && (b[j - 1].is_alphanumeric() || b[j - 1] == '_' || b[j - 1] == '-') {
                j -= 1;
            }
            if j < i && i + 1 < b.len() && b[i + 1] == '"' {
                let key: String = b[j..i].iter().collect();
                let mut k = i + 2;
                let mut val = String::new();
                while k < b.len() && b[k] != '"' {
                    val.push(b[k]);
                    k += 1;
                }
                if k < b.len() {
                    out.insert(key, val);
                }
                i = k + 1;
                continue;
            }
        }
        i += 1;
    }
    out
}

/// 频道名在最后一个「引号外」的逗号之后
fn name_after_comma(line: &str) -> Option<String> {
    let mut in_q = false;
    let mut cut: Option<usize> = None;
    for (idx, ch) in line.char_indices() {
        if ch == '"' {
            in_q = !in_q;
        } else if ch == ',' && !in_q {
            cut = Some(idx);
        }
    }
    cut.map(|c| line[c + 1..].trim().to_string())
}

/* ------------------------------------------------------------ M3U 解析 */
pub fn parse_m3u(text: &str) -> Vec<Channel> {
    let mut chans: Vec<Channel> = Vec::new();
    let mut cur: Option<Channel> = None;
    let mut ext_opt: Option<Headers> = None;

    for raw in text.split('\n') {
        let line = raw.trim().trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        let low = line.to_ascii_lowercase();
        if low.starts_with("#extinf") {
            let attrs = parse_attrs(line);
            let nm = name_after_comma(line)
                .filter(|s| !s.is_empty())
                .or_else(|| attrs.get("tvg-name").cloned())
                .unwrap_or_else(|| "未命名频道".to_string());
            cur = Some(Channel {
                name: nm,
                logo: attrs.get("tvg-logo").cloned().unwrap_or_default(),
                group: attrs
                    .get("group-title")
                    .cloned()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "未分组".to_string()),
                url: String::new(),
                headers: ext_opt.take(),
                alts: None,
                src_name: None,
                src: None,
            });
        } else if low.starts_with("#extvlcopt:") {
            let kv = line["#EXTVLCOPT:".len()..].trim();
            if let Some(eq) = kv.find('=') {
                if eq > 0 {
                    let k = kv[..eq].trim().to_ascii_lowercase();
                    let v = kv[eq + 1..].trim().to_string();
                    let mut patch: Option<(&str, String)> = None;
                    if k == "http-user-agent" {
                        patch = Some(("User-Agent", v));
                    } else if k == "http-referrer" || k == "http-referer" {
                        patch = Some(("Referer", v));
                    }
                    if let Some((key, val)) = patch {
                        if !val.is_empty() {
                            match cur.as_mut() {
                                Some(c) => {
                                    c.headers
                                        .get_or_insert_with(Headers::new)
                                        .insert(key.to_string(), val);
                                }
                                None => {
                                    ext_opt
                                        .get_or_insert_with(Headers::new)
                                        .insert(key.to_string(), val);
                                }
                            }
                        }
                    }
                }
            }
        } else if line.starts_with('#') {
            continue;
        } else {
            let (u, h) = split_url_headers(line);
            match cur.as_mut() {
                Some(c) => {
                    c.url = u;
                    if h.is_some() {
                        c.headers = h;
                    }
                    chans.push(c.clone());
                }
                None => {
                    let nm: String = Path::new(&u)
                        .file_name()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_else(|| "频道".to_string())
                        .chars()
                        .take(40)
                        .collect();
                    let mut c = Channel::new(&nm, "", "未分组", &u);
                    c.headers = h;
                    chans.push(c);
                }
            }
            cur = None;
        }
    }
    chans
}

/* ------------------------------------------------------------ TVBox 通用 txt */
pub fn parse_live_txt(text: &str) -> Vec<Channel> {
    let mut chans = Vec::new();
    let mut group = "未分组".to_string();

    for raw in text.split('\n') {
        let line = raw.trim().trim_start_matches('\u{feff}').trim();
        if line.is_empty() || line.starts_with("//") {
            continue;
        }
        if line.eq_ignore_ascii_case("#genre#") {
            continue;
        }
        // 分组行：央视,#genre#
        let low = line.to_ascii_lowercase();
        if low.ends_with("#genre#") {
            let head = line[..line.len() - "#genre#".len()].trim();
            let head = head.trim_end_matches(',').trim();
            group = if head.is_empty() {
                "未分组".to_string()
            } else {
                head.to_string()
            };
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let ci = match line.find(',') {
            Some(i) => i,
            None => continue,
        };
        let name = {
            let n = line[..ci].trim();
            if n.is_empty() {
                "未命名频道".to_string()
            } else {
                n.to_string()
            }
        };
        let urls = pick_urls(&line[ci + 1..]);
        if urls.is_empty() {
            continue;
        }
        let mut c = Channel::new(&name, "", &group, &urls[0].0);
        c.headers = urls[0].1.clone();
        if urls.len() > 1 {
            c.alts = Some(
                urls[1..]
                    .iter()
                    .map(|(u, h)| Alt {
                        url: u.clone(),
                        headers: h.clone(),
                    })
                    .collect(),
            );
        }
        chans.push(c);
    }
    chans
}

/* ------------------------------------------------------------ 格式判定 */
pub enum Kind {
    M3u,
    Txt,
    Json(Value),
    Unknown,
}

pub fn classify(text: &str) -> Kind {
    let body = text.trim_start_matches('\u{feff}');
    let head: String = body.chars().take(4096).collect();
    let t = head.trim();
    if t.starts_with('[') || t.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(body) {
            return Kind::Json(v);
        }
    }
    let low = body.to_ascii_lowercase();
    if low.contains("#extm3u") || low.contains("#extinf") {
        return Kind::M3u;
    }
    if low.contains("#genre#") {
        return Kind::Txt;
    }
    if looks_like_txt(body) {
        return Kind::Txt;
    }
    Kind::Unknown
}

fn looks_like_txt(body: &str) -> bool {
    for line in body.split('\n').take(4000) {
        let l = line.trim_end_matches('\r');
        let first = match l.chars().next() {
            Some(c) => c,
            None => continue,
        };
        if first == '#' || first == '<' || first == '{' || first == '\r' || first == '\n' {
            continue;
        }
        if let Some(ci) = l.find(',') {
            let rest = l[ci + 1..].trim_start().to_ascii_lowercase();
            for p in [
                "http:", "https:", "rtmp:", "rtsp:", "rtp:", "udp:", "igmp:", "mms:", "p3p:",
            ] {
                if rest.starts_with(p) {
                    return true;
                }
            }
        }
    }
    false
}

/* ------------------------------------------------------------ TVBox JSON 配置 */
fn life_list(obj: &Value) -> Vec<&Value> {
    match obj {
        Value::Array(a) => a.iter().collect(),
        Value::Object(m) => {
            if let Some(Value::Array(a)) = m.get("lives") {
                return a.iter().collect();
            }
            if let Some(Value::Array(a)) = m.get("live") {
                return a.iter().collect();
            }
            if let Some(v @ Value::Object(_)) = m.get("lives") {
                return vec![v];
            }
            if let Some(v @ Value::Object(_)) = m.get("live") {
                return vec![v];
            }
            vec![]
        }
        _ => vec![],
    }
}

fn life_headers(lv: &Value) -> Option<Headers> {
    let m = lv.as_object()?;
    let mut h = Headers::new();
    for key in ["ua", "userAgent"] {
        if let Some(Value::String(s)) = m.get(key) {
            h.insert("User-Agent".to_string(), s.clone());
        }
    }
    for key in ["referer", "origin"] {
        if let Some(Value::String(s)) = m.get(key) {
            let k = if key == "referer" { "Referer" } else { "Origin" };
            h.insert(k.to_string(), s.clone());
        }
    }
    if h.is_empty() {
        None
    } else {
        Some(h)
    }
}

fn str_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

/// 少数配置把频道直接写在 lives 里（channels / groups）
fn inline_channels(lv: &Value, group_name: &str, hdrs: &Option<Headers>) -> Vec<Channel> {
    let mut out: Vec<Channel> = Vec::new();
    let obj = match lv.as_object() {
        Some(o) => o,
        None => return out,
    };

    let push = |out: &mut Vec<Channel>, item: &Value, grp: &str| {
        let io = match item.as_object() {
            Some(o) => o,
            None => return,
        };
        let name = {
            let n = str_of(io.get("name"));
            let n = if n.trim().is_empty() {
                str_of(io.get("title"))
            } else {
                n
            };
            if n.trim().is_empty() {
                "未命名频道".to_string()
            } else {
                n.trim().to_string()
            }
        };
        let mut urls: Vec<String> = Vec::new();
        if let Some(Value::Array(a)) = io.get("urls") {
            for x in a {
                urls.push(str_of(Some(x)));
            }
        } else if io.get("url").is_some() {
            urls.push(str_of(io.get("url")));
        } else if io.get("channels").is_some() {
            return; // 嵌套分组，交给下面处理
        }
        urls.retain(|u| has_scheme(u));
        if urls.is_empty() {
            return;
        }
        let g = if !grp.trim().is_empty() {
            grp.trim().to_string()
        } else if !group_name.trim().is_empty() {
            group_name.to_string()
        } else {
            "未分组".to_string()
        };
        let mut c = Channel::new(&name, &str_of(io.get("logo")), &g, &urls[0]);
        c.headers = hdrs.clone();
        if urls.len() > 1 {
            c.alts = Some(
                urls[1..]
                    .iter()
                    .map(|u| Alt {
                        url: u.clone(),
                        headers: hdrs.clone(),
                    })
                    .collect(),
            );
        }
        out.push(c);
    };

    if let Some(Value::Array(chs)) = obj.get("channels") {
        for c in chs {
            let g = str_of(c.as_object().and_then(|o| o.get("group")));
            push(&mut out, c, &g);
        }
    }
    if let Some(Value::Array(groups)) = obj.get("groups") {
        for g in groups {
            let go = match g.as_object() {
                Some(o) => o,
                None => continue,
            };
            let gname = {
                let a = str_of(go.get("group"));
                if a.trim().is_empty() {
                    str_of(go.get("name"))
                } else {
                    a
                }
            };
            let list = go
                .get("channels")
                .or_else(|| go.get("lives"))
                .and_then(|v| v.as_array());
            if let Some(list) = list {
                for c in list {
                    push(&mut out, c, &gname);
                }
            }
        }
    }
    out
}

/* ------------------------------------------------------------ 上游请求 */
fn base_request_headers(target: &str) -> Vec<(String, String)> {
    let origin = match url::Url::parse(target) {
        Ok(u) => format!("{}://{}/", u.scheme(), u.host_str().map(|h| {
            match u.port() {
                Some(p) => format!("{}:{}", h, p),
                None => h.to_string(),
            }
        }).unwrap_or_default()),
        Err(_) => String::new(),
    };
    vec![
        ("User-Agent".into(), UA.to_string()),
        ("Accept".into(), "*/*".into()),
        ("Referer".into(), origin),
        ("Accept-Encoding".into(), "identity".into()),
    ]
}

pub async fn fetch_text(
    client: &reqwest::Client,
    url: &str,
    headers: &Option<Headers>,
) -> Result<(String, String, String), String> {
    let mut req = client.get(url);
    for (k, v) in base_request_headers(url) {
        req = req.header(k, v);
    }
    if let Some(h) = headers {
        for (k, v) in h {
            req = req.header(k.as_str(), v.as_str());
        }
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let code = resp.status().as_u16();
    if code >= 400 {
        return Err(format!("源站返回 HTTP {}", code));
    }
    let final_url = resp.url().to_string();
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    Ok((
        String::from_utf8_lossy(&bytes).to_string(),
        final_url,
        ct,
    ))
}

/* TVBox 系源的地址尾巴：常带 "$LR•IPV4『线路20』" 这类线路标记，
 * 直接拿去请求必然 404，这里统一剥掉。 */
pub fn tidy_url(u: &str) -> String {
    let mut s: String = u
        .trim()
        .trim_matches(|c| c == '"' || c == '\'' || c == ' ')
        .chars()
        .filter(|c| !matches!(*c, '\u{200b}' | '\u{feff}' | '\u{3000}' | '\u{00a0}'))
        .collect();
    if let Some(i) = s.find('$') {
        let tail = &s[i + 1..];
        // 尾巴里没有路径 / 参数特征，就当它是线路标记
        if !tail.contains('/') && !tail.contains('?') && !tail.contains('=') {
            s.truncate(i);
        }
    }
    s.trim().to_string()
}

/* ------------------------------------------------------------ 统一解析入口 */
pub fn clean_channels(list: Vec<Channel>, acc: &mut Acc) -> Vec<Channel> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for c in list {
        let url = tidy_url(&c.url);
        if url.is_empty() {
            continue;
        }
        if !is_http(&url) {
            // 组播 / rtsp / rtmp 之类，播放器播不了
            acc.skipped += 1;
            continue;
        }
        if !seen.insert(url.clone()) {
            continue;
        }
        let mut ch = Channel::new(&c.name, &c.logo, &c.group, &url);
        if let Some(h) = c.headers {
            if !h.is_empty() {
                ch.headers = Some(h);
            }
        }
        if let Some(alts) = c.alts {
            let filtered: Vec<Alt> = alts
                .into_iter()
                .filter(|a| is_http(&a.url))
                .collect();
            if !filtered.is_empty() {
                ch.alts = Some(filtered);
            }
        }
        out.push(ch);
    }
    out
}

pub async fn expand_text(
    client: &reqwest::Client,
    text: &str,
    base_url: &str,
    acc: &mut Acc,
    depth: usize,
) -> Result<Vec<Channel>, String> {
    match classify(text) {
        Kind::M3u => Ok(clean_channels(parse_m3u(text), acc)),
        Kind::Txt => Ok(clean_channels(parse_live_txt(text), acc)),
        Kind::Json(v) => Box::pin(expand_config(client, &v, base_url, acc, depth + 1)).await,
        Kind::Unknown => Err("无法识别的直播源格式".to_string()),
    }
}

async fn expand_config(
    client: &reqwest::Client,
    obj: &Value,
    base_url: &str,
    acc: &mut Acc,
    depth: usize,
) -> Result<Vec<Channel>, String> {
    if depth > 4 {
        return Ok(vec![]);
    }
    let lives = life_list(obj);
    if lives.is_empty() {
        if obj.get("sites").is_some() || obj.get("parses").is_some() {
            return Err("这是点播配置，里面没有直播源（lives）".to_string());
        }
        return Ok(vec![]);
    }

    let mut out: Vec<Channel> = Vec::new();
    // 用索引避免同时借用 acc
    for (idx, lv) in lives.iter().enumerate() {
        let lname = {
            let n = str_of(lv.get("name"));
            if n.trim().is_empty() {
                "直播源".to_string()
            } else {
                n
            }
        };
        let hdrs = life_headers(lv);
        let type_num = lv
            .get("type")
            .and_then(|v| v.as_f64())
            .map(|f| f as i64)
            .unwrap_or(0);
        acc.lives.push(LiveInfo {
            name: lname.clone(),
            count: 0,
            kind: type_num,
            error: None,
        });

        // 1) 频道直接写在配置里
        let inline = inline_channels(lv, &lname, &hdrs);
        if !inline.is_empty() {
            let mut chans = clean_channels(inline, acc);
            for c in chans.iter_mut() {
                if c.group.is_empty() || c.group == "未分组" {
                    c.group = lname.clone();
                }
                c.src_name = Some(lname.clone());
                c.src = Some(format!("lives:{}", lname));
            }
            acc.lives[idx].count += chans.len();
            out.extend(chans);
            continue;
        }

        // 2) lives.url 指向 txt / m3u / 另一个 json
        let raw = str_of(lv.get("url"));
        if raw.trim().is_empty() {
            continue;
        }
        let mut target = raw.clone();
        if !is_http(&target) && is_http(base_url) {
            target = abs_url(&target, base_url);
        }
        if is_unplayable(&target) {
            acc.lives[idx].error = Some("组播/私有协议地址，播放器不支持".to_string());
            acc.skipped += 1;
            continue;
        }
        let (text, final_url) = if is_http(&target) {
            match fetch_text(client, &target, &hdrs).await {
                Ok((t, f, _)) => (t, f),
                Err(e) => {
                    acc.lives[idx].error = Some(e.clone());
                    acc.errors.push(format!("{}：{}", lname, e));
                    continue;
                }
            }
        } else if Path::new(&target).exists() {
            match std::fs::read(&target) {
                Ok(bytes) => (
                    String::from_utf8_lossy(&bytes).to_string(),
                    target.clone(),
                ),
                Err(e) => {
                    acc.lives[idx].error = Some(e.to_string());
                    continue;
                }
            }
        } else {
            acc.lives[idx].error = Some("内置资源或地址无效，已跳过".to_string());
            continue;
        };

        match Box::pin(expand_text(client, &text, &final_url, acc, depth + 1)).await {
            Ok(mut chans) => {
                for c in chans.iter_mut() {
                    if c.group.is_empty() || c.group == "未分组" {
                        c.group = lname.clone();
                    }
                    c.src_name = Some(lname.clone());
                    c.src = Some(format!("lives:{}", lname));
                    if c.headers.is_none() {
                        c.headers = hdrs.clone();
                    }
                }
                acc.lives[idx].count += chans.len();
                out.extend(chans);
            }
            Err(e) => {
                acc.lives[idx].error = Some(e.clone());
                acc.errors.push(format!("{}：{}", lname, e));
            }
        }
    }
    Ok(out)
}

fn single_channel(url: &str, name: &str, _final_url: &str) -> Channel {
    let nm = if !name.trim().is_empty() {
        name.trim().to_string()
    } else {
        let mut n = String::new();
        if let Ok(u) = url::Url::parse(url) {
            if let Some(seg) = u.path_segments().and_then(|s| s.last()) {
                n = percent_decode(seg);
            }
            if n.is_empty() {
                n = u.host_str().unwrap_or("网络源").to_string();
            }
        }
        if n.is_empty() {
            "网络源".to_string()
        } else {
            n
        }
    };
    Channel::new(&nm, "", "网络导入", url)
}

pub fn percent_decode(s: &str) -> String {
    percent_encoding::percent_decode_str(s)
        .decode_utf8_lossy()
        .to_string()
}

fn is_media_playlist(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    [
        "#ext-x-targetduration",
        "#ext-x-media-sequence",
        "#ext-x-playlist-type",
        "#ext-x-stream-inf",
        "#ext-x-key",
        "#ext-x-endlist",
    ]
    .iter()
    .any(|p| low.contains(p))
}

/// 从网络地址载入一条直播源（任意受支持格式）
pub async fn load_from_url(
    client: &reqwest::Client,
    url: &str,
    name: &str,
    headers: &Option<Headers>,
) -> Result<SourceData, String> {
    let mut acc = Acc::default();
    let (text, final_url, ct) = fetch_text(client, url, headers).await?;
    let kind = classify(&text);
    let mut kind_out = match kind {
        Kind::Json(_) => "tvbox".to_string(),
        Kind::M3u => "m3u".to_string(),
        Kind::Txt => "txt".to_string(),
        Kind::Unknown => "unknown".to_string(),
    };
    let mut channels = expand_text(client, &text, &final_url, &mut acc, 0).await?;

    // 单路直播流：主清单(#EXT-X-STREAM-INF) / 媒体清单 / 直接视频
    let looks_binary = {
        let l = ct.to_ascii_lowercase();
        l.starts_with("video/") || l.starts_with("audio/")
    };
    let kind_is_m3u = matches!(kind_out.as_str(), "m3u");
    let kind_unknown = kind_out == "unknown";
    if kind_is_m3u && (is_media_playlist(&text) || channels.is_empty()) {
        channels = vec![single_channel(url, name, &final_url)];
        kind_out = "stream".to_string();
    } else if kind_unknown && (looks_binary || channels.is_empty()) {
        if !looks_binary && text.chars().take(200).collect::<String>().trim().starts_with('<') {
            return Err("这个地址返回的是网页而不是直播流".to_string());
        }
        channels = vec![single_channel(url, name, &final_url)];
        kind_out = "stream".to_string();
    }

    Ok(SourceData {
        name: name.to_string(),
        kind: kind_out,
        channels,
        skipped: acc.skipped,
        errors: acc.errors,
        lives: acc.lives,
    })
}

/// 从本地文件载入一条直播源
pub async fn load_from_file(
    client: &reqwest::Client,
    file: &str,
    name: &str,
) -> Result<SourceData, String> {
    let mut acc = Acc::default();
    let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&bytes).to_string();
    let kind = classify(&text);
    let kind_out = match kind {
        Kind::Json(_) => "tvbox".to_string(),
        Kind::M3u => "m3u".to_string(),
        Kind::Txt => "txt".to_string(),
        Kind::Unknown => "unknown".to_string(),
    };
    let channels = expand_text(client, &text, file, &mut acc, 0).await?;
    let nm = if !name.trim().is_empty() {
        name.to_string()
    } else {
        Path::new(file)
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "外部播放列表".to_string())
    };
    Ok(SourceData {
        name: nm,
        kind: kind_out,
        channels,
        skipped: acc.skipped,
        errors: acc.errors,
        lives: acc.lives,
    })
}

/* ------------------------------------------------------------ 目录扫描 */
fn looks_like_live_source(fn_name: &str, text: &str) -> bool {
    let body = text.trim_start_matches('\u{feff}');
    let low = body.to_ascii_lowercase();
    if low.contains("#extm3u") || low.contains("#extinf") || low.contains("#genre#") {
        return true;
    }
    let ext = Path::new(fn_name)
        .extension()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "json" {
        let head: String = body.chars().take(200_000).collect();
        if let Kind::Json(v) = classify(&head) {
            return !life_list(&v).is_empty();
        }
        return false;
    }
    looks_like_txt(body)
}

fn count_channels(text: &str) -> usize {
    match classify(text) {
        Kind::M3u => parse_m3u(text).len(),
        Kind::Txt => parse_live_txt(text).len(),
        Kind::Json(v) => life_list(&v).len(),
        Kind::Unknown => 0,
    }
}

#[derive(Serialize, Clone)]
pub struct PlaylistInfo {
    pub name: String,
    pub file: String,
    pub path: String,
    pub count: usize,
}

pub fn scan_playlists(folder: &str) -> Vec<PlaylistInfo> {
    let mut out = Vec::new();
    if folder.trim().is_empty() {
        return out;
    }
    let rd = match std::fs::read_dir(folder) {
        Ok(r) => r,
        Err(_) => return out,
    };
    let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|e| e.file_name());

    for ent in entries {
        let p = ent.path();
        let meta = match ent.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !meta.is_file() {
            continue;
        }
        let fname = ent.file_name().to_string_lossy().to_string();
        let ext = Path::new(&fname)
            .extension()
            .map(|s| format!(".{}", s.to_string_lossy().to_ascii_lowercase()))
            .unwrap_or_default();
        if !LIVE_EXT.contains(&ext.as_str()) {
            continue;
        }
        let text = match std::fs::read(&p) {
            Ok(b) => {
                let b = if b.len() > 400 * 1024 {
                    b[..400 * 1024].to_vec()
                } else {
                    b
                };
                String::from_utf8_lossy(&b).to_string()
            }
            Err(_) => continue,
        };
        if !looks_like_live_source(&fname, &text) {
            continue;
        }
        out.push(PlaylistInfo {
            name: Path::new(&fname)
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| fname.clone()),
            file: fname,
            path: p.to_string_lossy().to_string(),
            count: count_channels(&text),
        });
    }
    out
}
