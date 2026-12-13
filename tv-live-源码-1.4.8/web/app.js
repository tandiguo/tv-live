/* 直播源播放器 —— 前端逻辑 */
(function () {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const el = {
    channels: $("#channels"),
    video: $("#video"),
    overlay: $("#overlay"),
    loading: $("#loading"),
    loadingText: $("#loadingText"),
    npName: $("#npName"),
    npStatus: $("#npStatus"),
    npLogo: $("#npLogo"),
    cntAll: $("#cntAll"),
    cntFav: $("#cntFav"),
    footInfo: $("#footInfo"),
    toast: $("#toast"),
    scrim: $("#scrim"),
    stage: $("#stage"),
    playIcon: $("#playIcon"),
    playTxt: $("#playTxt"),
    vol: $("#vol"),
    volPct: $("#volPct"),
  };

  const state = {
    dir: "",
    playlists: [],
    playlistPath: "",
    playlistName: "",
    channels: [],
    tab: "all",
    q: "",
    srcFilter: null,
    srcFilterName: "",
    current: null,
    srcIdx: 0,
    tried: new Set(),
    hopCount: 0,
    dead: new Set(),
    checking: false,
  };

  /* ------------------------------------------------ 解码能力探测
     TVBox / FongMi / OK影视 / 影视仓 走的是 ExoPlayer(ffmpeg) 或 ijk 内核，
     H.265、MPEG-2、AC-3、E-AC-3、MP2 全能解；本程序是 WebView2（Chromium 内核），
     只有 H.264 / VP9 / AV1 视频 + AAC / MP3 / Opus 音频的硬解。不兼容的源直接跳过，
     免得黑屏几秒再跳，用户以为程序坏了。 */
  const CAP = (() => {
    const vs = (t) => { try { return MediaSource.isTypeSupported(t); } catch (e) { return false; } };
    const h265 = vs('video/mp4; codecs="hvc1.1.6.L123.B0"') || vs('video/mp4; codecs="hev1.1.6.L123.B0"');
    return {
      video: { "H.264": true, VP9: true, AV1: true, "H.265": !!h265, "MPEG-2": false, "VC-1": false },
      audio: { AAC: true, MP3: true, Opus: true, FLAC: true, AC3: false, EAC3: false, MP2: false },
    };
  })();
  // 编码名 → 是否本机能解；未知编码一律放过去，让播放器自己试
  const vOk = (v) => !v || CAP.video[v] !== false;
  const aOk = (a) => !a || CAP.audio[a] !== false;
  const fmtCodec = (v, a) => [v, a].filter(Boolean).join(" + ") || "编码未知";

  // 体检拿到的每个地址的编码信息，播放前用来预判
  let CAPCACHE = {};

  function capOf(url) {
    return CAPCACHE[url] || null;
  }

  /* ------------------------------------------------ 兼容模式（ffmpeg 内核）
     TVBox / FongMi / OK影视 / 影视仓 能放 H.265、AC-3、MP2，是因为内核是 ffmpeg。
     这里内置一个 ffmpeg.exe：本机内核解不了的源，让它转成 H.264+AAC 的 HLS 再播。 */
  let COMPAT_ON = false;      // 程序目录里有没有 ffmpeg.exe
  let compatGen = 0;          // 当前转码会话号
  let compatUsed = new Set(); // 试过兼容模式的地址，避免来回折腾

  async function loadCompat() {
    try {
      const r = await fetch("/api/compat/info").then((x) => x.json());
      COMPAT_ON = !!(r && r.ffmpeg);
    } catch (e) { COMPAT_ON = false; }
    return COMPAT_ON;
  }
  function compatStop() {
    if (!compatGen) return;
    compatGen = 0;
    fetch("/api/compat/stop").catch(() => {});
  }

  // 启动转码，成功返回 true 并用本地 HLS 播放
  async function playCompat(line, why) {
    if (!COMPAT_ON) return false;
    compatStop();
    const cap = capOf(line.url);
    if (cap && cap.v !== undefined) {
      q += "&v=" + encodeURIComponent(cap.v || "") + "&a=" + encodeURIComponent(cap.a || "");
    }
    if (line.headers && Object.keys(line.headers).length) {
      try {
        q += "&h=" + btoa(unescape(encodeURIComponent(JSON.stringify(line.headers))))
          .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      } catch (e) {}
    }
    setStatus("兼容模式：ffmpeg 正在接管…", "warn");
    let r = null;
    try { r = await fetch(q).then((x) => x.json()); } catch (e) { r = null; }
    if (!r || !r.ok) {
      toast((r && r.error) || "兼容模式启动失败", 3000);
      return false;
    }
    // 先清干净旧播放器（destroyPlayer 不再动 ffmpeg），再认领新的转码会话
    clearTimeout(watchdog);
    destroyPlayer();
    compatGen = r.gen;
    compatUsed.add(line.url);
    hls = new Hls({
      lowLatencyMode: false,
      enableWorker: false,
      backBufferLength: 30,
      maxBufferLength: 20,
      liveSyncDurationCount: 2,
      startFragPrefetch: true,
      manifestLoadingTimeOut: 20000,
      manifestLoadingMaxRetry: 8,
      fragLoadingTimeOut: 30000,
      fragLoadingMaxRetry: 10,
      appendErrorMaxRetry: 6,
    });
    hls.attachMedia(el.video);
    hls.on(Hls.Events.MEDIA_ATTACHED, () => hls.loadSource(r.url));
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      hideLoading();
      el.video.play().catch(() => {});
    });
    hls.on(Hls.Events.ERROR, (evt, data) => {
      if (!data || !data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && /manifest/i.test(String(data.details || ""))) {
        hls.startLoad(); // 刚起转码，清单可能还没写稳，重试
        return;
      }
      failOver("兼容模式：" + failReason(data));
    });
    startHud();
    toast("已切换 ffmpeg 内核：" + (why || "本机解不了这个编码"), 3000);
    return true;
  }

  let hls = null;
  let watchdog = null;
  // 收藏和网络源写到磁盘（udata.json），不依赖 localStorage —— 换端口、强制关闭都不会丢
  let UD = { favs: {}, netch: [] };
  let favs = UD.favs;
  let udTimer = null;

  function saveUD() {
    clearTimeout(udTimer);
    udTimer = setTimeout(() => {
      fetch("/api/udata", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(UD),
      }).catch(() => {});
    }, 200);
  }

  async function loadUD() {
    let disk = null;
    try { disk = await fetch("/api/udata").then((r) => r.json()); } catch (e) { disk = null; }
    UD.favs = (disk && disk.favs) || {};
    UD.netch = (disk && disk.netch) || [];
    UD.last = (disk && disk.last) || null;
    UD.dead = (disk && disk.dead) || [];
    // 首次运行：把旧版存在 localStorage 里的收藏 / 网络源迁移过来
    try {
      const lf = JSON.parse(localStorage.getItem("favs") || "{}");
      const ln = JSON.parse(localStorage.getItem("netch") || "[]");
      Object.keys(lf).forEach((k) => { if (!UD.favs[k]) UD.favs[k] = lf[k]; });
      ln.forEach((c) => { if (c && c.url && !UD.netch.some((x) => x.url === c.url)) UD.netch.push(c); });
      if (Object.keys(lf).length || ln.length) saveUD();
    } catch (e) {}
    favs = UD.favs;
    // 上次体检判定播不出来的源，一直记着，不再显示
    state.dead = new Set(UD.dead || []);
  }
  function saveDead() {
    UD.dead = [...state.dead];
    saveUD();
  }

  // 代理地址；headers 用于 TVBox 直播源里源站要求的 UA / Referer
  const PROXY = (u, headers) => {
    let p = "/proxy?u=" + encodeURIComponent(u);
    if (headers && Object.keys(headers).length) {
      try {
        const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(headers))))
          .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        p += "&h=" + b64;
      } catch (e) {}
    }
    return p;
  };

  /* 国内不少 H.264 直播流在 SPS 里写了 constraint_set 标志（如 avc1.640228），
     Chromium 的 MSE 会直接判成不支持，导致整路黑屏。这里兜底：拒绝时把约束位清零重试。 */
  (function patchMseCodec() {
    if (!window.MediaSource || MediaSource.prototype.__codecPatched) return;
    const orig = MediaSource.prototype.addSourceBuffer;
    MediaSource.prototype.addSourceBuffer = function (cs) {
      try {
        return orig.call(this, cs);
      } catch (e) {
        const fixed = String(cs)
          .replace(/avc1\.([0-9a-f]{2})[0-9a-f]{2}([0-9a-f]{2})/gi, "avc1.$100$2")
          .replace(/hev1\./gi, "hvc1.");
        if (fixed === cs) throw e;
        return orig.call(this, fixed);
      }
    };
    MediaSource.prototype.__codecPatched = true;
  })();

  function toast(msg, ms) {
    el.toast.textContent = msg;
    el.toast.classList.add("show");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.toast.classList.remove("show"), ms || 2200);
  }

  function setStatus(text, cls) {
    // 控制条已不留信息块，状态只写进窗口标题，任务栏悬停可见
    document.title = text && text !== "就绪" ? "TV直播 · " + text : "TV直播";
    if (el.npStatus) {
      el.npStatus.textContent = text;
      el.npStatus.className = "np-status" + (cls ? " " + cls : "");
    }
  }

  /* -------------------------------------------- 数据加载 */
  function netChannels() {
    return (UD.netch || []).slice();
  }
  function saveNetChannels(list) {
    UD.netch = list;
    saveUD();
  }

  // 把所有 .m3u 文件里的频道合并成一张表，再加上网络导入的源
  async function reloadChannels() {
    const all = [];
    for (const p of state.playlists) {
      try {
        const d = await fetch("/api/list?path=" + encodeURIComponent(p.path)).then((x) => x.json());
        (d.channels || []).forEach((c) => all.push(c));
      } catch (e) {}
    }
    state.channels = all.concat(netChannels());
    renderChannels();
    updateFoot();
  }

  function updateFoot() {
    const n = visibleChannels().length;
    const f = state.playlists.length;
    const only = state.srcFilter ? ` · 只看 ${state.srcFilterName || "这条源"}` : "";
    if (el.footInfo) el.footInfo.textContent = n ? `${n} 个频道${f ? " · " + f + " 个列表" : ""}${only}` : "未加载频道";
  }

  async function loadState() {
    try {
      const r = await fetch("/api/state").then((x) => x.json());
      state.dir = r.dir || r.default_dir || "";
      state.playlists = r.playlists || [];
      if (el.dirName) el.dirName.textContent = state.dir || "—";
      await reloadChannels();
      renderNetList();
    } catch (e) {
      if (el.footInfo) el.footInfo.textContent = "服务未响应";
    }
  }

  function shortDir(p) {
    const parts = p.split(/[\\/]/).filter(Boolean);
    return parts.slice(-2).join("\\");
  }

  /* -------------------------------------------- 同名频道合并成一条（源1 / 源2 / 源3…） */
  // 画质/编码这类尾巴不参与比较：CCTV1 / CCTV-1 / CCTV1 高清 / CCTV1 4K 算同一个台
  const QNAME_RE = /(超高清|高清|标清|蓝光|原画|4k|8k|uhd|fhd|hd|hq|1080p|2160p|720p|50fps|60fps|25fps|30fps|h265|h264|hevc)/g;
  const CN_NUM = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  function cnNum(s) {
    if (/^\d+$/.test(s)) return String(parseInt(s, 10));
    if (s === "十") return "10";
    const m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
    if (m) return String((m[1] ? CN_NUM[m[1]] : 1) * 10 + (m[2] ? CN_NUM[m[2]] : 0));
    if (s.length === 1 && CN_NUM[s] != null) return String(CN_NUM[s]);
    return s;
  }
  function channelKey(name) {
    let s = String(name == null ? "" : name);
    try { s = s.normalize("NFKC"); } catch (e) {}
    s = s.toLowerCase();
    s = s.replace(/[（(\[【]([^）)\]】]*)[）)\]】]/g, "$1"); // 括号去掉，里面的字留下
    s = s.replace(/[＋]/g, "+").replace(/plus/g, "+");
    s = s.replace(/[\s\-_·•・|｜/\\.,，、:：;；'"“”‘’♦●★◆■□▲△※]+/g, "");
    // 名字前面挂的 emoji / 装饰符号（❤️湖南卫视4K、🎵xxx）去掉，才能和正经台名合并
    s = s.replace(/[\u{1F000}-\u{1FAFF}\u{2190}-\u{21FF}\u{2300}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}]/gu, "");
    const raw = s;
    s = s.replace(QNAME_RE, "");
    // CCTV4K / CCTV8K 本身就是频道名，别被画质规则削成空的
    if ((s === "cctv" || s === "") && raw !== s) s = raw;
    // 中央1台 / 央视一套 / CCTV-1 综合 → cctv1
    s = s.replace(/^(?:中央|央视|cctv)([0-9一二三四五六七八九十]+)(?:台|套|频道)?/, (m, n) => "cctv" + cnNum(n));
    if (/^cctv\d/.test(s)) s = s.replace(/(综合|综合频道)$/, "");
    // cctv2财经 / cctv4中文国际 / cctv13新闻 → 都归到 cctv2 / cctv4 / cctv13（4K 欧洲 美洲这类不加进去）
    const CNS = /^cctv(\d+\+?)(综合|财经|电影|体育|体育赛事|军事|农业农村|农业|纪录|科教|社会与法|新闻|少儿|音乐|戏曲|中文国际|奥林匹克|电视剧)$/;
    const mc = s.match(CNS);
    if (mc) s = "cctv" + mc[1];
    return s;
  }

  /* -------------------------------------------- 按「央视 / 各省」归类（卫视、省市台都归到所属省份） */
  const PROV_ORDER = ["央视", "北京", "上海", "天津", "重庆", "河北", "山西", "内蒙古", "辽宁", "吉林",
    "黑龙江", "江苏", "浙江", "安徽", "福建", "江西", "山东", "河南", "湖北", "湖南", "广东", "广西",
    "海南", "四川", "贵州", "云南", "西藏", "陕西", "甘肃", "青海", "宁夏", "新疆", "香港", "澳门",
    "台湾", "其他"];
  const PROV_OF = {};
  const putProv = (p, arr) => arr.forEach((x) => { if (!PROV_OF[x]) PROV_OF[x] = p; });
  putProv("北京", ["北京", "卡酷", "BTV", "京视"]);
  putProv("上海", ["上海", "东方", "五星", "七彩", "SiTV", "劲爆", "上视", "第一财经", "哈哈", "炫动", "欢笑剧场", "都市剧场", "动漫秀场", "乐游"]);
  putProv("天津", ["天津"]);
  putProv("重庆", ["重庆", "CQTV"]);
  putProv("河北", ["河北", "石家庄", "唐山", "秦皇岛", "邯郸", "邢台", "保定", "张家口", "承德", "沧州", "廊坊", "衡水"]);
  putProv("山西", ["山西", "太原", "大同", "阳泉", "长治", "晋城", "朔州", "晋中", "运城", "忻州", "临汾", "吕梁"]);
  putProv("内蒙古", ["内蒙古", "呼和浩特", "包头", "乌海", "赤峰", "通辽", "鄂尔多斯", "呼伦贝尔", "巴彦淖尔", "乌兰察布"]);
  putProv("辽宁", ["辽宁", "沈阳", "大连", "鞍山", "抚顺", "本溪", "丹东", "锦州", "营口", "阜新", "辽阳", "盘锦", "铁岭", "朝阳", "葫芦岛"]);
  putProv("吉林", ["吉林", "长春", "四平", "辽源", "通化", "白山", "松原", "白城", "延边"]);
  putProv("黑龙江", ["黑龙江", "哈尔滨", "齐齐哈尔", "鸡西", "鹤岗", "双鸭山", "大庆", "伊春", "佳木斯", "七台河", "牡丹江", "黑河", "绥化", "大兴安岭"]);
  putProv("江苏", ["江苏", "南京", "无锡", "徐州", "常州", "苏州", "南通", "连云港", "淮安", "盐城", "扬州", "镇江", "泰州", "宿迁", "宜兴", "溧水", "昆山", "江阴", "常熟", "张家港", "太仓", "吴江", "丹阳", "优漫"]);
  putProv("浙江", ["浙江", "杭州", "宁波", "温州", "嘉兴", "湖州", "绍兴", "金华", "衢州", "舟山", "台州", "丽水", "义乌", "慈溪", "余姚", "诸暨", "温岭", "瑞安"]);
  putProv("安徽", ["安徽", "合肥", "芜湖", "蚌埠", "淮南", "马鞍山", "淮北", "铜陵", "安庆", "黄山", "滁州", "阜阳", "宿州", "六安", "亳州", "池州", "宣城"]);
  putProv("福建", ["福建", "福州", "厦门", "莆田", "三明", "泉州", "漳州", "南平", "龙岩", "宁德", "东南", "海峡", "海峡卫视", "晋江", "石狮"]);
  putProv("江西", ["江西", "南昌", "景德镇", "萍乡", "九江", "新余", "鹰潭", "赣州", "吉安", "宜春", "抚州", "上饶"]);
  putProv("山东", ["山东", "济南", "青岛", "淄博", "枣庄", "东营", "烟台", "潍坊", "济宁", "泰安", "威海", "日照", "临沂", "德州", "聊城", "滨州", "菏泽"]);
  putProv("河南", ["河南", "郑州", "开封", "洛阳", "平顶山", "安阳", "鹤壁", "新乡", "焦作", "濮阳", "许昌", "漯河", "三门峡", "南阳", "商丘", "信阳", "周口", "驻马店", "济源"]);
  putProv("湖北", ["湖北", "武汉", "黄石", "十堰", "宜昌", "襄阳", "鄂州", "荆门", "孝感", "荆州", "黄冈", "咸宁", "随州", "恩施"]);
  putProv("湖南", ["湖南", "长沙", "株洲", "湘潭", "衡阳", "邵阳", "岳阳", "常德", "张家界", "益阳", "郴州", "永州", "怀化", "娄底", "湘西", "金鹰", "快乐垂钓", "茶频道"]);
  putProv("广东", ["广东", "广州", "韶关", "深圳", "珠海", "汕头", "佛山", "江门", "湛江", "茂名", "肇庆", "惠州", "梅州", "汕尾", "河源", "阳江", "清远", "东莞", "中山", "潮州", "揭阳", "云浮", "南方", "大湾区", "深圳卫视", "顺德", "南海", "番禺", "广视", "深视", "嘉佳"]);
  putProv("广西", ["广西", "南宁", "柳州", "桂林", "梧州", "北海", "防城港", "钦州", "贵港", "玉林", "百色", "贺州", "河池", "来宾", "崇左"]);
  putProv("海南", ["海南", "海口", "三亚", "三沙", "儋州", "南国", "旅游卫视"]);
  putProv("四川", ["四川", "成都", "自贡", "攀枝花", "泸州", "德阳", "绵阳", "广元", "遂宁", "内江", "乐山", "南充", "眉山", "宜宾", "广安", "达州", "雅安", "巴中", "资阳", "阿坝", "甘孜", "凉山", "康巴"]);
  putProv("贵州", ["贵州", "贵阳", "六盘水", "遵义", "安顺", "毕节", "铜仁", "黔西南", "黔东南", "黔南"]);
  putProv("云南", ["云南", "昆明", "曲靖", "玉溪", "保山", "昭通", "丽江", "普洱", "临沧", "楚雄", "红河", "文山", "西双版纳", "大理", "德宏", "怒江", "迪庆"]);
  putProv("西藏", ["西藏", "拉萨", "日喀则", "昌都", "林芝", "山南", "那曲", "阿里"]);
  putProv("陕西", ["陕西", "西安", "铜川", "宝鸡", "咸阳", "渭南", "延安", "汉中", "榆林", "安康", "商洛", "农林", "西部"]);
  putProv("甘肃", ["甘肃", "兰州", "嘉峪关", "金昌", "白银", "天水", "武威", "张掖", "平凉", "酒泉", "庆阳", "定西", "陇南", "临夏", "甘南"]);
  putProv("青海", ["青海", "西宁", "海东", "海北", "黄南", "果洛", "玉树", "海西", "安多"]);
  putProv("宁夏", ["宁夏", "银川", "石嘴山", "吴忠", "固原", "中卫"]);
  putProv("新疆", ["新疆", "乌鲁木齐", "克拉玛依", "吐鲁番", "哈密", "昌吉", "博尔塔拉", "巴音郭楞", "阿克苏", "克孜勒苏", "喀什", "和田", "伊犁", "塔城", "阿勒泰", "石河子", "兵团", "天山"]);
  putProv("香港", ["香港", "凤凰", "翡翠", "明珠", "无线", "TVB", "ViuTV", "now", "开电视", "有线",
    "美亚", "耀才", "天映", "汉天", "星空", "靖洋", "亚视", "Hoy"]);
  putProv("澳门", ["澳门"]);
  putProv("台湾", ["台湾", "中天", "东森", "三立", "TVBS", "台视", "中视", "华视", "民视", "年代", "非凡", "八大", "纬来", "壹电视", "靖天",
    "大爱", "客家", "原住民", "公视", "镜新闻", "镜电视", "中旺", "唯心", "生命电视", "人间卫视", "寰宇"]);

  /* 区县级地名表（cnty.js 由全国行政区划数据生成）：地方台名字基本是「XX综合」「XX新闻」「XX一套」，
     省名、市名都判不出来之后，再用县 / 区 / 县级市 / 旗的名字认一遍
     （武义、平湖、萧山、句容、桦甸、舒兰、五常、宣汉、鄯州……） */
  const CNTY = (() => {
    const m = new Map();
    const P = window.CNTY_P || [];
    String(window.CNTY_S || "").split(";").forEach((kv) => {
      const i = kv.indexOf(":");
      if (i > 0) m.set(kv.slice(0, i), P[parseInt(kv.slice(i + 1), 36)] || "");
    });
    return m;
  })();
  /* 两字地名最容易撞上普通词（友谊 / 团结 / 向阳 / 平安…），必须带明确的台名后缀才算数 */
  const CNTY_STRONG_RE = /台|电视|綜合|综合|新聞|新闻|頻道|频道|一套|二套|三套|四套|五套|公共|党建|民生|生活|经济|文化|乡村|影视|高清|资讯|传媒|融媒|之声|TV|商都|未来|公园|视界|播报|日报|晚报|发布|在线|天气|交通|政法|科教|文旅|农业|少儿|体育|语$/i;
  /* 不是行政区、但就是某省专用叫法的名字 */
  const PROV_ALIAS = { 姚江: "浙江", 钱江: "浙江", 之江: "浙江", 珠江: "广东", 岭南: "广东",
    巴蜀: "四川", 楚天: "湖北", 潇湘: "湖南", 赣鄱: "江西", 齐鲁: "山东", 燕赵: "河北", 三晋: "山西" };
  function countyProv(raw) {
    // 「梅县1」「新昌新聞綜合[Not24/7]」这类尾巴先去掉再认
    const s = String(raw).replace(/[\s\d#*+·•\-\[\]\/]+$/g, "") || String(raw);
    for (const len of [3, 2]) {
      const sub = s.slice(0, len);
      if (PROV_ALIAS[sub]) return PROV_ALIAS[sub];
    }
    for (const len of [4, 3, 2]) {
      if (s.length < len) continue;
      // 三字、四字地名允许出现在名字前 4 个字里；两字地名只认开头（地方台都是地名打头）
      const maxI = len === 2 ? 0 : Math.min(3, s.length - len);
      for (let i = 0; i <= maxI; i++) {
        const sub = s.slice(i, i + len);
        const p = CNTY.get(sub);
        if (!p) continue;
        if (len === 2 && s !== sub && !CNTY_STRONG_RE.test(s)) continue;        return p;
      }
    }
    return "";
  }

  let _provTokens = null;
  /* 港台频道名大量是繁体（東森、民視、無綫…），先转简体再认，否则一律掉进「其他」 */
  const T2S = { 東: "东", 視: "视", 衛: "卫", 臺: "台", 灣: "湾", 綜: "综", 藝: "艺", 聞: "闻", 頻: "频",
    電: "电", 劇: "剧", 戲: "戏", 華: "华", 無: "无", 綫: "线", 線: "线", 體: "体", 財: "财", 經: "经",
    國: "国", 際: "际", 網: "网", 娛: "娱", 樂: "乐", 廣: "广", 門: "门", 龍: "龙", 鳳: "凤", 蓮: "莲",
    亞: "亚", 爾: "尔", 記: "记", 紀: "纪", 錄: "录", 動: "动", 畫: "画", 兒: "儿", 學: "学", 產: "产",
    業: "业", 稱: "称", 號: "号", 時: "时", 區: "区", 縣: "县", 鄉: "乡", 會: "会", 團: "团", 眾: "众",
    愛: "爱", 歡: "欢", 慶: "庆", 雲: "云", 陽: "阳", 濟: "济", 遼: "辽", 寧: "宁", 蘇: "苏", 贛: "赣",
    閩: "闽", 粵: "粤", 陝: "陕", 貴: "贵", 晉: "晋", 隨: "随", 車: "车", 馬: "马", 遠: "远", 讀: "读",
    說: "说", 語: "语", 話: "话", 總: "总", 雜: "杂", 麗: "丽", 豐: "丰", 島: "岛", 與: "与", 為: "为",
    權: "权", 書: "书", 術: "术", 劍: "剑", 俠: "侠", 傳: "传", 聲: "声", 傑: "杰", 點: "点", 貓: "猫",
    蕭: "萧", 餘: "余", 開: "开", 關: "关", 鎮: "镇", 鐵: "铁", 韓: "韩", 訊: "讯", 環: "环", 應: "应",
    邊: "边", 蘭: "兰", 夢: "梦", 億: "亿", 萬: "万", 鄉: "乡", 歲: "岁", 興: "兴", 陽: "阳",
    峽: "峡", 漢: "汉", 陝: "陕", 嶼: "屿", 遜: "逊", 鎊: "镑" };
  function toSimp(s) {
    if (!/[\u4e00-\u9fa5]/.test(s)) return s;
    let out = "";
    for (const ch of s) out += T2S[ch] || ch;
    return out;
  }
  function classifyProv(name) {
    const raw = String(name == null ? "" : name).replace(/\s+/g, "");
    if (!raw) return "";
    const s = toSimp(raw);
    if (/^(cctv|cgtn|cetv)/i.test(s) || s.indexOf("央视") >= 0 || s.indexOf("中央") === 0 || s.indexOf("中国教育电视台") >= 0) return "央视";
    if (/^[一二三四五六七八九十]{1,2}师/.test(s)) return "新疆";   // 兵团台：五师双河、六师五家渠
    if (!_provTokens) _provTokens = Object.keys(PROV_OF).sort((a, b) => b.length - a.length);
    const low = s.toLowerCase();
    for (const t of _provTokens) {
      if (low.indexOf(t.toLowerCase()) >= 0) return PROV_OF[t];
    }
    const cp = countyProv(s);
    if (cp) return cp;
    return "";
  }
  function provRank(g) {
    const i = PROV_ORDER.indexOf(g);
    return i < 0 ? PROV_ORDER.length : i;
  }

  // 一条原始记录可能自带多条地址（`名字,地址1#地址2`），拆成一个个“源”
  function sourcesOf(c) {
    const out = [{ url: c.url, headers: c.headers || null }];
    (c.alts || []).forEach((a) => {
      if (a && a.url) out.push({ url: a.url, headers: a.headers || null });
    });
    return out;
  }

  /* 同一平台的编号分流收成一条（咪咕体育1…33 合成「咪咕体育」，源按顺序排下来） */
  function displayNameOf(n) {
    const s = String(n || "").trim();
    if (/^咪咕体育\s*\d+$/i.test(s)) return "咪咕体育";
    if (/^睛彩数字\s*\d+$/i.test(s)) return "睛彩";
    return s;
  }

  // 名字相同的频道合并成一条，所有地址按顺序变成 源1、源2、源3…
  function mergeChannels(list) {
    const map = new Map();
    const out = [];
    for (const c of list) {
      if (!c || !c.url) continue;
      const dn = displayNameOf(c.name);
      const k = channelKey(dn);
      const prov = classifyProv(dn);
      let m = map.get(k);
      if (!m) {
        m = {
          name: dn || "未命名频道",
          logo: c.logo || "",
          group: prov || "其他",
          prov: prov,
          sources: [],
        };
        map.set(k, m);
        out.push(m);
      }
      if (!m.prov && prov) { m.prov = prov; m.group = prov; }
      if (!m.logo && c.logo) m.logo = c.logo;
      for (const s of sourcesOf(c)) {
        if (!m.sources.some((x) => x.url === s.url)) m.sources.push(s);
      }
    }
    out.forEach((m) => { m.url = m.sources[0] ? m.sources[0].url : ""; });
    return out;
  }

  /* -------------------------------------------- 台标：先用源里自带的 tvg-logo，没有就按频道名取台标（本地库优先，联网兜底） */
  const LOGO_LOCAL = "/static/logos/";
  const LOGO_CDN = "https://gh-proxy.com/https://raw.githubusercontent.com/fanmingming/live/main/tv/";
  const TV_PH = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="34" height="34"><rect width="34" height="34" rx="5" fill="#0a0e13"/><text x="17" y="23" font-size="15" text-anchor="middle" fill="#3c4a5e">TV</text></svg>'
  );
  const logoOK = new Map();   // 名字 → 已经验证能显示的台标地址
  const logoBad = new Set();  // 名字 → 台标库里找不到，别再反复请求

  // 把一个频道名翻成几个候选键：原名 / 去掉「高清、4K」等后缀 / CCTV1 统一写法 / 去掉 CCTV 前缀
  function logoKeys(name) {
    const out = [];
    const push = (v) => { if (v && out.indexOf(v) === -1) out.push(v); };
    const raw = String(name == null ? "" : name).trim();
    if (!raw) return out;
    push(raw);
    let t = raw
      .replace(/[\s\u3000]/g, "")
      .replace(/[\uff0d\u2014\u2013_]/g, "-")
      .replace(/（[^）]*）|\([^)]*\)/g, "")
      .toUpperCase()
      .replace(/(高清|超清|蓝光|标清|原画|4K|8K|HD|FHD|UHD)+$/, "");
    push(t);
    const m = t.match(/^CCTV-?(\d{1,2})(\+)?/);
    if (m) push("CCTV" + m[1] + (m[2] ? "+" : ""));
    const c = t.match(/^中央(\d{1,2})台?/);
    if (c) push("CCTV" + c[1]);
    if (/^CCTV/i.test(t) && !/^CCTV-?\d/i.test(t)) push(t.replace(/^CCTV-?/, "").replace(/^央视/, ""));
    push(t.replace(/频道$/, ""));
    return out;
  }

  // 给 <img> 挂上台标：自己带 logo 先用，失败再按名字猜，都不行就退回 TV 占位图
  function attachLogo(img, name, own) {
    if (!img) return;
    img.onload = () => {
      if (img.naturalWidth > 0) { img.style.visibility = "visible"; if (img.dataset.guess) logoOK.set(name, img.src); }
    };
    if (own) {
      img.src = PROXY(own);
      img.onerror = () => {
        img.onerror = null;
        img.removeAttribute("data-guess");
        img.src = TV_PH;
        img.style.visibility = "visible";
        attachLogo(img, name, "");
      };
      return;
    }
    if (logoOK.has(name)) { img.src = logoOK.get(name); return; }
    if (logoBad.has(name)) { img.style.visibility = "hidden"; return; }
    const keys = logoKeys(name);
    const urls = keys.map((k) => LOGO_LOCAL + encodeURIComponent(k) + ".png")
      .concat(keys.map((k) => LOGO_CDN + encodeURIComponent(k) + ".png"));
    let i = 0;
    const step = () => {
      if (i >= urls.length) {
        // 台标库里没有这个台，退回 TV 占位图，并把名字记下别再重复请求
        logoBad.add(name);
        img.onerror = null;
        img.removeAttribute("data-guess");
        img.src = TV_PH;
        img.style.visibility = "visible";
        return;
      }
      img.dataset.guess = "1";
      img.src = urls[i++];
    };
    img.onerror = step;
    step();
  }

  // 台标懒加载：只有列表里露出来的那几行才去请求，避免一次抓 244 张图被限速
  let logoIO = null;
  function queueLogo(img, name, own) {
    if (!img) return;
    img._logoName = name;
    img._logoOwn = own;
    if (!("IntersectionObserver" in window)) { attachLogo(img, name, own); return; }
    if (!logoIO) {
      const rootEl = document.querySelector("#drawerChannels .dw-scroll");
      logoIO = new IntersectionObserver((ents) => {
        ents.forEach((en) => {
          if (!en.isIntersecting) return;
          const t = en.target;
          logoIO.unobserve(t);
          attachLogo(t, t._logoName, t._logoOwn);
        });
      }, { root: rootEl, rootMargin: "160px 0px" });
    }
    if (logoOK.has(name) || own) { attachLogo(img, name, own); return; }
    logoIO.observe(img);
  }

  function isFav(m) {
    if (!m || !m.sources) return false;
    return m.sources.some((s) => !!favs[s.url]);
  }

  /* 直播源里混着不少点播/歌单/广告类「假频道」：名字带《》的歌曲单、几首DJ串烧、
     免费分享/长期维护这类广告行。这些点进去基本是一段视频，不是直播台，统一不显示 */
  const JUNK_NAME_RE = [
    /[《》]/,
    /\d+\s*[首支]/,
    /免费分享|永远免费|长期维护|永久维护|切勿贩卖|网络收集|随时失效|刷新就是新内容|接口软件|公众号|加群|赞助|留言/,
    /点歌|神曲|洗脑|无损|劲爆|车载|舞曲|串烧|翻唱|伴奏|DJ|情歌|好歌|热歌|金曲|老歌|慢摇|KTV|歌单|歌曲|MV\s*\d*$/i,
    /抖音|快手|网红/,
    /https?:\/\/|www\./i,
    /测试|广告/,
  ];
  function isJunkName(name) {
    const n = String(name || "");
    if (!n) return true;
    return JUNK_NAME_RE.some((r) => r.test(n));
  }

  /* 「其他」里还有一批影视剧/综艺/动漫类的点播频道（剧场、影院、短剧…），不是直播台，
     同样不显示。只动「其他」这一组：像 湖南电视剧、江苏影视、CHC 家庭影院 这类
     已经归到各省的、或带 CHC / CCTV / hdo 这些真频道品牌的，一律保留 */
  const VOD_RE = /剧场|剧院|院线|影片|大片|热播|影单|惊悚悬疑|电视剧|连续剧|短剧|大剧|热剧|港剧|美剧|韩剧|泰剧|日剧|动漫|动画|番剧|综艺|影院|电影|影视|戏剧|喜剧|港片|音乐|歌曲|广播|电台|FM/i;
  /* 纪录片 / 剧集单集：名字带 (上)(下)(中)，或者就是动物纪录片的片名 */
  const EPISODE_RE = /[（(]\s*[上中下集]{1,2}\s*[)）]/;
  const DOC_RE = /(捕食|猛兽|狮|虎|豹|熊|象|獭|角马|鬣狗|长颈鹿|蜥蜴|鳄|海豚|鲨|鲸|企鹅|猩猩|猴|狼群|水牛|河马|猫科|动物|野生|雨林|海洋|极地|冰川|大自然|自然界|星球|探秘|冒险|传奇|奇观|王国|日记|猎手|冠军|竞技场|育儿|生存)/;
  /* 歌单 / 广告 / 点播频道常见写法 */
  const SONG_AD_RE = /点歌|神曲|洗脑|无损|劲爆|车载|舞曲|串烧|翻唱|伴奏|电音|重低音|劲歌|热舞/;
  /* 「歌手-歌名」「歌手 Ⅰ 歌名」这种单曲条目；CCTV- / TVB- 这类正经台名前缀不算 */
  const SONG_TITLE_RE = /^[\u4e00-\u9fa5A-Za-z·\s]{1,10}[-—–－][\u4e00-\u9fa5]{2,}/;
  const SONG_BAR_RE = /[ⅠⅡ]/;
  /* 名字就是纯数字（14 / 24 / 24HD / 24 (backup)）—— 这种都是回看或占位条目 */
  const PURE_NUM_RE = /^\d{1,4}(?:\s*(?:HD|4K))?(?:\s*[(（]backup[)）])?$/i;
  /* 「拆弹专家1」「野性的召唤3」「家有萌宝2」这种分集点播：中文名 + 结尾一位数字，
     但正经台名（XX台/频道/新闻/综合/州1、县2 这类）不算 */
  const SERIAL_RE = /^[\u4e00-\u9fa5]{3,}\s?[1-9]$/;
  const SERIAL_KEEP_RE = /台|频道|卫视|TV|CCTV|HD|4K|新闻|综合|经济|生活|文化|体育|科教|州|市|县|区|镇|纪实|卡通|钓鱼|熊猫/;
  const NAME_KEEP_RE = /^(?:CCTV|CGTN|CETV|TVB|凤凰|中國|中央)/i;
  const VOD_KEEP_RE = /CHC|CCTV|央视|卫视|凤凰|东森|龙华|靖天|靖洋|hdo|HBO|天映|美亚|TVB|翡翠|明珠|星空|华娱|澳亚|莲花|峨眉|长影/i;
  /* 点播资源站的地址特征：命中就是点播片单，不是直播流 */
  const VOD_URL_RE = /ffzy-play|ffzy-online|\/yy\/\d{5,}/i;
  /* 源站自己就把点播内容单独归了组：这些组里没有一个是真直播台，整组丢掉。
     （「影视」「🔥港台电影」这类组里混杂着 CHC / 凤凰电影 / 靖天映画 等真频道，不整组丢，只按名字判） */
  const VOD_GROUPS = new Set(["纪录片频道", "DJ音乐", "歌星金曲", "🐬动画", "🎞️剧集",
    "📽经典轮播", "📽爱奇艺", "🎰随机点播", "🇨🇳影音剧场", "🎬留言求片"]);
  /* 源站自己分的“点播片单”组：影视频道 / 电影点播 / 电视剧 / 剧集…
     这些组里基本没有真直播台，默认跟着一起藏起来（设置里可以关） */
  const VOD_GROUP_HINT_RE = /影视频道|电影点播|电视剧|连续剧|短剧|剧场|院线|影片|轮播|点播|剧集|综艺|动漫|动画|DJ|音乐|歌曲|评书|有声|广播|儿歌|广场舞|听书/i;
  function hideVodOn() { return true; }   // 点播片单分组固定隐藏，设置里不再给开关
  function isVodGroup(g) {
    const s = String(g || "").trim();
    if (!s) return false;
    if (VOD_GROUPS.has(s) || /纪录片.*道|歌星|DJ音乐|影音剧场|留言求片|随机点播|经典轮播/.test(s)) return true;
    if (hideVodOn() && VOD_GROUP_HINT_RE.test(s)) return true;
    return false;
  }
  /* 零散混在真频道组里的点播片名，只能挨个点名 */
  const VOD_EXACT = new Set(["寒战", "我不是药神", "让子弹飞", "龙门飞甲", "人在囧途", "人在囧途之泰囧",
    "人在囧途之港囧", "倩女幽魂妖魔道", "倩女幽魂道道道", "古惑仔", "林正英", "星爷轮播",
    "经典鬼片3000部", "精彩短剧", "港片 喜剧 动作", "恐怖电影", "鬼片喜剧动作港剧", "【周星驰】搞笑电影",
    "精彩影视", "新片放映厅", "动漫星空", "潮妈辣婆", "巴拉巴拉樱之花", "蔡甸广场", "安装电视教程"]);
  /* 「其他」里明确不要的四类：韩国歌舞、纪录片、电影电视点播、国外英文频道。
     这几类不管名字有没有「影院」「剧场」字样都先剔掉（所以放在 VOD_KEEP_RE 前面） */
  const OTHER_DROP = [
    /韩国|南朝鲜|KBS|MBC|SBS|JTBC|TVN|Kpop|K-pop|歌舞|舞蹈|女团|男团|打歌|歌谣|韩流/i,
    /纪录片|纪实|纪录|Discovery|国家地理|世界地理|求索|美丽中国|自然|动物|野性|野生|探索|宇宙|地球|海洋|极地|冰川|雨林|航拍|脉动|巨兽|猎手|传奇|奇观|王国|大猫|猫科|鲨|鲸|企鹅|猩猩|地理/i,
    /电影|影院|影视|剧场|剧院|院线|点播|轮播|剧集|电视剧|连续剧|短剧|综艺|动漫|动画|番剧|放映|咪视界|合集|经典|华语|港片|动作|悬疑|科幻|奇幻|灾难|恐怖|喜剧|鬼片/i,
    /Taiwan|RTHK|GOOD\s?TV|Astro|Bloomberg|National\s?Geographic|Nat\s?Geo|Discovery|HBO|BBC|CNN|NHK|KBS|MBC|SBS|JTBC|TVN|Momo|Baby\s?TV|Kids\s?TV|Red\s?Bull|LiveABC|HITS|AXN|Star\s?Movies|China\s?Movie|Phoenix/i,
  ];
  /* 广告/占位/说明类条目（不是台，也不是片单） */
  const OTHER_ADS_RE = /免费接口|请勿商用|随时加料|更多资源|更新时间|Q群|加群|预留|导视$|测试|接口|群号|^\d{6,}$|^\d{1,2}月\d{1,2}日/i;
  /* 「其他」组只收「像电视台的名字」：带台 / 频道 / 卫视 / 电视 / 新闻 / 综合 / 体育 / 卡通 / 财经… 这类字眼。
     不带这些的一律看作散装片单、演员合集、平台点播包 */
  const OTHER_CH_KEEP_RE = /台|頻道|频道|衛視|卫视|電視|电视|TV|新闻|新聞|综合|綜合|公共|法制|法治|科教|文化|財經|财经|体育|體育|足球|篮球|籃球|网球|網球|高尔夫|高爾夫|卡通|少儿|少兒|戏曲|戲曲|梨园|梨園|国学|國學|文物|武术|武術|汽车|汽車|汽摩|房产|房產|时尚|時尚|生活|都市|旅游|旅遊|交通|酒店|围棋|圍棋|广播|廣播|资讯|資訊|购物|購物|教育|睛彩|咪咕|移动|移動|本地|导视|指南|海鲜|魅/i;

  function isVodJunk(m) {
    // 注意：源里没写分组的条目 group 是空字符串，展示时才算成「其他」，
    // 这里必须两种都认，否则这套过滤对空分组完全不起作用（之前就是这样漏掉一堆电影）
    const g = String((m && m.group) || "").trim();
    if (!m || (g !== "" && g !== "其他")) return false;
    const n = String(m.name || "");
    if (OTHER_ADS_RE.test(n)) return true;                 // 广告 / 占位 / 更新时间这类说明行
    if (OTHER_DROP.some((r) => r.test(n))) return true;    // 韩国歌舞 / 纪录片 / 影视点播 / 海外英文台
    if (!/[\u4e00-\u9fa5]/.test(n)) return true;           // 一个中文都没有 → 国外频道
    if (VOD_EXACT.has(n)) return true;                     // 点名的电影 / 轮播片名
    if (VOD_KEEP_RE.test(n)) return false;                 // CHC / hdo / 东森 这类真频道品牌
    if (VOD_RE.test(n)) return true;                       // 剧场 / 影院 / 音乐 / 广播 …
    if (EPISODE_RE.test(n)) return true;                   // 纪录片、剧集的（上）（下）（中）
    if (/^爱[\u4e00-\u9fa5]{1,4}$/.test(n)) return true;    // 爱科学 / 爱浪漫 / 爱历史 这种包月点播台
    if (SONG_AD_RE.test(n)) return true;                   // 点歌台 / 洗脑神曲 / 车载劲爆
    if (DOC_RE.test(n) && !/卫视|频道|央视|台$/.test(n)) return true; // 动物纪录片片名
    if (!NAME_KEEP_RE.test(n) && (SONG_TITLE_RE.test(n) || SONG_BAR_RE.test(n))) return true; // 歌手-歌名
    if (PURE_NUM_RE.test(n)) return true;                  // 纯数字频道名
    if (SERIAL_RE.test(n) && !SERIAL_KEEP_RE.test(n)) return true; // 分集点播（拆弹专家1 / 野性的召唤3）
    // 地址本身就是点播资源站的（肥猫 ffzy、…/yy/数字 这类），不管起什么名都是点播片
    if (m.sources && m.sources.some((s) => s && VOD_URL_RE.test(String(s.url || "")))) return true;
    // 名字前面挂 ▶️ 🎬 🎞 这类播放/影片图标的，基本都是片单条目
    if (/^[▶🎬🎞]/.test(n)) return true;
    // 到这一步还不像电视台名字的（演员名、片名、合集、平台点播包）也不要
    if (!OTHER_CH_KEEP_RE.test(n)) return true;
    return false;
  }

  /* 源站把图片当播放地址的（抖音图床 pgc-image、.jpg/.png 结尾…）永远播不了，直接不显示 */
  const IMG_EXT_RE = /\.(?:jpe?g|jfif|png|gif|webp|bmp|avif|svg)(?:[?#]|$)/i;
  const IMG_URL_RE = /pgc-image|douyinpic|byteimg\.com\/(?:origin\/)?(?:img|obj)/i;
  function isImageUrl(u) {
    const s = String(u || "");
    return IMG_EXT_RE.test(s) || IMG_URL_RE.test(s);
  }

  function rawVisible() {
    return state.channels.filter((c) => {
      // 收藏视图跨源：不管当前只看哪条源，收藏过的一律显示
      if (state.tab === "fav") return !!favs[c.url] || (c.alts || []).some((a) => a && favs[a.url]);
      if (isJunkName(c.name)) return false;
      if (isImageUrl(c.url)) return false;     // 图床地址冒充视频，永远播不了
      if (isVodGroup(c.group)) return false;   // 源里归到「纪录片频道 / 歌星金曲 / DJ音乐 / 动画 / 剧集」这些组的，整组不是频道
      if (state.dead.has(c.url)) return false;  // 体检判定播不出来的源，过滤掉
      if (state.srcFilter && srcKey(c) !== state.srcFilter) return false;
      return true;
    });
  }

  const qKey = (s) => String(s == null ? "" : s).replace(/\s+/g, "").toLowerCase();
  function matchQuery(m) {
    const q = qKey(state.q);
    if (!q) return true;
    return qKey(m.name).indexOf(q) >= 0 || qKey(m.group).indexOf(q) >= 0;
  }

  function visibleChannels() {
    // 收藏视图：先按全量合并出完整频道（这样也能看到这个台一共几个源），再挑出收藏过的
    if (state.tab === "fav") return mergeChannels(state.channels).filter(isFav).filter(matchQuery);
    return mergeChannels(rawVisible()).filter((m) => !isVodJunk(m)).filter(matchQuery);
  }

  /* 频道抽屉里的真实显示顺序：先按省份/分类排，再按频道名排。
     按钮「上个频道 / 下个频道」也用这个顺序，才不会和抽屉里的顺序对不上 */
  function sortedVisible() {
    return visibleChannels().slice().sort((a, b) => {
      const d = provRank(a.group) - provRank(b.group);
      if (d) return d;
      return String(a.name).localeCompare(String(b.name), "zh-Hans-CN");
    });
  }

  /* 列表很长（上千个频道），一次全建出来又卡又费内存：分段渲染，滚到底再补一批 */
  let listCache = [];
  let shownCount = 0;
  let lastGroupShown = null;
  const CHUNK = 120;
  let drawerScrollBound = false;
  let chunkQueued = false;
  /* 分类标题可以点开/收起；收起的分类记在这里，写进 localStorage，重启还记得 */
  let collapsedGroups = new Set();
  let groupCounts = {};
  try {
    const raw = JSON.parse(localStorage.getItem("collapsedGroups") || "[]");
    if (Array.isArray(raw)) collapsedGroups = new Set(raw);
  } catch (e) {}
  function saveCollapsed() {
    try { localStorage.setItem("collapsedGroups", JSON.stringify([...collapsedGroups])); } catch (e) {}
  }
  function isCollapsed(g) { return collapsedGroups.has(g || "其他"); }

  function drawerScrollEl() {
    return document.querySelector("#drawerChannels .dw-scroll");
  }
  function bindDrawerScroll() {
    if (drawerScrollBound) return;
    const sc = drawerScrollEl();
    if (!sc) return;
    drawerScrollBound = true;
    sc.addEventListener("scroll", () => {
      if (shownCount >= listCache.length) return;
      if (sc.scrollTop + sc.clientHeight > sc.scrollHeight - 700) appendChunk(CHUNK);
    }, { passive: true });
  }

  function appendChunk(n) {
    const end = Math.min(listCache.length, shownCount + n);
    const frag = document.createDocumentFragment();
    for (let i = shownCount; i < end; i++) {
      const m = listCache[i];
      const flat = state.tab === "fav";   // 收藏页不分分类，直接一条条列频道
      // 分类小标题（央视 / 各省…），搜索和收藏时省掉，列表更紧凑
      if (!flat && !state.q && m.group !== lastGroupShown) {
        lastGroupShown = m.group;
        frag.appendChild(buildGroupHead(m.group || "其他"));
      }
      // 这个分类被收起了，就只留标题，不建它的行
      if (!flat && !state.q && isCollapsed(m.group)) continue;
      frag.appendChild(buildRow(m));
    }
    el.channels.appendChild(frag);
    shownCount = end;
    // 已经滚到底了但后面还有行（比如「其他」这种上千条的组），就再补一批，别让用户看到空底
    const sc = drawerScrollEl();
    if (sc && shownCount < listCache.length && !chunkQueued) {
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 40) {
        chunkQueued = true;
        requestAnimationFrame(() => { chunkQueued = false; appendChunk(CHUNK); });
      }
    }
  }

  /* 分类标题：点一下收起 / 展开 */
  function buildGroupHead(group) {
    const h = document.createElement("div");
    h.className = "ghead" + (isCollapsed(group) ? " collapsed" : "");
    h.dataset.g = group || "其他";
    const cnt = groupCounts[group] || 0;
    h.innerHTML = `<span class="gh-c"><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></span>` +
      `<span class="gh-n">${esc(group)}</span>` +
      `<span class="gh-k">${state.q ? "" : cnt + " 个"}</span>`;
    h.title = isCollapsed(group) ? "展开这个分类" : "收起这个分类";
    h.onclick = () => {
      const g = group || "其他";
      if (collapsedGroups.has(g)) {
        // 展开这个分类时，其它正展开的分类自动收起（同时只开一个）
        collapsedGroups = new Set(Object.keys(groupCounts).filter((k) => k !== g));
        saveCollapsed();
        renderChannels();
        scrollGroupToTop(g, 40);     // 点开的这个分类直接顶到抽屉最上面
        return;
      }
      collapsedGroups.add(g);
      saveCollapsed();
      renderChannels();
    };
    return h;
  }

  /* 把指定分类的标题滚到抽屉可视区最顶部（配合“只有展开的那个分类吸顶”） */
  function scrollGroupToTop(g, delay) {
    const run = () => {
      const sc = drawerScrollEl();
      if (!sc || !el.channels) return;
      let head = null;
      let guard = 0;
      while (guard++ < 80) {
        head = [...el.channels.querySelectorAll(".ghead")].find((x) => x.dataset.g === g);
        if (head) break;
        if (shownCount >= listCache.length) break;
        appendChunk(CHUNK * 2);
      }
      if (!head) return;
      const sr = sc.getBoundingClientRect();
      const hr = head.getBoundingClientRect();
      sc.scrollTop += hr.top - sr.top - 2;
    };
    if (delay) setTimeout(run, delay);
    else run();
  }

  function renderChannels() {
    const list = sortedVisible();
    const sc = drawerScrollEl();
    const keepTop = sc ? sc.scrollTop : 0;
    el.channels.innerHTML = "";
    const pool = mergeChannels(
      (state.srcFilter ? state.channels.filter((c) => srcKey(c) === state.srcFilter) : state.channels)
        .filter((c) => !isJunkName(c.name) && !isVodGroup(c.group) && !state.dead.has(c.url))
    ).filter((m) => !isVodJunk(m));
    // 「频道」标签：没搜索时是频道总数；搜索时显示命中数，避免看着总数却只有几条
    if (el.cntAll) el.cntAll.textContent = String(state.q ? list.length : pool.length);
    if (el.cntFav) el.cntFav.textContent = String(mergeChannels(state.channels).filter(isFav).length);
    const chip = $("#chFilter");
    if (chip) {
      chip.classList.toggle("hidden", !state.srcFilter);
      if (state.srcFilter) $("#chFilterName").textContent = state.srcFilterName || "这条直播源";
    }

    if (!list.length) {
      el.channels.innerHTML = `<div class="empty">${
        state.q ? `没有找到「${esc(state.q)}」` :
        state.tab === "fav" ? "还没有收藏的频道" :
        state.channels.length ? "没有符合条件的频道" : "还没有频道，点「添加直播源」导入 m3u / txt / json 直播源"
      }</div>`;
      return;
    }

    listCache = list;
    shownCount = 0;
    lastGroupShown = null;
    groupCounts = {};
    for (const m of list) {
      const g = m.group || "其他";
      groupCounts[g] = (groupCounts[g] || 0) + 1;
    }
    bindDrawerScroll();
    appendChunk(CHUNK);
    // 收起一堆分类后内容可能比可视区还短，就永远滚不动、后面的分类（比如「其他」）加载不出来。
    // 这里只要还没撑出滚动条就继续补，保证所有分类标题都至少能看到
    if (sc) {
      let fill = 0;
      while (shownCount < listCache.length && sc.scrollHeight <= sc.clientHeight + 8 && fill++ < 300) {
        appendChunk(CHUNK);
      }
    }
    // 重建列表时把滚动位置还回去（收藏、切源这类操作不该把用户弹回顶部）
    if (sc && keepTop > 0) {
      let guard = 0;
      while (shownCount < listCache.length && sc.scrollHeight - sc.clientHeight < keepTop && guard++ < 300) {
        appendChunk(CHUNK * 2);
      }
      sc.scrollTop = keepTop;
    }
  }

  /* 把正在播放的频道滚到抽屉可视区中间：
     打开频道抽屉、点上/下频道时都跟着定位，不然长长的列表里根本找不到播的是哪个 */
  function focusCurrentInList(delay) {
    const run = () => {
      if (!el.channels) return;
      const sc = drawerScrollEl();
      if (!sc) return;
      // 只展开一个分类：优先展开正在播放的那个；没有正在播放的就展开第一个
      const keys = Object.keys(groupCounts);
      const curG = state.current ? (state.current.group || "其他") : "";
      const focusG = curG || keys[0];
      if (state.tab !== "fav" && !state.q && focusG) {
        const othersOpen = keys.some((k) => k !== focusG && !collapsedGroups.has(k));
        if (isCollapsed(focusG) || othersOpen) {
          collapsedGroups = new Set(keys.filter((k) => k !== focusG));
          saveCollapsed();
          renderChannels();
        }
      }
      if (!state.current) return;
      // 列表是分段渲染的，一直补到当前频道这一行真的建出来
      let guard = 0;
      while (!el.channels.querySelector(".ch.playing") && shownCount < listCache.length && guard++ < 80) {
        appendChunk(CHUNK * 2);
      }
      const row = el.channels.querySelector(".ch.playing");
      if (!row) return;
      const rr = row.getBoundingClientRect();
      const sr = sc.getBoundingClientRect();
      if (!sr.height) return;
      const target = sc.scrollTop + (rr.top - sr.top) - (sr.height - rr.height) / 2;
      sc.scrollTop = Math.max(0, target);
    };
    if (delay) setTimeout(run, delay);
    else run();
  }

  function buildRow(m) {
      const d = document.createElement("div");
      d.className = "ch";
      const cur = state.current && channelKey(state.current.name) === channelKey(m.name);
      if (cur) d.classList.add("playing");
      if (m.sources.length && m.sources.every((s) => state.dead.has(s.url))) d.classList.add("dead");
      const logo = `<img class="lg" src="${TV_PH}">`;
      const n = m.sources.length;
      const badge = n > 1 ? `<span class="srcnt">${n} 源</span>` : `<span class="srcnt ph"></span>`;
      // 中间一列：左箭头 → 源1 源2 源3… → 右箭头（只有正在播的那条才摊开）
      const chips = m.sources.map((s, i) =>
        `<button class="srcchip${i === state.srcIdx ? " on" : ""}" data-i="${i}">源${i + 1}</button>`
      ).join("");
      const mid = (cur && n > 1)
        ? `<button class="snav" data-d="-1" title="往前翻">←</button>` +
          `<div class="srcrow">${chips}</div>` +
          `<button class="snav" data-d="1" title="往后翻">→</button>`
        : "";
      d.innerHTML = `${logo}<div class="t"><div class="nm">${esc(m.name)}</div>
        <div class="gp">${esc(state.q ? m.group : "")}</div></div>
        <div class="srcmid">${mid}</div>
        <div class="rt">${badge}<span class="star ${isFav(m) ? "on" : ""}"><svg><use href="#i-star"/></svg></span></div>`;
      queueLogo(d.querySelector("img.lg"), m.name, m.logo);
      d.onclick = (ev) => {
        const chipEl = ev.target.closest(".srcchip");
        if (chipEl) { play(m, true, Number(chipEl.dataset.i)); return; }
        const nav = ev.target.closest(".snav");
        if (nav) {
          const box = d.querySelector(".srcrow");
          if (box) box.scrollBy({ left: Number(nav.dataset.d) * 84, behavior: "smooth" });
          return;
        }
        // 选台后分类保持展开（不再自动收起）；只有点了别的分类标题才会收起它
        play(m, true);
      };
      d.querySelector(".star").onclick = (ev) => {
        ev.stopPropagation();
        if (isFav(m)) m.sources.forEach((s) => delete favs[s.url]);
        else favs[m.sources[0].url] = 1;
        saveUD();
        renderChannels();
      };
      // 把当前正在用的那个源滚到中间，一眼能看见现在是源几
      if (cur && n > 1) {
        const box = d.querySelector(".srcrow");
        const on = box && box.querySelector(".srcchip.on");
        if (box && on) {
          const br = box.getBoundingClientRect();
          const cr = on.getBoundingClientRect();
          box.scrollLeft += cr.left - br.left - (box.clientWidth - cr.width) / 2;
        }
        // 鼠标滚轮在这行上改成左右翻源
        if (box) {
          box.onwheel = (e) => {
            if (box.scrollWidth <= box.clientWidth) return;
            e.preventDefault();
            e.stopPropagation();
            box.scrollLeft += e.deltaY || e.deltaX;
          };
        }
      }
      return d;
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (m) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }

  /* -------------------------------------------- 播放 */
  function destroyPlayer() {
    clearTimeout(watchdog);
    clearInterval(hudTimer);
    el.video.controls = false;
    if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    const v = el.video;
    try {
      v.pause();
      v.removeAttribute("src");
      v.load();
    } catch (e) {}
  }

  function showLoading(txt) {
    el.loadingText.textContent = txt || "正在连接…";
    el.loading.classList.remove("hidden");
  }
  function hideLoading() { el.loading.classList.add("hidden"); }

  /* ch 是合并后的频道对象（sources 里放 源1、源2…）；idx 指定直接播第几个源 */
  function play(ch, fresh, idx) {
    if (!ch || !ch.sources || !ch.sources.length) return;
    const prev = state.current;
    state.current = ch;
    // 换了台或用户主动点时重置已试记录；同台自动换源时延续
    const newChannel = fresh !== false || !prev || channelKey(prev.name) !== channelKey(ch.name);
    if (newChannel) {
      state.tried = new Set();
      if (fresh !== false) state.hopCount = 0;
    }
    if (!state.tried) state.tried = new Set();
    state.srcIdx = idx == null ? firstPlayableIdx(ch) : idx;
    el.npName && (el.npName.textContent = ch.name);
    if (el.npLogo) {
      el.npLogo.classList.remove("hidden");
      attachLogo(el.npLogo, ch.name, ch.logo);
    }
    setStatus("正在连接…");
    el.overlay.classList.add("hidden");
    try { lastFit = ""; } catch (e) {}
    startSource();
  }

  /* 优先挑没被标成失效的源 */
  function firstPlayableIdx(ch) {
    const i = ch.sources.findIndex((s) => !state.dead.has(s.url));
    return i < 0 ? 0 : i;
  }

  /* 起播当前源；5 秒内没出画面就自动换 */
  const START_TIMEOUT = 5000;

  function isPlaying() {
    const v = el.video;
    return !!(v && v.readyState >= 2 && v.currentTime > 0.1);
  }

  /* 当前正在播的那一条地址 */
  function currentLine() {
    const ch = state.current;
    const s = ch && ch.sources && ch.sources[state.srcIdx];
    return { name: (ch && ch.name) || "", url: (s && s.url) || (ch && ch.url) || "", headers: (s && s.headers) || null };
  }

  function startSource() {
    const ch = state.current;
    const s = ch && ch.sources[state.srcIdx];
    if (!s || !s.url) return;

    const line = { name: ch.name, url: s.url, headers: s.headers || null };
    // 体检已知这个源是本机内核解不了的编码（H.265 / AC-3 / MP2…）：
    // 有 ffmpeg 就直接交给它转码，没有才跳过
    const cap = capOf(s.url);
    if (cap && cap.ok && (!vOk(cap.v) || (!cap.v && !aOk(cap.a)))) {
      const why = !vOk(cap.v) ? "视频是 " + cap.v : "音轨是 " + cap.a;
      if (COMPAT_ON) {
        state.tried.add(s.url);
        UD.last = { name: ch.name, url: s.url, logo: ch.logo || "", group: ch.group || "" };
        saveUD();
        localStorage.setItem("last", JSON.stringify(UD.last));
        renderChannels();
        showLoading("兼容模式转码中…");
        playCompat(line, why).then((ok) => {
          if (!ok) { hideLoading(); failOver("兼容模式没能启动"); }
        });
        return;
      }
      toast(ch.name + " 源" + (state.srcIdx + 1) + "：" + why + "，本机内核解不了，已跳过", 2600);
      state.tried.add(s.url);
      if (nextSource()) return;
    }
    // 视频能解、只有音轨解不了（AC-3 / MP2）：照样放画面，先提醒一句
    if (cap && cap.ok && vOk(cap.v) && cap.a && !aOk(cap.a)) {
      toast(ch.name + "：音轨是 " + cap.a + "，本机可能没有声音", 3000);
    }

    state.tried.add(s.url);
    UD.last = { name: ch.name, url: s.url, logo: ch.logo || "", group: ch.group || "" };
    saveUD();
    localStorage.setItem("last", JSON.stringify(UD.last));
    renderChannels();

    destroyPlayer();
    compatStop(); // 换源就把上一路的 ffmpeg 转码停掉，别让它白占 CPU
    showLoading(state.srcIdx ? "切换源 " + (state.srcIdx + 1) + "…" : "正在连接…");
    const isHls = !/\.(mp4|webm|mkv|flv|mp3|aac|ogg)(\?|$)/i.test(line.url);
    if (isHls && window.Hls && window.Hls.isSupported()) playHls(line); else playNative(line);
    errLock = false;
    stallCount = 0;
    startHud();
    clearTimeout(watchdog);
    watchdog = setTimeout(() => {
      if (isPlaying()) return; // 已经在放，交给缓冲监控去管
      failOver("5 秒内没有出画面");
    }, START_TIMEOUT);
  }

  /* 两级回退：同频道其他源 → 下一个频道 */
  function failOver(reason) {
    clearTimeout(watchdog);
    // 直连解不了但还没试过 ffmpeg：先让 ffmpeg 接手，而不是直接换台
    const ch = state.current;
    const s = ch && ch.sources && ch.sources[state.srcIdx];
    if (COMPAT_ON && s && s.url && !compatUsed.has(s.url) && /编码|解码|H\.265|AC-3|MP2|不是有效 m3u8/.test(reason)) {
      const line = { name: ch.name, url: s.url, headers: s.headers || null };
      showLoading("兼容模式转码中…");
      playCompat(line, reason).then((ok) => {
        if (!ok) { hideLoading(); if (!nextSource()) autoNextChannel(reason); }
      });
      return true;
    }
    if (nextSource()) return true;
    return autoNextChannel(reason);
  }

  /* 换到同频道的下一个源（跳过试过的、标灰的） */
  function nextSource() {
    const ch = state.current;
    if (!ch || !ch.sources || ch.sources.length < 2) return false;
    const n = ch.sources.length;
    for (let k = 1; k <= n; k++) {
      const i = (state.srcIdx + k) % n;
      const s = ch.sources[i];
      if (!s || state.tried.has(s.url)) continue;
      if (state.dead.has(s.url) && state.tried.size < n) continue;
      state.srcIdx = i;
      toast("换源：" + (ch.name || "") + " 源" + (i + 1), 1400);
      setStatus("切换源 " + (i + 1) + "…", "warn");
      startSource();
      return true;
    }
    return false;
  }

  /* 同台所有源都没戏了，按抽屉里的显示顺序直接播下一个台 */
  function autoNextChannel(reason) {
    if (!state.current) return false;
    // 必须用 sortedVisible()：它才是频道抽屉里真实的排列顺序（分类排序 + 组内名称排序）。
    // 之前用 visibleChannels() 是按 m3u 原始顺序跳，跳出来的台和抽屉里对不上。
    const list = sortedVisible().filter(
      (c) => c && c.sources.length && !c.sources.every((s) => state.dead.has(s.url))
    );
    if (!list.length) return false;
    if ((state.hopCount || 0) >= 8) {
      setStatus("连续多个频道都播不出来，建议先「检测可用性」", "bad");
      toast("连续 8 个频道都播不出来，先去设置里点「检测可用性」筛一遍", 4200);
      hideLoading();
      state.current = null;
      renderChannels();
      return false;
    }
    let i = list.findIndex((c) => channelKey(c.name) === channelKey(state.current.name));
    if (i < 0) i = 0;
    for (let k = 1; k <= list.length; k++) {
      const cand = list[(i + k) % list.length];
      if (!cand || channelKey(cand.name) === channelKey(state.current.name)) continue;
      state.hopCount = (state.hopCount || 0) + 1;
      toast("跳过：" + (state.current.name || "") + " → " + cand.name, 1500);
      play(cand, false);
      focusCurrentInList(160);   // 跳完之后抽屉里的定位也跟着走，和点「下个频道」表现一致
      return true;
    }
    return false;
  }

  /* 把 hls.js 的错误翻译成人话，方便判断是源坏了还是编码不支持 */
  function failReason(data) {
    const d = data || {};
    const code = d.response && (d.response.code || d.response.status);
    const detail = String(d.details || "");
    if (code === 401) return "需要授权（HTTP 401）";
    if (code === 403) return "源站拒绝访问（403 防盗链）";
    if (code === 404) return "地址已失效（404）";
    if (code >= 500) return "源站出错（HTTP " + code + "）";
    if (detail === "manifestLoadTimeOut") return "源站连接超时，大概已下线";
    if (detail === "manifestLoadError") return "清单加载失败" + (code ? "（HTTP " + code + "）" : "，源站可能已失效");
    if (detail === "manifestParsingError") return "返回内容不是有效 m3u8";
    // 体检探到过具体编码，就报具体的不兼容项
    const line = currentLine();
    const cap = capOf(line.url);
    if (/codec|append|bufferAdd/i.test(detail)) {
      if (cap && !vOk(cap.v)) return "视频是 " + cap.v + "，本机内核解不了（TVBox 那类软件才行）";
      if (cap && !aOk(cap.a)) return "音轨是 " + cap.a + "，本机内核解不了";
      return "编码不被支持（多半是 H.265/HEVC 或 AC-3 音轨）";
    }
    if (d.type === Hls.ErrorTypes.MEDIA_ERROR) {
      if (cap) return "解码失败（源是 " + fmtCodec(cap.v, cap.a) + "）";
      return "解码失败（可能是 H.265 编码）";
    }
    if (d.type === Hls.ErrorTypes.NETWORK_ERROR) return "网络错误，分片拉不下来";
    return detail || "播放失败";
  }

  function playHls(c) {
    hls = new Hls({
      lowLatencyMode: false,
      enableWorker: false, // Electron 下 worker 版解析会卡住，改主线程解析
      // 只用最小必要配置，其余交给 hls.js 默认值（实测默认值在 Electron 里最稳）
      backBufferLength: 60,
      maxBufferLength: 45,
      maxMaxBufferLength: 90,
      liveSyncDurationCount: 4,
      manifestLoadingTimeOut: 15000,
      levelLoadingTimeOut: 15000,
      fragLoadingTimeOut: 60000,
      fragLoadingMaxRetry: 16,
      fragLoadingRetryDelay: 800,
      fragLoadingMaxRetryTimeout: 20000,
      appendErrorMaxRetry: 6,
      startFragPrefetch: true,
    });
    // 把 hls 的真实错误打到控制台（主进程会写进 jellycast.log），便于排查
    hls.on(Hls.Events.ERROR, (_e, d) => {
      console.log("HLSERR", d.type, d.details, "fatal=" + d.fatal);
    });

    let netRetry = 0;
    let manifestRetry = 0;

    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      el.video.play().catch(() => {});
    });
    hls.on(Hls.Events.LEVEL_LOADED, () => { hideLoading(); });

    hls.on(Hls.Events.ERROR, (_e, data) => {
      if (!data.fatal) return;
      const detail = String(data.details || "");

      // 清单（m3u8）本身拉不下来：快速失败，直接换线路/换源，别死等
      if (detail.startsWith("manifest")) {
        const isTimeout = /TimeOut$/i.test(detail);
        if (!isTimeout && manifestRetry < 1) {
          manifestRetry++;
          setStatus("清单加载失败，重试一次…", "warn");
          setTimeout(() => {
            if (!hls) return;
            try { hls.startLoad(); } catch (e) {}
          }, 1200);
          return;
        }
      } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR && netRetry < 6) {
        netRetry++;
        const wait = Math.min(8000, 800 * netRetry);
        setStatus(`网络抖动，第 ${netRetry} 次重连…`, "warn");
        setTimeout(() => {
          if (!hls) return;
          try { hls.startLoad(); } catch (e) {}
        }, wait);
        return;
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && netRetry < 4) {
        netRetry++;
        try { hls.recoverMediaError(); } catch (e) {}
        return;
      }

      const why = failReason(data);
      setStatus("播放失败：" + why, "bad");
      hideLoading();
      if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
      if (failOver(why)) return;
      toast("无法播放：" + c.name + "（" + why + "）", 3600);
    });

    // 顺序很重要：先挂媒体再给地址，否则 hls 会停在「不发起分片请求」的状态
    hls.attachMedia(el.video);
    hls.loadSource(PROXY(c.url, c.headers));
    // 双保险：清单解析完显式启动加载
    hls.on(Hls.Events.MANIFEST_PARSED, () => {
      try { hls.startLoad(-1); } catch (e) {}
    });
  }

  function playNative(c) {
    // 非 HLS（mp4 等）直连，避免代理整文件缓冲占用内存；源站要 UA 时才走代理
    el.video.src = c.headers && Object.keys(c.headers).length ? PROXY(c.url, c.headers) : c.url;
    el.video.play().catch(() => {});
  }

  /* 画面比例固定为等比：窗口宽高比锁成画面比例，拉大缩小画面都不变形、也不留空白 */
  let lastFit = "";
  function applyFit() {
    document.body.classList.remove("fit-fill", "fit-cover");
    document.body.classList.add("fit-contain");
  }
  applyFit();
  try { localStorage.setItem("fitMode3", "contain"); } catch (e) {}

  /* 画面对齐窗口 + 锁定窗口宽高比：窗口宽高比跟着画面走，随便拉都不会把画面拉变形、也不留空白 */
  function fitWindowToVideo() {
    const v = el.video;
    if (!v.videoWidth || !v.videoHeight) return;
    const api = window.pywebview && window.pywebview.api;
    if (!api) return;
    const r = v.videoWidth / v.videoHeight;
    try {
      if (api.set_ratio) api.set_ratio(r);
    } catch (e) {}
    const key = v.videoWidth + "x" + v.videoHeight;
    if (key === lastFit) return;
    lastFit = key;
    if (api.fit_aspect) { try { api.fit_aspect(v.videoWidth, v.videoHeight); } catch (e) {} }
  }
  el.video.addEventListener("loadedmetadata", fitWindowToVideo);
  el.video.addEventListener("resize", fitWindowToVideo);
  el.video.addEventListener("playing", fitWindowToVideo);

  el.video.addEventListener("playing", () => {
    clearTimeout(watchdog);
    hideLoading();
    errLock = false;
    stallCount = 0;
    setStatus("播放中", "ok");
  });
  el.video.addEventListener("waiting", () => {
    if (!errLock) setStatus("缓冲中…", "warn");
  });
  el.video.addEventListener("error", () => {
    if (!state.current) return;
    errLock = true;
    hideLoading();
    if (failOver("播放出错")) { errLock = false; return; }
    setStatus("播放出错，该源可能已失效", "bad");
  });

  /* -------------------------------------------- 缓冲监控（显示缓冲秒数 + 卡住自动救场） */
  let errLock = false;
  let stallCount = 0;
  let hudTimer = null;

  function bufferAhead() {
    const v = el.video;
    if (!v.buffered || !v.buffered.length) return 0;
    const t = v.currentTime;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) - 0.3 <= t && t <= v.buffered.end(i) + 0.3)
        return Math.max(0, v.buffered.end(i) - t);
    }
    return Math.max(0, v.buffered.end(v.buffered.length - 1) - t);
  }

  function startHud() {
    clearInterval(hudTimer);
    let lastT = -1;
    hudTimer = setInterval(() => {
      if (!state.current || errLock) return;
      const v = el.video;
      if (v.paused) return;
      const buf = bufferAhead();
      const stuck = Math.abs(v.currentTime - lastT) < 0.05;
      lastT = v.currentTime;

      if (buf < 0.4) {
        // 还没解码出任何数据（readyState<2）属于「首次连接」，慢源要几十秒，
        // 这时候绝不能 startLoad，否则会把正在下载的分片打断，永远起不来。
        if (v.readyState < 2) {
          setStatus("连接中…", "warn");
          stallCount = 0;
          lastT = v.currentTime;
          return;
        }
        stallCount = stuck ? stallCount + 1 : 0;
        if (!v.paused) setStatus("缓冲中…", "warn");
        // 已经在播但连续卡住 6 秒，才主动重连一次
        if (stallCount >= 6) {
          stallCount = 0;
          if (hls) {
            setStatus("卡顿，正在重新拉流…", "warn");
            try { hls.startLoad(); } catch (e) {}
          } else if (state.current) {
            playNative(currentLine());
          }
        }
      } else {
        stallCount = 0;
        setStatus("播放中 · 缓冲 " + buf.toFixed(1) + "s", "ok");
      }
    }, 1000);
  }

  /* -------------------------------------------- 体检（标出失效频道） */
  async function check() {
    if (!state.channels.length || state.checking) return;
    state.checking = true;
    const btn = $("#btnCheck");
    const lbl = $("#checkTxt");
    if (btn) btn.disabled = true;
    if (lbl) lbl.textContent = "检测中…";
    try {
      const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch (e) { return "?"; } };
      const allUrls = [...new Set(
        mergeChannels(state.channels).flatMap((m) => m.sources.map((s) => s.url)).filter(Boolean)
      )];
      // 源里能上万个地址，一条条等超时根本检不完：
      // 改成按域名轮转取样，保证每个域名都抽到几台实测，测完再按域名结论推给同域剩下的台
      // （整站连不上 → 同域全判失效；有能播的 → 同域剩余保持原样）
      const byHost = new Map();
      for (const u of allUrls) {
        const h = hostOf(u);
        if (!byHost.has(h)) byHost.set(h, []);
        byHost.get(h).push(u);
      }
      const PER_HOST = 24, MAX_REQ = 3000;
      const urls = [];
      for (let r = 0; r < PER_HOST && urls.length < MAX_REQ; r++) {
        for (const list of byHost.values()) {
          if (urls.length >= MAX_REQ) break;
          if (r < list.length) urls.push(list[r]);
        }
      }
      const badHost = new Map();    // host -> 连续网络层失败次数
      const deadHost = new Set();   // 已判定整站不可达的 host
      const BATCH = 150;
      const res = {}, info = {};
      let done = 0;
      for (let i = 0; i < urls.length; i += BATCH) {
        const chunk = urls.slice(i, i + BATCH);
        const ask = [];
        for (const u of chunk) {
          if (deadHost.has(hostOf(u))) {
            res[u] = false;
            info[u] = { ok: false, reason: "同域名整站连不上" };
          } else ask.push(u);
        }
        if (ask.length) {
          if (lbl) lbl.textContent = `检测中（${done}/${urls.length}）…`;
          const r = await fetch("/api/check", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ urls: ask }),
          }).then((x) => x.json());
          const rr = r.result || {}, ii = r.info || {};
          for (const u of ask) {
            res[u] = !!rr[u];
            if (ii[u]) info[u] = ii[u];
            const h = hostOf(u);
            const why = (ii[u] && ii[u].reason) || "";
            if (res[u]) badHost.set(h, 0);
            // 只统计“网络层根本连不上”：HTTP 404 这种说明站还在，只是这条路径没内容，不算整站死
            else if (/连不上|超时/.test(why) && !/HTTP \d{3}/.test(why)) {
              const n = (badHost.get(h) || 0) + 1;
              badHost.set(h, n);
              if (n >= 6) deadHost.add(h);
            }
          }
        }
        done += chunk.length;
        if (lbl) lbl.textContent = `检测中（${done}/${urls.length}）…`;
      }
      let ok = 0, bad = 0;
      const before = state.dead.size;
      urls.forEach((u) => {
        const i = info[u];
        if (i) CAPCACHE[u] = i;                       // 记住编码，播放前预判
        if (res[u]) {
          // 能拉到流，但本机内核解不了（H.265 / AC-3 之类）：留着不算死源，标记为不兼容
          if (i && i.ok && (!vOk(i.v) || (!i.v && !aOk(i.a)))) bad++;
          ok++;
          state.dead.delete(u);
        } else {
          state.dead.add(u);                          // 真的拉不到，记下来并过滤掉
        }
      });
      // 把域名级的结论推给“这个域名下没实测到的台”：
      // 整站连不上的，同域剩下的全算失效；测出有能播的，同域剩下的保持原样（可能能播）
      let hostKilled = 0, hostRevived = 0;
      for (const [h, list] of byHost) {
        const tested = list.filter((u) => u in res);
        if (!tested.length) continue;
        const anyOk = tested.some((u) => res[u]);
        if (!anyOk) {
          const allNetDown = tested.every((u) => {
            const why = (info[u] && info[u].reason) || "";
            return /同域名整站连不上/.test(why) || (/连不上|超时/.test(why) && !/HTTP \d{3}/.test(why));
          });
          if (allNetDown) {
            for (const u of list) {
              if (u in res) continue;
              if (!state.dead.has(u)) { state.dead.add(u); hostKilled++; }
              info[u] = { ok: false, reason: "同域名的台整站都连不上" };
            }
          }
        } else {
          for (const u of list) {
            if (u in res) continue;
            if (state.dead.has(u)) { state.dead.delete(u); hostRevived++; }
          }
        }
      }
      saveDead();
      // 网络导入的源直接从列表里删掉这行；列表文件里的靠 dead 黑名单过滤
      const nch = netChannels();
      const alive = nch.filter((c) => !state.dead.has(c.url));
      if (alive.length !== nch.length) saveNetChannels(alive);
      renderChannels();
      const deadN = urls.length - ok;
      let msg = `体检完成：实测 ${urls.length} 个，可播 ${ok} 个，失效 ${urls.length - ok} 个`;
      if (hostKilled) msg += `；按域名推算出 ${hostKilled} 个同样连不上的台也一并标失效`;
      if (hostRevived) msg += `；另有 ${hostRevived} 个恢复显示`;
      if (bad) msg += COMPAT_ON
        ? `（其中 ${bad} 个是 H.265/AC-3 等本机解不了的，播放时自动交给 ffmpeg）`
        : `（其中 ${bad} 个是 H.265/AC-3 等本机解不了、且没有 ffmpeg 可用的）`;
      toast(msg, bad ? 5200 : 4000);
    } catch (e) {
      toast("体检失败");
    } finally {
      state.checking = false;
      if (btn) btn.disabled = false;
      if (lbl) lbl.textContent = "检测可用性";
    }
  }
  $("#btnCheck") && ($("#btnCheck").onclick = () => check());

  /* 点播片单分组（影视频道 / 电影点播 / 剧集…）一律隐藏，不再给开关 */
  function syncVodBtn() {}

  /* -------------------------------------------- 拖拽直播源文件
     m3u / m3u8 / TVBox 通用 txt / TVBox 系 json 配置，统一交给服务端解析 */
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("drop", async (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    if (!/\.(m3u|m3u8|txt|json)$/i.test(f.name)) {
      return toast("请拖入 m3u / m3u8 / txt / json 直播源文件");
    }
    let text = "";
    try { text = await f.text(); } catch (err) { return toast("读取文件失败"); }
    let d = null;
    try {
      d = await fetch("/api/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, name: f.name }),
      }).then((r) => r.json());
    } catch (err) { d = null; }
    const chans = ((d && d.channels) || []).filter((c) => c && c.url);
    if (!chans.length) return toast((d && d.error) || "文件里没有解析到直播频道", 3200);
    state.channels = chans;
    state.srcFilter = null;
    state.playlistName = f.name.replace(/\.[^.]+$/, "");
    state.playlistPath = "";
    state.dead.clear();
    renderChannels();
    if (el.footInfo) el.footInfo.textContent = "已载入：" + f.name;
    const skipped = (d && d.skipped) || 0;
    toast(`已载入 ${chans.length} 个频道${skipped ? `，跳过 ${skipped} 个组播/私有协议` : ""}`);
  });

  /* -------------------------------------------- 按钮 */
  async function callApi(name) {
    const api = window.pywebview && window.pywebview.api;
    if (!api || !api[name]) { toast("当前窗口不支持文件对话框，请用拖拽导入"); return null; }
    try { return await api[name](); } catch (e) { return null; }
  }



  /* ---------- 网络导入：粘贴 m3u / m3u8 链接 ---------- */
  function hostOf(u) {
    try { return new URL(u).host; } catch (e) { return ""; }
  }
  function srcKey(c) {
    // 一次添加 = 一条直播源记录；旧数据没有 src，就按域名折叠
    return c.src || hostOf(c.url) || c.url || c.name;
  }
  function renderNetList() {
    const box = $("#netList");
    if (!box) return;
    const list = netChannels();
    box.innerHTML = "";
    if (!list.length) {
      box.innerHTML = '<li class="none">暂无直播源</li>';
      return;
    }
    const groups = new Map();
    list.forEach((c, i) => {
      const k = srcKey(c);
      if (!groups.has(k)) {
        groups.set(k, {
          key: k,
          name: c.srcName || (c.src ? c.name : (hostOf(c.url) || c.name || "直播源")),
          sub: c.src ? String(c.src).replace(/^file:/, "") : (c.srcName ? "" : "之前添加的直播源"),
          idx: []
        });
      }
      groups.get(k).idx.push(i);
    });
    groups.forEach((g) => {
      const li = document.createElement("li");
      li.className = "src";
      const sub = g.sub && g.sub !== g.name ? `<span class="u">${esc(g.sub)}</span>` : "";
      li.innerHTML = `<span class="col"><span class="n">${esc(g.name)}</span>${sub}</span>
        <button class="del" title="删除这条直播源"><svg><use href="#i-x"/></svg></button>`;
      li.querySelector(".del").onclick = (ev) => {
        ev.stopPropagation();
        const l = netChannels().filter((c, i) => g.idx.indexOf(i) < 0);
        saveNetChannels(l);
        if (state.srcFilter === g.key) setSrcFilter(null);
        renderNetList();
        reloadChannels();
      };
      li.classList.toggle("on", state.srcFilter === g.key);
      li.title = "只看这条直播源的频道";
      li.onclick = () => {
        if (state.srcFilter === g.key) setSrcFilter(null);
        else setSrcFilter(g.key, g.name);
      };
      box.appendChild(li);
    });
  }

  $("#chFilterClear") && ($("#chFilterClear").onclick = () => setSrcFilter(null));

  // 只看某一条直播源的频道；不传 key 就是看全部
  function setSrcFilter(key, name) {
    state.srcFilter = key || null;
    state.srcFilterName = name || "";
    renderNetList();
    renderChannels();
    updateFoot();
    const chip = $("#chFilter");
    if (chip) {
      chip.classList.toggle("hidden", !state.srcFilter);
      if (state.srcFilter) $("#chFilterName").textContent = state.srcFilterName || "这条直播源";
    }
    if (state.srcFilter) setPanel("channels");
  }

  /* ---------- 「添加直播源」弹窗 ---------- */
  const addModal = $("#addModal"), addMask = $("#addMask");
  const addName = $("#addName"), addUrl = $("#addUrl");
  function openAdd() {
    // 每次打开回到居中位置
    addModal.style.left = "";
    addModal.style.top = "";
    addModal.style.transform = "";
    addModal.style.animation = "";
    addModal.classList.remove("dragging");
    addMask.classList.remove("hidden");
    addModal.classList.remove("hidden");
    document.body.classList.add("add-open");
    addName.value = "";
    addUrl.value = "";
    setTimeout(() => addUrl.focus(), 80);
  }
  function closeAdd() {
    addMask.classList.add("hidden");
    addModal.classList.add("hidden");
    document.body.classList.remove("add-open");
  }
  function addOpen() { return !addModal.classList.contains("hidden"); }

  /* 弹窗拖动：在弹窗任意位置按住左键约 0.2 秒即可拖走（按钮除外，按钮点一下就响应） */
  (function () {
    let holdTimer = null, drag = null;
    const isBtn = (t) => !!(t && t.closest && t.closest("button"));
    const stopHold = () => { clearTimeout(holdTimer); holdTimer = null; };

    addModal.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || isBtn(e.target)) return;
      const r = addModal.getBoundingClientRect();
      holdTimer = setTimeout(() => {
        const r2 = addModal.getBoundingClientRect();
        drag = { dx: e.clientX - r2.left, dy: e.clientY - r2.top, w: r2.width, h: r2.height };
        addModal.style.left = r2.left + "px";
        addModal.style.top = r2.top + "px";
        addModal.style.transform = "none";
        addModal.style.animation = "none";
        addModal.classList.add("dragging");
        try { addModal.setPointerCapture(e.pointerId); } catch (err) {}
      }, 190);
    });

    addModal.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const nx = Math.max(0, Math.min(e.clientX - drag.dx, window.innerWidth - drag.w));
      const ny = Math.max(0, Math.min(e.clientY - drag.dy, window.innerHeight - drag.h));
      addModal.style.left = nx + "px";
      addModal.style.top = ny + "px";
    });

    const endDrag = () => {
      stopHold();
      if (drag) { drag = null; addModal.classList.remove("dragging"); }
    };
    addModal.addEventListener("pointerup", endDrag);
    addModal.addEventListener("pointercancel", endDrag);
    addModal.addEventListener("pointerleave", () => { stopHold(); });
  })();

  $("#btnNet").onclick = () => openAdd();
  addMask.onclick = closeAdd;
  $("#addCancel").onclick = closeAdd;
  $("#addClear").onclick = () => {
    addName.value = "";
    addUrl.value = "";
    addUrl.focus();
  };
  $("#addSave").onclick = () => {
    const u = addUrl.value.trim();
    const n = addName.value.trim();
    if (!u) return toast("请先填写链接");
    importNetUrl(u, n);
  };
  addUrl.addEventListener("keydown", (e) => { if (e.key === "Enter") $("#addSave").click(); });
  addName.addEventListener("keydown", (e) => { if (e.key === "Enter") addUrl.focus(); });

  // 左上角文件夹：只把文件路径填进「链接」，要不要加由「保存」决定
  $("#addPick").onclick = async () => {
    const api = window.pywebview && window.pywebview.api;
    if (!api || !api.choose_files) return toast("当前环境不支持选文件");
    const r = await api.choose_files().catch(() => null);
    if (!r || r.cancel) return;
    const fp = (r.paths && r.paths[0]) || "";
    if (!fp) return toast("没拿到文件路径");
    addUrl.value = fp;
    if (!addName.value.trim() && r.name) addName.value = r.name;
    toast("已选好文件，点「保存」添加");
    addName.focus();
  };

  function isLocalPath(s) {
    return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s) || (/^\//.test(s) && !/^\/api\//.test(s));
  }

  /* 统一走 /api/source：m3u / m3u8 / TVBox 通用 txt / TVBox、FongMi、OK影视、影视仓 的 json 配置 */
  async function importNetUrl(rawUrl, preferName) {
    const u = String(rawUrl || "").trim();
    const name0 = String(preferName || "").trim();
    if (!u) return toast("请先填写链接或选择文件");
    const local = isLocalPath(u);
    if (!local && !/^https?:\/\//i.test(u)) return toast("链接要以 http:// 或 https:// 开头");

    toast("正在读取直播源…");
    let d = null;
    try {
      d = await fetch(
        "/api/source?u=" + encodeURIComponent(u) + "&name=" + encodeURIComponent(name0)
      ).then((r) => r.json());
    } catch (e) { d = null; }
    if (!d) return toast("读取失败，检查网络或链接", 3000);

    let chans = (d.channels || []).filter((c) => c && c.url);
    if (!chans.length) return toast(d.error || "这个源里没有可用的直播频道", 3200);

    const src = local ? "file:" + u : u;
    const srcName = name0 || d.name || (local ? "本地文件" : u);
    chans.forEach((c) => {
      if (!c.group || c.group === "未分组") c.group = d.kind === "tvbox" ? (c.srcName || srcName) : "网络导入";
    });

    const list = netChannels();
    let add = 0;
    chans.forEach((c) => {
      if (list.some((x) => x.url === c.url)) return;
      const item = {
        name: c.name, logo: c.logo || "", group: c.group || "网络导入",
        url: c.url, src, srcName,
      };
      if (c.headers && Object.keys(c.headers).length) item.headers = c.headers;
      if (c.alts && c.alts.length) item.alts = c.alts;
      list.push(item);
      add++;
    });
    saveNetChannels(list);
    renderNetList();
    await reloadChannels();
    const skipped = d.skipped || 0;
    const tail = skipped ? `，跳过 ${skipped} 个组播/私有协议` : "";
    toast(add ? `已添加 ${add} 个频道${tail}` : "这些频道已经在列表里了", 3000);
    closeAdd();
  }

  // 「换源」：每点一次切到本频道的下一个源，到最后一条再回到源1
  $("#btnRetry").onclick = () => {
    const ch = state.current;
    if (!ch) return;
    const list = ch.sources || [];
    if (list.length < 2) {
      toast(`「${ch.name}」只有 1 个源，换不了`, 2200);
      return;
    }
    const next = (state.srcIdx + 1) % list.length;
    toast("换源：" + ch.name + " 源" + (next + 1), 1500);
    state.tried = new Set();
    state.hopCount = 0;
    play(ch, true, next);
  };
  /* 全屏：优先走 Electron 原生铺满（透明无边框窗口用系统全屏会失败/闪退） */
  function setFsUI(on) {
    document.body.classList.toggle("is-fs", !!on);
    document.body.classList.toggle("is-max", !!on);
  }
  async function toggleFull() {
    const api = window.pywebview && window.pywebview.api;
    if (api && api.fullscreen) {
      try {
        const on = await api.fullscreen();
        setFsUI(on);
        if (!on) { lastFit = ""; fitWindowToVideo(); }
        return;
      } catch (e) {}
    }
    if (document.fullscreenElement) document.exitFullscreen();
    else if (document.documentElement.requestFullscreen) {
      try { await document.documentElement.requestFullscreen(); setFsUI(true); } catch (e) {}
    }
  }
  $("#btnFull").onclick = () => { toggleFull(); };

  /* 全屏时铺满屏幕：按屏幕（窗口）比例等比放大，四周不留空白，超出部分裁掉 */
  function syncFullscreenClass() {
    document.body.classList.toggle("is-fs", !!document.fullscreenElement);
  }
  document.addEventListener("fullscreenchange", syncFullscreenClass);
  document.addEventListener("webkitfullscreenchange", syncFullscreenClass);
  $("#btnPip").onclick = async () => {
    try {
      if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
      await el.video.requestPictureInPicture();
      const v = el.video;
      if (v.paused) v.play().catch(() => {});
      // 画中画一出来就把主窗口收下去，别挡着桌面（1.2 秒兜底，避免画面卡住时一直不收）
      const t0 = Date.now();
      const tick = setInterval(() => {
        const shown = !v.paused && (v.readyState >= 2 || v.currentTime > 0.1);
        if (shown || Date.now() - t0 > 1200) {
          clearInterval(tick);
          winApi("minimize");
        }
      }, 120);
    } catch (e) { toast("该画面不支持画中画"); }
  };

  /* 画中画关掉（点小窗的 ✕ 或「回到页面」）就把主窗口叫回来，不用再去任务栏点 */
  el.video.addEventListener("leavepictureinpicture", () => {
    winApi("show");
  });

  document.querySelectorAll(".tab").forEach((t) => {
    t.onclick = () => {
      document.querySelectorAll(".tab").forEach((x) => x.classList.remove("active"));
      t.classList.add("active");
      state.tab = t.dataset.tab;
      // 收藏是跨源的：切到收藏就自动取消「只看某条源」
      if (state.tab === "fav" && state.srcFilter) {
        state.srcFilter = null;
        state.srcFilterName = "";
        renderNetList();
        updateFoot();
      }
      renderChannels();
    };
  });

  /* -------------------------------------------- 频道搜索 */
  const chSearch = $("#chSearch");
  const chSearchX = $("#chSearchX");
  if (chSearch) {
    chSearch.addEventListener("input", () => {
      state.q = chSearch.value.trim();
      if (chSearchX) chSearchX.classList.toggle("hidden", !state.q);
      renderChannels();
    });
    chSearch.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        chSearch.value = ""; state.q = "";
        if (chSearchX) chSearchX.classList.add("hidden");
        renderChannels();
        chSearch.blur();
      } else if (e.key === "Enter") {
        // 回车直接播第一条命中的频道
        const first = el.channels.querySelector(".ch");
        if (first) first.click();
      }
    });
    if (chSearchX) chSearchX.onclick = () => {
      chSearch.value = ""; state.q = "";
      chSearchX.classList.add("hidden");
      renderChannels();
      chSearch.focus();
    };
  }

  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    const v = el.video;
    if (e.code === "Space") { e.preventDefault(); v.paused ? v.play() : v.pause(); }
    else if (e.key === "f" || e.key === "F") $("#btnFull").click();
    else if (e.key === "m" || e.key === "M") setMuted(!v.muted);
    else if (e.key === "ArrowUp") { e.preventDefault(); nudgeVol(0.1); }
    else if (e.key === "ArrowDown") { e.preventDefault(); nudgeVol(-0.1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); stepChannel(-1); }
    else if (e.key === "ArrowRight") { e.preventDefault(); stepChannel(1); }
  });

  /* -------------------------------------------- 静音 */
  function setMuted(m) {
    el.video.muted = m;
    const b = $("#btnMute");
    if (b) b.querySelector("use").setAttribute("href", m ? "#i-mute" : "#i-vol");
    if (b) b.title = m ? "取消静音（M）" : "静音（M）";
    const mt = $("#muteTxt");
    if (mt) mt.textContent = m ? "取消静音" : "静音";
    if (typeof syncVol === "function") syncVol();
  }
  $("#btnMute").onclick = () => setMuted(!el.video.muted);

  /* -------------------------------------------- 播放 / 上下频道 */
  function syncPlayBtn() {
    const paused = el.video.paused;
    el.playIcon.setAttribute("href", paused ? "#i-play" : "#i-pause");
    el.playTxt.textContent = paused ? "播放" : "暂停";
  }

  $("#btnPlay").onclick = () => {
    if (!state.current) { setPanel("channels"); return; }
    if (el.video.paused) el.video.play().catch(() => {});
    else el.video.pause();
  };
  el.video.addEventListener("play", syncPlayBtn);
  el.video.addEventListener("pause", syncPlayBtn);

  function stepChannel(dir) {
    const list = sortedVisible();
    if (!list.length) { toast("当前没有直播源"); setPanel("settings"); return; }
    let i = list.findIndex((c) => state.current && channelKey(c.name) === channelKey(state.current.name));
    if (i < 0) i = dir > 0 ? -1 : 0;
    const next = list[(i + dir + list.length) % list.length];
    if (next) play(next);
    toast(next ? next.name : "", 1400);
    focusCurrentInList();
  }
  $("#btnPrev").onclick = () => stepChannel(-1);
  $("#btnNext").onclick = () => stepChannel(1);

  /* -------------------------------------------- 音量 */
  function syncVol() {
    const v = el.video;
    const pct = Math.round((v.muted ? 0 : v.volume) * 100);
    if (el.vol) {
      el.vol.value = v.muted ? 0 : v.volume;
      el.vol.style.setProperty("--p", pct + "%");
    }
    if (el.volPct) el.volPct.textContent = pct;
    if (el.btnMute) el.btnMute.title = v.muted ? "取消静音（M）" : "静音（M）";
  }
  if (el.vol) {
    el.vol.oninput = () => {
      el.video.muted = false;
      el.video.volume = Number(el.vol.value);
      setMuted(false);
      syncVol();
    };
  }
  // 没有滑杆了：滚轮与上下键调音量，并弹一下百分比
  function nudgeVol(d) {
    const v = el.video;
    v.muted = false;
    v.volume = Math.max(0, Math.min(1, v.volume + d));
    setMuted(false);
    syncVol();
    toast("音量 " + Math.round(v.volume * 100) + "%", 900);
  }
  document.addEventListener("wheel", (e) => {
    if (panel) return;
    const bar = $("#ctrlbar");
    if (bar && bar.contains(e.target)) return;
    if (!state.current) return;
    e.preventDefault();
    nudgeVol(e.deltaY > 0 ? -0.04 : 0.04);
  }, { passive: false });
  el.video.addEventListener("volumechange", syncVol);
  syncVol();

  /* -------------------------------------------- 两个独立抽屉：频道 / 设置 */
  let panel = null;
  function setPanel(p) {
    const prevPanel = panel;
    panel = (p === "channels" || p === "settings") ? p : null;
    document.body.classList.toggle("show-ch", panel === "channels");
    document.body.classList.toggle("show-set", panel === "settings");
    // 打开频道抽屉：直接把正在播的那个台滚到眼前（抽屉有滑入动画，分两次定位更稳）
    if (panel === "channels" && prevPanel !== "channels") {
      focusCurrentInList(80);
      focusCurrentInList(340);
    }
  }
  function togglePanel(p) { setPanel(panel === p ? null : p); }
  $("#btnChannels") && ($("#btnChannels").onclick = () => togglePanel("channels"));
  $("#btnSettings").onclick = () => togglePanel("settings");
  document.querySelectorAll(".dw-close").forEach((b) => (b.onclick = () => setPanel(null)));
  el.scrim.onclick = () => setPanel(null);

  /* -------------------------------------------- 窗口按钮 */
  function winApi(name, ...args) {
    const api = window.pywebview && window.pywebview.api;
    if (api && api[name]) { try { api[name](...args); } catch (e) {} return true; }
    return false;
  }
  $("#btnMin") && ($("#btnMin").onclick = () => winApi("minimize"));
  $("#btnWinClose").onclick = () => { if (!winApi("close")) window.close(); };

  // 最大化 / 全屏时去掉窗口圆角（贴边铺满）
  const apiWS = window.pywebview && window.pywebview.api;
  if (apiWS && apiWS.win_state) {
    apiWS.win_state(s => {
      const fs = !!(s && s.fullscreen) || !!document.fullscreenElement;
      document.body.classList.toggle("is-max", !!(s && (s.maximized || s.fullscreen)));
      document.body.classList.toggle("is-fs", fs);
    });
  }

  // 拖动区：顶部窄条 + 控制条空白处（拖动条、信息块、手柄），双击切换全屏
  function bindDrag(node) {
    if (!node) return;
    if (window.__ELECTRON__) return;   // Electron 用原生窗口拖动，不再自己算坐标
    node.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest("button, input, select")) return;
      e.preventDefault();
      winApi("start_drag");
    });
    node.addEventListener("dblclick", (e) => {
      if (e.target.closest("button, input, select")) return;
      $("#btnFull").click();
    });
  }
  bindDrag(document.querySelector(".drag-region"));
  bindDrag(document.querySelector(".grip"));
  bindDrag(document.querySelector("#ctrlbar .grow"));
  // 整块画面区域（视频、未播放提示层、加载层、顶部窄条）按住左键都能拖窗口，
  // 不再只有顶上那一条边缘能拖
  bindDrag(document.querySelector("#stage"));
  const bar = $("#ctrlbar");
  if (bar) {
    bar.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest("button, input, select, .vol-wrap")) return;
      e.preventDefault();
      e.stopPropagation();      // 别让画面层的拖动再触发一次
      winApi("start_drag");
    });
    bar.addEventListener("dblclick", (e) => {
      if (e.target.closest("button, input, select, .vol-wrap")) return;
      $("#btnFull").click();
    });
  }

  // 四边/四角拖动缩放
  document.querySelectorAll(".rz").forEach((z) => {
    z.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      winApi("start_resize", z.dataset.edge);
    });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (addOpen()) { closeAdd(); return; }
      if (panel) { setPanel(null); return; }
      // 全屏状态按 Esc 退出全屏
      if (document.body.classList.contains("is-fs")) toggleFull();
    }
  });

  /* -------------------------------------------- 播放时自动收起界面 */
  let idleTimer = null;
  function wake() {
    document.body.classList.remove("idle");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (!el.video.paused && state.current &&
          !panel)
        document.body.classList.add("idle");
    }, 2800);
  }
  ["pointermove", "pointerdown", "keydown", "wheel"].forEach((ev) =>
    document.addEventListener(ev, wake, { passive: true }));
  document.addEventListener("pointerleave", () => { if (!el.video.paused) document.body.classList.add("idle"); });
  wake();

  /* -------------------------------------------- 玻璃：高光跟手 */
  // 指针在按钮/卡片上移动时，把相对坐标写进 --mx/--my，CSS 用它们画一块镜面反光
  document.addEventListener("pointermove", (e) => {
    const t = e.target.closest(".cbtn, .btn, .ch, .list li, .tab");
    if (!t) return;
    const r = t.getBoundingClientRect();
    t.style.setProperty("--mx", ((e.clientX - r.left) / r.width * 100).toFixed(1) + "%");
    t.style.setProperty("--my", ((e.clientY - r.top) / r.height * 100).toFixed(1) + "%");
  }, { passive: true });

  /* -------------------------------------------- 启动 */
  // Mica 背景：取当前桌面壁纸做模糊底色，取不到则用纯色渐变兜底
  if (!window.__ELECTRON__) document.documentElement.style.setProperty("--wall", 'url("/api/wallpaper")');

  loadUD().then(() => loadCompat()).then(() => loadState()).then(() => {
    // 启动即续播上次的频道（优先用磁盘记录，其次 localStorage 兜底）
    let last = null;
    try { last = UD.last || JSON.parse(localStorage.getItem("last") || "null"); } catch (e) { last = UD.last || null; }
    if (last && last.url) {
      // 上次播的地址可能只是某个频道的某个源，找回这个频道并定位到那个源
      const merged = mergeChannels(state.channels);
      const hit = merged.find((m) => m.sources.some((s) => s.url === last.url));
      if (hit) {
        const idx = hit.sources.findIndex((s) => s.url === last.url);
        setStatus("续播上次：" + hit.name);
        setTimeout(() => { try { play(hit, true, idx); } catch (e) {} }, 350);
      } else if (/^https?:/i.test(last.url)) {
        // 频道已不在列表里（源被删了），还是按单条地址补播
        const only = { name: last.name || "上次的频道", logo: last.logo || "", group: last.group || "",
          sources: [{ url: last.url, headers: null }] };
        only.url = last.url;
        setTimeout(() => { try { play(only, true); } catch (e) {} }, 350);
      }
    }
  });
})();

