/*
 * 本地 HTTP 服务：静态页 + 直播源解析 + HLS / 分片代理 + 原生窗口桥
 *
 * 前端（web/）完全沿用原 Electron 版，靠 fetch("/api/…") 和 '/proxy' 工作；
 * 窗口控制、文件对话框也做成同源接口，所以页面里不需要任何 Tauri IPC。
 */
use axum::{
    body::{Body, Bytes},
    extract::{Path as AxPath, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::Engine;
use futures_util::StreamExt;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;

use crate::parse::{self, Acc, Channel, Headers, SourceData};

const UA_MOBILE: &str = "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

const QUERY_ENC: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

pub struct Ctx {
    pub app: tauri::AppHandle,
    pub http: reqwest::Client,
    pub web: PathBuf,
    pub data: PathBuf,
    pub compat: Compat,
}

/* ------------------------------------------------------------ 兼容模式
 * WebView2（Chromium）只能解 H.264/VP9/AV1 + AAC/MP3/Opus。
 * TVBox / FongMi / OK影视 / 影视仓 那类软件用的是 ffmpeg 内核，什么都吃得下。
 * 这里内置一个 ffmpeg：遇到本机解不了的源，就用它转成 H.264+AAC 的 HLS 再播。
 */
pub struct Compat {
    child: std::sync::Mutex<Option<std::process::Child>>,
    dir: PathBuf,
    gen: std::sync::atomic::AtomicU64,
}

impl Compat {
    pub fn new() -> Self {
        let dir = std::env::temp_dir().join("tv-live-compat");
        Compat {
            child: std::sync::Mutex::new(None),
            dir,
            gen: std::sync::atomic::AtomicU64::new(0),
        }
    }

    fn stop(&self) {
        if let Some(mut c) = self.child.lock().unwrap().take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

pub fn ffmpeg_exe() -> Option<PathBuf> {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(p) = std::env::current_exe() {
        if let Some(d) = p.parent() {
            cands.push(d.join("ffmpeg.exe"));
            cands.push(d.join("bin").join("ffmpeg.exe"));
            cands.push(d.join("ffmpeg").join("ffmpeg.exe"));
        }
    }
    if let Ok(path) = std::env::var("PATH") {
        for part in std::env::split_paths(&path) {
            cands.push(part.join("ffmpeg.exe"));
        }
    }
    cands.into_iter().find(|p| p.is_file())
}

#[derive(Clone)]
pub struct Shared(pub Arc<Ctx>);

impl std::ops::Deref for Shared {
    type Target = Ctx;
    fn deref(&self) -> &Ctx {
        &self.0
    }
}

/* ------------------------------------------------------------ 日志 */
pub fn log(msg: &str) {
    let dir = std::env::temp_dir();
    let p = dir.join("tv-live.log");
    let line = format!("{} {}\r\n", now_stamp(), msg);
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
        let _ = f.write_all(line.as_bytes());
    }
}

fn now_stamp() -> String {
    // 不引第三方时间库，直接用简易时间戳
    match std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
        Ok(d) => format!("{}", d.as_secs()),
        Err(_) => String::from("0"),
    }
}

/* ------------------------------------------------------------ 目录 */
fn resolve_web_dir(app: &tauri::AppHandle) -> PathBuf {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Ok(res) = app.path().resource_dir() {
        cands.push(res.join("web"));
        cands.push(res.join("_up_").join("web"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            cands.push(dir.join("web"));
            // target\release\ 之外还有两层，调试时常用
            if let Some(p) = dir.parent() {
                cands.push(p.join("web"));
            }
        }
    }
    cands.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..").join("web"));
    for c in &cands {
        if c.join("index.html").exists() {
            return c.canonicalize().unwrap_or_else(|_| c.clone());
        }
    }
    cands.first().cloned().unwrap_or_else(|| PathBuf::from("web"))
}

fn resolve_data_dir(app: &tauri::AppHandle) -> PathBuf {
    // 便携优先：exe 同级目录可写就写这里（和原 Electron 版一致）
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let probe = dir.join(".write_test");
            if std::fs::write(&probe, b"1").is_ok() {
                let _ = std::fs::remove_file(&probe);
                return dir.to_path_buf();
            }
        }
    }
    let mut d = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    d.push("TV直播");
    let _ = std::fs::create_dir_all(&d);
    d
}

fn default_dir(app: &tauri::AppHandle) -> String {
    let mut p = app
        .path()
        .desktop_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    p.push("直播源");
    p.to_string_lossy().to_string()
}

fn conf_path(data: &Path) -> PathBuf {
    data.join("config.json")
}

fn load_conf(data: &Path) -> Map<String, Value> {
    match std::fs::read_to_string(conf_path(data)) {
        Ok(s) => serde_json::from_str::<Value>(&s)
            .ok()
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default(),
        Err(_) => Map::new(),
    }
}

fn save_conf(data: &Path, conf: &Map<String, Value>) {
    if let Ok(s) = serde_json::to_string_pretty(conf) {
        let _ = std::fs::write(conf_path(data), s);
    }
}

pub fn set_conf_dir(app: &tauri::AppHandle, dir: &str) {
    let data = resolve_data_dir(app);
    let mut conf = load_conf(&data);
    conf.insert("dir".to_string(), Value::String(dir.to_string()));
    save_conf(&data, &conf);
}

/* ------------------------------------------------------------ 启动 */
pub fn start(app: tauri::AppHandle) -> Result<u16, String> {
    let web = resolve_web_dir(&app);
    let data = resolve_data_dir(&app);
    log(&format!(
        "boot web={} data={}",
        web.display(),
        data.display()
    ));

    let http = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .connect_timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::limited(10))
        .pool_max_idle_per_host(32)
        .build()
        .map_err(|e| e.to_string())?;

    let ctx = Arc::new(Ctx {
        app: app.clone(),
        http,
        web,
        data,
        compat: Compat::new(),
    });

    let listener = std::net::TcpListener::bind(("127.0.0.1", 47311))
        .or_else(|_| std::net::TcpListener::bind(("127.0.0.1", 0)))
        .map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();

    let router = routes(Shared(ctx));
    tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(listener) {
            Ok(l) => {
                let _ = axum::serve(l, router).await;
            }
            Err(e) => log(&format!("listener error: {}", e)),
        }
    });

    Ok(port)
}

