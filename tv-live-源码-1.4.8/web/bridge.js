'use strict';
/*
 * Tauri 版「原生能力桥」
 *
 * 原 Electron 版是用 preload 把主进程能力伪装成 window.pywebview.api，
 * 这里改成走本地服务的 /api/win/*、/api/dialog/* 接口 —— 页面和原生窗口
 * 同源，所以前端 app.js 一行都不用改。
 */
(function () {
  const post = (p, body) =>
    fetch(p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then((r) => r.json()).catch(() => null);

  const get = (p) => fetch(p).then((r) => r.json()).catch(() => null);

  const api = {
    // 选文件夹（本地导入）
    choose_folder: () => get('/api/dialog/folder'),
    // 选直播源文件（m3u / txt / json）
    choose_files: () => get('/api/dialog/files'),

    // 窗口控制
    minimize: () => post('/api/win/minimize'),
    show: () => post('/api/win/show'),
    toggle_max: () => post('/api/win/max'),
    close: () => post('/api/win/close'),
    fullscreen: () => post('/api/win/fullscreen').then((r) => !!(r && r.on)),

    // 拖动 / 缩放交给原生窗口
    start_drag: () => post('/api/win/drag'),
    start_resize: (edge) => post('/api/win/resize?edge=' + encodeURIComponent(edge || '')),

    // 按视频画面比例调整窗口
    fit_aspect: (vw, vh) => post('/api/win/fit?w=' + vw + '&h=' + vh),
    // 锁定窗口宽高比（拉伸窗口时按画面比例走，不变形也不留空白）；0 = 解锁
    set_ratio: (r) => post('/api/win/ratio?r=' + (r || 0)),

    // 窗口状态（最大化 / 全屏）—— 用于切换窗口圆角
    win_state: (cb) => {
      const tick = () => {
        get('/api/win/state').then((s) => {
          if (s) { try { cb(s); } catch (e) {} }
        });
      };
      tick();
      setInterval(tick, 600);
    },
  };

  window.pywebview = { api };
})();
