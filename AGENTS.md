# CommitOrbit（星轨）项目指令（AGENTS.md）

> 本文件是本项目的持久上下文，AI 助手在新对话开始工作前**必须先完整阅读**。
> 最后更新：2027-01-01（M1–M5 全部交付并关闭；本轮做**前端视觉与交互精修**：设计 token 收拢到 `src/styles.css`、统一线性图标组件 `src/components/Icon.vue`、应用图标重做并统一几何来源 `src/assets/brand.js` + `npm run gen:icons`、泳道配色改为邻居感知挑色并换掉与语义弧撞车的色位（`npm run test:palette` 校验），并以「回扫最近 4 行已画节点」根治了挑色算法同色相邻边界；旧 `scripts/gen-icon.mjs` 与 `npm run icons` 已删除，**改图标只跑 `npm run gen:icons`**。M5 状态：Rust 单测 48 项、`test:m5` 145 断言全绿，第九轮 R9-1~R9-6 已修复（`484eaf8`）、第十轮独立复审完全签收。详见第四节「2027-01-01 视觉精修」与第八节第 18 条。
> 与用户交流使用中文；用户是本科生（Git 基础尚在系统学习中），涉及 Git 底层概念（如分支指针、merge-base、reflog、CAS update-ref）时多用类比与图示解释。
> 动手改代码前先核对第八节「已踩过的坑」，避免重复犯错；下一步做什么直接看第十节「下一步路线图」与第十一节「开场白」。

---

## 一、项目身份与定位（不要和 CodeHub 混淆）

- **项目名**：CommitOrbit（中文品牌名「星轨」，Slogan：*Every commit in orbit. / 让每次提交各归其轨*）。
- **仓库位置**：`E:\commitorbit`（独立 Git 仓库，本地 `main` 分支；远端为 `origin = https://github.com/olilter/commitorbit.git`（GitHub 仓库 `olilter/commitorbit`），本地 `main` 已跟踪 `origin/main`。**不要擅自 push 到 CodeHub**；推送到本仓库远端前先与用户确认）。
- **它是独立桌面产品**，不是 CodeHub 的子模块：
  - 关联项目 CodeHub（毕设代码托管与评审平台）在 `E:\IDEA\codehub`，远程是 `https://github.com/olilter/codehub.git`。CommitOrbit **只读取** CodeHub 的源码思路做参考/移植，**未经用户明确要求不要修改 `E:\IDEA\codehub` 下的任何文件**。
  - CodeHub 自己有一份 `E:\IDEA\codehub\AGENTS.md`，若确需改 CodeHub 必须先读它。
- **产品定位**：高性能本地 Git 提交图谱工作台（对标 GitKraken / Fork / GitButler，但走差异化路线，不做"另一个免费版 GitKraken"）。
  - **性能底座**：冷启动 < 0.8s、10 万+ 提交平移缩放稳定 60fps、内存远低于 Electron+JVM 方案。
  - **差异化卖点**（后续里程碑重点）：
    1. 横向星轨泳道 + 自由排布 + **PR/评审/冲突关系弧**直接画在图上（竞品多把 PR 藏在侧栏列表）。
    2. **三方合并冲突预检红/绿弧**（把源/目标分支关系预判画出来）。
    3. **工作区未提交改动与 Stash 虚拟节点入图**（本地独占，云端图谱画不出来）。
    4. `.git` 文件监听驱动的**实时生长图谱**（外部终端 `git commit` 后节点自动长出，无需手动刷新）。
    5. **本地可解释的冲突与分叉归因**：预检红/绿弧之上，进一步高亮引入冲突的提交路径、定位两边同时修改的行号区间（纯本地确定性算法，见第十节 M3-C / M4）。
- **纯本地轻量铁律（2026-12-31 用户明确拍板，后续不要擅自推翻或加回）**：
  - CommitOrbit 是**纯本地、零外部服务依赖的单文件 EXE 工具**，双击即跑，不要求联网、不要求 CodeHub 后端运行、不要求 Ollama 运行。
  - **已明确废弃**：① 对接 CodeHub 云端 REST API 拉 PR 评审弧（云端平台仍在打磨，鉴权/接口版本耦合违背本地工具定位）；② 接入 Ollama 或任何大模型做 AI 冲突解释（数 GB 模型与显存开销不轻量，且生成式幻觉对 Git 初学者有误导风险）。
  - 后续所有「为什么分叉 / 为什么冲突」能力一律用 Git 原生数据 + 本地确定性算法实现。
- **品牌标识配置**：`productName: CommitOrbit`，窗口标题 `CommitOrbit · 星轨`，`identifier: com.commitorbit.desktop`，npm 包名 `commitorbit`，Rust lib 名 `commitorbit_lib`。

---

## 二、本机环境与工具链（已装好，勿重复安装）

- **Node.js**：v22.22.0（`node`、`npm` 在 PATH 中）；npm 安装建议带 `--registry=https://registry.npmmirror.com`。
- **Rust**：1.101.0 stable（`x86_64-pc-windows-msvc`），由 `rustup-init` 安装到用户目录：
  - **重要**：`C:\Users\25234\.cargo\bin` **在旧进程启动的 PowerShell 会话 PATH 里可能找不到 `cargo`**。每次跑 cargo 前先执行：
    `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`
- **Cargo 镜像已配好**：`C:\Users\25234\.cargo\config.toml` 配置了 `rsproxy.cn` 稀疏索引（官方源直连只有 ~10KB/s，**不要删掉镜像配置或改回官方源**）。
- **C++ 构建工具**：MSVC 已安装在 `D:\vs`（Tauri 链接正常）；Windows 11 自带 WebView2 运行时。
- **核心依赖版本**（锁在 `Cargo.toml` / `package.json`）：
  - 前端：Vue 3.5 + TypeScript 5.7 + Vite 6 + Pinia 2 + `@tauri-apps/api` 2 + `@tauri-apps/plugin-dialog` 2。**刻意不装 Element Plus / Tailwind**（当前生产包 gzip 后 JS 约 75.29KB，保持轻量）。
  - Rust：Tauri 2、`tauri-plugin-dialog` 2、`gix` **0.91.0**（默认 features）、`notify` **6.1.1**、`serde` / `serde_json`；dev-dependencies 里 `tauri` 开启了 `test` feature 用于 mock IPC 测试（不进生产二进制）。**仍未引入 `git2`**（Diff 与预检走 `git` CLI 子进程，更轻且兼容用户 git 配置）。

---

## 三、常用命令与验证流程

工作目录均为 `E:\commitorbit`（Bash 工具中路径为 `/e/commitorbit`）：

```powershell
# 桌面热更新开发（推荐，能调真实 Rust IPC；Vite dev 端口固定 5178）
npm run tauri dev

# 打包内嵌前端 dist 的免服务单文件 EXE（双击即跑，无需起 Vite）
# 日常大仓压测与分发请用 Release EXE（Debug 未优化 gix 遍历 10 万提交打开约 5.65s / 无变化刷新约 7.58s，Release 约 0.48s / 0.50s）
npm run exe:release
# 产物：E:\commitorbit\src-tauri\target\release\commitorbit.exe
npm run exe:debug   # 快速调试包（约 23MB）：E:\commitorbit\src-tauri\target\debug\commitorbit.exe

# 前端类型检查 + 生产构建
npm run build

# 10 万布局耗时（带性能回归阈值）/ 严格拓扑 / 追加 5 万老节点零位移验证（纯 Node，不需 Rust）
npm run test:layout

# 泳道调色板约束 + 邻居感知挑色校验（语义色距离 / 对比度 / 近色对 / 60 随机仓 + 增量刷新撞色与旧节点稳定性；纯 Node）
# 改 src/core/layout.ts 的 PALETTE 或挑色逻辑后必须跑
npm run test:palette

# 从 src/assets/brand.js 的唯一几何来源重新生成全部图标（PNG / ICO / favicon.svg / 顶栏 brand-mark.svg）
npm run gen:icons

# M2 前插合并拓扑 / 虚拟节点 / 镜头补偿零位移 / laneHints / 横向星轨取景与 resize 相机锚定 / Diff hunk 解析（纯 Node）
npm run test:m2

# M4-B 冲突行号区间重叠纯函数测试（含 20 万行栈安全、密集交错性能护栏与降级预算，共 11 用例）
npm run test:m4

# M5 提交工作台回归：真实 store（F1–F7）+ 真实 CommitWorkbench.vue SSR（F8）+ 自定义渲染器挂载交互（F9/F9b）与截断计数（F10）+ 选区自愈（F11），共 145 项断言
npm run test:m5

# Store 级回归（esbuild 打包真实 Pinia store + Mock IPC，验证过期 Diff 丢弃与游标偏移/空页续拉）
npm run test:regression

# Rust 单元测试（先加 PATH；必须串行，不与其它 cargo 命令并发）
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; cd src-tauri; cargo test --lib -- --nocapture
```

**修改完成后的最低验收标准**：
1. `npm run build` 通过（内含 `vue-tsc --noEmit`）。
2. `npm run test:layout`、`npm run test:m2`、`npm run test:m4`、`npm run test:regression`、`npm run test:m5` 通过（加固后实测：10 万布局约 200~230ms，拓扑违例 0，追加 5 万老节点位移 0；`bench-layout.mjs` 设有 2000ms / 3000ms 防退化阈值；gzip 后 JS 约 78.12 kB（2027-01-01 视觉精修后实测，以 `npm run build` 为准），Worker 分包约 11.21 kB）；GUI 侧可另跑 `npm run test:gui-perf`（真实 Release EXE + WebView2 CDP 拖动/缩放帧率实测与录屏，需桌面会话，产出 `docs/perf/gui-fps.json` 与 `docs/screenshots/gui-drag-zoom.gif`）。
3. **改了 `src/core/layout.ts` 的 `PALETTE` 色值或挑色逻辑时，额外必须跑 `npm run test:palette`**（调色板与语义色距离、对比度、近色对数量、60 随机仓 + 增量刷新的相邻撞色与旧节点稳定性、章鱼/快建快并形态零撞色断言，见第八节第 18 条）。
4. 涉及 Rust 改动时：`cargo test --lib` 通过（M5 后共 **48 项测试**，全部在 `std::env::temp_dir()` 自建仓或纯函数断言，不依赖 `E:\IDEA\codehub` 等固定路径；新增 M5 的 R1–R17、截断 `stagedCount` 单测与 IPC 往返断言，M5 性能探针为临时测试已移除；本机全量实测约 33~70 秒，取决于机器负载）。`cargo clippy --all-targets -- -D warnings` 必须 0 警告；存量历史代码尚未全仓 `cargo fmt`（避免无关格式化重排污染 diff）。

---

## 四、当前进度（截至 2027-01-01，M1–M5 全部完成；本轮做视觉精修与泳道配色）

- **2027-01-01 视觉与交互精修（已落地并全绿）**：目标——清爽现代、去掉"网页 AI 味"、严格统一设计规范，不动后端逻辑。
  - **设计 token 收拢**：`src/styles.css` 顶部 `:root` 成为全应用唯一颜色 / 圆角 / 间距 / 字号 / 阴影 / 动效来源（73 个变量）；按钮与输入框用 `:where()` 零特异性统一声明基座，组件只写变体；控件密度收敛为两级（顶栏/浮层 28px、面板内 24px）；深色细滚动条统一（含 Diff 横向滚动条）；`prefers-reduced-motion` 与 `:focus-visible` 全局生效。
  - **可访问性修复**：`--text-muted` 由 `#64748b` 提亮到 `#7d8ba0`（原值在卡片底 `#151924` 上仅 3.69:1、控件底 `#1b2130` 上 3.38:1，低于正文 4.5:1；新值在各层背景为 4.65~5.69:1）。
  - **图标体系统一**：新增 `src/components/Icon.vue`（24×24 viewBox、线性、`currentColor`、默认线宽 1.7，共 27 个图标），替换全部字符字形图标（`✕ ▾ ▸ ⇄ ↩ ● +`）。
  - **顶栏与布局层级**：顶栏按「仓库 / 同步 / 引用 / 视图」分组，只保留「打开仓库」一个填充型主操作，「监听中」「已加宽」改为描边型开关态；状态条改左状态右读数并溢出省略；右栏分节与卡片间距统一；窄窗口（1180px / 1200px 断点）隐藏次要提示、修复 HUD 与图例互相遮挡。
  - **应用图标重做**：`src/assets/brand.js` 是图标几何的**唯一真实来源**（32×32 设计网格：圆角画板 + 透明留白 + 描边 + 青色星轨 + 琥珀卫星节点；16/24px 用简化版），`scripts/gen-icons.mjs`（零依赖，自带 5×5 超采样抗锯齿与 PNG/ICO 编码）从它生成 `src-tauri/icons/{16,24,32,48,64,128,256}.png` + `icon.png` + 多档 `icon.ico`（16/24/32/48/64/256）+ `public/favicon.svg` + 顶栏 `src/assets/brand-mark.svg`。`tauri.conf.json` 的 `bundle.icon` 已扩到全部档位。**改图标只改 `brand.js` 后跑 `npm run gen:icons`**；旧 `scripts/gen-icon.mjs` 与 `npm run icons` 已删除（它会用旧几何覆盖新图标）。
  - **泳道配色（邻居感知挑色 + 换色）**：`src/core/layout.ts` 的颜色分配由全局计数器 `colorSeq++ % PALETTE.length` 改为 `pickLaneColor(state, lane, prefer, row)`——看左右各 3 条已占用泳道 + 回扫最近 4 行已画节点、用模块级 `Float32Array` 预计算 OKLab 距离矩阵、禁止主线色下标 0 分给非主线泳道、优先继承（merge 父继承子色 / 泳道沿用旧色）但撞色时重挑，并平衡颜色使用次数。`PALETTE` 换掉 10 个与画布语义弧撞车的色位（保留 idx 0/1/5/11）。**验收用 `npm run test:palette`**（见第三节与第八节第 18 条）。
  - **挑色边界已根治（同日二次改造）**：`recentMinColorDist` 回扫最近 `RECENT_ROWS=4` 行补齐邻居集合，修复「槽位刚释放、节点仍在屏上却看不到」的同色相邻；`test:palette` §6 由只报告改为 8 种形态（章鱼 8/16 + 快建快并 6 种）**零撞色断言**；修复前 108 形态 × 40 种子扫描 14/108 形态有撞色（`mergeP ≤ 0.3` 快建快并），修复后 4320 布局 0 撞色、布局耗时 +3%（噪声级）。
  - **回归**：`npm run build`（gzip JS 78.23 kB）、`test:layout`（15 万节点 242.1ms、拓扑违例 0、追加 5 万位移 0）、`test:palette`（§6 全断言通过）、`test:m2`、`test:m4`(11)、`test:regression`(8 组)、`test:m5`(145 断言) 全绿。
  - **浅色主题不做（2027-01-01 用户拍板）**：只保留深色一套。已评估但弃做——14 个泳道色在浅底全部低于 4.5:1，且画布/组件有约 30 处硬编码色不在 token 里，要做需三件套（token 全覆盖 + 画布主题对象 + 浅色调色板与语义色），工作量约 1.5~2 天并带来长期双份维护税。不要擅自加回，除非用户明确重启。