fn routes(ctx: Shared) -> Router {
    Router::new()
        .route("/", get(index))
        .route("/index.html", get(index))
        .route("/static/logos/:name", get(logo_file))
        .route("/static/:name", get(static_file))
        .route("/api/state", get(api_state))
        .route("/api/list", get(api_list))
        .route("/api/source", get(api_source))
        .route("/api/parse", post(api_parse))
        .route("/api/scan", get(api_scan))
        .route("/api/check", post(api_check))
        .route("/api/probe", get(api_probe))
        .route("/api/compat/start", get(api_compat_start))
        .route("/api/compat/info", get(api_compat_info))
        .route("/api/compat/stop", get(api_compat_stop))
        .route("/compat/*path", get(compat_file))
        .route("/api/udata", get(api_udata_get).post(api_udata_post))
        .route("/api/wallpaper", get(api_wallpaper))
        .route("/proxy", get(proxy))
        .route("/api/win/minimize", post(win_minimize))
        .route("/api/win/show", post(win_show))
        .route("/api/win/max", post(win_max))
        .route("/api/win/close", post(win_close))
        .route("/api/win/fullscreen", post(win_fullscreen))
        .route("/api/win/fit", post(win_fit))
        .route("/api/win/ratio", post(win_ratio))
        .route("/api/win/drag", post(win_drag))
        .route("/api/win/resize", post(win_resize))
        .route("/api/win/state", get(win_get_state))
        .route("/api/dialog/folder", get(dialog_folder))
        .route("/api/dialog/files", get(dialog_files))
        .with_state(ctx)
}

/* ------------------------------------------------------------ 小工具 */
fn json_resp(status: u16, v: Value) -> Response {
    (
        StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
        Json(v),
    )
        .into_response()
}

fn json_err(msg: &str, status: u16) -> Response {
    json_resp(status, json!({ "error": msg }))
}

fn ctype_of(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "html" | "htm" => "text/html; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "woff2" => "font/woff2",
        "txt" => "text/plain; charset=utf-8",
        "map" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

async fn send_file(path: PathBuf) -> Response {
    let ext = path
        .extension()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    match tokio::fs::read(&path).await {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, ctype_of(&ext))
            .header(header::CONTENT_LENGTH, bytes.len().to_string())
            .header(header::CACHE_CONTROL, "no-cache")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| json_err("read error", 500)),
        Err(_) => json_err("not found", 404),
    }
}

fn basename(name: &str) -> Option<String> {
    Path::new(name)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
}

/* ------------------------------------------------------------ 静态文件 */
async fn index(State(ctx): State<Shared>) -> Response {
    send_file(ctx.web.join("index.html")).await
}

async fn logo_file(State(ctx): State<Shared>, AxPath(name): AxPath<String>) -> Response {
    match basename(&name) {
        Some(n) => send_file(ctx.web.join("logos").join(n)).await,
        None => json_err("not found", 404),
    }
}

async fn static_file(State(ctx): State<Shared>, AxPath(name): AxPath<String>) -> Response {
    match basename(&name) {
        Some(n) => send_file(ctx.web.join(n)).await,
        None => json_err("not found", 404),
    }
}

/* ------------------------------------------------------------ /api/state */
async fn api_state(State(ctx): State<Shared>) -> Response {
    let conf = load_conf(&ctx.data);
    let mut dir = conf
        .get("dir")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let def = default_dir(&ctx.app);
    if dir.is_empty() {
        dir = def.clone();
    }
    if !Path::new(&dir).exists() {
        dir = String::new();
    }
    let playlists = if dir.is_empty() {
        Vec::new()
    } else {
        parse::scan_playlists(&dir)
    };
    json_resp(
        200,
        json!({ "dir": dir, "playlists": playlists, "default_dir": def }),
    )
}

/* ------------------------------------------------------------ /api/list */
async fn api_list(State(ctx): State<Shared>, Query(q): Query<HashMap<String, String>>) -> Response {
    let file = q.get("path").cloned().unwrap_or_default();
    if file.is_empty() || !Path::new(&file).exists() {
        return json_err("文件不存在", 400);
    }
    match parse::load_from_file(&ctx.http, &file, "").await {
        Ok(d) => json_resp(
            200,
            json!({
                "name": d.name,
                "kind": d.kind,
                "channels": d.channels,
                "skipped": d.skipped,
                "errors": d.errors,
            }),
        ),
        Err(e) => json_err(&e, 500),
    }
}

/* ------------------------------------------------------------ /api/source */
fn is_local_path(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() > 2 && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/') && b[0].is_ascii_alphabetic() {
        return true;
    }
    if s.starts_with("\\\\") {
        return true;
    }
    s.starts_with('/') && !s.starts_with("/api/")
}

async fn api_source(State(ctx): State<Shared>, Query(q): Query<HashMap<String, String>>) -> Response {
    let target = q.get("u").cloned().unwrap_or_default().trim().to_string();
    let name = q.get("name").cloned().unwrap_or_default().trim().to_string();
    if target.is_empty() {
        return json_err("缺少链接或文件路径", 400);
    }

    let mut data: Result<SourceData, String> = if is_local_path(&target) {
        if !Path::new(&target).exists() {
            return json_err("文件不存在", 400);
        }
        parse::load_from_file(&ctx.http, &target, &name).await
    } else if target.to_ascii_lowercase().starts_with("http://")
        || target.to_ascii_lowercase().starts_with("https://")
    {
        parse::load_from_url(&ctx.http, &target, &name, &None).await
    } else {
        return json_err("链接要以 http:// 或 https:// 开头", 400);
    };

    match data.as_mut() {
        Ok(d) => {
            if !name.is_empty() {
                d.name = name.clone();
            }
            let empty = d.channels.is_empty();
            let mut v = serde_json::to_value(&*d).unwrap_or_else(|_| json!({}));
            if empty {
                if let Some(o) = v.as_object_mut() {
                    o.insert(
                        "error".to_string(),
                        Value::String("这条源里没有解析到可播放的直播频道".to_string()),
                    );
                }
            }
            json_resp(200, v)
        }
        Err(e) => json_err(e, 502),
    }
}

/* ------------------------------------------------------------ /api/parse */
#[derive(Deserialize)]
struct ParseReq {
    #[serde(default)]
    text: String,
    #[serde(default)]
    base: String,
    #[serde(default)]
    name: String,
}

