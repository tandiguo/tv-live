/*
 * 窗口控制（对应原 Electron 版 main.js 里的窗口逻辑）
 * 伪全屏、按画面比例对齐窗口、最小化 / 最大化 / 关闭、拖动与边缘缩放。
 */
use std::sync::Mutex;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

/// 伪全屏前保存的窗口位置与尺寸
static FS_SAVED: Mutex<Option<(i32, i32, u32, u32)>> = Mutex::new(None);

pub fn window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

/// 去掉 Windows 自己贴的那层装饰：
///  · DWM 会给无边框窗口补 1px 白边 + Win11 圆角，和 CSS 的圆角打架（转角出现双弧线、边缘发白）
///  · 阴影会让透明窗口边缘糊一层灰白膜，看着「不够透」
#[cfg(windows)]
pub fn tune_dwm(w: &WebviewWindow) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND,
    };
    if let Ok(h) = w.hwnd() {
        let hwnd = h.0 as isize as *mut core::ffi::c_void;
        let no_round: i32 = DWMWCP_DONOTROUND as i32;
        let no_border: u32 = DWMWA_COLOR_NONE;
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                &no_round as *const i32 as *const core::ffi::c_void,
                4,
            );
            DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR as u32,
                &no_border as *const u32 as *const core::ffi::c_void,
                4,
            );
        }
    }
}

#[cfg(not(windows))]
pub fn tune_dwm(_w: &WebviewWindow) {}

#[cfg(windows)]
fn work_area() -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETWORKAREA};
    let mut r = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETWORKAREA,
            0,
            &mut r as *mut _ as *mut core::ffi::c_void,
            0,
        )
    };
    if ok != 0 {
        Some((r.left, r.top, r.right - r.left, r.bottom - r.top))
    } else {
        None
    }
}

#[cfg(not(windows))]
fn work_area() -> Option<(i32, i32, i32, i32)> {
    None
}

/// 初始窗口尺寸：居中打开，不超过 1360×860，且不超过工作区的 92% / 90%
pub fn initial_bounds(app: &AppHandle) -> (f64, f64, f64, f64) {
    // SPI_GETWORKAREA 给的是物理像素，而建窗 API（inner_size / position）吃逻辑像素。
    // 不换算的话，150% 缩放下窗口会被放大 1.5 倍再按物理坐标摆放，直接跑出屏幕右下角。
    let scale = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0)
        .max(1.0);
    let (pw, ph, px, py) = match work_area() {
        Some((x, y, w, h)) if w > 0 && h > 0 => (w as f64, h as f64, x as f64, y as f64),
        _ => (1920.0 * scale, 1040.0 * scale, 0.0, 0.0),
    };
    let aw = pw / scale;
    let ah = ph / scale;
    let ax = px / scale;
    let ay = py / scale;

    let mut w = (aw * 0.92).min(1360.0).round();
    let mut h = (ah * 0.90).min(860.0).round();
    if w > aw {
        w = aw.round();
    }
    if h > ah {
        h = ah.round();
    }
    w = w.max(900.0);
    h = h.max(560.0);
    let x = ax + ((aw - w) / 2.0).round();
    let y = ay + ((ah - h) / 2.0).round();
    (w, h, x, y)
}

pub fn minimize(app: &AppHandle) {
    if let Some(w) = window(app) {
        let _ = w.minimize();
    }
}

/// 画中画关掉后把主窗口叫回来：取消最小化、显示、置前。
/// 原来只做了 minimize，PiP 关掉后主窗口还躺在任务栏里，得手动点一下。
pub fn show(app: &AppHandle) {
    if let Some(w) = window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        #[cfg(windows)]
        if let Ok(h) = w.hwnd() {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                SetForegroundWindow, ShowWindow, SW_RESTORE,
            };
            let hwnd = h.0 as isize as *mut core::ffi::c_void;
            unsafe {
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
        }
    }
}

pub fn toggle_max(app: &AppHandle) {
    if let Some(w) = window(app) {
        if w.is_maximized().unwrap_or(false) {
            let _ = w.unmaximize();
        } else {
            let _ = w.maximize();
        }
    }
}

