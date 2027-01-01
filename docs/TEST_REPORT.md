# CommitOrbit（星轨）测试与验收报告

> **评估基线**：M5 实现提交 `901ef19`（计划文档 `8029414`、后端 `52569ea`、前端与回归 `901ef19`），其后为文档提交 `6942192`/`0a0230c`、第九轮复审修复 `484eaf8`、`988b57d` 与第十轮复审归档/签收提交；M1–M4 交付基线 `66a9d10`（收尾 `4da1580`）
> **评估日期**：2026-12-31
> **最终结论**：M1 → M5 五个里程碑全部实现（M5 为「星轨内提交工作台」，按 `docs/PLAN-M5-COMMIT.md` T1–T11 落地）；自动化验收全绿（Rust 48 项单测、`test:m5` 145 项断言、`test:regression` 8 组、`test:m2` 9 组、`test:m4` 11 项、`test:layout`、`typecheck`、`build`、`clippy` 0 警告、Release 打包）；**第九轮复审指出的 2 项 P2（R9-1、R9-2）与 4 项 P3（R9-3~R9-6）已全部修复（`484eaf8`）并补回归，第十轮独立复审完全签收：R9-1~R9-6 全部关闭、0 个新增 P1/P2/P3 待修缺陷，M5 关闭；GUI 拖动/缩放帧率实测与录屏已补齐（§三.1、`docs/perf/gui-fps.json`、`docs/screenshots/gui-drag-zoom.gif`）**。

本报告汇总项目的自动化测试基线、关键性能实测、专项边界验证与代码审查闭环记录。前十轮审查均为**只读独立复审**：不修改业务源码，所有写仓库型验证都在系统临时目录的隔离仓库中执行，不触碰真实项目仓库；每轮报告原文存档在 [`docs/reviews/`](reviews/)。M5 功能验证以本仓库自动化套件（R1–R17 / F1–F10）为准，第九轮发现已修复并通过第十轮复核签收。

---

## 一、测试范围与策略

| 层级 | 覆盖内容 | 载体 |
|---|---|---|
| Rust 单元 / IPC 测试 | 拓扑分页与游标越界保护、Diff 精确 numstat 与 `---` 内容行、三点对比 merge-base 退出码语义、刷新截断 / 前缀 / 非截断交错 headPage 合同、工作区超限截断、合并预检 4MiB 截断与超时保守降级、M3 写操作与 Undo CAS / 外部 HEAD 漂移、M4 分叉归因、**M5 工作区文件状态解析 / 暂存与取消暂存 / 提交校验与 hook 失败 / 提交撤销（分支 CAS、unborn、detached `--no-deref`、外部提交 CAS 冲突、detached 后外部建分支再撤销返回 `HEAD_DRIFTED`）/ 4MiB 截断时 `stagedCount` 精确统计（R9-4）**、窗口工作区适配、Tauri mock runtime IPC 序列化（含 M5 参数往返）+ 外部 git 提交触发 `repo-changed` | `cargo test --lib`（**48 项**，全部在 `%TEMP%` 自建仓库） |
| 前端回归 | 真实 Pinia store + Mock IPC：Diff 竞态、纯前缀增量游标 / 空页、截断刷新（>2000）、非前缀交错刷新、`clearSelection` 复位 loading、兜底拓扑、5 万已加载前缀快路径、分支来回切换泳道稳定性 | `npm run test:regression`（8 组） |
| M5 提交工作台回归 | 真实 Pinia store + Mock IPC（F1–F7）：仅在选中 UNCOMMITTED 加载、勾选暂存非乐观、草稿跨刷新保留/切仓库清空/重开同仓保留（R9-3）、提交成功前缀刷新与 Undo、提交失败保留草稿、禁用态与连点防抖、撤销后 UNCOMMITTED 复原；真实 `CommitWorkbench.vue` SSR（F8）：空态/错误条/截断/200 行折叠/禁用态/datalist/预览；自定义渲染器挂载（F9/F9b）：复选框失败 DOM 回滚、成功保持勾选（R9-2）；截断 `stagedCount` 解耦（F10/R9-4） | `npm run test:m5`（**145 项断言**） |
| 布局算法压测 | 15 万节点生成 / 布局耗时、追加 5 万节点老节点零位移、严格拓扑违例检查、最大泳道数 | `npm run test:layout` |
| M2 功能回归 | 严格拓扑、虚拟节点、镜头补偿屏幕零位移、泳道提示、拖拽偏移、横向星轨默认取景与 resize 相机锚定、Diff hunk 解析等 9 组 | `npm run test:m2` |
| M4 功能回归 | 行号区间重叠归因、20 万行大补丁栈安全、密集交错性能护栏、降级预算等 11 项 | `npm run test:m4` |
| 工程化 | 类型检查、生产构建（gzip 体积 / Worker 分包 / CSP）、clippy 零警告、Release 单文件 EXE 打包 | `npm run typecheck` / `build` / `exe:release`、`cargo clippy --all-targets -- -D warnings` |
| 独立审查复测 | 每轮审查在仓库自带测试之外，另建独立脚本 / 真实 IPC harness / 真实 store 打包 / 真实 SFC SSR / 真实桌面端运行，对报告中的问题进行独立实证 | `docs/reviews/round1.md` ~ `round8.md` |

---

## 二、最新验收实测结果（M5 落地，基线 `901ef19`）

