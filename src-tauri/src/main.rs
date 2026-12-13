/*!
 * TV直播 —— Tauri 版外壳
 *
 * 原 Electron 版的 main.js / preload.js / server.js 三件事合并到 Rust：
 *   · 启动本地 HTTP 服务（静态页 + 解析 + 代理 + 窗口桥）
 *   · 建一个无边框真透明窗口，加载 http://127.0.0.1:<port>/
 *   · 窗口控制、文件对话框由本地服务转给原生
 */
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod parse;
mod server;
mod win;

use std::io::Error as IoError;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

fn err(msg: String) -> Box<dyn std::error::Error> {
    Box::new(IoError::other(msg))
}

fn main() {
    tauri::Builder::default()
        // 单实例：第二次启动只是把已有窗口叫出来
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();

            // 命令行 --dir 指定直播源目录（兼容原 Electron 版）
            let args: Vec<String> = std::env::args().collect();
            let mut i = 0;
            while i < args.len() {
                if args[i] == "--dir" && i + 1 < args.len() {
                    server::set_conf_dir(&handle, &args[i + 1]);
                    i += 1;
                }
                i += 1;
            }

            let port = server::start(handle.clone()).map_err(err)?;
            server::log(&format!("server on 127.0.0.1:{}", port));

            let (w, h, x, y) = win::initial_bounds(&handle);
            let url = format!("http://127.0.0.1:{}/", port);
            let parsed = url
                .parse()
                .map_err(|e| err(format!("bad url {}: {}", url, e)))?;

            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
                .title("TV直播")
                .inner_size(w, h)
                .position(x, y)
                .min_inner_size(480.0, 260.0)
                .decorations(false)
                .transparent(true)
                // 关掉系统阴影：无边框 + 阴影会给窗口补 1px 白边和 Win11 自带的圆角
                .shadow(false)
                .resizable(true)
                .visible(true)
                .build()
                .map_err(|e| err(e.to_string()))?;

            // 再把 DWM 的自绘边框 / 圆角也关掉，圆角完全交给 CSS
            win::tune_dwm(&window);
            // 让窗口在拖动缩放时按画面比例走，拉伸也不变形、不留空白
            win::hook_aspect(&window);

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