- **Git 基线提醒**：M2 基线为本地 commit `8af2088`，**M3 + M4 已在用户确认后合并提交为一个里程碑基线 commit**（紧跟在 `8af2088` 之后，本地 `main`，未 push）。后续改动 AI 不要擅自 commit（需先问用户）；所有测试写操作全部在 `std::env::temp_dir()` 临时仓库执行，**严禁在 `E:\commitorbit` 或 `E:\IDEA\codehub` 真实仓库上跑测试性 checkout/branch/reset**。
- **M1 已完成**：gix 拓扑遍历与 offset 分页、三层 Canvas + 标签池、双方向布局、拖拽排布、Hover 高亮、单/双选与关系弧管线。
- **M2 已全部完成并实测通过（build / test:layout / test:m2 / cargo test 6 项 / exe:debug 打包全绿）**：
  - **M2-A `.git` 实时监听自动生长**：`watcher.rs` 只监听当前打开的 `.git`（过滤 `objects`/`logs`/`hooks`/`*.lock`/`gc.log`），350ms 静默防抖 + 1.6s 上限合并，后台线程 `app.emit("repo-changed", { path, gitDir })`；`refresh_repository` 后台重建会话并返回 `added` 差集与 `historyRewritten`；前端 `performRefresh` 前插新提交并用 `laneHints` + 共享 `offsets` Map + `compensateShift` 保证旧节点屏幕坐标不动、拖拽不丢。顶栏可暂停/恢复监听、立即同步。
  - **M2-B 行级 Diff 与双选对比**：`git_cli.rs` 提供 `get_commit_diff`、`compare_commits`（支持两点/三点 merge-base）、`get_worktree_diff`、`get_stash_diff`；`CommitDetail.files` 也补了真实 `additions`/`deletions`；原生 `DiffViewer.vue`（双行号、红绿行、hunk section、折叠预算、可加宽右栏），支持单提交、双选两点/三点、工作区 3 种 scope 与 Stash diff。
  - **M2-C 工作区/Stash 虚拟节点**：工作区非空时合成 `UNCOMMITTED`（lane 0 青色虚线空心环，顶栏「未提交改动」按钮直达），枚举 `logs/refs/stash` 最近 50 条合成 `STASH-<oid12>`（lane 1~3 轮换琥珀虚线环，`parents` 指向各自 `baseSha`）；点击看对应 diff。
  - **M2-D 合并冲突预检红绿弧**：`git merge-tree` 预检命令 `preview_merge`；`RelationLink` 新增 `status: 'clean'`（绿实线弧）、`kind: 'merge'`、`conflictFiles`、`detailHint`；支持 0 选区双分支下拉预检、双选「将②合入①/将①合入②」；图上徽章 hover 浮冲突文件列表、点击徽章 `focusPair` 定位中点，右上常驻 `PrecheckList.vue` 卡片可移除或展开完整列表。R7-1：merge-tree 超时时保守降级为 `clean:false / truncated:true / conflictFiles:[]` 并带 `note` 说明（前端显示「预检超时（保守按冲突）」），绝不误判为可干净合并。
- **M3 已全部完成并实测通过（build / test:layout / test:m2 / cargo test 11 项 / exe:debug 打包全绿）**：
  - **M3-A 本地分支/标签创建与检出**：`src-tauri/src/ops.rs` 提供 `create_branch`（`git switch -c` 或 `git branch`，起点解析为 40 位 commit SHA）、`switch_branch`（本地分支 `git switch`，tag/commit 用 `git switch --detach`）、`create_tag`（轻量或 `-a -m` 附注标签，`GIT_EDITOR=true`）。全部返回结构化 `Result<RepoInfo, OpsError>`（`code/message/files/stderr`），覆盖 `WORKTREE_DIRTY_CONFLICT`（解析冲突文件列表，绝不 `-f` 强切）、`INDEX_LOCKED`（不删 lock）、`REF_EXISTS`、`INVALID_REF_NAME`、`INVALID_REV`、`TIMEOUT`。前端 `src/components/BranchPanel.vue`（顶栏「分支」下拉 + 详情栏「以此为起点建分支/标签」），写后立即主动 `performRefresh(false)`。
  - **M3-B 全局 Undo 安全快照**：`AppState` 内存 `undo_stacks`（按规范路径分仓库，上限 50 条，重启清空，只撤本工具写操作），IPC `list_undo_stack`（栈顶在 `[0]`）与 `undo_last`。switch 回退走 `git switch`（脏工作区冲突拒绝且文件不变、栈顶保留供重试，绝不 `reset --hard`）；新分支/tag 回退用 `update-ref -d <ref> <expectedNewOid>` 原子 CAS。`create_branch(checkout=true)` 复合回退顺序：先 CAS 预检 → `git switch` 回原 HEAD → `update-ref -d` 删新分支。CAS 冲突返回 `CAS_CONFLICT` 并将该过期栈顶移出（仓库保持原样，避免卡死后续撤销）。顶栏「撤销 ↩(N)」按钮 tooltip 显示下一条将撤操作。
  - **M3-C 冲突前路径高亮**：`find_conflict_commits(path, target, source, files)`（只读，`merge-base` + 两侧 `rev-list -n 5000 <mb>..<sha> -- <files>`，files 去重上限 200、防 NUL 与参数注入）返回 `{ mergeBase, sourceShas, targetShas }`。`PrecheckList.vue` 冲突卡片新增「高亮冲突来源提交 / 清除来源高亮」与「定位并查看一个来源提交」按钮；`GraphRenderer.setHighlightSets(sourceSet, targetSet)` 在 `topCanvas` 对可见命中节点画红环（源侧）/琥珀环（目标侧），淡化未命中节点与标签并优先分配标签槽位，只遍历 `collectVisible` 可见候选（O(visible)）；翻页与刷新后自动保持。
- **M4 已全部完成并实测通过（build / test:layout / test:m2 / test:m4 / cargo test 13 项 / exe:debug 打包全绿）**：
  - **M4-A 分叉归因视图（`src-tauri/src/attribution.rs` + `DivergenceCard.vue`）**：`analyze_divergence(path, a, b)`（只读）返回 `{ aSha, bSha, mergeBaseSha, mergeBaseSubject, aheadShas, behindShas, aheadCount, behindCount, listTruncated }`（`ahead*` 对应参数 A 独有，`behind*` 对应参数 B 独有；`rev-list --count` 给精确计数，`-n 5000` 限制 SHA 列表上限；无共同祖先 unrelated histories 时 `mergeBaseSha` 返回 `null` 由前端解释而非报错）。双选两个真实提交自动触发（不抢占相机），预检卡片也有「分析分叉归因」按钮；归因卡持久显示在右栏预检卡下方（不随单选某个提交而消失），含 merge-base 点击聚焦、两侧独有统计与分批列表（每批 120 条、初始 60 条防 DOM 膨胀）、点击列表项看该提交 Diff。`GraphRenderer.setDivergenceHighlight(aSet, bSet, mergeBaseSha)` 用 O(visible) 画 A 侧孔雀青链路连线+外环、B 侧琥珀连线+外环、共同祖先亮白双环并淡化无关项；与 M3-C 冲突来源高亮互斥（后触发者自动清掉前者）。
  - **M4-B 冲突行级归因（`get_file_conflict_sides` + `src/core/conflict.ts` + `ConflictAttribution.vue`）**：后端 `get_file_conflict_sides(path, base?, target, source, file)` 用 `git --literal-pathspecs diff --no-color --no-ext-diff -U3 -M <mergeBase> <sha> -- <file>` 取两侧 patch（单文件补丁 2MB 截断保护、stdout 12MB 上限、二进制检测）。前端纯函数 `analyzeConflictOverlap(file, targetPatch, sourcePatch, opts)`（`extractEditGroups` 按 CONTEXT 行切分连续 +/- 块得到原文件闭区间或纯插入点 `insertAfter`，判定区间相交 / 插入点落入 `[s,e)` 内部为 `overlap`，插入点在 `s-1` 或 `e` 边界为 `adjacent`；用并查集把共享组或区间相交的强重叠对合并去重统计）返回 `overlaps`（含模板化中文 `summary` 与 `approxMergedLine` 估算合并后行号）、`adjacent`、`targetHighlight`/`sourceHighlight` 与 `headline`。预检卡冲突文件列表改为可点击行（点文件即做行级归因并自动加宽右栏），双栏复用 `DiffViewer.vue` 新增的 `compact`、`highlightOldRanges`/`highlightNewRanges`、`jumpTarget` props 渲染左右两侧改动，点击「跳到目标侧/源侧对应行」平滑滚动并高亮目标代码行。

