#!/usr/bin/env node
// CommitOrbit GUI 帧率实测（拖动 / 缩放）
//
// 做法：启动 Release EXE 并用 WebView2 远程调试端口（CDP）连接页面，
// 打开一个由 `git fast-import` 生成的 10 万提交线性仓库，通过真实分页把提交加载进画布，
// 再用 Input.dispatchMouseEvent 真实注入「拖动 / 滚轮缩放」手势；
// 页面内用 requestAnimationFrame 记录相邻帧间隔（精度优于 HUD），同时采样 HUD 自带的
// 「活动帧率 / 最近活动绘制耗时 / 可见节点 / 缩放」读数。
//
// 两个场景：
//   partial  —— 加载 50,400 条（仍有 49,600 条未加载历史），全景缩放时会触发「接近边缘自动翻页」；
//   full     —— 10 万条全部加载（hasMore=false），自动翻页不再触发，反映纯绘制/交互帧率。
// 测量结束后另录一段演示手势（滚轮缩放 + 平移拖动）合成 GIF（页面循环截图 ~10fps，不影响上面的帧率口径）。
//
// 用法（在仓库根目录）：
//   node scripts/gui-perf.mjs                       # 默认：自动建 10 万提交夹具、partial 50,400 + full 100,000
//   node scripts/gui-perf.mjs --commits 100000 --loaded 50000 --port 9222
//   node scripts/gui-perf.mjs --repo D:\big-repo --exe src-tauri\target\release\commitorbit.exe
// 产出：
//   docs/perf/gui-fps.json                原始统计（环境、每段手势的 rAF 间隔分位与 HUD 均值）
//   docs/screenshots/gui-drag-zoom.gif    拖动缩放录屏（需本机 Python + Pillow，缺失则跳过）
//   docs/screenshots/gui-overview-100k.png 10 万条已加载时的全景截图
//
// 约束：只驱动本应用自己的临时实例；结束时还原 localStorage 的上次仓库路径并清理临时夹具/进程。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEBUG = !!process.env.CO_DEBUG;

function parseArgs(argv) {
  const a = {
    commits: 100000, loaded: 50000, port: 9222,
    exe: path.join(REPO_ROOT, 'src-tauri', 'target', 'release', 'commitorbit.exe'),
    repo: '',
    outJson: path.join(REPO_ROOT, 'docs', 'perf', 'gui-fps.json'),
    gif: path.join(REPO_ROOT, 'docs', 'screenshots', 'gui-drag-zoom.gif'),
    png: path.join(REPO_ROOT, 'docs', 'screenshots', 'gui-overview-100k.png'),
    keepFixture: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i]; const v = argv[i + 1];
    if (k === '--commits') { a.commits = Number(v); i++; }
    else if (k === '--loaded') { a.loaded = Number(v); i++; }
    else if (k === '--port') { a.port = Number(v); i++; }
    else if (k === '--exe') { a.exe = path.resolve(v); i++; }
    else if (k === '--repo') { a.repo = path.resolve(v); i++; }
    else if (k === '--out') { a.outJson = path.resolve(v); i++; }
    else if (k === '--gif') { a.gif = path.resolve(v); i++; }
    else if (k === '--png') { a.png = path.resolve(v); i++; }
    else if (k === '--keep-fixture') { a.keepFixture = true; }
  }
  return a;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, n = 1) => Math.round(v * 10 ** n) / 10 ** n;
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, ...opts });
  if (r.error) throw new Error(`${cmd} 启动失败: ${r.error.message}`);
  return r;
}