async fn api_parse(State(ctx): State<Shared>, Json(req): Json<ParseReq>) -> Response {
    let mut acc = Acc::default();
    match parse::expand_text(&ctx.http, &req.text, &req.base, &mut acc, 0).await {
        Ok(channels) => json_resp(
            200,
            json!({
                "name": req.name,
                "channels": channels,
                "skipped": acc.skipped,
                "errors": acc.errors,
                "lives": acc.lives,
            }),
        ),
        Err(e) => json_resp(
            200,
            json!({
                "error": e,
                "channels": Vec::<Channel>::new(),
                "skipped": acc.skipped,
                "errors": acc.errors,
                "lives": acc.lives,
            }),
        ),
    }
}

/* ------------------------------------------------------------ /api/scan */
async fn api_scan(State(ctx): State<Shared>, Query(q): Query<HashMap<String, String>>) -> Response {
    let dir = q.get("dir").cloned().unwrap_or_default().trim().to_string();
    if dir.is_empty() || !Path::new(&dir).exists() {
        return json_err("目录不存在", 400);
    }
    let mut conf = load_conf(&ctx.data);
    conf.insert("dir".to_string(), Value::String(dir.clone()));
    save_conf(&ctx.data, &conf);
    let playlists = parse::scan_playlists(&dir);
    json_resp(200, json!({ "dir": dir, "playlists": playlists }))
}

/* ------------------------------------------------------------ /api/udata */
fn udata_path(data: &Path) -> PathBuf {
    data.join("udata.json")
}

async fn api_udata_get(State(ctx): State<Shared>) -> Response {
    let p = udata_path(&ctx.data);
    let v = std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}));
    json_resp(200, v)
}

async fn api_udata_post(State(ctx): State<Shared>, body: Bytes) -> Response {
    let p = udata_path(&ctx.data);
    let text = if body.is_empty() {
        "{}".to_string()
    } else {
        String::from_utf8_lossy(&body).to_string()
    };
    match std::fs::write(p, text) {
        Ok(_) => json_resp(200, json!({ "ok": true })),
        Err(e) => json_err(&e.to_string(), 500),
    }
}

async fn api_wallpaper() -> Response {
    json_err("no wallpaper", 404)
}

/* ------------------------------------------------------------ /api/check */
#[derive(Deserialize)]
struct CheckReq {
    #[serde(default)]
    urls: Vec<String>,
}


/* ------------------------------------------------------------ 编码嗅探
 * TVBox / FongMi / OK影视 / 影视仓 用 ffmpeg 内核，H.265、AC-3、MP2 都能解；
 * 浏览器内核（WebView2）只能 H.264/VP9/AV1 + AAC/MP3/Opus。
 * 所以播放前先嗅一下编码，能提前判断"这个源本来就放不了"，而不是黑屏 5 秒。 */
#[derive(Default, Clone, Serialize)]
struct StreamInfo {
    ok: bool,
    kind: String,
    v: String,
    a: String,
    reason: String,
}

fn ts_codecs(buf: &[u8]) -> (Option<&'static str>, Option<&'static str>) {
    // 先找 PAT，拿第一个节目的 PMT PID
    let mut pmt_pid: Option<u16> = None;
    let mut i = 0usize;
    while i + 188 <= buf.len() {
        if buf[i] == 0x47 {
            let pid = (((buf[i + 1] & 0x1f) as u16) << 8) | buf[i + 2] as u16;
            if pid == 0 {
                let mut p = i + 4;
                if buf[i + 1] & 0x40 != 0 {
                    p += 1 + *buf.get(p).unwrap_or(&0) as usize;
                }
                if buf.get(p) == Some(&0x00) && p + 8 <= buf.len() {
                    let sec_len = (((buf[p + 1] & 0x0f) as usize) << 8) | buf[p + 2] as usize;
                    let end = (p + 3 + sec_len).saturating_sub(4).min(buf.len());
                    let mut q = p + 8;
                    while q + 4 <= end {
                        let prog = ((buf[q] as u16) << 8) | buf[q + 1] as u16;
                        let pmt = (((buf[q + 2] & 0x1f) as u16) << 8) | buf[q + 3] as u16;
                        if prog != 0 {
                            pmt_pid = Some(pmt);
                            break;
                        }
                        q += 4;
                    }
                }
            }
        }
        if pmt_pid.is_some() {
            break;
        }
        i += 188;
    }
    let target = match pmt_pid {
        Some(p) => p,
        None => return (None, None),
    };
    let mut i = 0usize;
    while i + 188 <= buf.len() {
        if buf[i] == 0x47 {
            let pid = (((buf[i + 1] & 0x1f) as u16) << 8) | buf[i + 2] as u16;
            if pid == target {
                let mut r = i + 4;
                if buf[i + 1] & 0x40 != 0 {
                    r += 1 + *buf.get(r).unwrap_or(&0) as usize;
                }
                if buf.get(r) == Some(&0x02) && r + 12 <= buf.len() {
                    let sec_len = (((buf[r + 1] & 0x0f) as usize) << 8) | buf[r + 2] as usize;
                    let end = (r + 3 + sec_len).saturating_sub(4).min(buf.len());
                    let pinfo = (((buf[r + 10] & 0x0f) as usize) << 8) | buf[r + 11] as usize;
                    let mut s = r + 12 + pinfo;
                    let (mut v, mut a): (Option<&'static str>, Option<&'static str>) =
                        (None, None);
                    while s + 5 <= end {
                        let st = buf[s];
                        let es = (((buf[s + 3] & 0x0f) as usize) << 8) | buf[s + 4] as usize;
                        match st {
                            0x1b => v = Some("H.264"),
                            0x24 => v = Some("H.265"),
                            0x01 | 0x02 => {
                                if v.is_none() {
                                    v = Some("MPEG-2")
                                }
                            }
                            0x0f | 0x11 => a = Some("AAC"),
                            0x03 => {
                                if a.is_none() {
                                    a = Some("MP2")
                                }
                            }
                            0x04 => {
                                if a.is_none() {
                                    a = Some("MP3")
                                }
                            }
                            0x81 => a = Some("AC3"),
                            0x87 => a = Some("EAC3"),
                            _ => {}
                        }
                        s += 5 + es;
                    }
                    return (v, a);
                }
            }
        }
        i += 188;
    }
    (None, None)
}