| 检查项 | 命令 / 手段 | 结果 | 关键数据 |
|---|---|---|---|
| 类型检查 | `npm run typecheck`（vue-tsc） | ✅ 通过 | 退出码 0 |
| 布局基准 | `npm run test:layout` | ✅ 通过 | count=150,000，layoutMs=206.2；追加 5 万=369ms；拓扑违例 0；老节点位移 0；maxLane=16 |
| M2 回归 | `npm run test:m2` | ✅ 通过 | `ok:true`，9 组（strict-topology … orbit-camera-framing、diff-hunks） |
| M4 回归 | `npm run test:m4` | ✅ 通过 | `ok:true`，cases=11 |
| 回归测试 | `npm run test:regression` | ✅ 通过 | `ok:true`，8 组；5 万已加载前缀快路径 headPage=2000、载荷 314.0 KiB、刷新约 157~171ms |
| **M5 提交工作台回归** | `npm run test:m5` | ✅ 通过 | `ok:true`，**145 项断言**（store F1–F7 + 真实 `CommitWorkbench.vue` SSR F8 + 自定义渲染器挂载 F9/F9b + 截断计数 F10 + 选区自愈 F11） |
| 生产构建 | `npm run build` | ✅ 通过 | `index-*.js` 209.32 kB → gzip **75.29 kB**；`conflict.worker` gzip 11.21 kB；CSS gzip 7.00 kB |
| Rust 单测 | `cargo test --lib` | ✅ 通过 | **48 passed / 0 failed**（M5 新增 19 项：R1–R17 + 截断 `stagedCount` 单测；全量实测约 34s，机器负载敏感） |
| 静态检查 | `cargo clippy --all-targets -- -D warnings` | ✅ 通过 | 0 警告 |
| 格式化 | `cargo fmt --check` | ⚠️ 已知存量 | 存量文件存在格式漂移（非功能问题，沿用不整仓格式化策略） |
| Release 打包 | `npm run exe:release` | ✅ 通过 | 产出 `src-tauri/target/release/commitorbit.exe`（**14,325,760 字节**，**17:27 首次构建、19:09 实测修复后重建**，内嵌前端 dist；均满足「EXE 晚于最后一次源码改动」证据链，R9-6） |
| 独立前端断言 | 真实 `src/stores/graph.ts`（仅 mock `services/git`）+ 真实 `PrecheckList.vue` SSR（R8 历史记录） | ✅ 通过 | 26/26 PASS（store 13 + SSR 13） |

> 上表为 M5 交付基线（`901ef19`）的实测记录。**2027-01-01 视觉精修后的最新实测见下节「二之二」**（本轮未改动 Rust 与 IPC，生产构建 gzip 由 75.29 kB 变为 78.12 kB）。

---

## 二之二、2027-01-01 视觉精修与泳道配色验收

本轮只改前端（设计 token、图标体系、应用图标、泳道配色），**未改 Rust / IPC / 后端逻辑**。

| 检查项 | 命令 / 手段 | 结果 | 关键数据 |
|---|---|---|---|
| 类型检查 + 生产构建 | `npm run build` | ✅ 通过 | `index-*.js` 215.93 kB → gzip **78.12 kB**；`conflict.worker` gzip 11.21 kB；CSS gzip 8.39 kB |
| 布局基准 | `npm run test:layout` | ✅ 通过 | count=150,000，layoutMs≈233~241；追加 5 万≈387~392ms；拓扑违例 0；老节点位移 0；maxLane=16（挑色改造后与基线同量级） |
| **调色板与挑色校验** | `npm run test:palette` | ✅ 通过 | 见下方明细 |
| M2 回归 | `npm run test:m2` | ✅ 通过 | `ok:true`，9 组（含 lane-hints、zero-screen-shift、branch-switch-lanes） |
| M4 回归 | `npm run test:m4` | ✅ 通过 | `ok:true`，cases=11 |
| 回归测试 | `npm run test:regression` | ✅ 通过 | `ok:true`，8 组 |
| M5 提交工作台回归 | `npm run test:m5` | ✅ 通过 | `ok:true`，**145 项断言**（视觉精修未破坏 `CommitWorkbench.vue` 的类名与纯文本按钮正则依赖） |
| Release 打包 | `npm run exe:release` | ✅ 通过 | 产出 `src-tauri/target/release/commitorbit.exe`（内嵌前端 dist，含新图标与新配色） |
| 实机配色复核 | 临时 16 提交 6 泳道仓库 + WebView2 CDP 截图 | ✅ 通过 | 6 条泳道 6 种颜色，色值与 `PALETTE` 一致；临时仓库已删除 |

### 调色板与挑色校验明细（`npm run test:palette`）

| 校验项 | 阈值 | 实测 | 结果 |
|---|---|---|---|
| 非主线色位 vs 画布语义色（6 个） | OKLab ΔE ≥ 12 | 主线青 12.02（`#488d93`）、评审琥珀 14.53、冲突红 13.04、可干净合并绿 13.64、未提交青 12.94、共同祖先白 21.67 | ✅ |
| 全部色位对画布底色 `#0d0f14` 对比度 | ≥ 4.5:1 | 最低 5.03:1（`#488d93`） | ✅ |
| 调色板内部 ΔE < 10 的近色对 | ≤ 2 对 | 2 对（`#6b8fd6` vs `#9386c4` 5.79、`#6b8fd6` vs `#8fa3ff` 8.99） | ✅ |
| 60 个确定性随机仓库首次布局 | 相邻撞色对 = 0 | 0 对，最小相邻 ΔE 11.3 | ✅ |
| 同上 | 主线色泄漏 = 0 | 0 | ✅ |
| 同上 | 语义撞车节点 = 0 | 0 | ✅ |
| 增量刷新（前插 6 提交含 merge，带 laneHints） | 撞色对 = 0 | 0 | ✅ |
| 同上 | 旧节点泳道 / 颜色零变化 | lane 变化 0、颜色变化 0 | ✅ |
| 章鱼与快建快并形态（章鱼 8/16 并发 + 快建快并 6 种，各 60 种子） | **零撞色断言** | 8 形态全部 0/60 种子出现同色相邻，最小相邻 ΔE 10.1 | ✅ |

**换色前后对比（调色板 vs 画布语义色）**：改前 10 个色位与语义色撞车，最严重 `#5bc48a` vs 可干净合并绿 `#34d399` ΔE **4.1**（几乎同色）、`#d97762` vs 冲突红 `#f87171` **6.0**、另有 3 个色位撞主线青（8.1~8.4）；改后最差 **12.0**，无一处低于 12。内部两两最小 ΔE 由 3.5 升到 5.8。