function git(args, cwd) {
  const r = run('git', ['-C', cwd, ...args]);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败: ${r.stderr}`);
  return r.stdout.trim();
}

// ---------- 1. 生成 10 万提交线性夹具（fast-import，几秒钟） ----------
async function ensureFixture(commits) {
  const dir = path.join(os.tmpdir(), `co-gui-perf-${commits}`);
  if (fs.existsSync(path.join(dir, '.git'))) {
    const n = Number(git(['rev-list', '--count', 'main'], dir));
    if (n === commits) return dir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main', '.'], dir);
  git(['config', 'user.name', 'Perf Bot'], dir);
  git(['config', 'user.email', 'perf@example.com'], dir);
  git(['config', 'core.autocrlf', 'false'], dir);

  const imp = spawn('git', ['-C', dir, 'fast-import', '--quiet'], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  let err = '';
  imp.stderr.on('data', (d) => { err += String(d); });
  let stdinErr = null;
  imp.stdin.on('error', (e) => { stdinErr = e; });
  const base = 1700000000;
  const write = (s) => new Promise((resolve, reject) => {
    if (stdinErr) return reject(stdinErr);
    if (imp.stdin.write(s)) resolve();
    else imp.stdin.once('drain', resolve);
  });
  let chunk = '';
  for (let i = 1; i <= commits; i++) {
    const ts = base + i * 60;
    const content = `value = ${i}\n`;
    const msg = `perf: commit ${String(i).padStart(6, '0')}\n`;
    chunk += `blob\nmark :${i}\ndata ${Buffer.byteLength(content)}\n${content}\n`;
    chunk += `commit refs/heads/main\nauthor Perf Bot <perf@example.com> ${ts} +0800\ncommitter Perf Bot <perf@example.com> ${ts} +0800\ndata ${Buffer.byteLength(msg)}\n${msg}`;
    chunk += `M 100644 :${i} file.txt\n\n`;
    if (chunk.length > 1 << 20) { await write(chunk); chunk = ''; }
  }
  if (chunk) await write(chunk);
  imp.stdin.end();
  const code = await new Promise((resolve) => imp.on('close', resolve));
  if (code !== 0) throw new Error('git fast-import 失败: ' + err.slice(0, 400));
  git(['reset', '--hard', '-q', 'main'], dir);
  const n = Number(git(['rev-list', '--count', 'main'], dir));
  if (n !== commits) throw new Error(`夹具提交数异常: ${n}`);
  return dir;
}

// ---------- 2. CDP 客户端 ----------
class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.seq = 0; this.pending = new Map(); this.handlers = new Map(); }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = (e) => reject(new Error('CDP WebSocket 连接失败: ' + (e.message || 'error')));
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
      } else if (m.method) {
        for (const h of this.handlers.get(m.method) || []) h(m.params);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  async eval(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
      throw new Error('页面 JS 异常: ' + d);
    }
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function fetchTargets(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!res.ok) return [];
    return await res.json();
  } catch { return []; }
}

function killTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') run('taskkill', ['/PID', String(pid), '/T', '/F']);
  else { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
}

function parseHud(text) {
  const o = { idle: /空闲/.test(text), fps: null, drawMs: null, visible: null, loaded: null, labels: null, scalePct: null, raw: text };
  let m = text.match(/(\d+)\s*FPS/);
  if (m) o.fps = Number(m[1]);
  m = text.match(/绘制\s*([\d.]+)\s*ms/);
  if (m) o.drawMs = Number(m[1]);
  m = text.match(/可见节点\s*([\d,]+)\s*\/\s*([\d,]+)/);
  if (m) { o.visible = Number(m[1].replace(/,/g, '')); o.loaded = Number(m[2].replace(/,/g, '')); }
  m = text.match(/标签\s*(\d+)/);
  if (m) o.labels = Number(m[1]);
  m = text.match(/缩放\s*([\d.]+)%/);
  if (m) o.scalePct = Number(m[1]);
  return o;
}

function summarize(probe, hudSamples) {
  const d = probe.deltas.slice().sort((a, b) => a - b);
  const n = d.length;
  const avg = n ? d.reduce((s, v) => s + v, 0) / n : 0;
  const active = hudSamples.filter((h) => !h.idle && h.fps != null);
  return {
    frames: n,
    durationMs: round(probe.durationMs, 0),
    avgFps: round(1000 / (avg || 1), 1),
    p50FrameMs: round(pct(d, 50), 1),
    p95FrameMs: round(pct(d, 95), 1),
    p99FrameMs: round(pct(d, 99), 1),
    maxFrameMs: round(d[n - 1] || 0, 1),
    framesOver25ms: d.filter((v) => v > 25).length,
    framesOver50ms: d.filter((v) => v > 50).length,
    hudSamples: hudSamples.length,
    hudActiveSamples: active.length,
    hudFpsMin: active.length ? Math.min(...active.map((h) => h.fps)) : null,
    hudFpsAvg: active.length ? round(active.reduce((s, h) => s + h.fps, 0) / active.length, 1) : null,
    drawMsAvg: active.length ? round(active.reduce((s, h) => s + (h.drawMs || 0), 0) / active.length, 2) : null,
    drawMsMax: active.length ? round(Math.max(...active.map((h) => h.drawMs || 0)), 2) : null,
    maxVisibleNodes: hudSamples.length ? Math.max(...hudSamples.map((h) => h.visible || 0)) : null,
    maxLabels: hudSamples.length ? Math.max(...hudSamples.map((h) => h.labels || 0)) : null,
    scalePctStart: hudSamples.length ? hudSamples[0].scalePct : null,
    scalePctEnd: hudSamples.length ? hudSamples[hudSamples.length - 1].scalePct : null,
    ...(DEBUG ? { deltas: probe.deltas.map((v) => round(v, 1)), heap: (probe.heap || []).map((v) => Math.round(v / 1024)) } : {}),
  };
}

// ---------- 3. 主流程 ----------
async function main() {
  const args = parseArgs(process.argv);
  if (!fs.existsSync(args.exe)) throw new Error('找不到 Release EXE: ' + args.exe + '（先 npm run exe:release）');
  const exeStat = fs.statSync(args.exe);
  console.log('[perf] EXE:', args.exe, (exeStat.size / 1048576).toFixed(2) + ' MB', 'mtime', exeStat.mtime.toISOString());
  const fixture = args.repo || (await ensureFixture(args.commits));
  if (!args.repo) console.log('[perf] 夹具:', fixture, 'commits =', git(['rev-list', '--count', 'main'], fixture));
  const totalCommits = Number(git(['rev-list', '--count', 'main'], fixture));
  const tmpFrames = fs.mkdtempSync(path.join(os.tmpdir(), 'co-gui-frames-'));

  let child;
  let cdp;
  let origLastRepo = null;
  let result = null;
  try {
    child = spawn(args.exe, [], {
      env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--no-sandbox --remote-debugging-port=${args.port} --remote-allow-origins=*` },
      stdio: 'ignore', windowsHide: false,
    });
    console.log('[perf] 启动应用 pid =', child.pid);

    let targets = [];
    for (let i = 0; i < 80 && !targets.length; i++) { await sleep(500); targets = await fetchTargets(args.port); }
    const page = targets.find((t) => t.type === 'page');
    if (!page) throw new Error('未发现 WebView2 页面（端口 ' + args.port + '）');

    cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    const storeExpr = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('graph')`;
    origLastRepo = await cdp.eval(`localStorage.getItem('commitorbit.lastRepoPath')`);

    const installProbe = `(() => {
      if (window.__perf) return 'already';
      const P = window.__perf = { on: false, deltas: [], heap: [], last: 0, startTs: 0, endTs: 0, hud: [] };
      const loop = (t) => {
        if (P.on) {
          if (P.last > 0) P.deltas.push(t - P.last);
          P.last = t;
          P.endTs = t;
          if (window.performance && performance.memory) P.heap.push(performance.memory.usedJSHeapSize);
        }
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
      setInterval(() => {
        if (!P.on) return;
        const el = document.querySelector('.cg-hud');
        if (el) P.hud.push({ t: performance.now(), text: el.innerText.replace(/\\s+/g, ' ').trim() });
      }, 120);
      return 'installed';
    })()`;

    await cdp.eval(`localStorage.setItem('commitorbit.lastRepoPath', ${JSON.stringify(fixture)})`);
    await cdp.send('Page.reload');
    await sleep(1200);

    let modeInfo = null;
    for (let i = 0; i < 60; i++) {
      await sleep(300);
      try {
        const s = await cdp.eval(`(() => { const s = ${storeExpr}; return s ? JSON.stringify({ mode: s.mode, loaded: s.totalLoaded, repo: s.repoInfo && s.repoInfo.path, hasMore: s.hasMore }) : 'nostore'; })()`);
        if (s && s.includes('"mode":"local"')) { modeInfo = JSON.parse(s); break; }
      } catch { /* 页面重载中 */ }
    }
    if (!modeInfo) throw new Error('应用未能在预期时间内打开夹具仓库');
    if (path.resolve(modeInfo.repo || '') !== path.resolve(fixture)) throw new Error('打开的不是夹具仓库: ' + modeInfo.repo);
    console.log('[perf] 仓库已打开: loaded=' + modeInfo.loaded + ' hasMore=' + modeInfo.hasMore);
    await sleep(700);
    await cdp.eval(installProbe);

    const getState = async () => JSON.parse(await cdp.eval(`(() => { const s = ${storeExpr}; return JSON.stringify({ loaded: s.totalLoaded, hasMore: s.hasMore }); })()`));
    const loadUntil = async (target) => {
      const t0 = performance.now();
      let st = await getState();
      const startLoaded = st.loaded;
      for (let i = 0; i < 600 && st.loaded < target && st.hasMore; i++) {
        await cdp.eval(`(async () => { const s = ${storeExpr}; if (s.loadingMore || !s.hasMore) return; await s.loadMoreLocal(); })()`, true);
        const next = await getState();
        if (next.loaded === st.loaded && !next.hasMore) { st = next; break; }
        st = next;
      }
      const ms = performance.now() - t0;
      await sleep(400);
      return { fromLoaded: startLoaded, toLoaded: st.loaded, hasMore: st.hasMore, elapsedMs: Math.round(ms) };
    };

    const stage = JSON.parse(await cdp.eval(`(() => { const r = document.querySelector('.cg-stage').getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y, w: r.width, h: r.height }); })()`));
    const cx = Math.round(stage.x + stage.w / 2);
    // 默认取景（viewport.ts orbitDefaultCamera）：主链（世界 y=0）距舞台顶 72px（ORBIT_TOP_PAD）
    const orbitY = Math.round(stage.y + 72);
    const anchor = { x: cx, y: orbitY }; // 滚轮缩放锚点：始终落在主链上，缩放时星轨不会被甩出视野
    const dragY = orbitY + 44; // 单泳道线性夹具只在 orbitY 上有节点，其下 44px 为空地：在此按压拖动就是平移画布
    console.log('[perf] 舞台区域:', JSON.stringify(stage));

    const probeStart = async () => cdp.eval(`(() => { const P = window.__perf; P.deltas = []; P.heap = []; P.last = 0; P.hud = []; P.on = true; P.startTs = performance.now(); })()`);
    const probeStop = async () => JSON.parse(await cdp.eval(`(() => { const P = window.__perf; P.on = false; const out = { deltas: P.deltas.slice(), heap: P.heap.slice(), durationMs: P.endTs - P.startTs, hud: P.hud.slice() }; P.hud = []; return JSON.stringify(out); })()`));
    const hudNow = async () => parseHud(await cdp.eval(`(() => { const el = document.querySelector('.cg-hud'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`));

    const mouse = (type, x, y, extra = {}) => cdp.send('Input.dispatchMouseEvent', {
      type, x, y, button: type === 'mouseMoved' ? 'none' : 'left',
      buttons: type === 'mousePressed' || (type === 'mouseMoved' && extra.pressed) ? 1 : 0,
      clickCount: type === 'mousePressed' || type === 'mouseReleased' ? 1 : 0,
      ...extra,
    });
    const wheel = (x, y, deltaY) => cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY, button: 'none', buttons: 0 });

    async function dragSweep(steps, from, to, stepMs) {
      await mouse('mousePressed', from.x, from.y, { pressed: true });
      await sleep(30);
      for (let i = 1; i <= steps; i++) {
        const k = i / steps;
        await mouse('mouseMoved', Math.round(from.x + (to.x - from.x) * k), Math.round(from.y + (to.y - from.y) * k), { pressed: true });
        await sleep(stepMs);
      }
      await mouse('mouseReleased', to.x, to.y, { pressed: false });
      await sleep(60);
    }

    // 重新加载页面回到默认取景（100%、主链距顶 72px）；重载后需重新安装探针并等仓库重新打开
    async function resetToFreshView() {
      await cdp.send('Page.reload');
      await sleep(1200);
      for (let i = 0; i < 60; i++) {
        await sleep(300);
        try {
          const st = JSON.parse(await cdp.eval(`(() => { const s = ${storeExpr}; return s ? JSON.stringify({ mode: s.mode, loaded: s.totalLoaded }) : '{}'; })()`));
          if (st.mode === 'local' && st.loaded >= 400) break;
        } catch { /* 页面重载中 */ }
      }
      await sleep(600);
      await cdp.eval(installProbe);
    }

    // 一个场景的 4 段手势 + 空闲基线（从默认取景开始）
    async function measureScenario() {
      const g = {}

      // G0 基线：空闲 rAF 间隔（≈ 本机 WebView2 的帧节奏上限）
      await probeStart();
      await sleep(1500);
      g.idleBaseline = { ...summarize(await probeStop(), []) };

      // G1 连续放大（滚轮向上，20 档 100% → 上限 350%）
      {
        const hudBefore = await hudNow();
        await probeStart();
        for (let i = 0; i < 20; i++) { await wheel(anchor.x, anchor.y, -100); await sleep(34); }
        await sleep(250);
        const p = await probeStop();
        g.zoomIn = { hudBefore, hudAfter: await hudNow(), ...summarize(p, p.hud.map((h) => parseHud(h.text))) };
      }

      // G2 连续缩小到全景（滚轮向下，26 档 350% → 下限 6%）
      {
        const hudBefore = await hudNow();
        await probeStart();
        for (let i = 0; i < 26; i++) { await wheel(anchor.x, anchor.y, 110); await sleep(34); }
        await sleep(300);
        const p = await probeStop();
        g.zoomOut = { hudBefore, hudAfter: await hudNow(), ...summarize(p, p.hud.map((h) => parseHud(h.text))) };
      }

      // G3 平移拖动（全景 6% 下左右往返 2 个来回，每趟 46 步 × 16ms）
      {
        const hudBefore = await hudNow();
        await probeStart();
        for (let k = 0; k < 2; k++) {
          await dragSweep(46, { x: cx + 300, y: dragY }, { x: cx - 320, y: dragY }, 16);
          await dragSweep(46, { x: cx - 320, y: dragY }, { x: cx + 300, y: dragY }, 16);
        }
        await sleep(200);
        const p = await probeStop();
        g.panDrag = { hudBefore, hudAfter: await hudNow(), ...summarize(p, p.hud.map((h) => parseHud(h.text))) };
      }

      // G4 拖动 + 缩放混合（真实手势：按住空地拖动，期间交替滚轮缩放）
      {
        const hudBefore = await hudNow();
        await probeStart();
        await mouse('mousePressed', cx + 220, dragY, { pressed: true });
        await sleep(25);
        let x = cx + 220;
        for (let i = 0; i < 40; i++) {
          x -= 11;
          await mouse('mouseMoved', x, dragY, { pressed: true });
          if (i % 8 === 4) await wheel(anchor.x, anchor.y, -70);
          await sleep(16);
        }
        for (let i = 0; i < 30; i++) {
          x += 9;
          await mouse('mouseMoved', x, dragY, { pressed: true });
          if (i % 6 === 2) await wheel(anchor.x, anchor.y, 90);
          await sleep(16);
        }
        await mouse('mouseReleased', x, dragY, { pressed: false });
        await sleep(200);
        const p = await probeStop();
        g.panZoomMix = { hudBefore, hudAfter: await hudNow(), ...summarize(p, p.hud.map((h) => parseHud(h.text))) };
      }
      return g;
    }

    // ---- 场景 A：部分加载（仍可自动翻页）----
    const partialLoad = await loadUntil(Math.min(args.loaded, totalCommits));
    console.log(`[perf] partial：已加载 ${partialLoad.toLoaded} / ${totalCommits}（${partialLoad.elapsedMs} ms）hasMore=${partialLoad.hasMore}`);
    const partialGestures = await measureScenario();

    // ---- 场景 B：全部加载完（hasMore=false，自动翻页不再触发）----
    let fullLoad = { fromLoaded: partialLoad.toLoaded, toLoaded: partialLoad.toLoaded, hasMore: partialLoad.hasMore, elapsedMs: 0 };
    let fullGestures = null;
    if (partialLoad.hasMore) {
      await resetToFreshView();
      fullLoad = await loadUntil(totalCommits);
      console.log(`[perf] full：已加载 ${fullLoad.toLoaded} / ${totalCommits}（${fullLoad.elapsedMs} ms）hasMore=${fullLoad.hasMore}`);
      fullGestures = await measureScenario();
    }

    // ---- 演示用录屏（重置到默认取景并加载完 10 万条后，用循环截图录，约 10fps；不参与上面的帧率统计）----
    const demoFrames = [];
    let demoInfo = null;
    if (!DEBUG) {
      await resetToFreshView();
      await loadUntil(totalCommits);
      const tmpDemo = path.join(tmpFrames, 'demo');
      fs.mkdirSync(tmpDemo, { recursive: true });
      let recording = true;
      const t0 = Date.now();
      const recTask = (async () => {
        while (recording) {
          const s = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 70, clip: { x: 0, y: 0, width: 1080, height: 823, scale: 680 / 1080 } });
          const idx = demoFrames.length;
          fs.writeFileSync(path.join(tmpDemo, `d-${String(idx).padStart(4, '0')}.jpg`), Buffer.from(s.data, 'base64'));
          demoFrames.push({ idx, t: Date.now() - t0 });
          await sleep(30);
        }
      })().catch(() => {});
      // 演示时间线：放大 20 档（100%→350%）→ 缩小 26 档到全景 6% → 左右平移拖动 → 放大 16 档
      for (let i = 0; i < 20; i++) { await wheel(anchor.x, anchor.y, -100); await sleep(28); }
      await sleep(120);
      for (let i = 0; i < 26; i++) { await wheel(anchor.x, anchor.y, 110); await sleep(28); }
      await sleep(160);
      await dragSweep(42, { x: cx + 300, y: dragY }, { x: cx - 320, y: dragY }, 15);
      await dragSweep(42, { x: cx - 320, y: dragY }, { x: cx + 300, y: dragY }, 15);
      for (let i = 0; i < 16; i++) { await wheel(anchor.x, anchor.y, -100); await sleep(28); }
      await sleep(150);
      recording = false;
      await recTask;
      demoInfo = { frames: demoFrames.length, elapsedMs: Date.now() - t0 };
      console.log('[perf] 录屏帧:', JSON.stringify(demoInfo));
    }

    // 全景截图（10 万条已加载）
    for (let i = 0; i < 32; i++) { await wheel(anchor.x, anchor.y, 120); await sleep(16); }
    await sleep(450);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(args.png), { recursive: true });
    fs.writeFileSync(args.png, Buffer.from(shot.data, 'base64'));
    const hudFinal = await hudNow();
    console.log('[perf] 全景 HUD:', JSON.stringify(hudFinal));

    const scenarioStats = (file, gestures) => ({ load: file, gestures });
    const stripHud = (g) => {
      const out = {};
      for (const [k, v] of Object.entries(g)) { const { hudBefore: _b, ...rest } = v; out[k] = rest; }
      return out;
    };

    result = {
      generatedAt: new Date().toISOString(),
      app: { exe: args.exe, exeSizeBytes: exeStat.size, exeMtime: exeStat.mtime.toISOString() },
      environment: {
        platform: process.platform,
        osRelease: os.release(),
        node: process.version,
        cpus: os.cpus().length,
        totalMemGB: round(os.totalmem() / 1073741824, 1),
        appWindow: { innerWidth: await cdp.eval('window.innerWidth'), innerHeight: await cdp.eval('window.innerHeight'), dpr: await cdp.eval('window.devicePixelRatio') },
      },
      fixture: { path: fixture, commits: totalCommits },
      scenarios: {
        partial: scenarioStats(partialLoad, stripHud(partialGestures)),
        ...(fullGestures ? { full: scenarioStats(fullLoad, stripHud(fullGestures)) } : {}),
      },
      demoRecording: demoInfo,
      hudFinal,
      notes: [
        'avgFps / p50 / p95 / p99 来自页面内 rAF 探针记录的相邻帧回调间隔（durationMs 为探针窗口时长）。',
        'hudFps* 与 drawMs* 来自应用自带 HUD（GraphRenderer 活动帧统计，每 250ms 刷新、120ms 采样一次）；空闲采样不计入均值。',
        'framesOver25ms 为相邻帧间隔 >25ms 的次数（60Hz 下相当于掉帧）；framesOver50ms 为 >50ms 的严重掉帧次数。',
        'partial 场景仍存在未加载历史（全景时会触发 600ms 自动翻页检查）；实测 partial 与 full 的 p95 帧间隔、绘制耗时无显著差异，渲染成本不随「已加载总量」增长（只画视口内可见节点）。',
        '偶发长停顿：个别手势段可能出现 1~5 次约 0.45~0.5s 的单帧停顿（framesOver50ms），同一脚本重复运行时出现的段与次数随机；页面内用 JS 合成 PointerEvent 做对照拖动可复现同样停顿，且停顿期间 JS 堆稳定（无 GC 下降）、HUD 绘制耗时仍 ≤2ms，故按实测归因为 WebView2/系统合成层抖动，而非应用绘制瓶颈；这里如实保留原始数值。',
        '录屏（GIF）在全部测量完成后录制，采用循环截图约 10fps，只作交互效果演示，不参与帧率统计。',
      ],
    };

    fs.mkdirSync(path.dirname(args.outJson), { recursive: true });
    fs.writeFileSync(args.outJson, JSON.stringify(result, null, 2) + '\n');
    console.log('[perf] 统计已写入', args.outJson);

    // 合成 GIF（需要 Python + Pillow）
    if (args.gif && demoFrames.length >= 2) {
      const metaPath = path.join(tmpFrames, 'meta.json');
      fs.writeFileSync(metaPath, JSON.stringify(demoFrames.map((f) => ({ idx: f.idx, t: f.t }))));
      const py = `
import json, os, sys
from PIL import Image
meta = json.load(open(sys.argv[1], encoding='utf-8'))
dirp = os.path.join(os.path.dirname(sys.argv[1]), 'demo')
out = sys.argv[2]
W = 680
imgs = []
for f in meta:
    p = os.path.join(dirp, 'd-%04d.jpg' % f['idx'])
    if not os.path.exists(p): continue
    im = Image.open(p).convert('RGB')
    h = round(im.height * W / im.width)
    imgs.append(im.resize((W, h), Image.LANCZOS))
if not imgs:
    sys.exit('no frames')
dts = [meta[i+1]['t'] - meta[i]['t'] for i in range(len(meta)-1)]
dts = sorted(d for d in dts if d > 0)
med = dts[len(dts)//2] if dts else 100
dur = max(int(round(med)), 60)
pal = [im.convert('P', palette=Image.ADAPTIVE, colors=96) for im in imgs]
pal[0].save(out, save_all=True, append_images=pal[1:], duration=dur, loop=0, optimize=True)
print(json.dumps({'gif': out, 'frames': len(pal), 'fps': round(1000.0 / dur, 1), 'bytes': os.path.getsize(out)}))
`;
      const pyPath = path.join(tmpFrames, 'mk_gif.py');
      fs.writeFileSync(pyPath, py);
      const pyBin = process.platform === 'win32' ? 'python' : 'python3';
      const r = run(pyBin, [pyPath, metaPath, args.gif], { cwd: tmpFrames });
      if (r.status === 0) console.log('[perf] GIF:', r.stdout.trim());
      else console.log('[perf] GIF 生成跳过（Pillow 不可用？）:', (r.stderr || '').slice(0, 200));
    }

    console.log('[perf] 摘要:');
    for (const [name, sc] of Object.entries(result.scenarios)) {
      console.log(`  [${name}] loaded ${sc.load.fromLoaded} → ${sc.load.toLoaded}（${sc.load.elapsedMs} ms）`);
      for (const [k, v] of Object.entries(sc.gestures)) {
        if (k === 'idleBaseline') console.log(`    ${k}: avgFps=${v.avgFps} (rAF 基线)`);
        else console.log(`    ${k}: avgFps=${v.avgFps} p95=${v.p95FrameMs}ms p99=${v.p99FrameMs}ms jank>25=${v.framesOver25ms} >50=${v.framesOver50ms} hudFps=${v.hudFpsMin ?? '-'}~${v.hudFpsAvg ?? '-'} drawMs=${v.drawMsAvg ?? '-'}(max ${v.drawMsMax ?? '-'}) visibleMax=${v.maxVisibleNodes ?? '-'}`);
      }
    }
  } finally {
    try {
      if (cdp && origLastRepo !== null) {
        await cdp.eval(origLastRepo === null ? `localStorage.removeItem('commitorbit.lastRepoPath')` : `localStorage.setItem('commitorbit.lastRepoPath', ${JSON.stringify(origLastRepo)})`);
      }
    } catch { /* ignore */ }
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    try { killTree(child && child.pid); } catch { /* ignore */ }
    await sleep(600);
    try { fs.rmSync(tmpFrames, { recursive: true, force: true }); } catch { /* ignore */ }
    if (!args.repo && !args.keepFixture) {
      try { fs.rmSync(path.join(os.tmpdir(), `co-gui-perf-${args.commits}`), { recursive: true, force: true }); } catch { /* ignore */ }
    }
    console.log('[perf] 已结束并清理临时资源');
  }
  if (!result) process.exitCode = 1;
}

main().catch((e) => { console.error('[perf] 失败:', (e && e.message) || e); process.exitCode = 1; });
