/* 音量剪辑器 v3：剪映式时间线（视频轨 + 音频轨），三步引导 */
(() => {
  const $ = (id) => document.getElementById(id);
  const cv = $('tl'), ctx = cv.getContext('2d');
  const body = $('tlBody'), tip = $('tlTip');
  const video = $('video'), welcome = $('welcome');

  /* ---------------- 常量与状态 ---------------- */
  const GUTTER = 92, RULER = 22, VID0 = 26, VID1 = 80, GAP = 10;
  const S = {
    path: '', duration: 0, params: null, segments: [], forced: [], ref: -30,
    selIdx: -1, loop: false, undo: [], busy: false,
    drag: { on: false, x0: 0, v0: 0, moved: false, t0: 0 }
  };
  const V = { s: 0, e: 10 };
  let currentJob = '';   // 正在轮询的导出任务，供「取消导出」使用
  let detail = null, detailKey = '';
  let overData = null;

  const fmt = (t) => {
    if (!isFinite(t)) t = 0;
    const m = Math.floor(t / 60), s = Math.floor(t % 60), f = Math.floor((t % 1) * 1000);
    return `${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(f).padStart(3,'0')}`;
  };
  const short = (t) => {
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    return m ? `${m}:${String(s).padStart(2,'0')}` : `${s}s`;
  };
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const clampView = () => {
    const d = Math.max(0.05, S.duration || 10);
    let w = Math.min(V.e - V.s, d);
    w = Math.max(w, Math.min(d, 0.04));
    V.s = Math.max(0, Math.min(Math.max(0, d - w), V.s));
    V.e = V.s + w;
  };
  const msPerPx = () => (V.e - V.s) * 1000 / Math.max(1, body.clientWidth - GUTTER);

  async function api(url, opts) {
    const r = await fetch(url, opts);
    const j = await r.json().catch(() => ({ ok: false, error: '响应解析失败' }));
    if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
    return j;
  }

  /* ---------------- 参数 ---------------- */
  const PRESETS = {
    light:  { delta_db: 15, min_silence_ms: 500, pre_keep_ms: 250, post_keep_ms: 300 },
    normal: { delta_db: 20, min_silence_ms: 300, pre_keep_ms: 200, post_keep_ms: 250 },
    hard:   { delta_db: 30, min_silence_ms: 180, pre_keep_ms: 100, post_keep_ms: 120 }
  };
  function readParams() {
    return {
      mode: $('mode').value,
      delta_db: +$('delta').value,
      threshold_db: +$('thr').value,
      min_silence_ms: +$('minSilence').value,
      pre_keep_ms: +$('preKeep').value,
      post_keep_ms: +$('postKeep').value,
      min_cut_ms: +$('minCut').value,
      min_keep_ms: +$('minKeep').value,
      forced_keep: S.forced.slice()
    };
  }
  function syncExplain() {
    const d = +$('delta').value;
    $('deltaExplain').textContent = `比人声响度低 ${d} dB 以上就算"安静"`;
    $('deltaRange').value = String(Math.min(45, Math.max(6, d)));
  }
  function applyPreset(name) {
    const p = PRESETS[name]; if (!p) return;
    $('mode').value = 'relative'; $('rowThr').hidden = true;
    $('delta').value = p.delta_db;
    $('minSilence').value = p.min_silence_ms;
    $('preKeep').value = p.pre_keep_ms;
    $('postKeep').value = p.post_keep_ms;
    document.querySelectorAll('.presets .chip').forEach(b => b.classList.toggle('active', b.dataset.preset === name));
    syncExplain();
    scheduleAnalyze();
  }

  /* ---------------- 分析 ---------------- */
  let timer = 0;
  function scheduleAnalyze() {
    clearTimeout(timer);
    setLeft('参数已改，重新分析中…');
    timer = setTimeout(() => doAnalyze(false), 380);
  }

  async function doAnalyze(resetForced) {
    if (!S.path || S.busy) return;
    S.busy = true;
    $('autoCut').disabled = true;
    setLeft('正在分析音量…');
    try {
      if (resetForced) { S.forced = []; S.undo = []; }
      S.params = readParams();
      const prev = S.duration;
      const res = await api('/api/analyze', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: S.path, params: S.params })
      });
      S.duration = res.duration || video.duration || 0;
      S.segments = res.segments || [];
      S.ref = res.ref_db ?? -30;
      $('export').disabled = !S.segments.length;
      if (!prev) { V.s = 0; V.e = S.duration || 1; }
      clampView();
      renderAll();
      const del = S.segments.filter(s => s.kind === 'delete');
      const delSec = del.reduce((a, s) => a + (s.end - s.start), 0);
      if (del.length) {
        setHint(`已找出 ${del.length} 段安静片段，共 ${delSec.toFixed(2)}s —— 红色部分导出时会消失，双击可救回`);
        setLeft(`分析完成 · ${del.length} 段待删`);
      } else {
        setHint('没找到需要删除的安静片段，可以调高「删除多安静的片段」再试');
        setLeft('分析完成 · 无需删除');
      }
      fetchDetail();
    } catch (e) {
      // 只给一句人话，不把解码日志糊在时间线顶上
      const msg = (e.message || '').replace(/^音频解码失败[：:]*/, '').slice(0, 60);
      setLeft('分析失败：' + msg);
      setHint('换个带音轨的视频试试');
    } finally {
      S.busy = false;
      $('autoCut').disabled = false;
    }
  }

  const setLeft = (t) => { $('stLeft').textContent = t; };
  let lastHint = '';
  const setHint = (t) => { lastHint = t; $('hint').textContent = t; };
  // 首次播放要等解码器起转（约 1 秒），这段时间给个提示，避免用户以为点了没反应
  const playWithHint = () => {
    if (!S.path) return;
    if (video.readyState < 3 && video.paused) $('hint').textContent = '缓冲中…';
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  };

  /* ---------------- 波形数据 ---------------- */
  const pointsFor = () => Math.max(300, Math.min(6000, (body.clientWidth - GUTTER) * 1.5 | 0));

  async function fetchOver() {
    if (!S.path) return;
    try {
      overData = await api(`/api/wave?path=${encodeURIComponent(S.path)}&start=0&end=${Math.max(0.2, S.duration)}&points=${pointsFor()}`);
      draw();
    } catch (_) {}
  }
  async function fetchDetail() {
    if (!S.path) return;
    const key = `${V.s.toFixed(3)}-${V.e.toFixed(3)}-${body.clientWidth}`;
    if (key === detailKey && detail) return;
    try {
      const d = await api(`/api/wave?path=${encodeURIComponent(S.path)}&start=${V.s}&end=${V.e}&points=${pointsFor()}`);
      detail = d; detailKey = key; draw();
      $('zoomInfo').textContent = `${msPerPx().toFixed(2)} ms/px`;
    } catch (_) {}
  }

  /* ---------------- 绘制 ---------------- */
  function resize() {
    const r = body.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = Math.max(1, Math.round(r.width * dpr));
    cv.height = Math.max(1, Math.round(r.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  const X = (t) => GUTTER + (t - V.s) / (V.e - V.s) * (body.clientWidth - GUTTER);
  const T = (x) => V.s + (x - GUTTER) / Math.max(1, body.clientWidth - GUTTER) * (V.e - V.s);

  function segAt(t) {
    for (const s of S.segments) if (t >= s.start && t < s.end) return s;
    return S.segments.length && t >= S.duration - 1e-6 ? S.segments[S.segments.length - 1] : null;
  }

  function draw() {
    const W = body.clientWidth, H = body.clientHeight;
    if (!W || !H) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    // 背景
    ctx.fillStyle = '#17171b'; ctx.fillRect(0, 0, W, H);

    // 音频轨保持固定高度，下面留空，跟剪映一样从顶部往下堆轨道
    const aud0 = VID1 + GAP, aud1 = Math.max(aud0 + 72, H - 10);

    // 轨道底色
    ctx.fillStyle = '#1a1a20';
    ctx.fillRect(GUTTER, VID0 - 6, W - GUTTER, VID1 - VID0 + 12);
    ctx.fillRect(GUTTER, aud0 - 6, W - GUTTER, aud1 - aud0 + 12);

    drawRuler(W);
    drawSegments(W);
    drawWave(W, aud0, aud1);
    // 两条轨道底部各压一条状态带：绿=保留、红=会删、橙=已救回，缩略图再花也一眼能扫出来
    drawStatusBars(W, aud0, aud1);
    drawPlayhead(H);
    drawGutter(H, aud0, aud1);
  }

  function drawStatusBars(W, aud0, aud1) {
    const colors = { keep: '#2ec4a6', delete: '#e3564b', forced: '#e8a33d' };
    const bar = (y, h) => {
      S.segments.forEach(s => {
        const kind = s.kind === 'delete' ? 'delete' : (s.forced ? 'forced' : 'keep');
        const x0 = Math.max(GUTTER, X(s.start)), x1 = Math.min(W, X(s.end));
        if (x1 - x0 < 0.5) return;
        // 保留段用低调一点的颜色，删除/救回更高亮，视觉上先看到要处理的地方
        ctx.globalAlpha = kind === 'keep' ? .85 : 1;
        ctx.fillStyle = colors[kind];
        ctx.fillRect(x0, y, x1 - x0 - 0.5, h);
        ctx.globalAlpha = 1;
      });
    };
    bar(VID1 + 1, 3);          // 视频轨底部
    bar(aud1 + 3, 3);          // 音频轨底部
  }

  function drawGutter(H, aud0, aud1) {
    // 左侧轨道头：底色 + 图标 + 名称，跟剪映的轨道控制区一致
    ctx.fillStyle = '#181820'; ctx.fillRect(0, 0, GUTTER, H);
    ctx.strokeStyle = '#26262e'; ctx.beginPath(); ctx.moveTo(GUTTER - .5, 0); ctx.lineTo(GUTTER - .5, H); ctx.stroke();
    const head = (label, y0, y1, ico) => {
      ctx.fillStyle = '#1f1f27';
      roundRect(8, y0 + 1, GUTTER - 16, y1 - y0 - 2, 4); ctx.fill();
      ctx.font = '11px -apple-system,sans-serif'; ctx.textAlign = 'left';
      ctx.fillStyle = '#7d7d8a'; ctx.fillText(ico, 16, (y0 + y1) / 2 + 4);
      ctx.fillStyle = '#c9c9d3'; ctx.fillText(label, 30, (y0 + y1) / 2 + 4);
    };
    head('视频', VID0, VID1, '▤');
    head('音频', aud0, aud1 - 6, '♪');
    ctx.textAlign = 'left';
  }

  function drawRuler(W) {
    ctx.fillStyle = '#181820'; ctx.fillRect(GUTTER, 0, W - GUTTER, RULER);
    const span = V.e - V.s, px = W - GUTTER;
    const steps = [0.01,0.02,0.05,0.1,0.2,0.5,1,2,5,10,15,30,60,120,300];
    let step = steps[steps.length - 1];
    for (const s of steps) { if (span / s <= Math.max(3, px / 90)) { step = s; break; } }
    ctx.font = '9.5px ui-monospace,Menlo,monospace';
    const first = Math.ceil(V.s / step) * step;
    for (let t = first; t <= V.e + 1e-9; t += step) {
      const x = Math.round(X(t)) + .5;
      ctx.strokeStyle = 'rgba(255,255,255,.09)';
      ctx.beginPath(); ctx.moveTo(x, RULER - 5); ctx.lineTo(x, VID1); ctx.stroke();
      ctx.fillStyle = '#6e6e7a';
      ctx.fillText(step < 1 ? t.toFixed(2) + 's' : short(t), x + 3, RULER - 5);
    }
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /* ---------------- 胶片缩略图 ---------------- */
  const THUMBS = new Map();        // 缩略图缓存：url -> Image
  let thumbTick = 0, thumbTimer = 0;

  function thumbFor(t) {
    // 取整到 0.2s 命中服务端缓存，减少请求
    const key = (Math.round(t * 5) / 5).toFixed(1);
    const url = '/api/thumb?path=' + encodeURIComponent(S.path) + '&t=' + key + '&w=112';
    let img = THUMBS.get(url);
    if (!img) {
      img = new Image();
      img.onload = () => {
        // 有新图到了就重绘一次（合并多次加载，最多 20fps）
        thumbTick++;
        if (!thumbTimer) thumbTimer = setTimeout(() => { thumbTimer = 0; draw(); }, 50);
      };
      // 抽帧偶尔会失败（并发 ffmpeg 互相挤），失败后延迟重试一次
      img.onerror = () => {
        const tries = (img._tries = (img._tries || 0) + 1);
        img.bad = true;
        if (tries <= 2) {
          setTimeout(() => {
            img.bad = false;
            img.src = url + '&r=' + tries;
          }, 900 * tries);
          THUMBS.delete(url);
        }
      };
      img.src = url;
      THUMBS.set(url, img);
    }
    return img;
  }

  function drawSegments(W) {
    const h = VID1 - VID0 - 2;
    S.segments.forEach((s, i) => {
      let x0 = X(s.start), x1 = X(s.end);
      if (x1 < GUTTER || x0 > W) return;
      x0 = Math.max(GUTTER, x0); x1 = Math.min(W, x1);
      if (x1 - x0 < 1) x1 = x0 + 1;
      const kind = s.kind === 'delete' ? 'delete' : (s.forced ? 'forced' : 'keep');
      const bw = x1 - x0, by = VID0, bh = h;

      ctx.save();
      roundRect(x0, by, Math.max(1.5, bw), bh, 3);
      ctx.clip();

      // 底色（缩略图没加载出来时的占位）
      ctx.fillStyle = kind === 'delete' ? '#3a2320' : kind === 'forced' ? '#3a2f1e' : '#26262e';
      ctx.fillRect(x0, by, bw, bh);

      // 胶片缩略图：按 64px 一格铺满
      if (S.path) {
        const tw = 64, n = Math.max(1, Math.ceil(bw / tw));
        for (let k = 0; k < n; k++) {
          const bx = x0 + k * tw;
          const t = T(bx + tw / 2);
          const img = thumbFor(Math.max(0, Math.min((S.duration || 1) - 0.05, t)));
          if (img && img.complete && img.naturalWidth && !img.bad) {
            const iw = tw, ih = bh, ar = img.naturalWidth / img.naturalHeight;
            let sw = iw, sh = iw / ar, sx = 0, sy = (ih - sh) / 2;
            if (sh < ih) { sh = ih; sw = ih * ar; sx = (iw - sw) / 2; sy = 0; }
            ctx.drawImage(img, bx + sx, by + sy, sw, sh);
          }
        }
      }

      // 删除段：整体压红 + 斜纹，一眼看出会消失
      if (kind === 'delete') {
        ctx.fillStyle = 'rgba(196,52,42,.72)'; ctx.fillRect(x0, by, bw, bh);
        ctx.strokeStyle = 'rgba(255,255,255,.18)'; ctx.lineWidth = 1;
        for (let x = x0 - bh; x < x1 + bh; x += 8) {
          ctx.beginPath(); ctx.moveTo(x, by + bh); ctx.lineTo(x + bh, by); ctx.stroke();
        }
      } else if (kind === 'forced') {
        ctx.fillStyle = 'rgba(214,140,42,.42)'; ctx.fillRect(x0, by, bw, bh);
      }
      ctx.restore();

      // 边框：删除=红，救回=橙，保留=深灰；选中=蓝
      ctx.lineWidth = i === S.selIdx ? 2 : 1;
      ctx.strokeStyle = i === S.selIdx ? '#4b8cf5'
        : kind === 'delete' ? '#e3564b' : kind === 'forced' ? '#e8a33d' : 'rgba(46,196,166,.7)';
      roundRect(x0 + .5, by + .5, Math.max(1, bw - 1), bh - 1, 3);
      ctx.stroke();

      // 块内文字：左上角小标签
      const w = bw;
      if (w > 40) {
        ctx.save();
        ctx.beginPath(); ctx.rect(x0 + 3, by, w - 6, bh); ctx.clip();
        ctx.font = '10px -apple-system,sans-serif';
        const dur = (s.end - s.start).toFixed(2) + 's';
        const full = kind === 'delete' ? `删除 ${dur}` : kind === 'forced' ? `已救回 ${dur}` : dur;
        const cands = kind === 'delete' ? [full, `删 ${dur}`, dur, '']
          : kind === 'forced' ? [full, `救 ${dur}`, dur, ''] : [full, ''];
        const label = cands.find(t => ctx.measureText(t).width <= w - 12) ?? '';
        if (label) {
          const tw2 = ctx.measureText(label).width;
          ctx.fillStyle = 'rgba(0,0,0,.45)';
          roundRect(x0 + 5, by + 5, tw2 + 10, 15, 3); ctx.fill();
          ctx.fillStyle = '#fff';
          ctx.fillText(label, x0 + 10, by + 16);
        }
        ctx.restore();
      }
    });
    // 轨道分隔线
    ctx.strokeStyle = '#232329';
    [VID0 - 6.5, VID1 + 6.5].forEach(y => {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
    });
  }

  function drawWave(W, aud0, aud1) {
    const data = (S.drag.on && overData) ? overData : (detail || overData);
    const mid = (aud0 + aud1) / 2, amp = (aud1 - aud0) / 2 - 6;
    const L = GUTTER, R = W - 1;

    // 音频轨道底：一条干净的深色胶带，不画花哨网格（对齐剪映的纯色音频轨）
    ctx.fillStyle = '#1d1f24';
    ctx.fillRect(L, aud0 - 4, R - L, aud1 - aud0 + 8);

    const n = data && data.min ? data.min.length : 0;
    if (!n) {
      ctx.fillStyle = '#4a4a56'; ctx.font = '11px -apple-system,sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(S.path ? '波形加载中…' : '导入视频后显示音量波形', L + (R - L) / 2, mid + 4);
      ctx.textAlign = 'left';
      return;
    }

    // 逐像素算上下包络（dBFS → 振幅，做 0.7 次幂压缩，小声部分也看得见，剪映就是这种手感）
    const w0 = data.start ?? 0, w1 = data.end ?? S.duration;
    const toA = (db) => Math.pow(10, Math.max(-66, db) / 20);
    const cols = Math.max(1, Math.round(R - L));
    // 先扫一遍拿到本视窗的响度分布，用 95 分位做满幅基准，避免整段波形缩在中间一小条
    let peak = 0;
    const hist = new Float32Array(cols);
    const rawTop = new Float32Array(cols), rawBot = new Float32Array(cols);
    for (let px = 0; px < cols; px++) {
      const x = L + px;
      const ta = T(x), tb = T(x + 1);
      let i0 = Math.floor((ta - w0) / (w1 - w0) * n);
      let i1 = Math.ceil((tb - w0) / (w1 - w0) * n);
      if (i1 <= i0) i1 = i0 + 1;
      i0 = Math.max(0, Math.min(n - 1, i0)); i1 = Math.max(i0 + 1, Math.min(n, i1));
      let loDb = -120, hiDb = -120;
      for (let i = i0; i < i1; i++) {
        if (data.min[i] > loDb) loDb = data.min[i];
        if (data.max[i] > hiDb) hiDb = data.max[i];
      }
      const aUp = hiDb <= -119 ? 0 : Math.pow(toA(hiDb), .7);
      const aDn = loDb <= -119 ? 0 : Math.pow(toA(loDb), .7);
      hist[px] = Math.max(aUp, aDn);
      if (hist[px] > peak) peak = hist[px];
      rawTop[px] = aUp;
      rawBot[px] = aDn;
    }

    // 95 分位定标：让正常说话段几乎顶满轨道，同时避免偶发爆音把整体压扁
    const sorted = Array.from(hist).sort((a, b) => a - b);
    const p95 = sorted.length ? sorted[Math.floor(sorted.length * 0.95)] : 0;
    const ref = Math.max(p95, peak * 0.55, 0.06);
    const gain = 1 / ref;
    for (let px = 0; px < cols; px++) {
      rawTop[px] = mid - Math.min(1, rawTop[px] * gain) * amp;
      rawBot[px] = mid + Math.min(1, rawBot[px] * gain) * amp;
    }

    // 3 点平滑：去掉 1px 尖刺，贴近剪映那种圆润连续的包络
    const top = new Float32Array(cols), bot = new Float32Array(cols);
    for (let px = 0; px < cols; px++) {
      const a = rawTop[Math.max(0, px - 1)], b = rawTop[px], c = rawTop[Math.min(cols - 1, px + 1)];
      const d = rawBot[Math.max(0, px - 1)], e = rawBot[px], f = rawBot[Math.min(cols - 1, px + 1)];
      top[px] = (a + 2 * b + c) / 4;
      bot[px] = (d + 2 * e + f) / 4;
    }

    // 包络区域：上沿从左到右、下沿从右到左，收成一个闭合多边形
    const area = () => {
      ctx.beginPath();
      ctx.moveTo(L, top[0]);
      for (let px = 1; px < cols; px++) ctx.lineTo(L + px, top[px]);
      for (let px = cols - 1; px >= 0; px--) ctx.lineTo(L + px, bot[px]);
      ctx.closePath();
    };

    // 主体填充：剪映的蓝青色，上端亮、下端略沉，中间更实
    ctx.save();
    area();
    const g = ctx.createLinearGradient(0, aud0, 0, aud1);
    g.addColorStop(0, '#7fe3ff');
    g.addColorStop(.28, '#4ec8f5');
    g.addColorStop(.5, '#38b3ea');
    g.addColorStop(.72, '#4ec8f5');
    g.addColorStop(1, '#7fe3ff');
    ctx.fillStyle = g;
    ctx.fill();
    ctx.restore();

    // 中缝：一条极淡的亮线，让镜像感更清楚
    ctx.strokeStyle = 'rgba(225,250,255,.22)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(L, Math.round(mid) + .5); ctx.lineTo(R, Math.round(mid) + .5); ctx.stroke();

    // 上下沿描边：亮边只给上沿，下沿用同色系加深，剪映那种有厚度的观感
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(L, top[0]);
    for (let px = 1; px < cols; px++) ctx.lineTo(L + px, top[px]);
    ctx.strokeStyle = 'rgba(200,245,255,.75)'; ctx.lineWidth = 1; ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(L, bot[0]);
    for (let px = 1; px < cols; px++) ctx.lineTo(L + px, bot[px]);
    ctx.strokeStyle = 'rgba(28,140,190,.9)'; ctx.lineWidth = 1; ctx.stroke();
    ctx.restore();

    // 将删除 / 已救回区段染色，和视频轨颜色对应
    const zones = [
      ['delete', 'rgba(231,76,60,.62)', 'rgba(231,76,60,.22)'],
      ['forced', 'rgba(240,170,60,.58)', 'rgba(240,170,60,.22)']
    ];
    zones.forEach(([kind, color, band]) => {
      S.segments.filter(seg => (kind === 'delete' ? seg.kind === 'delete' : (seg.kind !== 'delete' && seg.forced)))
        .forEach(seg => {
          const x0 = Math.max(L, X(seg.start)), x1 = Math.min(R, X(seg.end));
          if (x1 - x0 < 0.5) return;
          // 整轨淡色带：静音段波形几乎为零，光染包络看不出来
          ctx.fillStyle = band;
          ctx.fillRect(x0, aud0 - 4, x1 - x0, aud1 - aud0 + 8);
          ctx.save();
          ctx.beginPath(); ctx.rect(x0, aud0 - 2, x1 - x0, aud1 - aud0 + 4); ctx.clip();
          area();
          ctx.fillStyle = color; ctx.fill();
          ctx.restore();
        });
    });

    // 微弱的秒级竖线，跟标尺对齐，给个编辑器的参照
    ctx.strokeStyle = 'rgba(255,255,255,.05)'; ctx.lineWidth = 1;
    const span = V.e - V.s;
    const stepPx = span > 40 ? 10 : span > 10 ? 2 : span > 2 ? 1 : 0;
    if (stepPx) {
      for (let t = Math.ceil(V.s / stepPx) * stepPx; t <= V.e; t += stepPx) {
        const x = Math.round(X(t)) + .5;
        if (x <= L || x >= R) continue;
        ctx.beginPath(); ctx.moveTo(x, aud0 - 2); ctx.lineTo(x, aud1 + 2); ctx.stroke();
      }
    }

  }

  function drawPlayhead(H) {
    const t = video.currentTime || 0;
    if (t < V.s || t > V.e) return;
    const x = Math.round(X(t)) + .5;
    ctx.strokeStyle = '#f2f5f9'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
    ctx.fillStyle = '#f2f5f9';
    ctx.beginPath(); ctx.moveTo(x - 4, 0); ctx.lineTo(x + 4, 0); ctx.lineTo(x, 5); ctx.fill();
  }

  /* ---------------- 选中与救回 ---------------- */
  function renderAll() {
    renderClipCard();
    renderStats();
    renderMedia();
    renderSegList();
    draw();
    updateTime();
  }

  // 左侧素材卡：文件名、时长、封面帧
  function renderMedia() {
    const card = $('mediaCard');
    if (!S.path) { card.hidden = true; $('projName').textContent = '未导入素材'; return; }
    card.hidden = false;
    const name = S.path.split('/').pop();
    $('projName').textContent = name;
    $('mname').textContent = name;
    $('mmeta').textContent = (S.duration ? fmt(S.duration) : '--') + ' · ' + (S.segments.length ? S.segments.length + ' 段' : '分析中…');
    const cover = '/api/thumb?path=' + encodeURIComponent(S.path) + '&t=1.0&w=420';
    if ($('mthumb').dataset.src !== cover) {
      $('mthumb').dataset.src = cover;
      $('mthumb').style.backgroundImage = 'url("' + cover + '")';
    }
  }

  // 左侧待删除片段清单：点一条就选中并跳过去
  function renderSegList() {
    const ul = $('segList');
    const dels = S.segments.filter(s => s.kind === 'delete');
    const sum = dels.reduce((a, s) => a + (s.end - s.start), 0);
    $('delCount').textContent = dels.length;
    $('delSum').textContent = dels.length ? '共 ' + sum.toFixed(2) + 's' : '';
    const rows = S.segments.map((s, i) => ({ s, i })).filter(o => o.s.kind === 'delete' || o.s.forced);
    if (!rows.length) {
      ul.innerHTML = '<li class="empty">' + (S.path ? '没有需要删除的片段' : '导入后可在这里看到待删除片段') + '</li>';
      return;
    }
    ul.innerHTML = rows.map(({ s, i }) => {
      const forced = s.forced;
      const cls = i === S.selIdx ? ' class="on"' : '';
      const color = forced ? '#e8a33d' : '#e3564b';
      const tag = forced ? '已救回' : '删除';
      return `<li data-i="${i}"${cls}><span class="dot" style="background:${color}"></span>` +
        `<span>${tag} ${fmt(s.start)}</span><span class="t mono">${(s.end - s.start).toFixed(2)}s</span></li>`;
    }).join('');
  }

  function renderClipCard() {
    const seg = S.segments[S.selIdx];
    const card = $('clipCard');
    if (!seg) { card.hidden = true; return; }
    card.hidden = false;
    const kind = seg.kind === 'delete' ? 'delete' : (seg.forced ? 'forced' : 'keep');
    const pill = $('clipKind');
    pill.className = 'pill ' + kind;
    pill.textContent = kind === 'delete' ? '将被删除' : kind === 'forced' ? '已救回' : '保留';
    $('clipRange').textContent = `${fmt(seg.start)} → ${fmt(seg.end)}　${(seg.end - seg.start).toFixed(2)}s`;
    $('btnKeep').textContent = kind === 'delete' ? '保留这一段' : (kind === 'forced' ? '取消救回' : '改为删除');
    $('btnKeep').disabled = kind === 'keep';
  }

  function renderStats() {
    if (!S.duration) {
      $('statTotal').textContent = $('statKeep').textContent = $('statDel').textContent = '--';
      return;
    }
    const keep = S.segments.filter(s => s.kind !== 'delete').reduce((a, s) => a + (s.end - s.start), 0);
    const del = Math.max(0, S.duration - keep);
    $('statTotal').textContent = fmt(S.duration);
    $('statKeep').textContent = fmt(keep);
    $('statDel').textContent = del > 0 ? '-' + fmt(del) : '0';
  }

  function selectSeg(seg, seek) {
    S.selIdx = seg ? S.segments.indexOf(seg) : -1;
    if (seg && seek) video.currentTime = seg.start + 0.001;
    renderClipCard(); renderSegList(); draw();
  }

  async function toggleForced(idx) {
    const seg = S.segments[idx];
    if (!seg) return;
    const mid = (seg.start + seg.end) / 2;
    S.undo.push(S.forced.slice());
    if (S.undo.length > 40) S.undo.shift();
    const hit = S.forced.findIndex(([a, b]) => mid >= a - 1e-3 && mid <= b + 1e-3);
    if (hit >= 0) S.forced = S.forced.filter((_, i) => i !== hit);
    else if (seg.kind === 'delete') S.forced = S.forced.concat([[r3(seg.start), r3(seg.end)]]);
    else return;
    await doAnalyze(false);
    let best = -1, bd = 1e9;
    S.segments.forEach((s, i) => {
      const d = Math.abs((s.start + s.end) / 2 - mid);
      if (d < bd) { bd = d; best = i; }
    });
    S.selIdx = best; renderAll();
    setLeft(hit >= 0 ? '已恢复自动判定' : '已救回 1 段');
  }

  function undo() {
    if (!S.undo.length) { setLeft('没有可撤销的操作'); return; }
    S.forced = S.undo.pop();
    doAnalyze(false).then(() => setLeft('已撤销'));
  }

  /* ---------------- 缩放/平移 ---------------- */
  function zoom(f, anchor) {
    const d = Math.max(0.05, S.duration || 10);
    const at = anchor == null ? (V.s + V.e) / 2 : anchor;
    const w0 = V.e - V.s;
    const w = Math.max(0.02, Math.min(d, w0 * f));
    const k = (at - V.s) / w0;
    V.s = at - k * w; V.e = V.s + w;
    clampView();
    detail = null; detailKey = '';
    draw(); fetchDetail();
  }
  function panTo(v0) {
    const d = Math.max(0.05, S.duration || 10);
    const w = V.e - V.s;
    V.s = Math.max(0, Math.min(Math.max(0, d - w), v0));
    V.e = V.s + w;
    draw();
  }

  /* ---------------- 指针 ---------------- */
  cv.addEventListener('pointerdown', (e) => {
    if (!S.path) return;
    try { cv.setPointerCapture(e.pointerId); } catch (_) {}
    const r = cv.getBoundingClientRect();
    S.drag = { on: true, x0: e.clientX - r.left, v0: V.s, moved: false, t0: performance.now() };
  });

  cv.addEventListener('pointermove', (e) => {
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    if (S.drag.on) {
      const dx = x - S.drag.x0;
      if (Math.abs(dx) > 3) S.drag.moved = true;
      if (S.drag.moved) {
        const perPx = (V.e - V.s) / Math.max(1, body.clientWidth - GUTTER);
        panTo(S.drag.v0 - dx * perPx);
      }
      return;
    }
    // tooltip
    if (x > GUTTER && S.segments.length) {
      const t = T(x), seg = segAt(t);
      if (seg) {
        const kind = seg.kind === 'delete' ? '将删除' : (seg.forced ? '已救回' : '保留');
        tip.textContent = `${fmt(t)} · ${kind} · ${(seg.end - seg.start).toFixed(2)}s`;
        tip.style.left = x + 'px'; tip.style.top = (y < 0 ? 0 : y) + 'px';
        tip.classList.add('show');
      } else tip.classList.remove('show');
      cv.style.cursor = S.drag.on ? 'grabbing' : (y < VID1 ? 'pointer' : 'crosshair');
    } else tip.classList.remove('show');
  });

  cv.addEventListener('pointerup', (e) => {
    if (!S.drag.on) return;
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const clicked = !S.drag.moved && performance.now() - S.drag.t0 < 400;
    S.drag.on = false;
    detail = null; detailKey = ''; fetchDetail();
    if (!clicked || x < GUTTER) return;
    const t = Math.max(0, Math.min(S.duration, T(x)));
    const seg = segAt(t);
    if (seg) selectSeg(seg, false);
    video.currentTime = t;
    updateTime();
  });

  cv.addEventListener('pointercancel', () => { S.drag.on = false; });
  cv.addEventListener('pointerleave', () => { if (!S.drag.on) tip.classList.remove('show'); });

  cv.addEventListener('dblclick', (e) => {
    if (!S.segments.length) return;
    const r = cv.getBoundingClientRect(), x = e.clientX - r.left;
    if (x < GUTTER) return;
    const seg = segAt(T(x));
    if (seg) toggleForced(S.segments.indexOf(seg));
  });

  cv.addEventListener('wheel', (e) => {
    if (!S.path) return;
    e.preventDefault();
    const r = cv.getBoundingClientRect();
    if (e.shiftKey) panTo(V.s + (e.deltaY || 0) * (V.e - V.s) / 500);
    else zoom(e.deltaY > 0 ? 1.25 : 0.8, T(e.clientX - r.left));
  }, { passive: false });

  /* ---------------- 视频 ---------------- */
  function updateTime() {
    $('curTime').textContent = fmt(video.currentTime || 0);
    $('durTime').textContent = fmt(S.duration || 0);
  }

  function loadVideo(path) {
    S.path = path;
    welcome.hidden = true;
    // 预览要能听到声音：之前为无头截图加的 muted 已经去掉，这里再兜一次
    video.muted = false;
    video.volume = 1;
    video.src = '/api/media?path=' + encodeURIComponent(path);
    $('autoCut').disabled = false;
    // 分析成功前不给导出：没有分段就没有可保留的区间，点了只会白跑一趟
    $('export').disabled = true;
    S.segments = []; S.forced = []; S.selIdx = -1; S.undo = [];
    detail = null; detailKey = ''; overData = null;
    V.s = 0; V.e = 10;
    setLeft('已导入 ' + path.split('/').pop());
    video.onloadedmetadata = () => {
      S.duration = video.duration || 0;
      V.e = S.duration || 10;
      updateTime(); draw(); fetchOver();
    };
    doAnalyze(true);
  }

  video.addEventListener('timeupdate', () => {
    updateTime(); draw();
    if (S.loop) {
      const seg = S.segments[S.selIdx];
      if (seg && video.currentTime > seg.end - 0.02) video.currentTime = seg.start + 0.001;
    }
    if (video.currentTime < V.s || video.currentTime > V.e) {
      const w = V.e - V.s;
      V.s = Math.max(0, Math.min(Math.max(0, S.duration - w), video.currentTime - w * 0.2));
      V.e = V.s + w;
      detail = null; detailKey = ''; fetchDetail();
    }
  });
  video.addEventListener('play', () => { $('playBtn').textContent = '❚❚'; });
  video.addEventListener('playing', () => { if ($('hint').textContent === '缓冲中…') $('hint').textContent = lastHint; });
  video.addEventListener('pause', () => { $('playBtn').textContent = '▶'; });

  /* ---------------- Electron / 拖拽 ---------------- */
  const EA = window.electronAPI || null;
  if (EA) {
    document.body.classList.add('is-electron');
    EA.onMenu('menu:open', (p) => { if (p) loadVideo(p); });
    EA.onMenu('menu:analyze', () => doAnalyze(false));
    EA.onMenu('menu:export', () => $('export').click());
    EA.onMenu('menu:undo', () => undo());
  }
  const mask = $('dropMask');
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!EA) return;
    e.preventDefault(); depth++;
    if (mask) mask.classList.add('show');
  });
  window.addEventListener('dragover', (e) => { if (EA) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  window.addEventListener('dragleave', (e) => {
    if (!EA) return;
    e.preventDefault(); depth = Math.max(0, depth - 1);
    if (!depth && mask) mask.classList.remove('show');
  });
  window.addEventListener('drop', (e) => {
    if (!EA) return;
    e.preventDefault(); depth = 0;
    if (mask) mask.classList.remove('show');
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return;
    const p = EA.pathForFile(f) || f.path || '';
    if (!p) { setLeft('拿不到文件路径，请用「导入视频」'); return; }
    if (!/\.(mp4|mov|m4v|mkv|avi|webm|flv|wmv)$/i.test(p)) { setLeft('不是支持的视频格式'); return; }
    loadVideo(p);
  });

  /* ---------------- 事件 ---------------- */
  async function pickFile() {
    try {
      if (EA) {
        const p = await EA.openFile();
        if (p) loadVideo(p);
        return;
      }
      setLeft('等待选择文件…');
      const r = await api('/api/pick', { method: 'POST', body: '{}' });
      if (r.path) loadVideo(r.path); else setLeft('已取消');
    } catch (e) { setLeft('选择文件失败：' + e.message); }
  }
  $('pick').onclick = pickFile;
  $('welcomePick').onclick = pickFile;
  $('autoCut').onclick = () => doAnalyze(false);
  $('export').onclick = () => exportVideo();
  $('cancelExp').onclick = async () => {
    if (!currentJob) return;
    $('log').textContent = '正在取消…';
    try { await api('/api/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job: currentJob }) }); }
    catch (e) { $('log').textContent = '取消失败：' + e.message; }
  };

  $('playBtn').onclick = () => playWithHint();

  $('zIn').onclick = () => zoom(0.75);
  $('zOut').onclick = () => zoom(1.35);
  $('zFit').onclick = () => {
    V.s = 0; V.e = Math.max(0.2, S.duration || 10);
    detail = null; detailKey = ''; draw(); fetchDetail();
  };

  const undoBtn = $('undoBtn');
  if (undoBtn) undoBtn.onclick = () => undo();

  const importTile = $('importTile');
  if (importTile) importTile.onclick = () => $('pick').click();
  $('segList').onclick = (e) => {
    const li = e.target.closest('li[data-i]');
    if (!li) return;
    const seg = S.segments[+li.dataset.i];
    if (seg) { selectSeg(seg, true); renderSegList(); }
  };

  $('btnKeep').onclick = () => { if (S.selIdx >= 0) toggleForced(S.selIdx); };
  $('btnLoop').onclick = () => {
    S.loop = !S.loop;
    $('btnLoop').textContent = S.loop ? '停止循环' : '循环试听';
    const seg = S.segments[S.selIdx];
    if (S.loop && seg) { video.currentTime = seg.start + 0.001; video.play(); }
  };

  document.querySelectorAll('.presets .chip').forEach(b => { b.onclick = () => applyPreset(b.dataset.preset); });
  $('mode').onchange = () => {
    const rel = $('mode').value === 'relative';
    $('rowThr').hidden = rel;
    scheduleAnalyze();
  };
  ['delta', 'thr', 'minSilence', 'preKeep', 'postKeep', 'minCut', 'minKeep'].forEach(id => {
    $(id).onchange = () => {
      document.querySelectorAll('.presets .chip').forEach(b => b.classList.remove('on'));
      syncExplain();
      scheduleAnalyze();
    };
  });
  $('deltaRange').oninput = () => {
    $('delta').value = $('deltaRange').value;
    syncExplain();
    document.querySelectorAll('.presets .chip').forEach(b => b.classList.remove('on'));
  };
  $('deltaRange').onchange = () => scheduleAnalyze();

  async function exportVideo() {
    if (!S.path) return;
    const keeps = S.segments.filter(s => s.kind !== 'delete').map(s => [r3(s.start), r3(s.end)]);
    if (!keeps.length) { setLeft('没有可保留的片段'); return; }
    $('export').disabled = true;
    $('progressWrap').hidden = false;
    $('bar').style.width = '0%';
    $('progText').textContent = '0%';
    $('log').textContent = '准备导出…';
    $('cancelExp').hidden = false;
    try {
      const r = await api('/api/export', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: S.path, keeps, out: $('outPath').value.trim() || undefined,
          encoder: $('encoder').value, crf: +$('crf').value, duration: S.duration
        })
      });
      pollJob(r.job, r.out);
    } catch (e) {
      $('log').textContent = '导出失败：' + e.message;
      $('export').disabled = false;
      $('cancelExp').hidden = true;
    }
  }

  async function pollJob(job) {
    const t0 = Date.now();
    currentJob = job;
    const loop = async () => {
      try {
        const p = await api('/api/progress?job=' + job);
        const pct = Math.round((p.pct || 0) * 100);
        $('bar').style.width = pct + '%';
        $('progText').textContent = `${pct}% · ${((Date.now() - t0) / 1000).toFixed(1)}s`;
        if (p.log) $('log').textContent = p.log;
        if (p.done) {
          if (p.error === '已取消导出') {
            $('log').textContent = '已取消导出，没有留下半成品文件';
            $('bar').style.width = '0%'; $('progText').textContent = '已取消';
            $('reveal').hidden = true;
            setLeft('已取消导出');
            $('cancelExp').hidden = true;
            currentJob = '';
          } else if (p.error) { $('log').textContent = '失败：' + p.error; setLeft('导出失败'); }
          else {
            $('bar').style.width = '100%';
            $('progText').textContent = '完成';
            $('log').textContent = '已保存：' + p.out;
            $('reveal').hidden = false;
            $('reveal').onclick = () => api('/api/reveal', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: p.out })
            });
            setLeft('导出完成');
            setHint('已完成，点「在访达中显示」查看成片');
          }
          // 任务收口：导出按钮回来、取消按钮收起、不再持有 job
          $('export').disabled = false;
          $('cancelExp').hidden = true;
          currentJob = '';
          return;
        }
      } catch (e) { $('log').textContent = '查询进度失败：' + e.message; }
      setTimeout(loop, 400);
    };
    loop();
  }

  /* ---------------- 键盘 ---------------- */
  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); return; }
    if (e.code === 'Space') { e.preventDefault(); playWithHint(); }
    else if (e.key === 'ArrowLeft') video.currentTime = Math.max(0, video.currentTime - 1);
    else if (e.key === 'ArrowRight') video.currentTime = Math.min(S.duration, video.currentTime + 1);
    else if (e.key === '=' || e.key === '+') zoom(0.75);
    else if (e.key === '-') zoom(1.35);
    else if (e.key === '0') $('zFit').click();
    else if (e.key.toLowerCase() === 'p' && S.selIdx >= 0) toggleForced(S.selIdx);
    else if (e.key === 'Escape') { S.selIdx = -1; renderClipCard(); draw(); }
  });

  /* ---------------- 启动 ---------------- */
  syncExplain();
  updateTime();
  window.addEventListener('resize', () => { resize(); detail = null; detailKey = ''; fetchDetail(); });
  if (window.ResizeObserver) new ResizeObserver(() => resize()).observe(body);
  resize();

  const q = new URLSearchParams(location.search);
  if (q.get('path')) {
    loadVideo(q.get('path'));
    const zs = parseFloat(q.get('zs')), ze = parseFloat(q.get('ze'));
    if (isFinite(zs) && isFinite(ze) && ze > zs) {
      const w = setInterval(() => {
        if (S.duration) {
          clearInterval(w);
          V.s = zs; V.e = ze; clampView();
          detail = null; detailKey = '';
          draw(); fetchDetail();
        }
      }, 120);
    }
  }
})();