- **M5 已完成并关闭（2026-12-31，按 `docs/PLAN-M5-COMMIT.md` 全部任务 T1–T11 落地；第九轮复审 R9-1~R9-6 已修复于 `484eaf8`，**第十轮独立复审完全签收：0 个新增待修缺陷，M5 关闭**）**：
  - **后端**：`git_cli.rs` 新增 `WorktreeChange` / `WorktreeChanges`（含 `stagedCount`：截断时由 `git diff --cached --name-only -z -M` 精确统计，R9-4）/ `parse_status_z`（`-z` 下 `R  new\0old\0` 配对）/ `is_head_unborn` / `worktree_changes_inner`（4MiB 截断、capped 非零退出放行）；`ops.rs` 新增 `run_git_ops_with_stdin`（提交信息走 stdin 线程写管道）、路径校验 `validate_worktree_path`、`with_open_session`（会话守卫 + `op_lock` 串行）、`stage_paths_inner` / `unstage_paths_inner` / `stage_all_inner` / `unstage_all_inner`（`--literal-pathspecs`、unborn 回退 `rm --cached`）、`repo_in_merge_state`、`commit_stats`、`first_parent_matches`、`commit_worktree_inner`（60s `COMMIT_TIMEOUT`；错误码 `EMPTY_MESSAGE` / `MESSAGE_TOO_LONG` / `REPO_IN_MERGE_STATE` / `NOTHING_STAGED` / `IDENTITY_MISSING` / `COMMIT_FAILED` / `INDEX_LOCKED` / `SESSION_NOT_FOUND`；成功后 `HEAD^1` 与分支快照校验才压 `UndoEntry(kind="commit")`）；Undo 支持 `kind="commit"`：`validate_internal_ref_name` 放行 `"HEAD"`、`apply_snapshot_undo` 对 `"HEAD"` 走 `update-ref --no-deref HEAD <old> <new>`，并在预检与执行前均校验「HEAD 仍为游离（`symbolic_head_ref` 为 None）」，否则返回 `HEAD_DRIFTED` 并保留栈顶（R9-1）。新增 6 个 IPC 命令并在 `lib.rs` 注册（共 25 个）。
  - **前端**：`src/core/commit.ts`（暂存判定、状态徽标、200 行折叠、提交信息校验）；`services/git.ts` 6 个封装；`stores/graph.ts` 新增 `worktreeChanges` / `commitMessage`（按仓库路径草稿 `commitDrafts`、刷新不清空、切仓库保存旧草稿恢复新草稿，重开同一仓库 A→A 保留正在编辑的草稿，R9-3）/ `commitBusy` / `commitNotice` / `commitError` / `commitPreview` / `stagedCount`（优先后端 `stagedCount`，缺失才回退按 entries 统计，R9-4）/ `recentSubjects` 与 `loadWorktreeChanges` / `loadCommitPreview` / `toggleStage` / `stageAll` / `unstageAll` / `submitCommit`；选中 `WORKTREE_SHA` 才加载列表；`App.vue` 在工作区节点渲染 `CommitWorkbench.vue`（压测/非 local 模式仅保留只读 Diff），原三档工作区 Diff 收进 `<details>` 折叠区，`panelWide` 在工作台选中时自动加宽，Undo tooltip 直接显示 `提交 "…"` 标签；`CommitWorkbench.vue` 复选框改为 `@change="onToggle(e, $event)"`，`toggleStage` 结束后按 store 当前真实状态显式回写 `el.checked`（失败时 DOM 回到原状，R9-2）。
  - **测试**：Rust 48 项全绿（M5 新增 R1–R17 共 18 项 + `worktree_changes_truncated_staged_count_is_decoupled_from_entries` + IPC 往返 `>= 3` 处断言）；`npm run test:m5` 145 断言全绿（新增 F3 A→A 草稿保留、F9/F9b 自定义渲染器挂载模拟 DOM 复选框失败回滚与成功保持、F10 截断 `stagedCount` 诚实计数、F11 全量提交后失效虚拟选区自愈）；`test:layout` / `test:m2` / `test:m4` / `test:regression` / `typecheck` / `build` / `clippy` 全绿；Release EXE 已在第九轮修复提交 `484eaf8` 之后重建（17:27，14,325,760 字节，见下）。
  - **T10 实测（Release 模式临时探针，100,000 提交线性仓库）**：打开/`reload_info` ≈ 689ms；`get_worktree_changes` ≈ 69ms；`stage_paths`（含会话重载）≈ 784ms；`commit_worktree_inner`（含 `git commit -F -` 与 `reload_info`）≈ 965ms（<1s）；`undo_last_inner` ≈ 248ms。旧节点零位移与 5 万已加载前缀快路径由 `test:m2` / `test:layout` / `test:regression` 断言保障。
  - **GUI 帧率实测（2026-12-31 18:06，`scripts/gui-perf.mjs` / `npm run test:gui-perf`）**：启动 Release EXE 并经 WebView2 远程调试端口（CDP）连接页面；`git fast-import` 生成 10 万提交线性夹具；真实分页加载 50,400（partial）/ 100,000（full）条后用 `Input.dispatchMouseEvent` 注入真实鼠标拖动与滚轮（滚轮锚点固定在主链上，缩放全程星轨不离开视野）；页面内 rAF 探针记录相邻帧间隔并每 120ms 采样 HUD；测量完成后另循环截图录 GIF（~10fps）。**结果**：本机 rAF 基线 ~56 fps（p50≈17.8ms）；各手势段 **p95 帧间隔 18.2~18.6 ms**、HUD 活动帧率 54~56 fps、每帧 JS 绘制 **0.3~0.8 ms（峰值 1.6 ms）**；全景 6% 可见节点 ≤99 / 标签 ≤14，350% 时 9 节点 / 9 标签；partial 与 full 无显著差异（只画视口内可见节点）。**偶发单帧长停顿**：个别手势段 1~6 次约 0.44~0.50 s（3 次完整运行中每次 8 段有 1~3 段出现，位置/次数随机）；页面内 JS 合成 PointerEvent 对照拖动同样复现、停顿期 JS 堆稳定且绘制 ≤2 ms → 归因 WebView2/系统合成层抖动（测试机 DPR 1.5、后台有抖音/Edge 等），原始值如实保留在 `docs/perf/gui-fps.json`。**产物**：`docs/perf/gui-fps.json`、`docs/screenshots/gui-drag-zoom.gif`（68 帧 / 9.4 fps / 1.04 MB，演示手势：放大 20 档→缩小 26 档到全景→左右拖动→放大 16 档）、`docs/screenshots/gui-overview-100k.png`；详见 `docs/TEST_REPORT.md` §三.1。**脚本注意**：占本机 9222 端口（`--port` 可改），需桌面会话；GIF 需 Python+Pillow（缺失自动跳过）；结束会还原 localStorage 的 `commitorbit.lastRepoPath` 并 `taskkill` 应用进程树、清理临时夹具与录屏帧目录；`--repo` 可复用已有大仓库、`--commits/--loaded/--out/--gif/--png` 可调参；`--keep-fixture` 保留夹具。当前无待补事项。
  - **远端同步（已同步，最近 2027-01-01 16:1x）**：远端 `origin` 为 `https://github.com/olilter/commitorbit.git`，本地 `main` 已跟踪 `origin/main`。2026-12-31 之前本地历史与远端不同源（两边无共同祖先，但文件树一致），当时经 GitHub Git Data API 追加；2027-01-01 用 `git rebase --onto origin/main c200b36 main` 把本地 5 个视觉精修提交平移到远端 `23e6f6f` 之上（树逐字节一致）并 `git push -u origin main` 成功，此后远端 SHA 与本地一致。**勿 `push --force`**；后续本地提交先与用户确认再推送。
  - **第九轮复审修复（2026-12-31，已提交 `484eaf8` `fix(m5): close round9 review findings`，第十轮已复核关闭）**：R9-1 detached 提交后外部建分支再撤销误改符号 HEAD（预检/执行前均校验 HEAD 仍游离，否则 `HEAD_DRIFTED` 且保留栈顶，新增 R17）；R9-2 复选框失败态 DOM 未回滚（`onToggle` 显式回写，新增 F9/F9b）；R9-3 重开同仓清空草稿（A→A 保留，F3 断言）；R9-4 截断时 `stagedCount` 误判（后端 `stagedCount` 精确统计 + 前端优先取值，新增 Rust 单测与 F10）；R9-5 AGENTS 两处旧数字已更新；R9-6 在修复提交 `484eaf8` 之后重建 Release EXE（17:27 构建，14,325,760 字节，源码/测试/配置均早于 EXE）。另修正 TEST_REPORT 存量表述矛盾（O-1）。
  - **实测反馈修复（2026-12-31 19:09，演示仓库 `E:\gittestdemo` 实测发现）**：现象——把全部改动提交后 `UNCOMMITTED` 节点消失，但选区仍保留该虚拟 SHA，右栏停在已消失的「工作区未提交」，此时再点真实提交会与它组成「幽灵双选」（双选对比卡出现「工作区未提交」）。根因——`performRefresh` 的 prefixFastPath 与「无变化」分支从未清理失效虚拟选区（rewrite/非前缀分支也只过滤真实提交，`isVirtualSha` 恒放行）。修复——`performRefresh` 收敛处按刷新后的 `commits`（含现存虚拟节点）回收失效选区、清空 `activeDiff/compareDiff` 并 `refreshSelectionDiffs()` + `syncLinks()`（对 `STASH-*` 被 pop/drop 同样生效；仍有剩余改动时 `UNCOMMITTED` 仍在，选区保留，F4 语义不变）；`runUndoLast` 改为按 `commits` 里是否存在 `UNCOMMITTED` 刷新工作区列表（不再依赖选区）；新增回归 F11（9 断言，`test:m5` 136→145）；`build` gzip 75.29 kB；Release EXE 重建（19:09，14,325,760 字节，sha256 `ef262956…`）并导出 `release/CommitOrbit.exe`（桌面副本若被运行中实例占用，需关闭后执行 `npm run exe:export:desktop`；`scripts/export-exe.mjs` 已改为临时文件 + 原子替换）。后续改动不得删除 F11 与选区自愈逻辑。

---

## 五、目录结构与核心模块契约

```text
E:\commitorbit\
├── index.html / vite.config.ts / tsconfig.json / package.json
├── scripts/
│   ├── gen-icons.mjs          # 零依赖图标生成器：从 src/assets/brand.js 唯一几何来源生成全部 PNG/ICO/favicon.svg/brand-mark.svg（改图标跑 npm run gen:icons；旧 gen-icon.mjs 与 npm run icons 已删除）
│   ├── check-palette.mjs      # 泳道调色板约束 + 邻居感知挑色校验（npm run test:palette）：语义色距离 / 对比度 / 近色对 / 60 随机仓 + 增量刷新撞色与旧节点稳定性
│   ├── bench-layout.mjs       # 10 万布局性能与不变量测试脚本（npm run test:layout）
│   ├── gui-perf.mjs           # GUI 拖动/缩放帧率实测与录屏（npm run test:gui-perf）：Release EXE + WebView2 CDP + fast-import 夹具，产出 docs/perf/gui-fps.json、docs/screenshots/gui-drag-zoom.gif
│   ├── export-exe.mjs         # 把已打包的 Release EXE 导出到 release/CommitOrbit.exe（npm run exe:export），加 --desktop 另复制一份到桌面（exe:export:desktop）；只复制不编译
│   ├── test-m2.mjs            # M2 前插合并/泳道保持/镜头补偿/Diff 解析测试（npm run test:m2）
│   ├── test-m4.mjs            # M4-B 行号区间重叠纯函数测试（npm run test:m4）
│   ├── test-m5.mjs            # M5 提交工作台回归（npm run test:m5）：真实 store F1–F7 + CommitWorkbench.vue SSR F8
│   └── test-regression.mjs    # Store 级回归（8 组）：过期 Diff、前缀增量游标/空页、截断刷新(NEW-1)、清空 loading(NEW-2)、兜底拓扑(NEW-3)、非前缀交错刷新(NEW-4)、5 万已加载前缀快路径(R4-1/2/3)、分支来回切换泳道稳定性
├── src-tauri/
│   ├── Cargo.toml             # crate-type 含 staticlib/cdylib/rlib，lib 名 commitorbit_lib
│   ├── tauri.conf.json        # devUrl http://localhost:5178，已开启最小 CSP 与 devCsp（worker-src 'self' blob:）
│   ├── capabilities/default.json # 当前权限：core:default、core:window:default、dialog:allow-open
│   └── src/
│       ├── main.rs            # 调 commitorbit_lib::run()
│       ├── lib.rs             # Tauri Builder 注册 AppState、dialog 插件与 25 个 IPC 命令
│       ├── graph.rs           # 会话缓存、refs/stash 枚举、拓扑遍历、分页、refresh_repository、AppState（含 op_lock/undo_stacks）
│       ├── git_cli.rs         # git CLI 行级 diff、工作区扫描、merge-tree 预检与 Tauri 异步命令
│       ├── ops.rs             # M3 写操作（branch/tag/switch）、Undo CAS 栈、find_conflict_commits 与安全子进程执行器
│       ├── attribution.rs     # M4 只读归因：analyze_divergence（M4-A）、get_file_conflict_sides（M4-B）
│       ├── watcher.rs         # notify .git 监听、防抖与 repo-changed 事件、stop_repository_watch
│       ├── window_fit.rs      # 启动时按显示器工作区（work area）校正主窗口尺寸/位置（R6-2）
│       └── ipc_tests.rs       # #[cfg(test)] Tauri mock runtime 的 IPC + 监听事件 + M3/M4 端到端测试
└── src/
    ├── main.ts / App.vue / styles.css / env.d.ts
    ├── assets/
    │   ├── brand.js            # 品牌标识几何的唯一真实来源（32×32 设计网格；scripts/gen-icons.mjs 读它生成全部图标）
    │   └── brand-mark.svg      # 顶栏 logo（由 gen-icons.mjs 生成，与 PNG/ICO/favicon 同一份几何，App.vue 用 <img> 引用）
    ├── core/
    │   ├── types.ts           # 与 Rust 对应的 TS 接口（camelCase）+ RelationLink / DiffResult 等
    │   ├── layout.ts          # 泳道布局引擎（appendLayout 支持 virtual 节点、laneHints 与 laneIndex 索引）+ PALETTE 与邻居感知挑色 pickLaneColor / laneColorDist / DIST_MATRIX
    │   ├── refresh.ts         # WORKTREE_SHA、虚拟提交合成、composeDisplayCommits、buildLaneHints 等纯函数
    │   ├── diff.ts            # parseUnifiedHunks 纯函数解析 hunk / 双行号
    │   ├── conflict.ts        # M4-B 纯函数 extractEditGroups + analyzeConflictOverlap（包络扫描线+预算降级）
    │   ├── commit.ts          # M5 提交工作台纯函数（isStagedChange、状态徽标文案/色档、200 行折叠、提交信息校验）
    │   ├── viewport.ts        # 相机/屏幕世界坐标换算、可见候选区间、视口裁剪
    │   └── benchmark.ts       # 确定性 10 万/15 万模拟数据生成器（仅供 scripts/bench-layout.mjs 性能基准使用，应用界面已移除压测入口）
    ├── workers/
    │   └── conflict.worker.ts # M4-B 行级归因 Web Worker（store 带 8s 超时与取消降级）
    ├── render/
    │   └── GraphRenderer.ts   # 三层 Canvas 渲染器 + 徽章命中测试与 .orb-link-tip 浮层
    ├── services/git.ts        # Tauri invoke + listen('repo-changed') 封装 + isTauriRuntime()
    ├── stores/graph.ts        # Pinia store（shallowRef + markRaw，监听订阅、Diff 请求竞态序号保护）
    └── components/
        ├── Icon.vue           # 全应用统一线性图标（24×24 viewBox、currentColor、默认线宽 1.7，27 个图标；禁用字符字形当图标）
        ├── CommitGraph.vue    # 画布挂载、指针事件、自动翻页、消费 pendingShift 镜头补偿
        ├── DiffViewer.vue     # 原生行级 Diff 组件（支持 compact 紧凑、区间高亮与 jumpTarget 跳转；无 Element Plus）
        ├── BranchPanel.vue    # M3-A 顶栏分支/标签面板（本地分支列表切换、新建分支/tag、游离 HEAD 检出）
        ├── PrecheckList.vue   # 合并预检卡片（冲突来源高亮、分叉归因按钮、可点击冲突文件列表）
        ├── DivergenceCard.vue # M4-A 分叉归因卡（merge-base 聚焦、A/B 独有统计与分批列表）
        ├── ConflictAttribution.vue # M4-B 行级归因卡（模板说明、双栏 DiffViewer、点击跳转重叠代码行）
        └── CommitWorkbench.vue    # M5 提交工作台（文件列表勾选暂存、状态徽标 +N −M、提交信息 datalist 联想与 Ctrl+Enter、本次提交预览 DiffViewer、按钮禁用态与内联错误/成功提示）
```

### 5.1 Rust IPC 命令与数据契约（`src-tauri/src/graph.rs`，含 M5 新增命令）

所有 Rust 返回 struct 都带 `#[serde(rename_all = "camelCase")]`，前端直接拿到 camelCase 字段：