pub fn close(app: &AppHandle) {
    if let Some(w) = window(app) {
        let _ = w.close();
    }
}

pub fn start_drag(app: &AppHandle) {
    if let Some(w) = window(app) {
        let _ = w.start_dragging();
    }
}

pub fn start_resize(app: &AppHandle, edge: &str) {
    use tauri_runtime::ResizeDirection;
    let dir = match edge {
        "n" => ResizeDirection::North,
        "s" => ResizeDirection::South,
        "w" => ResizeDirection::West,
        "e" => ResizeDirection::East,
        "nw" => ResizeDirection::NorthWest,
        "ne" => ResizeDirection::NorthEast,
        "sw" => ResizeDirection::SouthWest,
        "se" => ResizeDirection::SouthEast,
        _ => return,
    };
    if let Some(w) = window(app) {
        let wv: &tauri::Webview<tauri::Wry> = w.as_ref();
        let _ = wv.window().start_resize_dragging(dir);
    }
}

/// 伪全屏：透明无边框窗口走系统全屏会失败/闪退，这里直接把窗口铺满整块屏幕
pub fn toggle_fullscreen(app: &AppHandle) -> bool {
    let w = match window(app) {
        Some(w) => w,
        None => return false,
    };
    let mut saved = match FS_SAVED.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    if let Some((x, y, sw, sh)) = *saved {
        *saved = None;
        drop(saved);
        let _ = w.set_size(PhysicalSize::new(sw, sh));
        let _ = w.set_position(PhysicalPosition::new(x, y));
        return false;
    }
    let pos = w.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
    let size = w.outer_size().unwrap_or(PhysicalSize::new(1280, 720));
    *saved = Some((pos.x, pos.y, size.width, size.height));
    drop(saved);

    if let Some(mon) = w.current_monitor().ok().flatten() {
        let mp = *mon.position();
        let ms = *mon.size();
        let _ = w.set_position(PhysicalPosition::new(mp.x, mp.y));
        let _ = w.set_size(PhysicalSize::new(ms.width, ms.height));
    }
    true
}

pub fn is_fullscreen() -> bool {
    FS_SAVED.lock().map(|g| g.is_some()).unwrap_or(false)
}

pub fn state(app: &AppHandle) -> (bool, bool) {
    let maximized = window(app)
        .and_then(|w| w.is_maximized().ok())
        .unwrap_or(false);
    (maximized, is_fullscreen())
}

/// 按正在播放的画面比例调整窗口，做到上下不留黑边
pub fn fit_aspect(app: &AppHandle, vw: f64, vh: f64) -> bool {
    if vw <= 0.0 || vh <= 0.0 {
        return false;
    }
    let w = match window(app) {
        Some(w) => w,
        None => return false,
    };
    if w.is_maximized().unwrap_or(false) || is_fullscreen() {
        return false;
    }
    let pos = w.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
    let size = w.outer_size().unwrap_or(PhysicalSize::new(1280, 720));

    // 当前显示器的可用区域（主屏按系统工作区算，避开任务栏）
    let (mon_x, mon_y, mon_w, mon_h) = match w.current_monitor().ok().flatten() {
        Some(mon) => {
            let mp = *mon.position();
            let ms = *mon.size();
            let mut area = (mp.x, mp.y, ms.width as i32, ms.height as i32);
            if let Some((wx, wy, ww, wh)) = work_area() {
                if wx == mp.x && wy == mp.y {
                    area = (wx, wy, ww, wh);
                }
            }
            area
        }
        None => (0, 0, 1920, 1040),
    };

    let max_h = (mon_h - 20) as f64;
    let max_w = (mon_w - 20) as f64;

    let mut width = (size.width as f64).min(max_w);
    let mut height = (width * vh / vw).round();
    if height > max_h {
        height = max_h;
        width = (height * vw / vh).round();
        if width > max_w {
            width = max_w;
            height = (width * vh / vw).round();
        }
    }
    width = width.max(480.0);
    height = height.max(260.0);

    // 保持窗口中心不动，避免画面跳动
    let cx = pos.x as f64 + size.width as f64 / 2.0;
    let cy = pos.y as f64 + size.height as f64 / 2.0;
    let mut x = (cx - width / 2.0).round() as i32;
    let mut y = (cy - height / 2.0).round() as i32;
    x = x.max(mon_x).min(mon_x + mon_w - width as i32);
    y = y.max(mon_y).min(mon_y + mon_h - height as i32);

    let _ = w.set_size(PhysicalSize::new(width as u32, height as u32));
    let _ = w.set_position(PhysicalPosition::new(x, y));
    true
}