**可访问性修复**：`--text-muted` 由 `#64748b` 提亮到 `#7d8ba0`——原值在卡片底 `#151924` 上 3.69:1、控件底 `#1b2130` 上 3.38:1（低于正文 4.5:1），新值在各层背景为 4.65~5.69:1。

**挑色边界已根治**：旧版新开泳道挑色时只看 `state.lanes` 当前已占用的槽位，若相邻槽位刚被释放（`null`，但节点仍画在前 1~3 行）或稍后才出现则看不到它 → 同色相邻。修复为 `pickLaneColor(state, lane, prefer, row)` 额外用 `recentMinColorDist` 回扫最近 `RECENT_ROWS = 4` 行内 `|Δlane| ≤ 3` 的已画节点、与 `nearMinColorDist` 取小，`prefer` 早退须两者都 ≥ 10，两处调用点（新开槽、merge 第二父）补传当前提交 index。修复前 108 形态 × 40 种子扫描 14/108 形态、29/800 种子撞色（共同点 `mergeP ≤ 0.3` 快建快并；原 §6 章鱼形态 mergeP 0.5 掩盖了它），修复后 4320 布局 **0 撞色**；布局耗时 +3%（噪声级）。**浅色主题经评估与拍板不做**（只保留深色一套，`GraphRenderer.ts` 里还有画布硬编码颜色）。

---

## 三、关键性能与边界实测

| 场景 | 实测结果 | 说明 |
|---|---|---|
| 15 万节点全量布局 | layoutMs ≈ 226.3 ms | 追加 5 万节点 345.1 ms，拓扑违例 0，老节点位移 0，maxLane=16 |
| 10 万提交仓库打开 / 刷新 | Release ≈ **0.48s / 0.50s**；Debug ≈ 5.65s / 7.58s | Release 使用 `lto = "thin"`、`codegen-units = 1` |
| 5 万已加载 + 1 个前缀新提交刷新 | 载荷 **314.0 KiB**（优化前 ~7.71 MB），刷新 156.7~169.4 ms | 纯前缀增量快路径，`headPage` 封顶 2000，不清空 `commitMap`、不挤出最旧提交、选区保留 |
| 冲突行级归因（2 万隔行交错） | ≈ 72 ms | 扫描线 + 并查集 + 步数预算，Web Worker 异步执行，8 秒超时自动降级 |
| 20 万行单文件大补丁 | ≈ 51.6 ms，无栈溢出 | 已移除 `Math.min(...arr)` 大数组展开 |
| 合并预检 32,000 冲突文件（>4MiB） | `clean=false, truncated=true`，不再误判干净 | `run_git_capped` 保留真实退出码与截断标记 |
| 合并预检 `merge-tree` 超 90 秒 | 保守降级为冲突（`clean=false, truncated=true, conflictFiles=[], note`） | 绝不误判可干净合并；非法引用等真实错误仍报错 |
| 磁盘 / UI 主线程保护 | 大数据 IO 走 `spawn_blocking`；Canvas 仅视口尺寸 × DPR | 不创建超大 Canvas，不把大数组放进 Vue 深响应式 |
| **M5 100,000 提交仓提交闭环（Release 探针）** | 打开 689ms；`get_worktree_changes` 69ms；`stage_paths` 784ms；`commit_worktree_inner` **965ms**；`undo_last_inner` 248ms | 临时 `--release` 探针测后已移除；`stage`/`commit` 含 `reload_info` 全量骨架重走（与既有分支写操作同口径）；提交 IPC < 1s 达标 |
| **GUI 拖动 / 缩放帧率（Release EXE，真实 WebView2 + CDP 驱动）** | 本机 rAF 基线 **~56 fps**；拖动/缩放各段 **p95 帧间隔 18.2~18.6 ms**、HUD 活动帧率 54~56 fps；每帧 JS 绘制 **0.3~0.8 ms（峰值 1.6 ms）**；全景 6% 可见节点 ≤99、标签 ≤14；5 万条分页加载 1.85 s、10 万条 4.3 s | `npm run test:gui-perf`（`scripts/gui-perf.mjs`）；含 50,400 / 100,000 条已加载两场景与录屏 GIF；偶发 0.45~0.5 s 单帧停顿的实测与归因见 §三.1 |

### 三.1 GUI 拖动 / 缩放帧率实测（2026-12-31 补充）

- **方法**：`node scripts/gui-perf.mjs`（`npm run test:gui-perf`）启动 Release EXE，经 WebView2 远程调试端口（CDP）连接页面并驱动；用 `git fast-import` 生成 10 万提交线性夹具，经真实分页 IPC 加载到 50,400 条（partial，仍有未加载历史）与 100,000 条（full，`hasMore=false`）；再用 `Input.dispatchMouseEvent` 注入真实鼠标拖动与滚轮事件（滚轮锚点固定在主链上，缩放全程星轨保持在视野内）。页面内 rAF 探针记录相邻帧间回调间隔，同时每 120 ms 采样应用 HUD（活动帧率 / 每帧 JS 绘制耗时 / 可见节点 / 标签）。测试机：Win11 10.0.26300、16 逻辑核、15.7 GB、DPR 1.5、窗口 1440×824（舞台 1080×741）、Release EXE 14,325,760 字节（17:27 构建）。
- **手势定义**：`zoomIn` 滚轮向上 20 档（100%→350%）；`zoomOut` 向下 26 档（350%→6%）；`panDrag` 在 6% 全景下按住空地左右往返 2 个来回（每趟 46 步×16 ms）；`panZoomMix` 按住拖动 70 步、期间交替滚轮缩放；每段窗口外加 `idleBaseline`（无重绘 1.5 s）。