| 命令名 | 参数（JS 侧 camelCase） | 返回值 | 说明 |
|---|---|---|---|
| `open_repository` | `{ path }` | `Promise<[RepoInfo, GraphPage]>` | **Rust 元组序列化成数组 `[info, page]`**；首屏 400 条；规范化路径并缓存会话，同时自动启动该仓库 `.git` 监听 |
| `get_graph_page` | `{ path, cursor, limit }` | `Promise<GraphPage>` | `cursor` 为 offset 字符串；前端翻页只调 `appendLayout` 追加真实新切片 |
| `get_commit_detail` | `{ path, sha }` | `Promise<CommitDetail>` | 元信息 + 第一父 tree diff 文件列表 + 真实增删行数（gix 显式 `Rewrites::default()` 与 numstat 显式 `-M` 检测 rename，不受用户 `diff.renames=false` 影响，不出现 phantom DELETE） |
| `refresh_repository` | `{ path, loadedShas }` | `Promise<RefreshResult>` | 后台重算会话，返回 `{ info, added, headPage, totalCount, historyRewritten, addedTruncated, addedTotal, addedIsPrefix }`；`loadedShas` 只传**非虚拟**真实 SHA（≤5 万全传，超出取头 2.5 万+尾 2.5 万）；`added` 后端上限 2000（超出 `addedTruncated: true`，`addedTotal` 为截断前真实新增数）；**`addedIsPrefix=true`（`!addedTruncated` 且 `added` 恰好占满新 order 前 `addedTotal` 条，含纯前缀新增）**时 `headPage` 仅为 ≤2000 条的轻量切片，前端增量前插 `added` 并偏移游标；**`addedTotal > 0` 且 `!addedIsPrefix`**（交错或截断）时 `headPage` 才扩容为覆盖「已加载旧集+全部新增」的一致前缀切片（≤5 万），前端以 `headPage` 整体替换并采用其 `nextCursor/hasMore` |
| `get_commit_diff` | `{ path, sha }` | `Promise<DiffResult>` | 单提交相对第一父（初始提交对空树）的行级 diff |
| `compare_commits` | `{ path, base, head, threeDot }` | `Promise<DiffResult>` | `threeDot: true` 时先算 merge-base 再 diff 到 head，返回 `mergeBase` |
| `get_worktree_overview` | `{ path }` | `Promise<WorktreeOverview>` | `git status --porcelain=v1 -z --untracked-files=normal`（不递归未跟踪大目录）：`{ hasChanges, staged, unstaged, untracked, untrackedPaths, truncated }`（`truncated=true` 表示 status 超 4MiB 截断，此时被 kill 的非零退出码在 `capped=true` 时放行并返回 Ok 部分结果，计数仅为下限，UI 已提示「已截断」） |
| `get_worktree_changes` | `{ path }` | `Promise<WorktreeChanges>` | **M5** `git status --porcelain=v1 -z --untracked-files=all` 文件级解析：`{ entries: { path, oldPath, indexStatus, worktreeStatus }[], truncated, headUnborn }`；`R/C` 条目按 `XY new\0old\0` 只产出一条并带 `oldPath`；4MiB 截断 `truncated=true`（capped 非零退出放行）；空仓库 `headUnborn=true` |
| `stage_paths` | `{ path, paths }` | `Promise<UpdateResult>` | **M5** 逐路径 `git --literal-pathspecs add -- <path>`；空数组/空串/NUL/绝对路径/含 `..` 段 → `INVALID_PATH` 且不启动任何 git；返回 `{ info, changes }`（最新 RepoInfo + 最新文件列表） |
| `unstage_paths` | `{ path, paths }` | `Promise<UpdateResult>` | **M5** `git --literal-pathspecs restore --staged -- <path>`；`headUnborn=true` 回退 `git rm --cached -q -- <path>`（工作区文件保留） |
| `stage_all` | `{ path }` | `Promise<UpdateResult>` | **M5** `git --literal-pathspecs add -A`（尊重 `.gitignore`，不受文件列表截断影响） |
| `unstage_all` | `{ path }` | `Promise<UpdateResult>` | **M5** `git --literal-pathspecs restore --staged -- .`；unborn 回退 `git rm -r --cached -q -- .`（空 index 的 `did not match any files` 视为无事可做） |
| `commit_worktree` | `{ path, message }` | `Promise<CommitDone>` | **M5** `git commit -F -`（信息走 stdin 新执行器 `run_git_ops_with_stdin`，60s `COMMIT_TIMEOUT`，绝不跳过 hooks、不 amend、不 force）；成功返回 `{ info, oid, subject, files, insertions, deletions, note? }`；错误码 `EMPTY_MESSAGE` / `MESSAGE_TOO_LONG`（>4000 字符或含 NUL）/ `REPO_IN_MERGE_STATE`（`MERGE_HEAD`、`rebase-merge/`、`rebase-apply/`、`CHERRY_PICK_HEAD`）/ `NOTHING_STAGED` / `IDENTITY_MISSING` / `COMMIT_FAILED`（透传 hook stderr）/ `COMMIT_TIMEOUT` / `INDEX_LOCKED` / `SESSION_NOT_FOUND`；成功压入 `UndoEntry(kind="commit")`，若提交后 `HEAD^1` 或当前分支与提交前快照不一致（外部并发）则不登记并附 `note` |
| `get_worktree_diff` | `{ path, scope }` | `Promise<DiffResult>` | `scope: 'all' \| 'unstaged' \| 'staged'`（分别对应 diff HEAD、diff、diff --cached） |
| `get_stash_diff` | `{ path, sha }` | `Promise<DiffResult>` | `sha` 传真实 stash commit OID（或 `stash@{0}`），对第一父 diff |
| `preview_merge` | `{ path, target, source }` | `Promise<MergePreview>` | 把 source 合入 target 的内存演练（不取反！target=ours/合入目标）；返回 `{ clean, alreadyUpToDate, conflictCount, conflictFiles(前200), truncated, sourceSha, targetSha, mergeBase, note? }`（`truncated=true` 表示超 4MiB 截断或 merge-tree 超时保守降级，`clean` 强制 false；R7-1：超时降级时 `conflictFiles=[]`、`note` 给出「预检超时…保守按存在冲突处理」说明，正常结果不序列化 `note`） |
| `stop_repository_watch` | `{}` | `Promise<void>` | 停止并清空当前 Rust 监听器（切换/关闭仓库前调用） |
| `create_branch` | `{ path, name, startPoint?, checkout }` | `Promise<RepoInfo>` | `git branch` / `git switch -c`；`startPoint` 解析为 commit SHA；错误为结构化 `OpsError`（含 `WORKTREE_DIRTY_CONFLICT`） |
| `switch_branch` | `{ path, name, detach? }` | `Promise<RepoInfo>` | 本地分支 `git switch`；`detach=true` 走 `git switch --detach <commitSha>` |
| `create_tag` | `{ path, name, targetSha, message? }` | `Promise<RepoInfo>` | 有 message 用 `git tag -a -m` 附注标签，否则轻量标签 |
| `list_undo_stack` | `{ path }` | `Promise<UndoEntry[]>` | 返回内存撤销栈，**栈顶在数组第 0 位**；重启清空、仅记录本工具写操作 |
| `undo_last` | `{ path }` | `Promise<RepoInfo>` | 安全回退栈顶（工作区保护 + update-ref CAS）；失败返回 `OpsError`（`UNDO_EMPTY` / `CAS_CONFLICT` / `WORKTREE_DIRTY_CONFLICT` 等） |
| `find_conflict_commits` | `{ path, target, source, files }` | `Promise<{ mergeBase, sourceShas, targetShas }>` | 只读；自 merge-base 起两侧改过冲突文件的提交 sha 列表（M3-C） |
| `analyze_divergence` | `{ path, a, b }` | `Promise<DivergenceResult>` | 只读；返回 `{ aSha, bSha, mergeBaseSha, mergeBaseSubject, aheadShas(A独有), behindShas(B独有), aheadCount, behindCount, listTruncated }`；无关历史 `mergeBaseSha` 为 `null`（M4-A） |
| `get_file_conflict_sides` | `{ path, base, target, source, file }` | `Promise<FileConflictSides>` | 只读；`base` 可传 `null`（自动 merge-base）；返回 `{ file, mergeBase, targetSha, sourceSha, targetSide, sourceSide }`，`SideFileDiff = { sha, patch(从@@起), additions, deletions, isBinary, truncated, changeType, oldPath }`（M4-B） |
| 事件 `repo-changed` | 负载 `{ path, gitDir }` | 前端 `listen` 订阅 | `core:default` 已含 `core:event:default`，无需改 `capabilities/default.json` |

关键结构字段补充：
- `RepoInfo` 新增 `stashes: StashInfo[]`（`{ index, selector: 'stash@{0}', virtualSha: 'STASH-xxxxxxxxxxxx', oid: 真实OID, baseSha, message, time }`）；`refs` 中也含 `kind: 'stash'`（`refs/stash` 真实 OID），但**不把 stash 内部提交加进 `tip_oids`**。
- `CompactCommit` 新增可选 `virtual?: 'worktree' | 'stash'`（伪 sha：`UNCOMMITTED` 或 `STASH-...`，都不是 40 位 hex）和 `refs?: string[]`（标签池显示的额外文本，如 `stash@{0}`）。
- `DiffResult`: `{ files: DiffFile[], totalFiles, additions, deletions, truncated, baseLabel, headLabel, mergeBase, untrackedFiles }`；`DiffFile` 含 `{ path, oldPath, changeType, additions, deletions, isBinary, patch, truncated }`（`patch` 从第一个 `@@` 开始，前端用 `parseUnifiedHunks` 解析）。
- `RelationLink`: `{ sourceSha, targetSha, label, status: 'open'|'reviewing'|'conflict'|'clean', kind?: 'compare'|'merge'|'pr', conflictFiles?, detailHint? }`。
- **M5 结构**：`WorktreeChange { path, oldPath: Option<String>, indexStatus, worktreeStatus }`（porcelain v1 XY 两字符；`isStagedChange` = X 非空格且非 `?`/`!`）；`WorktreeChanges { entries, truncated, headUnborn }`；`UpdateResult { info: RepoInfo, changes: WorktreeChanges }`；`CommitDone { info, oid, subject, files, insertions, deletions, note? }`（`note` 仅在外部并发竞态时序列化）。`UndoEntry.kind` 新增 `"commit"`，`changes[0]` 为 `refs/heads/<branch>`（detached 时为 `"HEAD"`，`old_oid: None` 表示根提交）。

新增 Tauri 命令时：在 `graph.rs`（或新模块）加 `#[tauri::command]` → 在 `src-tauri/src/lib.rs` 的 `invoke_handler!` 注册 → 在 `src/services/git.ts` 加前端封装 → 若涉及文件系统写入/新插件，同步检查 `capabilities/default.json` 权限。

### 5.2 布局引擎接口（`src/core/layout.ts`；刷新排序 `orderCommitsTopologically` 与拓扑校验在 `src/core/refresh.ts`）

- 方向 `Orientation = 'orbit' | 'compact'`；`ORBIT_SPACING = { colGap: 156, laneGap: 62 }`，`COMPACT_SPACING = { rowGap: 36, laneGap: 22 }`。
- 核心流程：
  1. `st = createLayoutState(refList, defBranch, orientation)`
  2. `appendLayout(st, commitsSlice, refList, defBranch, hints?)` —— 翻页场景**只追加新真实切片**，老节点位置严格不变；`c.virtual` 节点走独立分支（lane 0 或 1..3 轮换、**不读写 `lanes` 状态机**）；可选第 5 参 `hints`（`Map<sha, {lane, colorIdx}>`）用于前插重建时保持旧节点泳道与颜色。
  3. `computeMainChain(st, commitMap, defBranch, refList)` —— 计算主线颜色归属。
  4. `applyOffsets(st, offsets)` —— 叠加用户手动拖拽的 `{dx, dy}` 偏移。
- **泳道配色（2027-01-01 改造，勿回退成全局计数器）**：
  - `PALETTE` 下标 0 是主线孔雀青，也是画布 `REL_COLORS.open`；**下标 0 永不分给非主线泳道**。
  - 挑色走 `pickLaneColor(state, lane, prefer, row)`：看左右各 `NEAR_WINDOW = 3` 条**当前已占用**泳道 + 回扫最近 `RECENT_ROWS = 4` 行内 `|Δlane| ≤ 3` 的**已画节点**（`recentMinColorDist`，补齐「槽位刚被释放但节点仍在屏上」的邻居），两者取小用模块级 `DIST_MATRIX`（`Float32Array`，两两 OKLab 色差，模块加载时算一次）；`prefer`（merge 父继承子色 / 泳道沿用旧色）只有槽位与最近节点都不撞色（两者均 ≥ `SAFE_COLOR_DIST = 10`）才直接沿用，否则按「邻居最小色差（封顶 10）×100 − 已用次数 ×1.5 + 沿用本泳道旧色 8」重新挑。`row` 是当前提交 index，两处调用点（新开槽 `i`、merge 第二父 `i`）都要传。`LayoutState` 因此新增 `colorUse: number[]` 与 `laneLastColor: number[]`。
  - 导出 `laneColorDist(a, b)`（OKLab ΔE×100）供校验脚本使用；**热路径必须查 `DIST_MATRIX`，不要实时算 OKLab**（实测实时算会让 15 万提交布局从 ~345ms 涨到 ~1537ms）。
  - 校验方式见第八节第 18 条；`test:palette` 的 §6 已把章鱼与快建快并形态全部改为**零撞色断言**。
- `GraphRenderer` 通过 `setLayout(layoutState, links, resetCam)`、`setInteraction(...)`、`requestRender()` 等驱动重绘；具体签名改动前直接读 `src/render/GraphRenderer.ts` 顶部 `RendererCallbacks` 与公开方法。

---

## 六、性能铁律（不可违背的四条底线 + 增量契约）

1. **绝不创建超大像素尺寸的 Canvas**：Canvas 元素宽高永远等于视口大小（乘 `devicePixelRatio`），通过平移上下文绘制世界坐标，并先用 `visibleCandidateRange` 筛出视口内节点/边。**严禁**建一个 `n * colGap` 像素宽的超大画布（WebView2 GPU 纹理上限约 16384px，超了会退化为软件渲染直接卡死）。
2. **10 万节点不进 Vue 深响应式**：`commits`、`layout`、`refs`、`links` 必须保持 `shallowRef` + `markRaw`；`commitMap` 用 `markRaw(new Map())`。平移/缩放/hover 走 `requestAnimationFrame` 直接驱动 `GraphRenderer`，**不要**在每次鼠标移动时改会触发组件模板重渲染的响应式状态。高亮集合等需要触发重绘时通过 `store.bump()`（递增 `version`）或组件内直接调渲染器接口。
3. **拓扑严格 + 增量布局稳定**：后端 `Sorting::DateOrder` 保证子提交严格先于父提交出队（父节点数组下标 > 子节点下标）。前端翻页追加时只能调 `appendLayout` 追加新切片，**不得为了翻页重建整个 `LayoutState` 导致老节点跳动**。只有「切换方向」「打开新仓库」「重置排布」才允许全量 `rebuildLayout`。
4. **重 IO / 重计算不占主线程**：
   - Rust 端首次全量遍历放 `tauri::async_runtime::spawn_blocking` 中执行；首次遍历只缓存轻量骨架（OID + parents），分页时才解码当前页提交的 author/time/subject。
   - 后续加工作区 `status` 扫描、`notify` 监听事件处理时，也要放后台线程并做防抖（建议 300ms~1s），**绝不监听/递归扫描工作区下的 `node_modules`、`target`**，只监听 `.git`（refs、HEAD、index、packed-refs 等）。

---

## 七、视觉风格与用户偏好