fn fourcc_codecs(buf: &[u8]) -> (Option<&'static str>, Option<&'static str>) {
    let has = |p: &[u8]| {
        if p.len() > buf.len() {
            return false;
        }
        buf.windows(p.len()).any(|w| w == p)
    };
    let v = if has(b"hvc1") || has(b"hev1") {
        Some("H.265")
    } else if has(b"avc1") || has(b"avc3") {
        Some("H.264")
    } else if has(b"av01") {
        Some("AV1")
    } else {
        None
    };
    let a = if has(b"ec-3") {
        Some("EAC3")
    } else if has(b"ac-3") {
        Some("AC3")
    } else if has(b"mp4a") {
        Some("AAC")
    } else if has(b".mp3") {
        Some("MP3")
    } else {
        None
    };
    (v, a)
}

fn s(v: Option<&'static str>) -> String {
    v.unwrap_or("").to_string()
}

/* IPTV 源站经常把 chunked 传输吐一半就断（"error decoding response body"），
 * 但清单几 KB、分片嗅探只要前 128KB，其实已经够用了。这里流式收集、忽略中途错误。 */
async fn read_body_loose(resp: reqwest::Response, limit: usize) -> Vec<u8> {
    use futures_util::StreamExt;
    let mut buf: Vec<u8> = Vec::new();
    let mut st = resp.bytes_stream();
    while let Some(item) = st.next().await {
        match item {
            Ok(b) => {
                buf.extend_from_slice(&b);
                if buf.len() >= limit {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    buf
}

async fn fetch_bytes(
    client: reqwest::Client,
    url: String,
    headers: Headers,
    timeout_s: u64,
    range: bool,
) -> Result<(Vec<u8>, String, String), String> {
    let mut req = client
            .get(&url)
            .timeout(Duration::from_secs(timeout_s))
            .header(reqwest::header::USER_AGENT, parse::UA)
            .header(reqwest::header::ACCEPT, "*/*")
            .header(reqwest::header::ACCEPT_ENCODING, "identity");
        if range {
            req = req.header(reqwest::header::RANGE, "bytes=0-131071");
        }
        for (k, v) in headers.iter() {
            let kl = k.to_ascii_lowercase();
            if kl == "user-agent" {
                req = req.header(reqwest::header::USER_AGENT, v);
            } else if kl == "referer" {
                req = req.header(reqwest::header::REFERER, v);
            } else if let (Ok(name), Ok(val)) = (
                reqwest::header::HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::try_from(v),
            ) {
                req = req.header(name, val);
            }
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        let code = resp.status().as_u16();
        let ct = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        let final_url = resp.url().to_string();
        if code >= 400 {
            return Err(format!("HTTP {}", code));
        }
        let b = read_body_loose(resp, 262_144).await;
        Ok((b, ct, final_url))
}

async fn sniff(client: reqwest::Client, raw_url: &str) -> StreamInfo {
    let mut info = StreamInfo {
        ok: false,
        kind: String::new(),
        v: String::new(),
        a: String::new(),
        reason: String::new(),
    };
    let base = Headers::new();
    let variants = header_variants(&base);
    let mut picked: Option<(Vec<u8>, String, String)> = None;
    let mut err = String::new();
    for hdrs in variants.iter() {
        match fetch_bytes(client.clone(), raw_url.to_string(), hdrs.clone(), 7, false).await {
            Ok(x) => {
                picked = Some(x);
                break;
            }
            Err(e) => err = e,
        }
    }
    let (body, ct, final_url) = match picked {
        Some(x) => x,
        None => {
            info.reason = if err.is_empty() {
                "连不上".into()
            } else {
                format!("连不上（{}）", err)
            };
            return info;
        }
    };
    let head = String::from_utf8_lossy(&body[..body.len().min(2048)]).to_string();
    let is_hls = head.trim_start().starts_with("#EXTM3U") || ct.contains("mpegurl");
    if !is_hls {
        // 源站偶尔会把一张图片当成播放地址（抖音图床 pgc-image 之类），
        // 这种地址永远播不出来，得明确判死，不然体检会把它算成"能播"
        let b0: &[u8] = &body[..body.len().min(8)];
        let is_img = ct.starts_with("image/")
            || b0.starts_with(&[0x42u8, 0x4D])                  // BM  → BMP
            || b0.starts_with(&[0x89u8, 0x50, 0x4E, 0x47])      // PNG
            || b0.starts_with(&[0xFFu8, 0xD8, 0xFF])            // JPEG
            || b0.starts_with(&[0x47u8, 0x49, 0x46]);           // GIF
        if is_img {
            info.kind = "图片".into();
            info.reason = "源站返回的是图片，不是视频流".into();
            return info;
        }
        info.kind = if ct.contains("mp4") {
            "MP4".into()
        } else if ct.contains("mpegts") || ct.contains("mp2t") {
            "TS直链".into()
        } else if ct.contains("audio/") {
            "音频".into()
        } else {
            "其他".into()
        };
        let (v, a) = fourcc_codecs(&body);
        info.v = s(v);
        info.a = s(a);
        info.ok = true;
        return info;
    }
    // HLS：主清单就下子清单，再取第一个分片看编码
    let mut text = String::from_utf8_lossy(&body).to_string();
    let mut base_url = final_url.clone();
    if text.contains("#EXT-X-STREAM-INF") {
        let mut sub: Option<String> = None;
        let mut want = false;
        for line in text.lines() {
            let l = line.trim();
            if l.starts_with("#EXT-X-STREAM-INF") {
                want = true;
            } else if want && !l.is_empty() && !l.starts_with('#') {
                sub = Some(resolve_url(l, &base_url));
                break;
            }
        }
        let sub = match sub {
            Some(u) => u,
            None => {
                info.reason = "主清单里没有可用子清单".into();
                return info;
            }
        };
        match fetch_bytes(client.clone(), sub, base.clone(), 7, false).await {
            Ok((b2, _ct2, f2)) => {
                text = String::from_utf8_lossy(&b2).to_string();
                base_url = f2;
            }
            Err(e) => {
                info.reason = format!("子清单拉不下来（{}）", e);
                return info;
            }
        }
    }
    let is_fmp4 = text.contains("#EXT-X-MAP");
    info.kind = if is_fmp4 { "fMP4" } else { "TS" }.to_string();
    let mut seg: Option<String> = None;
    for line in text.lines() {
        let l = line.trim();
        if l.is_empty() || l.starts_with('#') {
            continue;
        }
        seg = Some(resolve_url(l, &base_url));
        break;
    }
    let seg = match seg {
        Some(u) => u,
        None => {
            info.reason = "清单里没有分片".into();
            return info;
        }
    };
    match fetch_bytes(client.clone(), seg, base, 8, true).await {
        Ok((sb, _ct, _f)) => {
            let (v, a) = if is_fmp4 {
                fourcc_codecs(&sb)
            } else {
                let (v, a) = ts_codecs(&sb);
                if v.is_none() && a.is_none() {
                    fourcc_codecs(&sb)
                } else {
                    (v, a)
                }
            };
            info.v = s(v);
            info.a = s(a);
            info.ok = true;
        }
        Err(e) => {
            info.reason = format!("分片拉不下来（{}）", e);
        }
    }
    info
}

async fn api_probe(
    State(ctx): State<Shared>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let u = q.get("u").cloned().unwrap_or_default();
    if u.is_empty() {
        return json_err("missing url", 400);
    }
    let info = sniff(ctx.http.clone(), &u).await;
    json_resp(200, serde_json::to_value(info).unwrap_or_else(|_| json!({})))
}

async fn api_check(State(ctx): State<Shared>, Json(req): Json<CheckReq>) -> Response {
    let urls: Vec<String> = req.urls.into_iter().take(3000).collect();
    let client = ctx.http.clone();
    // 深度体检：清单能拿 → 分片也能拿 → 顺手嗅出视频/音频编码
    let results: Vec<(String, StreamInfo)> = futures_util::stream::iter(urls.into_iter())
        .map(|u| {
            let c = client.clone();
            async move {
                let info = sniff(c, &u).await;
                (u, info)
            }
        })
        .buffer_unordered(32)
        .collect()
        .await;
    let mut map = Map::new();
    let mut infos = Map::new();
    for (u, info) in results {
        map.insert(u.clone(), Value::Bool(info.ok));
        infos.insert(
            u,
            json!({
                "ok": info.ok,
                "kind": info.kind,
                "v": info.v,
                "a": info.a,
                "reason": info.reason,
            }),
        );
    }
    json_resp(
        200,
        json!({ "result": Value::Object(map), "info": Value::Object(infos) }),
    )
}

/* ------------------------------------------------------------ 兼容模式接口 */
async fn api_compat_start(
    State(ctx): State<Shared>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let url = q.get("u").cloned().unwrap_or_default();
    if url.is_empty() {
        return json_err("missing url", 400);
    }
    let ff = match ffmpeg_exe() {
        Some(p) => p,
        None => {
            return json_resp(
                200,
                json!({"ok": false, "error": "程序目录里没有 ffmpeg.exe，兼容模式不可用"}),
            )
        }
    };
    // 前端体检过就把编码带过来，省掉一次嗅探（那一趟要好几十秒）
    let cap = match (q.get("v"), q.get("a")) {
        (Some(v), Some(a)) => StreamInfo {
            ok: true,
            kind: String::new(),
            v: v.clone(),
            a: a.clone(),
            reason: String::new(),
        },
        _ => sniff(ctx.http.clone(), &url).await,
    };
    if !cap.ok {
        return json_resp(200, json!({"ok": false, "error": cap.reason}));
    }

    ctx.compat.stop();
    // 换一代新目录，避免浏览器缓存到上一路的分片
    let gen = ctx.compat.gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let dir = ctx.compat.dir.join(gen.to_string());
    let _ = std::fs::remove_dir_all(&dir);
    if std::fs::create_dir_all(&dir).is_err() {
        return json_resp(200, json!({"ok": false, "error": "临时目录创建失败"}));
    }
    let ds = dir.to_string_lossy().to_string();

    let hdrs = q
        .get("h")
        .and_then(|h| decode_header_param(h))
        .unwrap_or_default();
    let ua = hdrs
        .get("user-agent")
        .map(|v| v.to_string())
        .unwrap_or_else(|| "okhttp/3.15.0".to_string());

    let mut args: Vec<String> = vec![
        "-hide_banner".into(),
        "-loglevel".into(),
        "error".into(),
        "-nostdin".into(),
        "-rw_timeout".into(),
        "15000000".into(),
        "-probesize".into(),
        "1000000".into(),
        "-analyzeduration".into(),
        "2000000".into(),
        "-user_agent".into(),
        ua,
    ];
    if let Some(r) = hdrs.get("referer") {
        args.push("-referer".into());
        args.push(r.to_string());
    }
    args.push("-i".into());
    args.push(url.clone());

    // 视频：H.264/VP9/AV1 直接拷贝，其余（H.265 / MPEG-2 / VC-1）重编码
    let v_ok = matches!(cap.v.as_str(), "H.264" | "VP9" | "AV1" | "MP4V" | "");
    if v_ok {
        args.extend(["-c:v", "copy"].iter().map(|s| s.to_string()));
    } else {
        args.extend(
            [
                "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-b:v", "2500k",
                "-maxrate", "3500k", "-bufsize", "4000k", "-g", "50", "-pix_fmt", "yuv420p", "-vf",
                "scale=-2:min(720\\,ih)",
            ]
            .iter()
            .map(|s| s.to_string()),
        );
    }
    // 音频：AAC/MP3/Opus 直接拷贝，AC-3 / E-AC-3 / MP2 等一律转 AAC
    let a_ok = matches!(cap.a.as_str(), "AAC" | "MP3" | "Opus" | "FLAC" | "");
    if a_ok {
        args.extend(["-c:a", "copy"].iter().map(|s| s.to_string()));
    } else {
        args.extend(
            ["-c:a", "aac", "-b:a", "128k", "-ac", "2"]
                .iter()
                .map(|s| s.to_string()),
        );
    }
    args.extend(
        [
            "-f",
            "hls",
            "-hls_time",
            "2",
            "-hls_list_size",
            "8",
            "-hls_flags",
            "delete_segments+omit_endlist+independent_segments",
            "-hls_segment_filename",
            &format!("{}/seg%05d.ts", ds),
            &format!("{}/index.m3u8", ds),
        ]
        .iter()
        .map(|s| s.to_string()),
    );

    let log_path = dir.join("ff.err");
    let errf = std::fs::File::create(&log_path).ok();
    let mut cmd = std::process::Command::new(&ff);
    cmd.args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(match errf {
            Some(f) => std::process::Stdio::from(f),
            None => std::process::Stdio::null(),
        });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW，别弹黑框
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return json_resp(
                200,
                json!({"ok": false, "error": format!("启动 ffmpeg 失败：{}", e)}),
            )
        }
    };

    // 等它把清单吐出来（ffmpeg 要先分析流，一般 1~5 秒）
    // hls.js 直播模式至少要 2 个分片才好起播，所以看到 2 个再返回
    let idx = dir.join("index.m3u8");
    let mut ready = false;
    for _ in 0..200 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if let Ok(txt) = std::fs::read_to_string(&idx) {
            if txt.lines().filter(|l| !l.starts_with('#') && l.trim().ends_with(".ts")).count() >= 1 {
                ready = true;
                break;
            }
        }
        if let Ok(Some(st)) = child.try_wait() {
            let msg = std::fs::read_to_string(&log_path)
                .unwrap_or_default()
                .lines()
                .last()
                .unwrap_or("")
                .to_string();
            let _ = std::fs::remove_dir_all(&dir);
            return json_resp(
                200,
                json!({
                    "ok": false,
                    "error": format!("ffmpeg 退出（{}）：{}", st, if msg.is_empty() { "源可能已失效".to_string() } else { msg })
                }),
            );
        }
    }
    if !ready {
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_dir_all(&dir);
        return json_resp(
            200,
            json!({"ok": false, "error": "ffmpeg 20 秒内没能输出流，源可能已失效或太慢"}),
        );
    }
    *ctx.compat.child.lock().unwrap() = Some(child);
    log(&format!("compat start gen={} {} v={} a={}", gen, url, cap.v, cap.a));
    json_resp(
        200,
        json!({"ok": true, "gen": gen, "url": format!("/compat/{}/index.m3u8", gen)}),
    )
}

async fn api_compat_info() -> Response {
    let p = ffmpeg_exe();
    json_resp(
        200,
        json!({
            "ok": true,
            "ffmpeg": p.is_some(),
            "path": p.map(|x| x.to_string_lossy().to_string()).unwrap_or_default(),
        }),
    )
}

async fn api_compat_stop(State(ctx): State<Shared>) -> Response {
    ctx.compat.stop();
    // 顺手把上一代目录删掉
    let cur = ctx.compat.gen.load(std::sync::atomic::Ordering::SeqCst);
    if cur > 0 {
        let _ = std::fs::remove_dir_all(ctx.compat.dir.join(cur.to_string()));
    }
    json_resp(200, json!({"ok": true}))
}

async fn compat_file(
    State(ctx): State<Shared>,
    AxPath(p): AxPath<String>,
) -> Response {
    // 只允许 <代数>/<文件名>，挡掉路径穿越
    let parts: Vec<&str> = p.split('/').filter(|s| !s.is_empty()).collect();
    if parts.len() != 2 {
        return json_err("bad path", 400);
    }
    let ok_name = |s: &str| {
        !s.is_empty()
            && s.len() < 64
            && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_')
    };
    if !ok_name(parts[0]) || !ok_name(parts[1]) {
        return json_err("bad path", 400);
    }
    let f = ctx.compat.dir.join(parts[0]).join(parts[1]);
    let bytes = match std::fs::read(&f) {
        Ok(b) => b,
        Err(_) => return json_err("分片还没生成", 404),
    };
    let ct = if parts[1].ends_with(".m3u8") {
        "application/vnd.apple.mpegurl"
    } else {
        "video/mp2t"
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from(bytes))
        .unwrap_or_else(|_| json_err("build error", 500))
}

/* ------------------------------------------------------------ 代理 */
fn decode_header_param(h: &str) -> Option<Headers> {
    if h.is_empty() {
        return None;
    }
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(h)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(h))
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(h))
        .ok()?;
    let s = String::from_utf8(decoded).ok()?;
    let val: Value = serde_json::from_str(&s).ok()?;
    let m = val.as_object()?;
    let mut out = Headers::new();
    for (k, v) in m {
        if let Some(s) = v.as_str() {
            out.insert(k.clone(), s.to_string());
        }
    }
    Some(out)
}