| 场景 | 手势 | 平均 FPS | p50 / p95 / p99 帧间隔 | HUD 活动帧率 | 每帧 JS 绘制 均值/峰值 | 可见节点 / 标签 | >25 ms 帧 |
|---|---|---|---|---|---|---|---|
| partial（50,400 条） | 基线（无重绘） | 56.1 | 17.8 / 18.5 / 18.6 ms | — | — | — | 0 |
| partial | zoomIn 100→350% | 56.1 | 17.8 / 18.4 / 19.0 ms | 56~56.2 | 0.44 / 0.5 ms | 9 / 9 | 0 |
| partial | zoomOut 350→6% | 56.1 | 17.8 / 18.4 / 18.7 ms | 55~56.1 | 0.78 / 1.5 ms | 99 / 9 | 0 |
| partial | panDrag（6% 往返） | 56.4 | 17.7 / 18.3 / 18.6 ms | 55~56.0 | 0.84 / 1.6 ms | 99 / 0 | 0 |
| partial | panZoomMix | 48.8 | 17.7 / 18.3 / 19.0 ms | 55~56.1 | 0.79 / 1.3 ms | 99 / 0 | 1 |
| full（100,000 条） | 基线（无重绘） | 56.3 | 17.7 / 18.3 / 18.7 ms | — | — | — | 0 |
| full | zoomIn 100→350% | 56.3 | 17.7 / 18.3 / 18.6 ms | 54~55.5 | 0.30 / 0.5 ms | 9 / 9 | 0 |
| full | zoomOut 350→6% | 56.3 | 17.8 / 18.2 / 18.4 ms | 56~56.1 | 0.62 / 1.2 ms | 99 / 14 | 0 |
| full | panDrag（6% 往返） | 50.8 | 17.7 / 18.4 / 18.6 ms | 56~56.3 | 0.80 / 1.6 ms | 99 / 0 | 2 |
| full | panZoomMix | 30.0 | 17.7 / 18.6 / 494.1 ms | 55~56.1 | 0.77 / 1.3 ms | 99 / 0 | 6 |

- **结论**：本机 WebView2 空闲 rAF 节奏基线为 **~56 fps**（p50 ≈ 17.8 ms，即 60 Hz 面板在 WebView2 合成下的实际上限）；拖动/缩放期间所有手势段的 **p95 帧间隔 18.2~18.6 ms**、HUD 活动帧率 54~56 fps，说明画布以**满帧**跟随输入；每帧 JS 绘制耗时仅 **0.3~0.8 ms（峰值 1.6 ms）**，约占 16.7 ms 帧预算的 2%~10%。已加载 50,400 与 100,000 条两场景的 p95 与绘制耗时无显著差异（只绘制视口内可见节点：全景 6% 下 LOD 后可见节点 ≤99、标签 ≤14，放大到 350% 时可见 9 个节点 / 9 个标签）。
- **偶发单帧长停顿（如实记录，不掩饰）**：个别手势段出现 1~6 次约 0.44~0.50 s 的单帧停顿（表内「>25 ms 帧」列），会拉低该段平均 FPS（30~56）；同一脚本 3 次完整运行中每次 8 段里有 1~3 段出现，位置与次数随机；用**不经过 CDP 输入管线**的页面内 JS 合成 PointerEvent 对照拖动同样复现（4 s 内 4 次 ~0.48 s 停顿）；停顿期间页面 JS 堆稳定（无 GC 下降）、HUD 绘制耗时仍 ≤2 ms。据此归因为 **WebView2 / 系统合成层在本机（DPR 1.5、后台有抖音/Edge 等程序）的调度抖动**，而非应用绘制瓶颈；不对应用代码做投机性修改。
- **产物与复现**：原始数据 [`docs/perf/gui-fps.json`](perf/gui-fps.json)；录屏 [`docs/screenshots/gui-drag-zoom.gif`](screenshots/gui-drag-zoom.gif)（68 帧 / 9.4 fps / 1.04 MB，演示手势：放大 20 档 → 缩小 26 档到全景 → 左右拖动 → 放大 16 档）；全景截图 [`docs/screenshots/gui-overview-100k.png`](screenshots/gui-overview-100k.png)。复现：`npm run test:gui-perf`（自动建 10 万提交夹具；需桌面会话与端口 9222，可用 `--port` 改；GIF 另需 Python + Pillow，缺失自动跳过；结束会自动还原上次仓库路径并清理临时夹具与进程）。

---

## 四、专项安全与边界验证

- **合并预检安全**：`git merge-tree` 纯内存演练（不落盘、不改 index），输出超过 4 MiB 截断时强制 `clean=false` 并展示「大量冲突（已截断）」；超时走保守降级并明确提示；`merge-base` 退出码 1（无共同祖先）与 128（真实错误）区分处理。
- **写操作安全**：分支 / 标签名经 `git check-ref-format` 校验并拒绝 `-` 开头参数注入；切分支前检查工作区、不提供无确认的 `-f` 强切；子进程统一关闭 stdin、`GIT_TERMINAL_PROMPT=0`、`GIT_EDITOR=true`、隐藏窗口、超时杀进程树。
- **Undo 安全网**：只撤销本工具发起的写操作；`switch` 回退前校验外部 HEAD 漂移（`HEAD_DRIFTED`），引用移动回退使用 `git update-ref <ref> <old> <new>` CAS，外部新提交推进后拒绝回退并将过期条目移出栈顶（仓库保持原样）；游离 HEAD 的提交撤销前校验 HEAD 仍为游离（若外部已挂到分支则 `HEAD_DRIFTED` 并保留栈顶，R9-1）；绝不 `git reset --hard`。
- **刷新与分页一致性**：统一按 `addedIsPrefix` 分流——纯前缀走轻量增量快路径；非前缀 / 截断走一致前缀 `headPage` 整体替换，保证不丢新、不丢旧、拓扑 0 违例。
- **归因可解释性**：「为什么会分叉 / 为什么会冲突」完全基于 Git 原生数据 + 本地确定性算法，不联网、不调用大模型；行级归因仅作辅助参考，是否冲突始终以 `merge-tree` 预检结果为准。
- **桌面端窗口与渲染**：默认横向星轨保留 72px 顶部留白，窗口 resize 锚定相机；默认窗口按显示器工作区自动缩小居中；Windows WebView2 默认 `--no-sandbox` 回退及其缘由已文档化（仅本进程，加载本地 `dist` + 严格 CSP）。
- **M5 提交写操作安全**：提交只执行 `git commit -F -`（信息走 stdin），不跳过任何 hooks、不 amend、不 force、不改写工作区文件；错误码 `EMPTY_MESSAGE` / `MESSAGE_TOO_LONG` / `REPO_IN_MERGE_STATE` / `NOTHING_STAGED` / `IDENTITY_MISSING` / `COMMIT_FAILED` / `COMMIT_TIMEOUT` / `INDEX_LOCKED` / `SESSION_NOT_FOUND` 全部结构化返回；撤销提交只用 `git update-ref` CAS（detached 走 `--no-deref HEAD`，根提交走 `update-ref -d`，外部新提交后 CAS 冲突并把过期条目出栈），**绝不用 `reset`**；暂存/取消暂存路径先校验（空/NUL/绝对路径/`..` → `INVALID_PATH` 且不启动 git），再以 `--literal-pathspecs` + `--` 原样传参，特殊文件名不当通配符/选项。