- **配色**：中性石墨黑 + 孔雀青主题（对齐 CodeHub v2.3.0 视觉规范）：
  - 背景 `#0a0b0d`、面板 `#16171b`、边框 `#24252b`、文字 `#f2f3f5`、次要文字 `#9ca1ac`
  - 主色孔雀青 `#2bb8a8` / 亮青 `#5eead4`；关系弧状态色（与 `GraphRenderer.ts` 的 `REL_COLORS` 一致）：`open` 孔雀青 `#2bb8a8`、`reviewing` 琥珀 `#fbbf24`、`conflict` 珊瑚红 `#f87171`、`clean` 翠绿 `#34d399`。
- **风格铁律**：Linear / Vercel 式克制专业线框风。**严禁加回星空背景、星云、流星、流光、霓虹发光、闪烁动画**（用户在 CodeHub 曾明确否决并回退宇宙主题扩展）。「星轨 / CommitOrbit」只是品牌命名与几何弧线意象，画面上不要画星空贴图。
- **交互直觉**：看着能点的元素必须真的能点；按钮/拖拽有明确 hover 反馈；自由拖拽阈值建议保持 4px 以上再捕获指针（避免吞 click）。
- **包体积意识**：为保持轻量快速，优先手写简洁的原生 HTML/CSS 组件或按需小工具；不要默认引入 Element Plus 全家桶（这也是移植 CodeHub `DiffViewer.vue` 时不能直接整文件照搬的原因，见下）。
- **设计 token 单一来源（2027-01-01 视觉精修后新增，务必遵守）**：
  - `src/styles.css` 顶部的 `:root` 是全应用唯一的颜色 / 圆角 / 间距 / 字号 / 阴影 / 动效来源；组件 scoped 样式里**不要再写裸色值、裸圆角、裸 px 间距**，一律用 `var(--bg-card)` / `var(--r-sm)` / `var(--sp-3)` / `var(--fs-md)` 等变量。
  - 控件基座用 `:where()` 零特异性统一声明（按钮 `.tb-btn/.mini-btn/.bp-btn/.cw-btn/.cw-mini/.pc-btn/.dc-btn/.fc-btn/.dv-mini/.seg-btn/.pill-btn`，输入框 `.repo-input/.pre-select/.bp-input/.cw-subject/.cw-msg`），组件里只写**变体**（`.accent` 主操作 / `.on` 开关已开启 / `.active` 下拉展开 / `.danger` / `.icon-only`）；改按钮或输入框的公共观感只改 `styles.css`，不要在组件里各写一份。
  - 密度只有两级：顶栏 / 浮层 `--h-control` 28px，面板内 `--h-compact` 24px。
  - 图标统一用 `src/components/Icon.vue`（24 viewBox、线性、`currentColor`、默认线宽 1.7），**禁止再用 ✕ ▾ ▸ ⇄ ↩ ● 这类字符字形当图标**；新增图标在 `ICONS` 里补 path 描述即可。
  - `scripts/test-m5.mjs` 用正则依赖 `class="cw-btn cw-commit-btn"`、`class="cw-row`、`cw-badge`、`cw-error`、`<datalist id="cw-subject-list"` 以及「全部暂存 / 全部取消暂存 / 提交」三个按钮**纯文本内容**（`[^<]*<\/button>`），改 `CommitWorkbench.vue` 时不要给这些元素加子元素或改类名顺序。
- **品牌标识单一来源（2027-01-01 应用图标重做后新增）**：
  - `src/assets/brand.js` 是图标几何的唯一真实来源（32×32 设计网格：圆角画板 + 四周透明留白 + 1px 描边 + 青色倾斜星轨 + 中心节点 + 琥珀卫星节点；16/24px 用 `SIMPLIFIED` 简化版）。改图标**只改这里**，然后跑 `npm run gen:icons`。
  - `scripts/gen-icons.mjs` 零依赖（自带 5×5 超采样抗锯齿与 PNG/ICO 编码）生成 `src-tauri/icons/{16,24,32,48,64,128,256}.png` + `icon.png` + 多档 `icon.ico`（16/24/32/48/64/256）+ `public/favicon.svg` + 顶栏 `src/assets/brand-mark.svg`；`tauri.conf.json` 的 `bundle.icon` 已覆盖全部档位。
  - **不要手改任何 PNG / ICO / SVG 产物**，也不要加回旧 `gen-icon.mjs` / `npm run icons`（会用旧几何覆盖新图标）。
- **泳道配色与语义弧的关系（2027-01-01 换色后）**：`PALETTE` 非主线色位与画布 6 个语义色（评审琥珀、冲突红、可干净合并绿、未提交青、共同祖先白、主线青）的 OKLab 色差均 ≥ 12，避免「分支线长得像预检弧」；语义弧另有线型区分（clean 实线 / conflict 短虚线）。改色值前先跑 `npm run test:palette`，细节与挑色规则见第八节第 18 条。

---

## 八、已踩过的坑（本项目及环境实测）

1. **Rust 不在当前 shell 的 PATH**：新开 PowerShell 跑 `cargo` 若提示找不到命令，先 `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`（见第二节）。
2. **`gix` 0.91 特有 API 写法**（已在本项目编译验证，照抄可避坑）：
   - ObjectId 类型路径用 **`gix::hash::ObjectId`**（`gix_hash` 不是直接依赖，直接写 `gix_hash::ObjectId` 编译报错）。
   - `ObjectId::from_hex(sha.as_bytes())` 解析；`oid.to_string()` 转 40 位 hex。
   - 引用遍历：`if let Ok(platform) = repo.references() { if let Ok(iter) = platform.all() { for item in iter { ... } } }`。注意迭代器临时变量生命周期，**先 `let platform = ...` 绑定到局部变量再迭代**，直接链式 `if let Ok(iter) = repo.references().and_then(|p| p.all())` 会报借用生命周期错误。
   - tag 指向附注标签对象时需 `r.peel_to_commit()` 解引用到提交；普通分支用 `r.peel_to_id()`；跳过 `refs/.../HEAD` 符号引用避免重复。
   - 遍历：`repo.rev_walk(tip_oids).sorting(gix::revision::walk::Sorting::DateOrder).all()?`；迭代项是 `Result<Info>`，**不要静默吞掉 `Err`**（要用 `?` 抛出）。
   - 提交字段：`commit.time()?.seconds`、`commit.author()?.name.to_str_lossy()`（需 `use gix::bstr::ByteSlice;`）、`commit.message_raw()?`（自行取 `.lines().next()` 做标题）。
   - 树差异：`repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), diff_opts)` 返回 `Result<Vec<ChangeDetached>>`，变体为 `Addition / Deletion / Modification / Rewrite`（`entry_mode.is_tree()` 过滤目录项，`ch.location()` 取路径）。**`diff_opts` 必须显式传 `gix::diff::Options::default().with_rewrites(Some(gix::diff::Rewrites::default()))`，不能传 `None`**（`None` 会读取用户 `diff.renames=false` 导致 rename 拆成 ADD+DELETE，与显式 `-M` 的 numstat/diff 分类不一致，见 NEW-6）。注：仅用于轻量 `CommitDetail` 文件列表骨架；真实行级增删行数与 patch 自 M2 起已由 `git_cli.rs` 走 `git diff` CLI 计算（`FileChange` 的增删数也已补齐），不要再引入 `gix` blob diff 重做一遍。
3. **`open_repository` 返回值是数组**：Rust 返回 `Result<(RepoInfo, GraphPage), String>`，经 IPC 序列化为 `[info, page]`。前端 `openLocalRepository` 已做兼容，新写调用别当对象解构。
4. **`tauri.conf.json` 的 `identifier` 不要以 `.app` 结尾**（如 `com.commitorbit.app` 会触发 macOS bundle 扩展名冲突警告，已改为 `com.commitorbit.desktop`）。
5. **测试仓库提交数假设**：`E:\IDEA\codehub` 本地仓库目前只有 **14 个提交**（不是几百个），`E:\commitorbit` 也只有几个提交。写分页测试断言不要硬编码 `commits.len() == 120` 之类大于实际总量的值（`graph.rs` 测试里已按动态 `page_size` 处理）。
6. **纯浏览器预览限制**：直接 `npm run dev` 在普通 Chrome 里打开时 `isTauriRuntime()` 为 false，「打开本地仓库」会提示无法调用 Rust 接口（界面已移除模拟压测入口）——这是设计使然，测真实仓库请用 `npm run tauri dev` 或打包后的 EXE。
   - **本机 WebView2 黑屏坑点（2026-12-31 实测）**：部分 Windows 环境（安全策略/防护软件拦截渲染沙箱）下，WebView2 默认沙箱模式渲染进程启动即退出（`EBWebView/Breadcrumbs` 记录 `StartNav1 → FinishNav1 ERR_ABORTED → RenderProcessGone`，伴随 `Memory Pressure: Critical`，全新用户数据目录亦如此），页面停在空 `about:blank` 只剩窗口背景色 `#0a0b0d`（`tauri dev` 与直接双击 EXE 都会触发）。项目已在 `src-tauri/src/main.rs` 启动时（WebView2 初始化前）对当前进程默认注入 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--no-sandbox"`（仅影响 CommitOrbit 自身渲染进程），因此开发模式与 Release EXE 均可直接启动；不要在其他机器无故删除此保护，除非确认目标环境默认沙箱正常。
     - **`--no-sandbox` 属于安全取舍（R6-3，需知情）**：等价于对本应用全程关闭 Chromium 渲染沙箱；因只加载本地内嵌 `dist` + 严格 CSP + 无远程内容，风险有限。恢复沙箱的方法：启动前把 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 设为任意其他值覆盖默认值，或设为**空字符串**（`main.rs` 只判断该变量是否存在 `is_none()`，空值同样阻止注入）；README「Windows WebView2 启动说明」已同步写明。长期若改造，应先正常启动，检测首帧无渲染/`RenderProcessGone` 后再提示或降级，而不是默认关闭沙箱。
7. **PowerShell 5.1 语法与编码**：
   - 不支持 `&&` 连接命令，用 `;` 分隔并检查 `$LASTEXITCODE`；Bash 工具（Git Bash）则正常支持 `&&`。
   - PowerShell `>` / `Set-Content` 默认可能写 UTF-16 或 GBK，写代码文件一律用 AI 的 Write/Edit 工具，不要用 shell 重定向写源码。
   - `git commit -m "中文..."` 在部分终端编码下会乱码，提交信息统一用简洁英文（本项目现有 commit 均为英文）。
   - 沙箱会拦截 PowerShell `Add-Type` 动态编译 C#（之前生成图标被拦过），生成图片用 `scripts/gen-icon.mjs`（纯 Node）。
8. **cargo 构建串行**：不要同时开两个后台任务跑 `cargo check` / `cargo test` / `npm run exe:debug`，会因 `target` 目录文件锁互相等待。首次全量依赖编译已完成，后续增量构建 `cargo test` 约几十秒、`exe:debug` 约 30 秒。
9. **M2 新增坑点（已实测验证）**：
   - `git diff --numstat --name-status -z` 同时传两个 flag 时**后者覆盖前者**（只剩 name-status 输出），需要两类信息就分两次子进程取，或直接从 unified patch chunk 统计 `+`/`-` 行数（`git_cli.rs` 用后者保证总数一致）。`git diff` 内部固定 flag（如 `--cached`）不能和用户 rev 参数混在一起做「禁止 `-` 开头」校验（防 git 参数注入），代码里用 `extra_flags` 单独传。
   - `git merge-tree --write-tree --no-messages --name-only -z <target> <source>`：stdout 首段是树 OID + `\0`，后续是冲突文件路径（`name-only` 模式下直接 `\0` 分隔，不是 `\n`），退出码 0=clean、1=conflict、其它=错误（遇 `unrelated histories` 可加 `--allow-unrelated-histories` 重试一次）。务必加 `CREATE_NO_WINDOW = 0x0800_0000`（需自己定义常量）和 `creation_flags`。
   - Tauri `#[tauri::command]` 若带 `app: AppHandle`（默认 `Wry`），在 `tauri::test` mock runtime 下无法编译；写成泛型 `<R: tauri::Runtime>(app: AppHandle<R>, ...)` 即可同时用于生产与 mock 测试（`watcher::ensure_watching` 同理泛型化）。
   - Tauri 异步命令取 `State` 或 `Mutex` 锁时，**不要跨 `.await` 持有锁**；重活放进 `spawn_blocking` 闭包内拿 `Arc` 进去执行。
   - **HEAD 新提交是旧提交的后代（子节点）**：拓扑序要求子在前，所以实时新增的 commit 和 `UNCOMMITTED` 必须排在 `rawCommits` **前面（index 0 侧）**，不能用 `appendLayout` 追加到尾部（否则父下标 < 子下标）。前插重建时必须同时：① 传 `hints` 保持旧节点泳道；② `GraphRenderer.setOffsets(store.offsets)` 共享拖拽偏移 Map；③ 通过 `pendingShift` → `renderer.compensateShift(dx, dy)` 把相机按锚点新差值平移，保证 `bx = -i*colGap` 线性裁剪公式不破且旧节点**屏幕像素位置不变**。翻页 `loadMoreLocal` 仍走尾部 `appendLayout`。
   - Stash 虚拟 sha 不要只用 `STASH-0` 这种序号（`stash pop` 后序号会指向另一份 stash 导致标签槽位复用错位），用 `STASH-<真实OID前12位>` 内容寻址。