fn header_variants(base: &Headers) -> Vec<Headers> {
    // TVBox / FongMi / OK影视 / 影视仓 的源站，认的 UA 五花八门：有的挑浏览器，
    // 有的只放 okhttp，有的按安卓 App 或播放器内核放行。多试几种，命中率高很多。
    // 顺序有讲究：IPTV / TVBox 系源站多数认 okhttp 或播放器内核 UA，
    // 浏览器 UA 反而常被挂起不响应，所以放后面
    const UAS: [&str; 8] = [
        "okhttp/3.15.0",
        "okhttp/3.14.9",
        "Dalvik/2.1.0 (Linux; U; Android 9; MI 8 Build/PKQ1.180729.001)",
        "Lavf/58.12.100",
        "AppleCoreMedia/1.0.0.20L498 (iPhone; U; CPU OS 16_5 like Mac OS X; zh_cn)",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        UA_MOBILE,
        parse::UA,
    ];
    let mut v = Vec::with_capacity(UAS.len() + 1);
    // 源清单自己带了 UA / Referer 的，先按它来；没带就把 okhttp 那类放最前
    let has_ua = base
        .keys()
        .any(|k| k.as_str().eq_ignore_ascii_case("user-agent"));
    if has_ua {
        v.push(base.clone());
    }
    for ua in UAS.iter() {
        let mut h = base.clone();
        h.insert("User-Agent".into(), ua.to_string());
        v.push(h);
    }
    if !has_ua {
        v.push(base.clone());
    }
    v
}