---

## 四之二、M5 提交工作台专项验证（T1–T11 对照）

### 5.1 后端单测（R1–R17，均已落地为 `cargo test --lib`）

| 编号 | 测试函数（`git_cli.rs` / `ops.rs`） | 断言重点与结果 |
|---|---|---|
| R1 | `status_z_parses_plain_and_rename`、`worktree_changes_real_status_rename_unborn_and_truncated` | `M `、` M`、`MM`、`??`、`A `、`D `、`R new\0old`（含工作区侧 ` R`）解析正确且重命名只产出一条；真实仓 rename + 未暂存修改 + 未跟踪；注入小上限返回 `truncated=true` 部分结果；空仓库 `headUnborn=true` ✅ |
| R2 | `r2_stage_paths_literal_handles_special_names` | 空格/中文/`a[1].txt` 与 `a1.txt`/`-dash.txt`/括号文件名精确暂存且 `a[1].txt` 不误伤 `a1.txt`；`validate_worktree_path` 放行 `*`、`:(top)x`（Windows 文件名限制已记录） ✅ |
| R3 | `r3_unstage_paths_restores_index` | 暂存后取消恢复 index、工作区字节与 mtime 不变 ✅ |
| R4 | `r4_stage_all_and_unstage_all_respect_gitignore` | `add -A` 不吞 `.gitignore` 忽略项且包含删除；`unstage_all` 清空暂存、保留工作区删除/新文件 ✅ |
| R5 | `r5_unstage_on_unborn_head_uses_rm_cached` | 空仓库 stage/unstage/全部取消均走 `rm --cached` 回退，index 清空、文件保留、空 index 的 `did not match any files` 容忍 ✅ |
| R6 | `r6_stage_rejects_invalid_paths_without_spawning_git` | 空数组、空串、`..\etc`、绝对路径、NUL 均 `INVALID_PATH`，且传入不存在的仓库目录仍返回 `INVALID_PATH`（证明未启动 git 子进程） ✅ |
| R7 | `r7_commit_requires_nonempty_message` | 空/纯空白 → `EMPTY_MESSAGE`；>4000 字符或 NUL → `MESSAGE_TOO_LONG`；HEAD 不变、栈空、暂存保留 ✅ |
| R8 | `r8_commit_nothing_staged_is_rejected` | 无暂存 → `NOTHING_STAGED`，无新提交、栈不变 ✅ |
| R9 | `r9_commit_refused_in_merge_state` | `MERGE_HEAD` / `rebase-merge/` / `rebase-apply/` / `CHERRY_PICK_HEAD` 任一存在 → `REPO_IN_MERGE_STATE`，HEAD 不变；解除后可正常提交 ✅ |
| R10 | `r10_commit_creates_commit_with_multiline_message` | HEAD 推进、`HEAD^1` 等于旧 HEAD、多行信息逐字保留、`subject`/统计与 `--numstat` 一致；Undo 条目 `kind="commit"`、label `提交 "feat: 多行提交标题"`、快照字段正确、第二次提交 id 递增且 label 截断 40 字符 ✅ |
| R11 | `r11_commit_hook_failure_preserves_state` | `pre-commit` 返回 1 → `COMMIT_FAILED` 且 stderr/message 含 hook 文本，HEAD 不变、暂存仍在、未压栈 ✅ |
| R12 | `r12_commit_undo_moves_branch_back_keeping_index_staged` | 撤销后分支/HEAD 指回旧 OID、`diff --cached` 仍列出原文件、工作区字节与 mtime 不变、提交对象可从 `main@{1}` reflog 取到、撤销后可再次提交 ✅ |
| R13 | `r13_commit_undo_blocked_after_external_commit` | 外部再提交后撤销 → `CAS_CONFLICT`，分支停在外提交，条目出栈，更早条目仍可撤销且不影响外提交 ✅ |
| R14 | `r14_commit_undo_on_unborn_root_deletes_branch` | 根提交撤销：分支引用消失、HEAD 回到 unborn、index 保留暂存、文件仍在 ✅ |
| R15 | `r15_commit_undo_in_detached_head_uses_no_deref` | detached 提交撤销：`HEAD` 回旧 OID、仍为游离态、任何分支未移动、改动回暂存 ✅ |
| R16 | `r16_commit_rejected_without_open_session` + `ipc_tests.rs` | 无会话 commit/stage 均 `SESSION_NOT_FOUND` 且不执行 git；IPC 往返校验 `get_worktree_changes` / `stage_paths` / `unstage_paths` / `stage_all` / `commit_worktree`（camelCase 参数与返回、栈顶 `kind=commit`、`undo_last` 恢复、未打开会话拒绝提交） ✅ |
| R17 | `r17_commit_undo_detached_rejected_when_head_attached_to_new_branch` | **R9-1**：detached 提交后外部 `git switch -c tmp` 在顶端建分支并切过去 → `undo_last_inner` 返回 `HEAD_DRIFTED`、栈顶保留、`.git/HEAD` 内容与 `tmp`/`main`/暂存区/工作区均不变；`git switch --detach <new>` 回到游离后重试撤销成功且 `tmp` 不受影响 ✅ |
| R9-4 | `worktree_changes_truncated_staged_count_is_decoupled_from_entries`（`git_cli.rs`） | 注入上限 10B/2B 强制截断：`entries` 只解析出部分/0 条，但 `staged_count` 仍由 `git diff --cached --name-only -z -M` 精确返回 2（与列表截断解耦）；完整列表与 unborn 仓库的 `staged_count` 亦对齐 ✅ |