10. **M3 写操作子进程避坑要点（新对话实现写命令前必读）**：
    - **必须防子进程交互挂死**：统一设 `stdin(Stdio::null())`、`env("GIT_TERMINAL_PROMPT", "0")`（禁止终端弹账号密码输入）、`env("GIT_EDITOR", "true")`（防 tag/commit 弹编辑器或记事本卡死）；Windows 必须带 `CREATE_NO_WINDOW = 0x0800_0000`；放 `tauri::async_runtime::spawn_blocking` 中执行，最好加超时（如 20~30s 未完成则 `child.kill()`）。
    - **不要擅自加 `--no-verify` 跳过用户 hooks**：若 pre-commit / pre-checkout hook 失败，读取 stderr 用可读中文提示展示原文，让用户知情。若遇到 GPG 签名 pinentry 弹窗风险，可在报错后提示而非静默改用户全局 git config。
    - **防参数注入**：所有分支名/tag 名/sha 先校验；rev 类参数禁止 `-` 开头（复用/扩展 `git_cli.rs` 的 `validate_rev`）；分支名合法性先跑 `git check-ref-format --branch <name>`（注意该命令本身也要防名字以 `-` 开头，先自行拦截 `-` 前缀）；文件路径参数一律放在 `--` 之后。
    - **`.git/index.lock` 竞争**：本工具写操作与外部终端 git 并发时会撞锁，捕获 `Unable to create ... index.lock: File exists` 时返回友好提示「另一个 Git 进程正在操作该仓库，请稍后重试」，**不要自动删 `.lock` 文件**（可能删坏正在运行的 git 进程状态）。
    - **写后刷新**：写命令成功后前端可直接主动调一次 `refresh_repository`（不必干等 350ms 防抖的 `repo-changed`），也可由后端写命令成功后主动 `app.emit("repo-changed", ...)`；未打开本地真实仓库时禁止执行写命令（后端必须校验会话存在）。
11. **M3 写操作/Undo/来源定位实测坑点（后续做 M4 或扩展写命令前必读）**：
    - **附注标签 ref OID ≠ commit OID**：`git tag -a` 后 `refs/tags/<name>` 指向 tag 对象，`update-ref -d` 的 CAS 期望值必须用 `git rev-parse refs/tags/<name>` 取原始 ref OID，不能用 commit sha。
    - **超时与管道防死锁**：`run_git_ops`（ops.rs）用两条线程持续排空 stdout/stderr（超出存储上限后仍读到 EOF 但不存），主循环 `child.try_wait()` 每 25ms 轮询超时再 `kill`；不要改成主线程阻塞 `read_to_end` 后无法触发超时，也不要提前停读导致子进程写满管道卡死。
    - **Undo 栈失败策略（已实现于 ops.rs）**：脏工作区/锁/超时失败保留栈顶供用户处理后重试；CAS 冲突（外部已推进引用）不可重试，将过期栈顶移出并返回 `CAS_CONFLICT`，保持 HEAD 与分支不动，防止一条坏记录永久卡死撤销栈。
    - **M3-C 测试夹具**：必须用两侧分支都修改过冲突文件的真实分歧提交来断言 `sourceShas`/`targetShas`（单侧修改时另一侧 `rev-list` 为 0 是正确行为）；文件名以 `-` 开头时放在 `--` 后即可被 `rev-list` 正常当路径处理。
12. **M4 实测坑点（后续维护归因功能前必读）**：
    - **`--literal-pathspecs` 与 Windows 特殊文件名**：`git diff` 即使用了 `--` 仍可能解析 `:(...)` / `[x]` 通配符等 pathspec 语义；M4-B 在 `diff` 子命令前加全局 flag `--literal-pathspecs`（放在 `args` 开头）按字面匹配。测试夹具里**不要用含 `:` 的文件名**（Windows NTFS 禁止冒号，git 自身也拦截 `-:` 前缀），用 `-dash [x] (1).txt` 这类 Windows 合法名字即可同时验证 `-` 防注入与通配符字面化。另外 `git commit -am` 若内容与分支原文件完全相同会「无变更可提交」失败，夹具必须写出真正不同的内容。
    - **Node `--experimental-strip-types` 导入 `.ts` 纯函数**：被 `.mjs` 测试脚本动态 `import('../src/core/conflict.ts')` 的 TS 文件内部若再 import 其它 `.ts` 文件，需写显式 `.ts` 后缀并在 `tsconfig.json` 开启 `"allowImportingTsExtensions": true`（项目已开启，且 `noEmit: true` 安全）。
    - **共享跳转类型放 `src/core/types.ts`**：`<script setup>` 中不要写 `export interface ...` 命名导出再被别的组件 import；公共类型（如 `DiffJumpTarget`）统一放 `types.ts` 用 `import type` 引用。
    - **高亮通道互斥与卡片持久化**：M3-C 冲突来源高亮与 M4-A 分叉高亮共用 `GraphRenderer` 的 `hlSource`/`hlTarget` 字段，靠 `hlMode` 区分画法，**必须由 store 在应用一侧结果时调用另一方的 clear 函数**（`clearConflictHighlight` / `clearDivergenceHighlight`），`CommitGraph.syncHighlight()` 根据 `store.divergence` 是否存在决定调 `setDivergenceHighlight` 还是 `setHighlightSets`。分叉归因卡放在右栏选区模板**之外**（预检卡同级），否则用户在归因列表里单击一个提交（单选）就会把归因卡销毁。
    - **`rev-list -n` 上限与精确计数分开**：`analyze_divergence` 用 `rev-list --count` 算精确总数、`-n 5000` 只用于拉 SHA 列表，前端列表再按 60/120 条分批渲染，避免上万 DOM 卡死右栏。
13. **审查加固后的安全/竞态契约（后续改动不得回退）**：
    - **`run_git_capped` 绝不伪造退出码**：杀进程后保留真实 `status.code()` 并返回 `capped: bool`，stdout 按分隔符（`-z` 用 `\0`，否则 `\n`）边界截断。`MergePreview.clean` 必须满足 `!truncated && (code == 0 || alreadyUpToDate)`；`merge-base` 只有退出码 `1` 才是「无共同祖先」，`128` 等必须报错（`attribution.rs` 同理）。凡消费 `capped` 输出的调用方判错必须用 `code != 0 && !capped`（`worktree_overview_inner` 曾因漏掉 `!out.capped` 导致 `truncated: true` 不可达，见 NEW-5）。
    - **`git diff` / `rev-list` 路径与统计**：路径匹配必须带 `--literal-pathspecs`（全局 flag，放子命令前）与 `--no-ext-diff`；增删行总数以独立 `--numstat -z` 为准（与 24MiB patch 截断解耦），hunk 内按行首 `+`/`-` 计数（不能排除 `+++`，因为 `---`/`+++` 本身可能就是被增删的内容行）。
    - **子进程规范**：stdin 必须 `Stdio::null()`、stdout/stderr 双线程排空到 EOF（超上限只丢弃不存）、环境统一 `LC_ALL=C` 与 `GIT_TERMINAL_PROMPT=0`、超时/截断杀进程必须用 `kill_process_tree`（Windows `taskkill /T /F`）杀整棵进程树并有限等待 drain 线程退出。
    - **Undo `switch` 校验外部 HEAD 漂移**：`UndoEntry` 记录 `expectedHeadRef`/`expectedHeadOid`，回退前比对当前 HEAD，不符返回 `HEAD_DRIFTED` 且保留栈顶。
    - **store 异步序号与游标**：`refreshSelectionDiffs` 入口统一递增 `diffSeq`/`compareSeq` 并作为 `token` 传给所有分支（含早退清理分支），异步写回前校验 `token` 仍最新；`clearSelection` 在递增序号的同时显式复位 `activeDiffLoading`/`compareDiffLoading`（否则旧请求 finally 因 token 失效跳过复位导致永久 loading）。**游标/重建路径严格按 `addedIsPrefix` 分流（R4-1）**：仅当 `!res.addedTruncated && res.addedIsPrefix === true` 时允许增量前插 `[...freshAdded, ...realOld]` 并将游标偏移 `freshAdded.length`（后端保证 `added` 占满新 order 前缀，不会跳过交错旧提交；不清空 `commitMap` 故不丢已加载旧集、不挤出最旧提交、选区保留）；**其余有新增分支**（`res.addedTruncated || res.addedIsPrefix !== true`，含 `addedIsPrefix` 缺失的兜底）一律禁止游标偏移，必须直接用 `res.headPage.commits` 重灌 `commitMap` 并采用 `headPage.nextCursor/hasMore` 做一致切片替换（防 NEW-1 丢新提交、NEW-4 交错丢旧提交）。此外 R4-2：刷新分支仅当选区被挤出变化或选中 `WORKTREE_SHA` 时才调用 `refreshSelectionDiffs()`，禁止因 `addedTotal > 0` 无条件重取普通提交 Diff（防加载闪烁）。`loadMoreLocal` 遇到整页已存在（重复空页）继续向后拉（上限 8 页）；若新页父已在已加载布局中（`parentAlreadyLoaded`），先经 `orderCommitsTopologically`（`src/core/refresh.ts` 稳定 Kahn 拓扑排序）把新提交排到已加载父节点之前，再 `rebuildLocalPreserving` 保持拓扑。
    - **行级归因 Worker 与计数器**：`analyzeConflictOverlap` 禁止用 `Math.min(...arr)` 展开大数组，内部受行数/组数/`maxWorkSteps` 预算护栏保护，超限返回 `degraded: true`。store 中 Worker 消息 id 用独立 `fcWorkerMsgSeq`（**不要与归因请求 `fcReqSeq` 混用**）；`terminateConflictWorker` 必须调用 `fcWorkerCancel` resolve Promise，防 Promise 悬挂。
14. **R6 复审修复契约（相机取景 / 窗口适配 / no-sandbox 文档）**：
    - **横向星轨顶部留白不可回退**：orbit 下 lane 0 的世界 `y=0` 就是主链，`GraphRenderer.resetView()` 必须走 `viewport.ts` 的 `orbitDefaultCamera(view)`（`cam.y = (view.height*0.5 - ORBIT_TOP_PAD)/scale`，`ORBIT_TOP_PAD = 72` 覆盖节点半径 + 上方两行标签），否则线性仓库打开时主链贴画布顶边被切半。
    - **`resize()` 必须锚定相机**：视口尺寸变化（最大化/还原/拖动窗口）时用 `anchorCameraOnResize(cam, prevView, nextView)` 以画布左上角为锚重算 `cam.x/cam.y`，保持图上每个点的屏幕位置不变；否则 `view.height` 变化会让横向主链漂移出可视区。`scripts/test-m2.mjs` 的 `orbit-camera-framing` 块断言 `worldToScreen((0,0)).y ≥ 60`、lane 1 可见与 900→800 resize 后主链仍在 `[60, height-60]`。
    - **窗口适配**：默认窗口 1440×860，且 `lib.rs` 的 `setup` 调用 `fit_main_window`（纯函数在 `window_fit.rs`，3 项单测）：仅在窗口外框超出显示器工作区时按「外框−内框」的标题栏/边框厚度换算内框尺寸并居中，未超出不打扰系统摆放。
15. **R7 复审修复契约（合并预检超时保守降级与大数据单测稳定性，后续不得回退）**：
    - **超时降级而非报错**：`run_git_capped` 改为返回结构化 `GitRunErr { timed_out, message }`，并 `impl From<GitRunErr> for String`（既有 `?` 调用方零改动；`run_git_small` 尾部 `map_err(String::from)`）。`preview_merge_with_timeout` 只在 **merge-tree 步骤超时**时返回保守结果 `MergePreview { clean: false, truncated: true, conflict_count: 0, conflict_files: [], note: Some("合并预检超时…保守按「存在冲突」处理…") }`，保留已算出的 `merge_base` 与 `already_up_to_date`；非法 rev、merge-base 失败、merge-tree 非 0/1 退出码等真实错误仍必须返回 `Err`，不得被吞成保守结果。`MergePreview.note` 用 `#[serde(skip_serializing_if = "Option::is_none")]`，正常结果序列化形状不变（`ipc_tests.rs` 有断言）。前端 `note` 存在时：预检卡片状态胶囊「预检超时（保守）」+ 琥珀色说明、弧线 label「预检超时（保守按冲突）」、`conflictFiles` 为空时隐藏「高亮冲突来源提交」按钮（不伪造冲突路径）。
    - **测试专用超时参数**：`preview_merge_inner` 永远用产品常量 `GIT_MERGE_TREE_TIMEOUT`（90s）；`preview_merge_with_timeout` 仅供单测注入更短/更长超时（`Duration::ZERO` 确定性覆盖降级分支），**不要为迁就测试改产品默认超时**。
    - **4MiB 大数据用例规模核算**：`merge_preview_over_4mib_never_reports_clean` 用 26,000 文件 × 173B/条（文件名 `f-xxxxx-` + 160 个 `x` + `.txt`，含 NUL）≈ 4.50MB（4.29MiB）> 4,194,304B 上限，测试超时 240s；单跑约 60~70 秒、对机器负载敏感（慢机可能 ~100 秒，紧急可单独 `cargo test --lib merge_preview_over_4mib`）。调整规模或填充长度时必须重新核算 `n × (文件名字节数 + 1) > 4,194,304`，并保留 `!clean && truncated && !already_up_to_date` 断言；若机器极慢触发 240s 超时，降级结果同样满足这些安全断言（超时分支另有确定性单测覆盖）。
16. **R8 复审签收与交付收尾（后续不得回退）**：
    - 第八轮只读复审完全签收：R7-1a~R7-1e 全部通过，Rust 单测 29/29、前端独立断言 26/26、`typecheck` / `test:layout` / `test:m2` / `test:m4` / `test:regression` / `build` / `clippy` 全绿，0 个 P1/P2/P3 待修缺陷。观察项 O-1（降级保留 `already_up_to_date`）、O-2（unrelated-histories 重试超时无独立单测）、O-3（生产 90s 超时取舍）均为有意行为，**无需改动**。
    - `.workbuddy/`（工作日志目录）已加入 `.gitignore`，属于会话/代理工作数据而非项目代码；不要提交或依赖它。
    - 交付基线为 `main` 的 `66a9d10`，最终 Release EXE 必须基于该提交重新构建（`npm run exe:release`，会先跑 `npm run build`），不要交付早于该提交的旧 EXE。M5 后 Release EXE 已基于 M5 提交重建（见第四节当前进度），后续改动仍需保持「EXE 晚于最后一次代码提交」。**导出分发**：`npm run exe:export`（→ 仓库根 `release/CommitOrbit.exe`，该目录已在 `.gitignore`，勿提交二进制）与 `npm run exe:export:desktop`（另复制一份到 `%USERPROFILE%\Desktop\CommitOrbit.exe`，双击即用；单文件内嵌前端，不写注册表、不装服务；脚本会发现「源码比 EXE 新」并提醒重打包）。