async fn build_request(
    client: &reqwest::Client,
    target: &str,
    headers: &Headers,
    timeout_s: u64,
) -> Result<reqwest::Response, String> {
    let mut req = client
        .get(target)
        .timeout(Duration::from_secs(timeout_s))
        .header(reqwest::header::USER_AGENT, parse::UA)
        .header(reqwest::header::ACCEPT, "*/*")
        .header(reqwest::header::ACCEPT_ENCODING, "identity");
    let origin = match url::Url::parse(target) {
        Ok(u) => format!(
            "{}://{}/",
            u.scheme(),
            match u.port() {
                Some(p) => format!("{}:{}", u.host_str().unwrap_or(""), p),
                None => u.host_str().unwrap_or("").to_string(),
            }
        ),
        Err(_) => String::new(),
    };
    if !origin.is_empty() {
        req = req.header(reqwest::header::REFERER, origin);
    }
    for (k, v) in headers {
        let kl = k.to_ascii_lowercase();
        if kl == "user-agent" {
            req = req.header(reqwest::header::USER_AGENT, v);
        } else if kl == "referer" {
            req = req.header(reqwest::header::REFERER, v);
        } else if kl == "origin" {
            req = req.header(reqwest::header::ORIGIN, v);
        } else if kl == "range" {
            req = req.header(reqwest::header::RANGE, v);
        } else if let (Ok(name), Ok(val)) = (
            reqwest::header::HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::try_from(v),        ) {
            req = req.header(name, val);
        }
    }
    req.send().await.map_err(|e| e.to_string())
}