> 备注：`commit_missing_identity_is_friendly`（原计划可选）未落为单测——跨平台环境变量隔离不稳，`IDENTITY_MISSING` 分支通过代码路径与错误码契约保障，留待独立复审或手工验收复核。

### 5.2 前端回归（F1–F11，`npm run test:m5`，145 项断言全绿）

| 编号 | 用例（`scripts/test-m5.mjs`） | 结果 |
|---|---|---|
| F1 | `workbench_loads_only_for_worktree_node`：仅选中 UNCOMMITTED 触发 `get_worktree_changes`；选真实提交不触发；切仓库列表被替换为仓库 2 内容 | ✅ |
| F2 | `toggle_stage_follows_backend_truth`：请求在途不乐观翻转；成功后以后端 `changes` 覆盖；失败保留原勾选并展示 `commitError`；已暂存条目取消勾选调用 `unstage_paths` | ✅ |
| F3 | `commit_message_survives_refresh`：`performRefresh(true)` 后草稿与勾选保留；切仓库清空；切回原仓库恢复按路径保存的草稿；**重开同一仓库（A→A）保留正在编辑的草稿（R9-3）** | ✅ |
| F4 | `submit_commit_success_flow`：只调一次 `commit_worktree`；清空输入；`opsNotice`/`commitNotice` 含短 sha + subject；前缀增量（游标 +1、已加载 +1、旧提交不丢、新节点入布局）；选区仍为 `UNCOMMITTED`；Undo 首条 label 为 `提交 "…"`；列表刷新为剩余改动 | ✅ |
| F5 | `submit_commit_failure_keeps_draft`：`COMMIT_FAILED` / `COMMIT_TIMEOUT` 时草稿、勾选保留，`commitError` 展示后端原因，不触发刷新、选区不跳变 | ✅ |
| F6 | `commit_button_disabled_states`：空信息 / 无暂存 / `commitBusy` / `mode !== 'local'` 不发 IPC；连点三次只发一次请求且后两次立即返回 null | ✅ |
| F7 | `undo_after_commit_restores_staged_worktree_view`：`runUndoLast` 调 `undo_last`、重新拉取工作区列表、UNCOMMITTED 节点重新出现、暂存数恢复为 1、提示「已撤销」 | ✅ |
| F8 | `commit_workbench_ssr_states`：真实 `CommitWorkbench.vue` 服务端渲染断言——未加载/空态文案、错误条与成功提示、截断提示、空仓库提示、230 项仅渲染 200 行 + 「还有 30 项未显示」、四类禁用态与可用态（含 tooltip 原因）、状态徽标与重命名旧→新路径、`+N −M` 与预览 Diff、datalist 去重上限 50 | ✅ |
| F9 / F9b | 真实 `CommitWorkbench.vue` 用 Vue 自定义渲染器挂载，复刻浏览器「先原生翻转 `checked` 再派发 `change`」：后端失败（`INDEX_LOCKED`）后 `el.checked` 必须回滚为 `false`、徽标/store 保持未暂存（R9-2）；成功后 `stagedCount=1` 且复选框保持勾选 | ✅ |
| F10 | 截断 `stagedCount` 解耦（R9-4）：`entries` 仅未跟踪条目、`truncated=true`、`stagedCount=2` 时 store 取后端值 2、提交按钮可用、不得显示「暂存区为空」；缺失 `stagedCount` 字段时回退按 `entries` 统计 | ✅ |
| F11 | 选区自愈（实测反馈缺陷）：把全部改动提交后工作区干净、`UNCOMMITTED` 节点消失 → 选区必须自动清空（不得保留幽灵选区），`activeDiff/compareDiff` 归零；之后单击真实提交为单选、再点另一个才进入双选，且双选不含虚拟节点 | ✅ |

> **实测反馈修复（2026-12-31 19:09，在演示仓库 `E:\gittestdemo` 实测发现）**：现象是「提交全部改动后 `UNCOMMITTED` 节点消失但选区仍停在它上面，右栏显示已消失的『工作区未提交』，再点真实提交就组成幽灵双选」。根因：`performRefresh` 的 prefixFastPath 与无变化分支未清理失效虚拟选区（`selectedShas` 里 `UNCOMMITTED`/`STASH-*` 被恒放行）。修复：`performRefresh` 收敛处按刷新后 `commits`（含现存虚拟节点）回收失效选区并复位 diff，`runUndoLast` 改为按 UNCOMMITTED 节点是否存在刷新工作区列表；新增回归 F11。部分提交（仍有剩余改动）时节点仍在、选区保留，F4 语义不变。

### 5.3 手工验收清单（§5.3）执行情况