17. **M5 提交写操作契约（后续改动不得回退）**：
    - **提交只增历史、不重写历史；任何路径都不碰工作区文件内容**：`commit_worktree` 仅调用 `git commit -F -`（信息走 stdin，不跳过 `pre-commit`/`commit-msg` 等任何 hooks，不加 `--no-verify`、不做 `--amend`、不 force），错误透传 stderr（去 ANSI、截 4000 字）。禁止加入 amend / 丢弃改动 / `reset --hard` / 交互式 rebase / push-pull / AI 生成提交信息（非目标）。
    - **撤销提交只用 `git update-ref` CAS，不用 `reset`**：分支走 `update-ref refs/heads/x <old> <new>`；detached 场景 `ref_full_name == "HEAD"` 必须走 `update-ref --no-deref HEAD <old> <new>`（普通 `update-ref HEAD` 会顺着符号引用误动分支）；根提交（`old_oid = None`）走 `update-ref -d <ref> <new>` 删除分支回到 unborn，index 保留暂存；CAS 冲突返回 `CAS_CONFLICT` 并将过期条目移出栈（外部新提交绝不回退），`HEAD_DRIFTED`/`UNDO_EMPTY`/`UNDO_CONFLICT` 语义沿用。提交后须校验 `HEAD^1`（根提交无父）与当前 HEAD 分支均与提交前快照一致才压撤销条目，否则只返回 `note` 不登记。
    - **R9-1 detached 撤销必须确认 HEAD 仍为游离**：`ref_full_name == "HEAD"` 的快照在 CAS 预检（`undo_last_inner`）与 `apply_snapshot_undo` 执行前都要检查 `symbolic_head_ref` 为 `None`；若 HEAD 已指向某分支（如外部在提交顶端 `git switch -c tmp`）且仍解析到 `new_oid`，返回 `HEAD_DRIFTED` 并**保留栈顶**、不改动任何引用（否则 `--no-deref` 会把 `.git/HEAD` 静默改成裸 OID、分支却不动）。`cas_conflict_error` 对 `"HEAD"` 用专门文案。回归测试 `r17_commit_undo_detached_rejected_when_head_attached_to_new_branch` 不得删除。
    - **R9-2 复选框非乐观回写**：`CommitWorkbench.vue` 的复选框必须用 `@change="onToggle(e, $event)"`，在 `await store.toggleStage(e.path)` 之后按 store 当前条目显式写回 `el.checked = isStaged(cur)`（Vue 只在 prop 值变化时才 patch `checked`，失败时 prop 不变不会回滚浏览器原生翻转）。回归测试 F9/F9b（`scripts/test-m5.mjs` 自定义渲染器挂载）不得删除。
    - **R9-3 / R9-4 前端契约**：`openRepo` 仅在真正换仓（`prevRepoPath && !sameRepoPath(prevRepoPath, info.path)`）时保存旧草稿并恢复新草稿、首次打开（`!prevRepoPath`）才清空，重开同一仓库 A→A 必须保留正在编辑的 `commitMessage`；`stagedCount` 计算优先取 `worktreeChanges.stagedCount`（后端字段），仅在缺失时回退按 entries 统计——4MiB 截断时后端用 `git diff --cached --name-only -z -M` 精确计数，前端不得再直接用截断后的 `entries` 当作已暂存总数来决定能否提交。
    - **写操作仅限已打开的本地真实仓库会话**：`stage_paths`/`unstage_paths`/`stage_all`/`unstage_all`/`commit_worktree`/`undo_last` 均先过 `with_open_session`（`require_open_session` + `op_lock` 串行），压测模式/未打开仓库返回 `SESSION_NOT_FOUND` 且不启动 git 子进程。
    - **路径与参数注入防护**：文件路径先过 `validate_worktree_path`（空、NUL、绝对路径、`..` 段返回 `INVALID_PATH` 且不启动任何 git）；通过校验的路径一律放 `--` 之后并加全局 `--literal-pathspecs` 按字面匹配（`a[1].txt` 不得吞掉 `a1.txt`、`-dash.txt` 不被当选项、`:(top)` 不被当魔法路径）；`stage_paths` 空数组直接拒绝。注意 Windows 文件名不允许 `*` 与 `:`，测试夹具用 `a[1].txt` / `a1.txt` / `-dash.txt` / 空格 / 中文 / 括号验证字面语义，`*` 与 `:(top)` 仅能在 `validate_worktree_path` 纯函数层断言放行。
    - **Windows 实测要点**：`git rm -r --cached -q -- .` 在空 index 会以 128 报 `pathspec '.' did not match any files`（unborn 全部取消暂存必须容忍）；`git commit -F -` 对 `-F` 默认 cleanup=whitespace，多行正文逐字保留；Git for Windows 会直接执行 `.git/hooks/pre-commit`（无需 chmod +x，测试已实证）；`git update-ref -d refs/heads/<当前分支> <oid>` 允许删除当前分支并回到 unborn；`git diff --cached --quiet` 在 unborn HEAD 下可正常工作（有暂存返回 1、无返回 0）。
    - **前端提交工作台契约**：`worktreeChanges` 只在选中 `UNCOMMITTED`（或写操作后）加载，选中真实提交不触发 `get_worktree_changes`；勾选暂存是**非乐观更新**（以后端返回的 `changes` 覆盖，失败保持原状并展示 `commitError`）；`commitMessage` 草稿按仓库路径存 `commitDrafts`（Map，非响应式），`performRefresh` 不清空，切仓库才换草稿；提交成功清空草稿、写 `opsNotice`/`commitNotice`（含短 sha + subject）、走现有前缀增量刷新并保留 `UNCOMMITTED` 选区；失败保留草稿与暂存态且**不触发刷新**（避免选区跳变）；`commitBusy`/`opsBusy` 在入口同步置位，连点只发一次请求；文件列表最多渲染 200 行（`COMMIT_MAX_ROWS`）并提示「还有 N 项未显示」；`App.vue` 中 `mode !== 'local'` 只渲染只读 Diff，不渲染提交入口。
    - **测试脚本注意**：`scripts/test-m5.mjs` 复用 `@vue/compiler-sfc`（`compileScript` inlineTemplate）+ `vue/server-renderer` 在 Node 内 SSR 真实 `CommitWorkbench.vue`（esbuild 自定义 `.vue` 插件），修改 store 新增的 `services/git` 导入时须同步更新 `scripts/test-regression.mjs` 与 `scripts/test-m5.mjs` 的 `GIT_EXPORTS` 列表，否则 esbuild 打包报缺导出。
18. **2027-01-01 视觉精修与泳道配色实测坑点（改 `styles.css` / `Icon.vue` / `brand.js` / `layout.ts` 前必读）**：
    - **泳道配色的目标不是"14 色全局两两可辨"**：sRGB 里放不下 14 个两两 ΔE ≥ 10 的颜色（带语义色约束时直接无解）。真正目标是「空间上相邻且屏幕位置接近的泳道不撞色」，即局部图着色。任何试图重排 `PALETTE` 让全局两两更远的方案，实测都比原版更差（人工收敛最小 ΔE 只到 8.2，算法替换只到 8.0，原版 11.5）。
    - **`PALETTE` 换过 10 个色位**（保留 idx 0/1/5/11）：改前**不是 3 处而是 10 个色位**与画布语义色撞车，最狠的是 `#5bc48a` vs 可干净合并绿 `#34d399`（ΔE 4.1，几乎同色）与 `#d97762` vs 冲突红 `#f87171`（6.0），另有 3 个色位撞主线青（8.1~8.4）。突破口是**彩度差**而非色相：语义色普遍高彩度高明度，泳道色偏灰。现值与 6 个语义色的最小 ΔE 为 12.0~21.7，最低对比度 5.03:1。
    - **调色板内部仍有两对近色**（`#6b8fd6` vs `#9386c4` ΔE 5.8、`#6b8fd6` vs `#8fa3ff` ΔE 9.0），**不是**任意两色都 ≥ `SAFE_COLOR_DIST`。挑色靠"与左右近邻比较"避开它们；写注释或文档时不要声称"内部两两 ≥ 10"。
    - **挑色算法已根治（2027-01-01 二次改造）**：旧版只看 `state.lanes` **当前已占用**的槽位，若相邻槽位刚被释放（`setLaneSlot(...,null)`，节点仍在屏上）或稍后才出现就看不到它，导致同色相邻。新开槽 / merge 第二父挑色时新增 `recentMinColorDist(state, row, lane, ci)` 回扫最近 `RECENT_ROWS = 4` 行内 `|Δlane| ≤ 3` 的已画节点、与 `nearMinColorDist` 取小，并把 `row=i` 传进 `pickLaneColor`；`prefer` 早退条件也须两个都 ≥ 10。修复前扫描 108 形态 × 40 种子有 14/108 形态、29/800 种子撞色（共同点 `mergeP ≤ 0.3` 的快建快并；现有 §6 章鱼形态 mergeP 0.5 掩盖了它）；修复后同类扫描 4320 布局 **0 撞色**，`test:palette` §6 已由「只报告」改为 8 种形态（章鱼 8/16 + 快建快并 6 种）**零撞色断言**，15 万布局耗时 +3%（噪声级，`pickLaneColor` 只在极少数路径调用、纯查 `DIST_MATRIX`）。注意 `RECENT_ROWS` 必须 ≥ `NEAR_WINDOW`，二者量级要同步改。
    - **探针必须自建、不能引用 `.workbuddy/`**：`.workbuddy/` 已被 `.gitignore` 忽略，代码注释与项目文档里**不要引用其中的脚本文件名**（否则后人找不到）。可复现的校验已固化为入库的 `scripts/check-palette.mjs` / `npm run test:palette`。
    - **探针生成器必须产出「子先父后」**：`appendLayout` 要求子提交在父提交之前，生成器若产出「父先子后」会退化成上万条泳道（实测 1 万提交产生 12493 条），所有指标都失真——写布局探针先确认顺序。
    - **"泳道颜色突变"要按第一父链统计**：把"泳道槽位被新分支复用"算作缺陷是错的（那是正常复用）；只统计同一分支链中途变色，实测为 0。
    - **图标只有一个几何来源**：改图标只改 `src/assets/brand.js` 后跑 `npm run gen:icons`，不要手改任何 PNG / ICO / `favicon.svg` / `brand-mark.svg`。**旧 `scripts/gen-icon.mjs` 与 `npm run icons` 已删除**——它会用旧几何覆盖新图标（生成器曾因把 `satellitePoint()` 返回的 `{x,y}` 当完整节点读 `r`/`halo` 得到 `undefined`，导致琥珀卫星节点画不出来；现已改用 `resolve(simplified).satellite`）。
    - **图标 PNG 必须留透明边距**：旧图标四角 alpha=255、边缘无过渡，在深色任务栏上近乎隐形、浅色任务栏上像黑色方块；新图标有圆角画板 + 四周透明留白 + 1px 描边，16/24px 用简化版（不含卫星节点）。
    - **设计 token 只能写在 `src/styles.css`**：组件 scoped 样式里不要再写裸色值 / 裸圆角 / 裸 px 间距（详见第七节）。`--text-muted` 的提亮是可访问性修复，不要改回 `#64748b`。
    - **UI 验证截图走 WebView2 CDP**：先轮询 `location.href` 到 `tauri://` 再写 `localStorage`（在 `about:blank` 上写会抛 SecurityError）；连续跑测试后先清残留 `msedgewebview2.exe` / `commitorbit.exe`，必要时换 CDP 端口。
    - **`.miora` 画布文件不入库**：`前端视觉与交互美化规范.miora` 是二进制画布，内部引用 `.workbuddy/tmp/` 下的临时截图（已被忽略），提交后是坏引用，留在工作区即可。

---

## 九、CodeHub 参考边界与可复用资产索引（只读，绝不改 CodeHub）

> **重要边界**：CodeHub 仅作为**前端交互思路与 Git 算法语义的只读参考**。CommitOrbit **不会连接 CodeHub 后端 API / 数据库**，代码运行与 CodeHub 服务是否启动完全无关。

| 参考内容 | 文件绝对路径 | 当前状态与复用建议 |
|---|---|---|
| 星图工作台交互（单选/双选状态机、PR 连线 `prLinks`、双选对比） | `E:\IDEA\codehub\frontend\src\views\repo\GraphWorkbench.vue` | 交互思路参考；CommitOrbit 的单/双选与关系弧已独立实现，后续仅作交互细节对照 |
| 横向泳道 + 节点拖拽初版 | `E:\IDEA\codehub\frontend\src\components\CommitGraph.vue` | 已吸收进 `src/core/layout.ts`（纯函数增量泳道 + Canvas），**勿搬回 SVG+div 全量渲染** |
| Diff 逐行渲染组件 | `E:\IDEA\codehub\frontend\src\components\DiffViewer.vue` | M2 已完成去 Element Plus 的原生移植（`src/components/DiffViewer.vue`），后续增强直接在自家组件上改 |
| merge-base 对比与合并冲突预检语义 | `E:\IDEA\codehub\backend\src\main\java\com\codehub\service\GitDiffService.java` | M2 已用 `git merge-tree` 实现等价预检（`preview_merge`），后续 M3-C/M4 在此基础上扩展 |

### 已敲定的 Rust 侧技术选型（不要重复评估或推翻重来）
- 只读拓扑遍历/引用枚举：`gix 0.91`（已落地于 `graph.rs`）。
- `.git` 监听：`notify 6.1.1`（已落地于 `watcher.rs`）。
- 行级 Diff、工作区 status、merge-tree 预检、以及 **M3 的写操作（branch/tag/switch/update-ref）**：统一走 **`git` CLI 子进程**（复用 `src-tauri/src/git_cli.rs` 的隐藏窗口、输出上限、`spawn_blocking` 模式），兼容用户本机 git 配置与 hooks、行为与命令行完全一致。**刻意不引入 `git2`（libgit2 C 依赖）或 `gix-merge`**。

---

## 十、路线图状态（M1 → M5 已全部完成；第九、十轮复审闭环，第十轮完全签收，M5 关闭）