/* ------------------------------------------------------------ 窗口宽高比锁定
 * 需求：窗口怎么拉都要和画面同比例 —— 画面不变形、四边也不留空白。
 * 做法：子类化窗口过程，在 WM_SIZING 里把拖出来的 RECT 按比例修正，
 *       拖动过程中窗口就跟着比例走，而不是拉到一半再跳回去。
 */
#[cfg(windows)]
mod aspect {
    use std::sync::atomic::{AtomicIsize, AtomicU64, Ordering};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, DefWindowProcW, SetWindowLongPtrW, GWLP_WNDPROC, WM_SIZING, WNDPROC,
    };

    /// 原来的窗口过程
    static OLD_PROC: AtomicIsize = AtomicIsize::new(0);
    /// 锁定的宽高比（f64 的位表示）；0 表示不锁
    static RATIO: AtomicU64 = AtomicU64::new(0);

    pub fn set_ratio(r: f64) {
        let bits = if r.is_finite() && r > 0.05 && r < 20.0 {
            r.to_bits()
        } else {
            0
        };
        RATIO.store(bits, Ordering::Relaxed);
    }

    unsafe extern "system" fn proc_hook(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if msg == WM_SIZING {
            let bits = RATIO.load(Ordering::Relaxed);
            if bits != 0 && lp != 0 {
                let ratio = f64::from_bits(bits);
                let r = &mut *(lp as *mut RECT);
                let w = (r.right - r.left).max(1) as f64;
                let hgt = (r.bottom - r.top).max(1) as f64;
                // wParam: 1 左 2 右 3 上 4 左上 5 右上 6 下 7 左下 8 右下
                let edge = wp as u32;
                let horizontal = matches!(edge, 1 | 2 | 4 | 5 | 7 | 8);
                if horizontal {
                    // 拖左右边/左右角：宽度听用户的，高度按比例补；拖上边时锚底边
                    let nh = (w / ratio).round().max(160.0) as i32;
                    if edge == 4 || edge == 5 {
                        r.top = r.bottom - nh;
                    } else {
                        r.bottom = r.top + nh;
                    }
                } else {
                    // 拖上下边：高度听用户的，宽度按比例补，左右居中
                    let nw = (hgt * ratio).round().max(280.0) as i32;
                    let cx = (r.left + r.right) / 2;
                    r.left = cx - nw / 2;
                    r.right = r.left + nw;
                }
            }
        }
        let old = OLD_PROC.load(Ordering::Relaxed);
        if old != 0 {
            let f: WNDPROC = std::mem::transmute::<isize, WNDPROC>(old);
            return CallWindowProcW(f, h, msg, wp, lp);
        }
        DefWindowProcW(h, msg, wp, lp)
    }

    pub fn hook(w: &tauri::WebviewWindow) {
        if let Ok(h) = w.hwnd() {
            let hwnd = h.0 as isize as HWND;
            unsafe {
                let old = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, proc_hook as *const () as isize);
                if old != 0 {
                    OLD_PROC.store(old, Ordering::Relaxed);
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod aspect {
    pub fn set_ratio(_r: f64) {}
    pub fn hook(_w: &tauri::WebviewWindow) {}
}

/// 设置窗口宽高比；传 0 取消锁定
pub fn set_ratio(r: f64) {
    aspect::set_ratio(r);
}

/// 装宽高比锁定的窗口过程钩子（建窗后调用一次）
pub fn hook_aspect(w: &WebviewWindow) {
    aspect::hook(w);
}

