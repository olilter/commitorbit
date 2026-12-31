# CommitOrbit 第六轮复审报告（HEAD `507bdc8`，含运行中桌面端实测）

- 审查对象：`E:\commitorbit`（`main`，HEAD `507bdc8`，工作区干净；`6fc299e` 之后新增 3 个提交，9 文件 +170/−121）
- 审查方式：只读源码复审 + 全量基线重跑 + 实际驱动运行中的 Release 桌面端（窗口恢复/最大化、UI 自动化输入仓库路径、切换视图并截屏）
- 仓库业务源码零改动、未 commit；临时截图已清理，保留 3 张证据图。

---

## 一句话结论

三个新提交（泳道稳定、移除压测入口并自动恢复上次仓库、WebView2 `--no-sandbox`）逻辑正确、基线全绿；但通过**实际驱动桌面端**发现一个 **M1 起就存在、本轮被“移除压测默认”放大的相机缺陷（R6-1）**：默认「横向星轨」视角下主链正好压在画布顶边被切半，打开线性仓库第一眼几乎看不到图。建议修掉这一行并补断言后再签收。

---

## 1. 本轮变更清单（`6fc299e..507bdc8`）

| 提交 | 内容 |
|---|---|
| `49abd40` fix: stabilize lane assignment across branch switches | `layout.ts`：`appendLayout` 在 `matching.length > 0` 时必选 `matching` 内泳道（hint 仅做 tie-break）；所有父提交（不只 `p>0`）都查 `lanesExpectingSha`；`edgeGeometry` 的 `bend` 带符号保证 orbit 贝塞尔控制点 x 单调。补 `test-m2` 分支来回切换 5 轮断言与 `test:regression` 第 8 组。 |
| `000fda5` refactor: remove UI benchmark mode and reopen last repository | 移除顶栏「10 万星轨压测 / +5 万增量」按钮、`store.loadBenchmark`、`mode` 收敛为 `'local'`；新增空态提示；`localStorage` 记 `commitorbit.lastRepoPath`，启动自动打开（`App.vue onMounted`）；README/AGENTS 同步。 |
| `507bdc8` fix: default WebView2 startup to no-sandbox in main process | `main.rs` 在 Tauri 启动前，若未外部设置 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`，注入 `--no-sandbox`（解决本机 WebView2 渲染进程启动即退出导致的黑屏）。 |

---

## 2. 运行中桌面端实测

进程 `commitorbit.exe`（PID 17516，13:07:29 启动，Release 构建 13:03:47，含本轮全部 3 个提交）窗口标题 `CommitOrbit · 星轨`。为观察真实界面，用脚本恢复/最大化窗口、向输入框粘贴 `E:\commitorbit` 并点击「打开仓库」、点击视图按钮并截屏。

### 2.1 正常项
- **启动无黑屏**：WebView2 进程组正常、界面完整渲染 → `507bdc8` 的 `--no-sandbox` 在本机生效。
- **首次启动空态**：无 `lastRepoPath` 时中央显示「尚未打开本地仓库 / 在上方输入 Git 仓库路径并点击「打开仓库」…」，符合预期。
- **打开 `E:\commitorbit` 成功**：副栏 `本地真实仓库 · ● .git 实时监听已开启 · 分支/标签：1 · 已加载：12 · HEAD：main`；右侧工作台显示 分支引用 `main HEAD 507bdc8`、预检目标/源均为 `main`；HUD：`布局 0.2ms · 可见节点 12 / 12 · 标签 12 · 缩放 100%`。
- **纵向紧凑（compact）视图完全正常**：12 个提交 + 标签 + 纵向连线 + `main` 标记显示完整（见 `commitorbit-round6-compact-ok.png`）。
- **窗口最大化后 HUD 正常**：`空闲（无重绘）· 最近活动绘制 0.5–0.9ms · 可见节点 12 / 12 · 标签 12 · 缩放 100% · 布局 0.2ms`，右下角图例完整。

### 2.2 问题现象（R6-1 证据）
- **默认「横向星轨（orbit）」视角**：画布主体全黑，12 个节点只在画布**最上缘露出一排被削掉的小半圆**（`commitorbit-round6-orbit-clipped.png` / `-zoom.png`），标签完全不可见；但 HUD 仍报「可见节点 9 / 12、标签 9」。切到「纵向紧凑」即正常，再切回横向又复现。
- **窗口尺寸变化后漂移**：窗口最大化（高度变化）后横向星轨画布整片空白（节点跑到可视区外），HUD 仍显示旧的「可见节点 9 / 12」，未重定位到可见区。
- **未最大化时窗口底部被任务栏遮挡**：1440×900 窗口 + 标题栏在本机 150% 缩放（物理 2240×1400 / 逻辑 1493×933）屏幕上高 937 逻辑 > 933，窗口底部压在任务栏后面，底部 HUD/图例不可见；最大化后才出现。

---

## 3. 新发现问题

### R6-1（P1 · 可用性/视觉，M1 遗留，本轮被暴露）

**现象**：默认「横向星轨」视角打开真实仓库时，主链（lane 0）位于画布顶边被切掉一半；对只有 main 一条线的仓库（如 `E:\commitorbit` 12 个提交），整张图几乎不可见。

**根因**：
- `src/core/layout.ts:185,264`：orbit 下节点 `by = lane * state.laneGap`，lane 0 → 世界坐标 `y = 0`；
- `src/render/GraphRenderer.ts:313-326` `resetView()` orbit 分支：`this.cam.y = (this.view.height * 0.5) / this.cam.scale`；
- 屏幕映射 `src/render/GraphRenderer.ts:443`：`w2sY = (wy - cam.y) * scale + view.height / 2`；
- 代入 `wy=0` 得屏幕 `y = 0`（画布**最顶边**）——节点圆半径与上方标签（标签文字画在节点上方）全部被 canvas 顶边裁掉。

**为什么现在才暴露**：此前默认启动载入 10 万压测数据（约 16 条泳道），只裁掉最上一行不明显；`000fda5` 去掉压测默认后，小仓库/线性仓库只剩 lane 0，第一眼就是「顶边一排小半圆 + 大片空白」。

**附带**：`resize()` 只改 `view` 不重锚定相机；窗口高度变化（最大化/还原/拖动）后，世界 y=0 相对画布顶边整体漂移，orbit 下可直接漂出可视区变全黑。

**修复建议（一行 + 断言）**：
1. `resetView()` orbit 分支加顶部留白：`this.cam.y = (this.view.height * 0.5 - ORBIT_TOP_PAD) / this.cam.scale`，建议 `ORBIT_TOP_PAD = 72`（覆盖节点半径 + 两行标签）；
2. `resize()` 里若为 orbit 且 `layout` 存在，保持「世界 y=0 距画布顶边的屏幕偏移」不变（记 anchor 或 resize 后仅重设 x 相关，y 不变）；
3. 补断言（`scripts/test-m2.mjs` 或新脚本）：orbit 下 `worldToScreen((0,0), cam, view).y ≥ 60`，以及模拟窗口高度由 900→800 变化后主链屏幕 y 仍在 `[60, view.height-60]`。

### R6-2（P3 · 窗口适配）
`tauri.conf.json` 默认 `1440×900`；在 150% 缩放 + 任务栏的屏幕（逻辑 1493×933）上窗口总高 937 逻辑 > 933，未最大化时底部被任务栏遮挡（HUD/图例不可见）。建议默认高度 860，或在 `setup` 里按 `app.primary_monitor()` 的 workArea clamp 窗口尺寸/位置。

### R6-3（P3 · 安全取舍，需知情）
`507bdc8` 默认注入 `--no-sandbox` 确实修掉了本机 WebView2 黑屏，但等价于对本应用全程关闭 Chromium 渲染沙箱，属于「以安全换可用」的权衡。当前应用只加载本地内嵌 `dist` + 严格 CSP + 无远程内容，风险有限；建议：
- 在 README/AGENTS 明确写清该回退的缘由与恢复方式（外部把 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 设为任意值即可覆盖，设为空字符串也会阻止注入）；
- 长期可考虑先正常启动，检测渲染进程失败（首帧无渲染 / `RenderProcessGone`）再提示或降级，而非默认关闭沙箱。

---

## 4. 新提交逐项核验

- **`49abd40` 泳道修复 ✅**：`appendLayout` 的 `matching` 约束与多父 `lanesExpectingSha`、有符号 `bend` 逻辑正确；`test:m2` 新增 5 轮来回切分支断言（`maxLane ≤ 1`、切回 main 恢复全 lane 0、贝塞尔控制点 x 单调）通过；`test:regression` 第 8 组（真实 Pinia store + Mock IPC 5 轮切换）通过；桌面端 compact 视图 12 提交单列正常。
- **`000fda5` 移除压测 ✅**：`grep benchmark src/` 无残留（仅 `scripts/bench-layout.mjs` 仍用 `generateBenchmark` 做离线基准，合理）；`mode` 类型收敛为 `'local'`，`vue-tsc` 通过；空态提示生效；打开 `E:\commitorbit` 成功并写入 `localStorage.lastRepoPath`（下次启动将自动打开）；gzip JS 从 72.57 kB 降至 70.91 kB。
- **`507bdc8` no-sandbox ✅（功能）/ ⚠️（安全取舍，见 R6-3）**：Rust edition 2021 下 `std::env::set_var` 合法；仅 Windows 生效；实际运行窗口渲染正常。

---

## 5. 基线测试（本轮对 HEAD `507bdc8` 重跑）

| 检查 | 结果 |
|---|---|
| `npm run typecheck` | ✅ 通过 |
| `npm run test:layout` | ✅ 15 万布局 **243.6 ms**（与 cargo 并行运行，偏高；第五轮同脚本 205 ms）、追加 5 万 **452.6 ms**、拓扑违例 0、旧节点位移 0、`checkedEdges 101170`、`maxLane 16` |
| `npm run test:m2` | ✅ 含新增 `branch-switch-lanes` |
| `npm run test:m4` | ✅ 11 项 |
| `npm run test:regression` | ✅ 8 组（本轮 R4-1 用例 `performRefresh 199.9–233.9 ms`、载荷 314.0 KiB） |
| `npm run build` | ✅ JS gzip **70.91 kB**（195.02 kB raw）、worker 11.21 kB、CSS 6.23 kB |
| `cargo test --lib` | ✅ **25/25**（94.36 s，含 32k 冲突预检 60 s+） |
| `cargo check --all-targets` | ✅ 通过 |
| `cargo clippy --all-targets -- -D warnings` | ✅ 0 警告 |
| `cargo fmt --check` | ❌ 存量 6 文件（attribution / git_cli / graph / ipc_tests / ops / watcher），非本轮引入 |

---

## 6. 结论与建议

- 三个修复提交本身质量良好、测试到位、基线全绿，无功能/数据正确性阻断项。
- 唯一实质问题是 **R6-1**：默认横向星轨在真实仓库第一眼几乎看不到图（`resetView` 纵向偏移少减一个顶部留白），且窗口尺寸变化后会漂移；属于一行修复 + 两条断言即可闭环的问题，修完后可签收。
- **R6-2 / R6-3** 建议列为可选改进（窗口适配、no-sandbox 文档化）。
- 当前桌面端状态：已最大化窗口、打开 `E:\commitorbit` 并切到「纵向紧凑」视图，图正常显示 12 个提交（`commitorbit-round6-compact-ok.png`）；`lastRepoPath` 已写入，下次启动自动打开该仓库。