| # | 项目 | 自动化 / 实测证据 | 状态 |
|---|---|---|---|
| 1 | 基本闭环（改文件→勾选→预览→Ctrl+Enter→节点生长→提示短 sha） | F4/F8 + R10 + 前缀增量回归 | ✅ 自动化覆盖 |
| 2 | 部分暂存（改 3 文件只提交 1 个） | F2/F4 + R2/R3 | ✅ 自动化覆盖 |
| 3 | 中文 / 空格 / 通配符文件名 | R2（`a[1].txt`、`-dash.txt`、中文空格；`*`/`:` 受 Windows 文件系统限制见契约） | ✅ 自动化覆盖 |
| 4 | hook 拒绝与超时 | R11 实证 `pre-commit exit 1` 透传；`sleep 70` 超时路径由 60s 常量与 `TIMEOUT→COMMIT_TIMEOUT` 映射保障（未真等 70 秒，超时映射另由 `run_git_ops` 既有超时机制复用） | ✅ 拒绝已实证；超时映射代码审查确认 |
| 5 | 合并中间态阻断 | R9（MERGE_HEAD/rebase-merge/rebase-apply/CHERRY_PICK_HEAD） | ✅ 自动化覆盖 |
| 6 | 大仓性能（10 万提交、5 万已加载） | Release 探针：commit 965ms、undo 248ms；5 万已加载前缀快路径由 `test:regression` R4-1 断言（载荷 314KiB、不丢旧提交、选区保留）；旧节点零位移由 `test:m2` / `test:layout` 断言；**GUI 拖动/缩放帧率由 `npm run test:gui-perf` 实测（§三.1，p95 帧间隔 18.2~18.6 ms、每帧绘制 0.3~0.8 ms、录屏 `docs/screenshots/gui-drag-zoom.gif`）** | ✅ 后端/算法 + GUI 帧率均已实测 |
| 7 | 外部并发 `git add` | F3（watcher 刷新保留草稿）+ F1（写后/刷新重拉列表） | ✅ 自动化覆盖 |
| 8 | 撤销链（新建分支→提交→撤销×2；外部追加提交后 CAS 冲突出栈） | R12/R13/R14/R15 + F7 | ✅ 自动化覆盖 |
| 9 | detached HEAD 提交撤销 | R15（正常游离撤销）+ R17（外部在顶端建分支后撤销被 `HEAD_DRIFTED` 拦截、栈顶保留、回到游离后重试成功） | ✅ 自动化覆盖 |
| 10 | 压测模式无提交入口 | `App.vue` `v-if="store.mode === 'local'"`；F6/F8 非 local 禁用且不发 IPC | ✅ 代码 + SSR 覆盖 |

> **GUI 自动化与人工步骤**：Release EXE 已做约 7 秒启动烟雾验证（进程持续运行未崩溃、无残留进程），并由 `scripts/gui-perf.mjs` 经 WebView2 CDP 真实驱动 10 万条已加载仓库完成拖动/缩放帧率实测与录屏（§三.1）；「桌面端逐项人工点击」未由人工逐条执行，界面行为由真实 SFC SSR + 真实 store + 自定义渲染器挂载交互回归 + 本次 GUI 自动化手势共同覆盖。

---

## 五、十轮代码审查闭环记录（M1–M5 阶段；第十轮完全签收，M5 关闭）

| 轮次 | 审查基线 | 核心发现 | 闭环结果 | 报告原文 |
|---|---|---|---|---|
| 第一轮 | `7123b40`（M3+M4 初次提交） | 3 项 P1（合并预检 >4MiB 误判 clean、586 KiB 补丁栈溢出、主线程平方级归因卡死）+ 多项 P2/P3（pathspec 字面化、Diff 增删漏算、Undo 漂移、Diff 竞态、分页游标等） | `4a00fb4` 集中加固，补回归测试与 Worker 化 | [round1.md](reviews/round1.md) |
| 第二轮 | `4a00fb4` | 一轮 3 项 P1 全部实证修复；新发现 NEW-1（P1：新增 >2000 截断时丢提交）、NEW-2/3（P2：`clearSelection` loading 卡死、兜底拓扑违例） | `792c6c1` 修复并补回归组 | [round2.md](reviews/round2.md) |
| 第三轮 | `792c6c1` | 新发现 NEW-4（P2：非截断交错刷新丢旧提交）、NEW-5（P3：工作区截断 `truncated` 不可达）、NEW-6（P3：phantom DELETE） | `15a28af` 修复 | [round3.md](reviews/round3.md) |
| 第四轮 | `15a28af` | 前三轮阻断项全清；新发现 R4-1（P2：大已加载集合下每次新增全量重建，载荷 7.71 MB）、R4-2~4（P3：无条件下重取 Diff、5 万边界选区挤出、文档 gzip 数字） | `6fc299e` 起补 `addedIsPrefix` 前缀快路径与条件收紧 | [round4.md](reviews/round4.md) |
| 第五轮 | 前缀快路径提交后 | **本轮可签收**；R4-1~R4-4 全部实证修复；余 R5-1/R5-2（P3 性能观察：前缀刷新仍整图重排、后端全量 revwalk） | 前插快路径载荷由 7.71 MB 降至 ~302 KiB；后续泳道稳定提交继续优化 | [round5.md](reviews/round5.md) |
| 第六轮 | `507bdc8` | 实机驱动桌面端发现 R6-1（P1：默认横向星轨主链贴顶被裁切，M1 遗留）、R6-2（P3：小屏窗口被任务栏遮挡）、R6-3（P3：`--no-sandbox` 未文档化） | `cbe99e5` 修复取景、resize 锚定与窗口适配，补断言与文档 | [round6.md](reviews/round6.md) |
| 第七轮 | `cbe99e5` | R6-1~R6-3 在真实 Release EXE 上实证通过；新发现 R7-1（P2：`merge-tree` 超时直接报错、4MiB 用例贴近 90s 临界抖动） | `66a9d10` 超时保守降级 + 确定性单测 + 用例瘦身 | [round7.md](reviews/round7.md) |
| 第八轮 | `66a9d10` | R7-1a~e 逐项核验全部通过，基线全绿，独立验证 26/26 PASS；**完全签收，0 待修缺陷**；O-1~O-3 无需处理，O-4（`.workbuddy/` 未跟踪）建议处理 | O-4 已通过 `4da1580` 将 `.workbuddy/` 加入 `.gitignore` | [round8.md](reviews/round8.md) |
| 第九轮 | `0a0230c`（M5） | 2 项 P2：R9-1 detached 提交后外部建分支再撤销会把符号 HEAD 改写为裸 OID 且撤销未生效；R9-2 复选框失败态 DOM 未回滚。4 项 P3：R9-3 重开同仓清草稿、R9-4 4MiB 截断时 `stagedCount` 误判、R9-5 AGENTS 两处旧数字、R9-6 Release EXE 构建早于 `ops.rs` 最终修改 | 全部修复：R9-1 预检/执行前校验 HEAD 仍游离（`HEAD_DRIFTED` 保留栈顶）+ R17；R9-2 `onToggle` 显式回写 + F9/F9b；R9-3 A→A 保留草稿 + F3；R9-4 后端 `stagedCount` 精确统计 + 前端优先取值 + Rust 单测/F10；R9-5 文档数字同步；R9-6 在修复提交 `484eaf8` 之后重建 EXE（17:27 构建，14,325,760 字节，源码/测试/配置均早于 EXE）；另修正 O-1 存量表述；第十轮复审已逐项核验关闭（见下行） | [round9.md](reviews/round9.md) |
| 第十轮 | `484eaf8`/`988b57d`（第九轮修复） | R9-1~R9-6 逐项核验全部关闭（变异测试证实 R17、F9/F9b、F10 均非空转）；复核无回归；**完全签收，0 个新增 P1/P2/P3**；仅 5 条观察项无需改业务代码（`AGENTS.md:351` PLAN 引用措辞、`symbolic_head_ref` 失败放行 + 微秒级 TOCTOU、`count_staged_files` 8MiB 回退、round9 报告未落盘【本轮归档已补】、O-2~O-11 继承状态） | 复审通过，R9-1~R9-6 关闭，**M5 关闭** | [round10.md](reviews/round10.md) |

