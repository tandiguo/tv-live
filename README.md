# TV直播

<p align="center">
  <a href="https://github.com/tandiguo/tv-live/releases/latest"><img src="https://img.shields.io/badge/%E2%AC%87%E4%B8%8B%E8%BD%BD-%E4%BE%BF%E6%90%BA%E7%89%88%20v1.4.8%20%2F%2065.9%20MB-2ea44f?style=for-the-badge" alt="下载便携版"></a>
</p>

> **不想编译？直接下 [便携版 TVLive-1.4.8-portable-win64.zip](https://github.com/tandiguo/tv-live/releases/download/v1.4.8/TVLive-1.4.8-portable-win64.zip)**（65.9 MB）
> 解压后双击 `TV直播.exe` 就能用，无需安装；系统自带 WebView2 运行时即可（Win10 1803+ / Win11 默认已有），`ffmpeg.exe` 必须和它放在同一目录。
> 全部版本见 [Releases](https://github.com/tandiguo/tv-live/releases)。

Windows 上用的一个直播源播放器：无边框半透明窗口，左侧抽屉按省份浏览频道，支持 TVBox / FongMi / OK影视 / 影视仓 那类 m3u、txt、json 直播源。

用 **Tauri 2 + Rust** 重写：界面是纯 HTML/CSS/JS，后端是一个用 axum 起的本地服务（`127.0.0.1:47311`），所有请求走本地 HTTP，不依赖任何公网接口。

## 功能

- **直播源**：m3u / m3u8 / TVBox 通用 txt / TVBox 系 json；可以拖文件进窗口，也可以填地址
- **按省份归类频道**：省名 → 地级市名 → 全国 2720 个县/区/县级市/旗 三级识别，「武义新闻综合」「桦甸综合」「鄂托克旗电视台」这类地方台会自己归到对应省份；繁体台名（東森、民視、無綫）先转简体再认
- **频道抽屉**：同时只展开一个分组，点开哪个分组，那个分组标题就停在抽屉顶部，下面内容可滚动；正在播的频道是流动金色那一行，打开抽屉自动定位到它；上一个/下一个频道、播不通自动跳过，都按抽屉里的顺序走
- **画面比例固定等比**：窗口宽高比跟视频锁死，拉大拉小画面都不变形、不留空白（Windows 侧通过子类化 `WM_SIZING` 实现）
- **兼容转码**：内置 ffmpeg 内核，H.265 / AC-3 这类浏览器放不了的源，自动转成 H.264 + AAC 的 HLS 再播
- **源体检**：按域名轮转取样实测，同域结论回推，几秒标出上万条源里哪些能播；图片冒充视频的地址（抖音图床之类）直接判死
- **过滤**：点播片单分组、纪录片、韩国歌舞、国外英文频道、广告占位行都从抽屉里滤掉，只留真频道
- **台标**：本地台标库优先，缺的按频道名联网取；台标可以自己往 `web/logos/` 里放
- 画中画、全屏、静音、换源、鼠标拖动窗口

## 目录结构

```
src-tauri/
  src/main.rs     起本地服务、建无边框透明窗口、挂窗口钩子
  src/server.rs   axum 路由：静态文件、源解析、检测、代理、ffmpeg 兼容、窗口命令
  src/parse.rs    直播源解析（m3u / txt / json），URL 清洗
  src/win.rs      窗口：居中、DWM 圆角/边框、拖动、缩放、宽高比锁定
  tauri.conf.json
web/
  index.html      界面骨架
  style.css       玻璃拟态样式
  app.js          全部前端逻辑（源管理、归类、抽屉、播放、检测）
  bridge.js       把 window.pywebview.api 映射到 /api/win/* 本地接口
  cnty.js         全国县区地名表（省—市—县三级，用于地方台归类）
```

## 构建

需要 Rust（MSVC 工具链），前端没有构建步骤。

```powershell
cd src-tauri
cargo build --release
```

产物在 `src-tauri/target/release/tv-live.exe`。运行时需要同目录有 `web/` 目录（前端资源），以及可选的 `ffmpeg.exe`（没有就只是少了 H.265/AC-3 转码能力）。

## 运行时依赖

- **WebView2 运行时**：Win11 自带；Win10 装一下微软的 Evergreen 版
- **ffmpeg.exe**：不随仓库分发（100 MB），需要的话自己放一份到 exe 同目录，推荐 GPL 版静态构建
- **hls.min.js**：`web/hls.min.js` 是 hls.js 的构建产物，仓库里带了一份；换成新版直接覆盖同名文件即可
- **台标**：`web/logos/` 里可以放 `频道名.png`；不放也能用，会按名字联网取

## 说明

- 本项目只提供播放器，**不带任何直播源**。软件里出现的频道都来自用户自己添加的源，版权归原站所有。
- 仅供学习和个人使用，请勿用于商业用途。
- 直播源随时失效是常态，内置的体检功能就是干这个的。

## License

MIT