fn proxify(url: &str, h: &str) -> String {
    let enc = utf8_percent_encode(url, QUERY_ENC).to_string();
    if h.is_empty() {
        format!("/proxy?u={}", enc)
    } else {
        format!("/proxy?u={}&h={}", enc, h)
    }
}

fn resolve_url(u: &str, base: &str) -> String {
    if let Ok(b) = url::Url::parse(base) {
        if let Ok(j) = b.join(u) {
            return j.to_string();
        }
    }
    u.to_string()
}

fn replace_uri_attrs(line: &str, base: &str, h: &str) -> String {
    let mut out = String::with_capacity(line.len() + 32);
    let mut rest = line;
    while let Some(pos) = rest.find("URI=\"") {
        out.push_str(&rest[..pos + 5]);
        let after = &rest[pos + 5..];
        if let Some(end) = after.find('"') {
            let uri = &after[..end];
            let abs = resolve_url(uri, base);
            out.push_str(&proxify(&abs, h));
            out.push('"');
            rest = &after[end + 1..];
        } else {
            out.push_str(after);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn rewrite_playlist(text: &str, final_url: &str, h: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for line in text.split('\n') {
        let s = line.trim().trim_end_matches('\r');
        if s.is_empty() {
            out.push(line.trim_end_matches('\r').to_string());
        } else if s.starts_with('#') {
            out.push(replace_uri_attrs(s, final_url, h));
        } else {
            let abs = resolve_url(s, final_url);
            out.push(proxify(&abs, h));
        }
    }
    out.join("\n")
}

async fn proxy(
    State(ctx): State<Shared>,
    Query(q): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let target = q.get("u").cloned().unwrap_or_default();
    if target.is_empty() {
        return json_err("missing url", 400);
    }
    let h_param = q.get("h").cloned().unwrap_or_default();
    let mut extra = decode_header_param(&h_param).unwrap_or_default();
    if let Some(r) = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
    {
        extra.insert("Range".to_string(), r);
    }

    let low = target.to_ascii_lowercase();
    let path_only = low.split('?').next().unwrap_or("").to_string();
    let is_seg = [".ts", ".m4s", ".mp4", ".flv", ".aac", ".mp3", ".cmfv"]
        .iter()
        .any(|e| path_only.ends_with(e));
    let guess_playlist = path_only.ends_with(".m3u8") || path_only.ends_with(".m3u") || !is_seg;
    let up_timeout = if guess_playlist { 12 } else { 25 };

    let variants = header_variants(&extra);
    let mut picked: Option<reqwest::Response> = None;
    let mut last_code = 0u16;
    let mut last_err = String::new();
    // 几种 UA 并发试（最多 4 个同时飞），谁先给 200 用谁：
    // 有些源对浏览器 UA 是直接挂死的，串行试会白等到超时
    {
        use futures_util::stream::StreamExt as _;
        let mut s = futures_util::stream::iter(variants.clone().into_iter())
            .map(|hdrs| {
                let c = ctx.http.clone();
                let t = target.clone();
                async move { build_request(&c, &t, &hdrs, up_timeout).await }
            })
            .buffer_unordered(4);
        while let Some(r) = s.next().await {
            match r {
                Ok(resp) => {
                    let code = resp.status().as_u16();
                    if code >= 400 {
                        last_code = code;
                        continue;
                    }
                    picked = Some(resp);
                    break;
                }
                Err(e) => last_err = e,
            }
        }
    }
    let resp = match picked {
        Some(r) => r,
        None => {
            let why = if last_code > 0 {
                format!("源站返回 HTTP {}", last_code)
            } else {
                format!("连接失败: {}", last_err)
            };
            return json_err(&why, 502);
        }
    };

    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let final_url = resp.url().to_string();
    let is_playlist = ct.contains("mpegurl")
        || path_only.ends_with(".m3u8")
        || path_only.ends_with(".m3u");

    if is_playlist {
        let bytes = read_body_loose(resp, 4_194_304).await;
        if bytes.is_empty() {
            return json_err("读取失败", 502);
        }
        let text = String::from_utf8_lossy(&bytes).to_string();
        let upper = text.to_ascii_uppercase();
        if upper.contains("#EXTM3U") || upper.contains("#EXTINF") {
            let y = rewrite_playlist(&text, &final_url, &h_param);
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .header(header::CACHE_CONTROL, "no-store")
                .body(Body::from(y))
                .unwrap_or_else(|_| json_err("build error", 500));
        }
        // 拿 m3u8 却返回网页 / 裸 TS / 别的东西：换 UA 再试一遍（有些源只对特定 UA 给真清单）
        let looks_html = upper.contains("<HTML") || upper.contains("<!DOCTYPE");
        let looks_ts = bytes.first() == Some(&0x47);
        if looks_html || looks_ts || !upper.contains("#EXTM3U") {
            use futures_util::stream::StreamExt as _;
            let mut fs = futures_util::stream::iter(variants.clone().into_iter().skip(1))
                .map(|hdrs| {
                    let c = ctx.http.clone();
                    let t = target.clone();
                    async move {
                        match build_request(&c, &t, &hdrs, up_timeout).await {
                            Ok(r2) if r2.status().as_u16() < 400 => {
                                let f2 = r2.url().to_string();
                                let b2 = read_body_loose(r2, 4_194_304).await;
                                Some((f2, String::from_utf8_lossy(&b2).to_string()))
                            }
                            _ => None,
                        }
                    }
                })
                .buffer_unordered(4);
            while let Some(Some((f2, s2))) = fs.next().await {
                let u2 = s2.to_ascii_uppercase();
                if u2.contains("#EXTM3U") || u2.contains("#EXTINF") {
                    let y = rewrite_playlist(&s2, &f2, &h_param);
                    return Response::builder()
                        .status(StatusCode::OK)
                        .header(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")
                        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                        .header(header::CACHE_CONTROL, "no-store")
                        .body(Body::from(y))
                        .unwrap_or_else(|_| json_err("build error", 500));
                }
            }
            if looks_html {
                return json_err(
                    "源站返回的是网页/错误页，不是直播流（可能需要特定 UA 或已失效）",
                    502,
                );
            }
        }
        // 不是 m3u8 也不是网页：多半是裸 TS 直链，原样返回（前端会提示播不了）
        return Response::builder()
            .status(StatusCode::OK)
            .header(
                header::CONTENT_TYPE,
                if ct.is_empty() {
                    "text/plain"
                } else {
                    ct.as_str()
                },
            )
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Body::from(bytes))
            .unwrap_or_else(|_| json_err("build error", 500));
    }

    // 分片：边下边发
    let status = resp.status();
    let mut builder = Response::builder().status(status);
    builder = builder.header(
        header::CONTENT_TYPE,
        resp.headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("video/mp2t"),
    );
    if let Some(cr) = resp
        .headers()
        .get(reqwest::header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
    {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }
    if let Some(ar) = resp
        .headers()
        .get(reqwest::header::ACCEPT_RANGES)
        .and_then(|v| v.to_str().ok())
    {
        builder = builder.header(header::ACCEPT_RANGES, ar);
    }
    builder = builder
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store");
    // 上游 chunked 头损坏时 reqwest 会中途报错，直接把错误转成流结束，
    // 让播放器拿到已下到的数据，而不是整片失败
    let stream = futures_util::stream::unfold(Some(resp.bytes_stream()), |st| async move {
        let mut s = st?;
        use futures_util::StreamExt;
        match s.next().await {
            Some(Ok(b)) => Some((Ok::<Vec<u8>, std::io::Error>(b.to_vec()), Some(s))),
            Some(Err(_)) => None,
            None => None,
        }
    });
    let body = Body::from_stream(stream);
    builder
        .body(body)
        .unwrap_or_else(|_| json_err("build error", 502))
}

/* ------------------------------------------------------------ 窗口接口 */
async fn win_minimize(State(ctx): State<Shared>) -> Response {
    crate::win::minimize(&ctx.app);
    json_resp(200, json!({ "ok": true }))
}

async fn win_show(State(ctx): State<Shared>) -> Response {
    crate::win::show(&ctx.app);
    json_resp(200, json!({ "ok": true }))
}

async fn win_max(State(ctx): State<Shared>) -> Response {
    crate::win::toggle_max(&ctx.app);
    let (maximized, _) = crate::win::state(&ctx.app);
    json_resp(200, json!({ "maximized": maximized }))
}

async fn win_close(State(ctx): State<Shared>) -> Response {
    crate::win::close(&ctx.app);
    json_resp(200, json!({ "ok": true }))
}

async fn win_fullscreen(State(ctx): State<Shared>) -> Response {
    let on = crate::win::toggle_fullscreen(&ctx.app);
    json_resp(200, json!({ "on": on }))
}

async fn win_fit(
    State(ctx): State<Shared>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let vw = q.get("w").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
    let vh = q.get("h").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
    let ok = crate::win::fit_aspect(&ctx.app, vw, vh);
    json_resp(200, json!({ "ok": ok }))
}

/// 设置窗口宽高比锁定：r = 画面宽/高；r=0 取消锁定
async fn win_ratio(Query(q): Query<HashMap<String, String>>) -> Response {
    let r = q.get("r").and_then(|s| s.parse::<f64>().ok()).unwrap_or(0.0);
    crate::win::set_ratio(r);
    json_resp(200, json!({ "ok": true, "r": r }))
}

async fn win_drag(State(ctx): State<Shared>) -> Response {
    crate::win::start_drag(&ctx.app);
    json_resp(200, json!({ "ok": true }))
}

async fn win_resize(
    State(ctx): State<Shared>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let edge = q.get("edge").cloned().unwrap_or_default();
    crate::win::start_resize(&ctx.app, &edge);
    json_resp(200, json!({ "ok": true }))
}

async fn win_get_state(State(ctx): State<Shared>) -> Response {
    let (maximized, fullscreen) = crate::win::state(&ctx.app);
    json_resp(
        200,
        json!({ "maximized": maximized, "fullscreen": fullscreen }),
    )
}

/* ------------------------------------------------------------ 文件对话框 */
async fn dialog_folder(State(ctx): State<Shared>) -> Response {
    let app = ctx.app.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<PathBuf>>();
    let tx = std::sync::Mutex::new(Some(tx));
    app.dialog()
        .file()
        .set_title("选择直播源文件夹")
        .pick_folder(move |p| {
            if let Some(tx) = tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(p.and_then(|f| f.into_path().ok()));
            }
        });

    let picked = match tokio::time::timeout(Duration::from_secs(900), rx).await {
        Ok(Ok(v)) => v,
        _ => None,
    };
    let folder = match picked {
        Some(p) => p.to_string_lossy().to_string(),
        None => return json_resp(200, json!({ "cancel": true })),
    };

    let mut conf = load_conf(&ctx.data);
    conf.insert("dir".to_string(), Value::String(folder.clone()));
    save_conf(&ctx.data, &conf);
    let playlists = parse::scan_playlists(&folder);
    json_resp(200, json!({ "dir": folder, "playlists": playlists }))
}

async fn dialog_files(State(ctx): State<Shared>) -> Response {
    let app = ctx.app.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<PathBuf>>>();
    let tx = std::sync::Mutex::new(Some(tx));
    app.dialog()
        .file()
        .set_title("选择直播源文件")
        .add_filter("直播源（m3u / m3u8 / txt / json）", &["m3u", "m3u8", "txt", "json"])
        .add_filter("所有文件", &["*"])
        .pick_files(move |p| {
            if let Some(tx) = tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(p.map(|list| {
                    list.into_iter()
                        .filter_map(|f| f.into_path().ok())
                        .collect::<Vec<PathBuf>>()
                }));
            }
        });

    let picked = match tokio::time::timeout(Duration::from_secs(900), rx).await {
        Ok(Ok(v)) => v,
        _ => None,
    };
    let paths = match picked {
        Some(p) if !p.is_empty() => p,
        _ => return json_resp(200, json!({ "cancel": true })),
    };

    let mut channels: Vec<Channel> = Vec::new();
    let mut name = String::from("外部播放列表");
    for (i, p) in paths.iter().enumerate() {
        if let Ok(bytes) = std::fs::read(p) {
            let text = String::from_utf8_lossy(&bytes).to_string();
            let one = parse::parse_m3u(&text);
            let mut got = one;
            if got.is_empty() {
                got = parse::parse_live_txt(&text);
            }
            if i == 0 {
                name = p
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| name.clone());
            }
            channels.extend(got);
        }
    }
    let paths_str: Vec<String> = paths
        .iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect();
    json_resp(
        200,
        json!({ "name": name, "channels": channels, "paths": paths_str }),
    )
}