> 说明：审查过程中关闭的阻断项以 P1/P2 计，第八轮基线实现 **0 个 P1/P2/P3 待修缺陷**；第九轮（M5）发现 2 项 P2 + 4 项 P3，已全部修复并补回归（Rust 48 项、`test:m5` 145 断言），**第十轮复审完全签收（0 个新增待修缺陷，M5 关闭）**。O-1（降级保留 `already_up_to_date`）、O-2（`--allow-unrelated-histories` 重试超时无独立单测）、O-3（生产 90 秒超时取舍）均为经评审确认的有意行为，记录于 `AGENTS.md` 第 15、16 条契约。

---

## 六、复现测试

```powershell
# 前端类型检查 / 生产构建
npm run typecheck
npm run build

# 算法与回归测试
npm run test:layout        # 15 万布局耗时 / 严格拓扑 / 追加 5 万零位移
npm run test:palette       # 泳道调色板约束 + 邻居感知挑色（语义色距离 / 对比度 / 近色对 / 60 随机仓 + 增量刷新；改 PALETTE 或挑色逻辑必跑）
npm run test:m2            # M2 9 组回归
npm run test:m4            # M4 11 项归因回归
npm run test:m5            # M5 提交工作台 145 项断言（真实 store F1–F7 + CommitWorkbench.vue SSR F8 + 自定义渲染器挂载 F9/F9b + 截断计数 F10）
npm run test:regression    # 真实 Pinia store 8 组回归

# 图标重新生成（改 src/assets/brand.js 后）
npm run gen:icons

# Rust 单测（先确保 cargo 在 PATH；cargo 相关命令请串行执行）
cd src-tauri
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
cargo test --lib
cargo clippy --all-targets -- -D warnings

# 单跑 4MiB 合并预检大数据用例（约 60~70 秒，慢机可用）
cargo test --lib merge_preview_over_4mib

# 打包 Release 单文件 EXE
cd ..
npm run exe:release        # 产物：src-tauri/target/release/commitorbit.exe
```

> 环境：Windows 11 / Node.js 22 / Rust stable（`x86_64-pc-windows-msvc`）/ Tauri 2 / WebView2 运行时 / Git CLI。Rust 测试全部在系统临时目录自建仓库，不依赖本机固定路径。

---

## 七、验收结论

| 维度 | 结论 |
|---|---|
| 功能正确性 | ✅ M1–M5 全部实现；M5 按 `docs/PLAN-M5-COMMIT.md` 完成工作区文件级状态、暂存/取消暂存、提交与可撤销提交；前十轮审查问题全部闭环 |
| 前端展示与交互 | ✅ M1–M4 卡片 / 弧线 / 按钮隐藏 / 兜底提示 / 默认取景 / 窗口适配经真实 SSR 与桌面端实测；**M5 提交工作台经真实 `CommitWorkbench.vue` SSR + 自定义渲染器挂载共 145 项断言验证（含空态/错误/截断/折叠/禁用态/datalist/预览/复选框失败 DOM 回滚与成功保持）** |
| 性能与稳定性 | ✅ 15 万节点布局 ~206ms；Release 10 万提交打开 ~0.48s（M5 探针 `reload_info` 689ms 含测试环境抖动）；5 万前缀刷新 ~0.3MB 载荷；10 万提交仓提交 IPC 965ms、撤销 248ms |
| 工程化 | ✅ typecheck / layout / m2 / m4 / m5 / regression / build / clippy / Release 打包全绿（Release EXE 14,325,760 字节，17:27 于修复提交 `484eaf8` 之后重建） |
| 文档一致性 | ✅ README / AGENTS / 本报告已同步 M5 实测数据（Rust 48 项、test:m5 145 断言、gzip 75.29 kB）与 GUI 帧率实测（§三.1、`docs/perf/gui-fps.json`、`docs/screenshots/gui-drag-zoom.gif`、`docs/screenshots/gui-overview-100k.png`） |
| 待修缺陷 | 前九轮 0 个未关闭缺陷：第九轮 2 项 P2 + 4 项 P3 已全部修复并补回归；**第十轮独立复审完全签收：R9-1~R9-6 全部关闭，0 个新增 P1/P2/P3，M5 关闭**（报告 `docs/reviews/round10.md`）；原待补的 GUI 交互录屏已由 `npm run test:gui-perf` 补齐（§三.1） |