> **当前状态（2026-12-31）**：M1、M2、M3（A/B/C）、**M4（A 分叉归因视图 / B 冲突行级归因）** 与 **M5（星轨内提交工作台，按 `docs/PLAN-M5-COMMIT.md`）** 均已实现并通过自动化验收，十轮复审问题全部闭环（第八轮完全签收，交付基线 `66a9d10`，收尾 `4da1580`；其后为 M5 计划文档与实现提交；**第九轮 R9-1~R9-6 已全部修复（`484eaf8`），第十轮独立复审完全签收——0 个新增待修缺陷，M5 关闭**；Rust 48 项 / `test:m5` 145 断言全绿）。**注意**：原 `PLAN-M5-COMMIT.md` §7 中提到的基线 `6b8c709` 为文档落盘时的本地 main 头，M5 实施提交在其后；已同步到 GitHub 远端 `olilter/commitorbit`（含 M5、第九轮修复、第九/十轮复审归档、GUI 帧率实测与 2027-01-01 视觉精修；2027-01-01 起本地 `main` 已 rebase 到远端之上并 `git push -u origin main`，远端 SHA 与本地一致；后续本地提交先与用户确认再 `git push`，勿 `push --force`）。下文 M3、M4 小节保留作设计契约参考；若用户要求提交基线，先确认再把变更 commit 为简洁英文 commit。原待补的 GUI 交互截图已由 `scripts/gui-perf.mjs` 自动录屏（`docs/screenshots/gui-drag-zoom.gif`）与帧率实测替代补齐，当前无待补事项。

### M5 星轨内提交（已完成，设计任务书见 `docs/PLAN-M5-COMMIT.md`）
- 范围：`UNCOMMITTED` 节点 → 提交工作台（勾选暂存 → 本次提交预览 → 填写信息 → 提交 → 星轨生长新节点 → 可安全撤销）。明确**不做**：`--amend`、`--no-verify`/跳过 hooks、丢弃改动、`reset --hard`、交互式 rebase、push/pull、AI 生成提交信息。
- 接口、错误码、Undo 记录与测试点（R1–R17 / F1–F10）以 `docs/PLAN-M5-COMMIT.md` 为准；实现与实测见 README「M5 里程碑」、`docs/TEST_REPORT.md` 与上方第八节第 17 条契约。

### 0. 历史说明：M3 开工前准备动作（已执行完毕，存档备查）

### 0. 新对话开工 M3 前的准备动作
1. 先读第八节坑点（尤其第 10 条写操作子进程要点）与第五节 IPC 契约。
2. 检查 `git -C E:\commitorbit status`：M2 改动默认还在工作区未 commit。**先问用户是否先把 M2 commit 成基线**（用户同意再 commit，提交信息用简洁英文；用户想直接继续也行，但测试写操作时必须在 `std::env::temp_dir()` 下自建临时 Git 仓库单测，**严禁在 `E:\commitorbit` 或 `E:\IDEA\codehub` 真实仓库上直接跑测试性的 checkout/branch/reset 命令**）。

### 1. M3：本地 Git 写操作闭环与安全网（建议按 M3-A → M3-B → M3-C 推进，可与用户确认后调整）
用户核心诉求是本地轻量 Git 工作台，因此写操作必须**安全、可解释、出错可读**，不能变成「一键把仓库搞乱」的按钮。

#### M3-A：本地分支 / 标签创建与分支检出
- **后端（建议放 `src-tauri/src/ops.rs` 或并入 `git_cli.rs`）**：
  - 新 IPC 命令（全部 `async` + `spawn_blocking`，遵守第八节坑点 10）：
    - `create_branch(path, name, startPoint?, checkout: bool)`：先 `git check-ref-format --branch <name>` 校验；`checkout=true` 用 `git switch -c <name> [<startPoint>]`，否则 `git branch <name> [<startPoint>]`。`startPoint` 缺省为 HEAD。
    - `switch_branch(path, name, detach: bool)`：分支用 `git switch <name>`；tag/commit 检出用 `git switch --detach <sha>`（界面明确提示「游离 HEAD（只看代码，切回分支即可）」，必要时给用户一句中文解释）。
    - `create_tag(path, name, targetSha, message?)`：轻量标签 `git tag <name> <sha>`；若支持附注标签则 `git tag -a <name> <sha> -m <message>`（设 `GIT_EDITOR=true`）。
  - **未提交改动保护**：`git switch` 默认在会覆盖本地修改时失败（安全行为），解析 stderr（如 `Your local changes to the following files would be overwritten by checkout`）返回结构化错误 `{ code: 'WORKTREE_DIRTY_CONFLICT', files: [...], message: '...' }`（Tauri 命令签名写成 `Result<T, OpsError>` 且 `OpsError` 派生 `serde::Serialize`，前端 `catch` 到的就是该对象；其余普通错误可用 `code: 'GIT_ERROR'` 包装，避免 String/Object 两套错误混用），UI 提示「切换会覆盖以下文件的未提交修改，请先提交或 stash」，**绝不提供无二次确认的 `-f` 强切**。
  - 返回最新 `RepoInfo`（或触发刷新）供前端更新 refs 标签与 HEAD 标记。
- **前端入口（保持石墨黑 + 孔雀青克制线框风）**：
  - 顶栏「分支」下拉/按钮弹原生小面板：列出本地分支（点击 `switch_branch`）、「+ 新建分支」（输入名字 + 起点默认 HEAD/选中提交 + 勾选「创建后立即切换」）、「+ 新建标签」（基于当前选中提交 sha）。
  - 右键菜单可后做，优先把顶栏面板与详情栏按钮做扎实；所有异步操作防重复点击（loading 态），失败用非阻塞 toast/内联错误条展示后端返回的可读原因。
  - 写成功后主动调 `refresh_repository`（不等防抖），让用户立刻看到 HEAD/分支标签移动或新提交出现。
- **测试**：在 `ipc_tests.rs` 或新测试模块里用 `std::env::temp_dir()` 临时仓库验证：创建分支、切换分支、脏工作区冲突拒绝切换（不被覆盖）、非法名字（`-foo`、`a b`）拒绝且不执行命令、tag 出现在 `refs` 中、写后 `preview` 无回归。

#### M3-B：全局 Undo 快照（撤销本工具发起的写操作）
- **范围界定（重要，别过度承诺）**：M3 阶段只 Undo **CommitOrbit 自己发起的写操作**（如 M3-A 的 switch / create+checkout，以及后续 M3 若加的 reset/rebase 类操作），不承诺撤销外部终端操作。栈存内存（如 `AppState` 里 `Mutex<VecDeque<UndoEntry>>`，上限 50 条，重启清空；UI 文案写清楚「本次会话内可撤销」）。
- **数据结构建议**：
  `UndoEntry { id: u64, label: String, kind: 'switch' | 'ref-update' | ..., prevHeadRef: Option<String>, prevHeadOid: Option<String>, changes: Vec<RefSnapshot{ refFullName, oldOid, newOid }>, createdAt: i64 }`
- **安全回退原则（务必遵守）**：
  - 检出类（`switch`）回退 = 切回 `prevHeadRef`（若之前是游离 HEAD 则 `switch --detach <prevHeadOid>`）。切回前同样走工作区安全检查，若会丢改动则**拒绝 Undo 并说明原因**，绝不 `git reset --hard`。
  - 引用移动类（`ref-update`）回退用 **`git update-ref <ref> <oldOid> <newOid>`（第三个参数是 CAS 期望值）**：只有当前 ref 仍等于当时操作后的 `newOid` 才允许回退；若外部终端又往前提交了新 commit，CAS 失败，提示「分支在你操作后又有新提交，直接回退会丢失新提交，已取消」。新分支 Undo（old 不存在）用 `git update-ref -d <ref> <expectedNewOid>`。
- **IPC**：`list_undo_stack(path)` → `UndoEntry[]`（顶栏「撤销 ↩」按钮及 tooltip 显示将撤销什么）；`undo_last(path)` → 执行栈顶回退并返回新 `RepoInfo`/刷新结果。后端无操作可撤时返回友好错误。
- **测试**：临时仓库模拟 创建分支+切换 → 外部又新增提交 → Undo 分支移动被 CAS 拒绝；正常 switch A→B → Undo 回到 A；脏工作区冲突时 Undo 拒绝且文件内容不变。

#### M3-C：冲突前路径高亮（定位「谁的哪几个提交引入了冲突」）
- **交互场景**：用户右栏已有 M2-D 的预检卡片（`MergePreview.conflictFiles`）。当 `conflictCount > 0` 时，卡片上多出「高亮冲突来源提交」按钮。
- **后端**：新命令 `find_conflict_commits(path, target, source, files)`（`files` 上限取前 200 个）：
  - 先算 `mergeBase = git merge-base target source`。
  - 两侧分别查改过这些冲突文件的提交：`git rev-list <mergeBase>..<sourceSha> -- <files...>` 和 `<mergeBase>..<targetSha>`（文件参数都在 `--` 后；建议加 `-n 5000` 上限保护），返回 `{ mergeBase, sourceShas, targetShas }`（纯 sha 列表，开销小）。
- **前端与渲染**：
  - 在 store 用 `shallowRef<Set<string>>` 或渲染器内部字段保存高亮集合（分 `sourceSet` / `targetSet`，方便来源分支用珊瑚红描边加亮、目标分支用琥珀或孔雀青描边；或统一亮青/珊瑚红高亮并配一个「清除高亮」按钮），**不要把大 Set 放进深响应式模板循环**。
  - 在 `GraphRenderer` 增加轻量 `setHighlightSets(sourceSet, targetSet)` 接口，在 `topCanvas` 层对命中节点画加粗外环/加亮边，或对非命中节点适当降低 alpha（注意 LOD 与性能：10 万节点时用 O(可见数) 遍历 `visBuf`，不遍历全图）。移除/切换预检卡片时清除对应高亮。
  - 若冲突提交在未加载的后续分页中，提示「已在当前加载的提交中高亮 X/Y 个，向左滚动加载更多后自动生效」（后续加载时若集合非空自动保持）。

### 2. M4：本地分叉与冲突行级归因（纯算法，取代原云端/Ollama 方案）
> 前置：建议在 M3 完成后进行。全程不联网、不调任何 LLM/Ollama、不连 CodeHub API。

- **M4-A 分叉归因视图（为什么这两个分支岔开了）**
  - 输入：双选两个提交/分支头（或选预检对），后端调 `git merge-base <A> <B>` + `git rev-list --count <mergeBase>..<A>` / `<B>`（或一次性拿 `A`/`B` 自 merge-base 以来的独有提交 sha 列表，注意上限保护）返回 `{ mergeBaseSha, aheadShas, behindShas, aheadCount, behindCount }`。
  - 展示：右栏归因卡显示「共同祖先 `<shortSha>`（点击聚焦）｜分支 A 独有 N 个提交 ｜分支 B 独有 M 个提交」，点列表项跳到对应提交 Diff；图上高亮 merge-base 节点与两条分叉链路上的节点，非相关节点降低透明度（复用 M3-C 的高亮通道或扩展为带模式的高亮状态）。

- **M4-B 冲突行级归因（到底哪几行撞车了）**
  - 输入：一次 `MergePreview`（含 `mergeBase`、`sourceSha`、`targetSha`、`conflictFiles`）和冲突文件路径（支持点单个冲突文件查看详情，避免一次拉全仓库所有 diff）。
  - 后端（或后端给 base/两侧 rev，前端算）：取 `git diff <mergeBase> <targetSha> -- <file>` 与 `git diff <mergeBase> <sourceSha> -- <file>` 两个 patch，用 `src/core/diff.ts` 的 `parseUnifiedHunks` 解析。
  - **区间重叠算法（写成纯函数 + `scripts` Node 测试）**：对同一文件的两侧 hunk，比较「各自相对 merge-base 修改/删除了原文件的哪些行区间」；若两侧修改区间重叠或紧邻（例如 `oldStart..oldEnd` 相交，或删除区与修改区交叉），标记为「冲突重叠行区间」；同时用上下文行近似对齐出 merge 后的行位置。
  - 展示：归因面板用并排两栏（左「目标分支改了什么」/ 右「源分支改了什么」）直接渲染 `DiffViewer` 的 hunk 行组件（复用组件拆出的行渲染或给 `DiffViewer` 加紧凑模式 props），高亮重叠行区间，并附一句**模板化中文说明**（如：「两侧都修改了原文件第 42–58 行：目标分支改了 +12/-8 行，源分支改了 +5/-3 行」）。这种结论 100% 来自 git 数据、零幻觉、可测试，比大模型更适合本地工具。

### 3. 非阻塞可优化项（按需顺手做，不硬塞里程碑）
- 工作区源码编辑本身不改 `.git`，未提交虚拟节点的实时出现依赖 `.git/index` 变化（如 `git add` / `git status`）或用户点「立即同步」；刻意不监听整个源码目录以守住性能底线 #4。
- 超大仓库（10 万提交级）每次 `.git` 刷新会全量重走 `open_and_load` 骨架（在 `spawn_blocking` 中，百毫秒级）；若实测偏大，可改为只 `rev_walk` 新 tip 差集。

---

## 十一、新对话建议开场白（后续继续迭代时用户可直接复制发给新对话）

> 工作区请定位到独立项目 `E:\commitorbit`（CommitOrbit 星轨，不是 CodeHub）。请先阅读 `E:\commitorbit\AGENTS.md` 和 `README.md` 了解 M1–M5 现状、四条性能底线和环境坑点（跑 cargo 前先加 `%USERPROFILE%\.cargo\bin` 到 PATH，cargo 串行执行）。
>
> CommitOrbit 的 M1–M5 已全部完成并验收通过（M5 提交工作台已关闭，第十轮复审签收）。2027-01-01 另做了一轮前端视觉与交互精修：设计 token 统一到 `src/styles.css`、统一线性图标 `Icon.vue`、应用图标重做（`brand.js` + `npm run gen:icons`）、泳道配色改为邻居感知挑色并换掉与语义弧撞车的色位，同日又用「回扫最近 4 行已画节点」根治了挑色算法的同色相邻边界（`npm run test:palette` 断言校验）。接下来我想做：<在这里填写新需求>。
>
> 注意：原「连接 CodeHub 云端」和「接入 Ollama 大模型」已明确废弃，严禁加回。不要修改 `E:\IDEA\codehub` 的代码，不要引入 Element Plus、`git2` 或星空装饰。改图标只改 `src/assets/brand.js` 后跑 `npm run gen:icons`；改 `PALETTE` 或挑色逻辑必须跑 `npm run test:palette`。
