# CommitOrbit · 星轨

高性能本地 Git 提交星轨工作台。源于 CodeHub「提交星图」的横向泳道与关系弧可视化理念，以 **Tauri 2 + Rust（gix）+ Vue 3 + TypeScript** 独立实现。

核心目标：**10 万级提交也能流畅平移缩放的星轨画布 + 多分支关系（PR / 冲突 / 对比）叠加可视化**。

![CommitOrbit 界面预览](docs/screenshots/commitorbit-overview.png)

![拖动与缩放实测录屏](docs/screenshots/gui-drag-zoom.gif)

> 拖动 / 缩放实测录屏：`npm run test:gui-perf` 驱动真实 Release EXE、10 万条已加载，68 帧 / 9.4 fps（帧率数据见 [docs/TEST_REPORT.md §三.1](docs/TEST_REPORT.md)）。

## 技术架构

```text
Vue 3 + Pinia (UI / 选区 / 面板状态，shallowRef + markRaw 隔离大数据)
        │  Tauri IPC Commands（graph.rs / git_cli.rs）+ Event（repo-changed）
Rust 核心
  ├─ graph.rs：gix 打开仓库，枚举 refs/HEAD/stash reflog，DateOrder 严格拓扑遍历，offset 分页与增量刷新、AppState
  ├─ git_cli.rs：git diff 行级补丁与增删行数、status 工作区扫描（文件级 `status -z -uall` 解析）、merge-tree 三方合并预检（后台 spawn_blocking）
  ├─ ops.rs：本地写操作（branch/tag/switch、暂存/取消暂存、`commit -F -` 提交）、内存 Undo CAS 栈（含撤销提交）、find_conflict_commits 与安全子进程执行器（含 stdin 变体）
  ├─ attribution.rs：M4 纯本地只读归因（analyze_divergence 分叉归因、get_file_conflict_sides 单文件两侧 Diff）
  └─ watcher.rs：notify 监听 .git（过滤 objects/logs/lock 噪音，350ms 防抖）推送 repo-changed
前端星轨引擎
  ├─ src/core/layout.ts   纯函数泳道布局（翻页 append-only；虚拟节点独立分配槽位不污染 lanes）
  ├─ src/core/refresh.ts  工作区/Stash 虚拟提交合成与合并排序（纯函数，子先父后）
  ├─ src/core/diff.ts     unified diff → hunks/带行号行结构（纯函数）
  ├─ src/core/conflict.ts M4-B 冲突行号区间重叠归因纯函数（编辑块提取、重叠/紧邻判定、并查集合并去重与中文模板）
  ├─ src/core/commit.ts  M5 提交工作台纯函数（暂存态判定、状态徽标文案/色档、200 行折叠、提交信息前端校验）
  ├─ src/core/viewport.ts 视口候选下标 O(1) 区间定位（利用主轴世界坐标线性关系）
  └─ src/render/GraphRenderer.ts  三层渲染器（脱离 Vue 响应式循环 + 关系弧徽章命中浮层）
       1. baseCanvas（固定视口尺寸）— 按颜色批量合并 Path 画边与圆点，缩放 LOD
       2. topCanvas   — Hover 邻接边 O(度数) 高亮、双选对比环、PR/冲突关系弧与徽章
       3. HTML 标签池 — sha 稳定槽位复用，文本只写一次，平移缩放仅改 transform3d
```

## 性能设计纪律（不可违背的四条底线）

1. **绝不创建超大像素尺寸的 Canvas**：Canvas 永远等于视口像素尺寸（乘 `devicePixelRatio`），通过世界坐标偏移只绘制视口内的元素，规避 WebView2 16384px GPU 纹理上限退化。
2. **不让 Vue 深代理几万个节点**：`commits`、`layout` 均通过 `shallowRef` + `markRaw` 传递；平移、缩放、拖拽直接跑在 `requestAnimationFrame` 中，不触发 Vue 模板重渲染。
3. **严格拓扑 + 游标分页**：后端 `Sorting::DateOrder` 保证子提交严格先于父提交；游标即偏移量，每次分页只向布局器追加新切片（`appendLayout`），老节点位置不动，避免整图跳动。
4. **大数据 IO 不占 UI 主线程**：首次仓库遍历放在 `spawn_blocking` 阻塞线程池执行；组件按需分页拉取（默认首屏 400 条，每次 500 条），并支持滚动接近边缘自动翻页。

## 快速开始

### 环境要求
- Node.js 20+（本机已验证 Node 22）
- Rust stable（`x86_64-pc-windows-msvc`）+ Visual Studio C++ 生成工具
- Windows WebView2 运行时（Win11 自带）

### Windows WebView2 启动说明（`--no-sandbox` 回退）
部分 Windows 机器的安全策略/防护软件会拦截 WebView2 的默认渲染沙箱，导致渲染进程启动即退出、窗口纯黑。因此 `src-tauri/src/main.rs` 在 Windows 上启动 Tauri 前，若当前进程环境中**不存在** `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`，会为本应用（仅本进程的 WebView2，不影响系统其他程序）默认注入 `--no-sandbox`。
该回退是「以渲染沙箱换可用性」的权衡：本应用只加载内嵌的本地 `dist` 资源、启用严格 CSP、无任何远程内容。若你的机器默认沙箱正常、希望恢复沙箱保护，只需在启动前把 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 设为任意其他值覆盖默认值；设为**空字符串**同样会阻止注入（代码只判断该变量是否存在，不检查内容）。

### 窗口尺寸与工作区适配
默认窗口为 1440×860，并在 `src-tauri/src/lib.rs` 的 `setup` 中按当前显示器工作区（work area）校正：若窗口外框（含标题栏）超出工作区（例如 150% 缩放 + 任务栏遮挡的小屏），会等比缩小到工作区内并居中，避免底部 HUD/图例被任务栏盖住。

### 开发模式运行
```powershell
cd <项目目录>
npm install
npm run tauri dev
```
启动后自动恢复上次打开的本地 Git 仓库（首次启动为空画布提示，不再默认加载模拟压测数据）。输入本地 Git 仓库路径（如 `D:\your-repo`）点击「打开仓库」即可查看真实提交星轨、行级 Diff 与合并冲突预检；在终端对该仓库执行 `git commit` 等操作，星轨会自动生长。

### 打包免服务器单文件 EXE（内嵌前端 dist，不依赖 Vite 运行）
```powershell
# Release EXE（日常大仓压测与分发推荐；首次编译 Rust 依赖较久）
npm run exe:release
# 产物：src-tauri\target\release\commitorbit.exe

# Debug EXE（增量编译快，仅用于快速调试）
npm run exe:debug
# 产物：E:\commitorbit\src-tauri\target\debug\commitorbit.exe（约 23 MB）

# 把已打包的 Release EXE 导出到好找的位置（不重新编译）
npm run exe:export            # → 仓库根目录 release\CommitOrbit.exe
npm run exe:export:desktop    # → 另复制一份到桌面 CommitOrbit.exe，双击即可启动
```

> **Debug vs Release 性能差异**：未开优化的 Rust `gix` 遍历在 10 万提交仓库上，Debug EXE 打开约 5.65s、无变化刷新约 7.58s；Release EXE（`lto = "thin"`、`codegen-units = 1`）分别约 **0.48s / 0.50s**。因此验证大仓库流畅度时请使用 `exe:release`。

### 运行自动化验证
```powershell
npm run test:layout        # 10 万布局耗时（含宽松性能阈值护栏）/ 严格拓扑校验 / 追加 5 万老节点零位移
npm run test:palette       # 泳道调色板约束 + 邻居感知挑色：语义色距离 / 对比度 / 近色对 / 60 随机仓 + 增量刷新撞色与旧节点稳定性（改 PALETTE 或挑色逻辑必跑）
npm run test:m2            # M2 前插合并严格拓扑 / 镜头补偿屏幕零位移 / 虚拟节点 / 横向星轨取景与 resize 相机锚定（R6-1）/ Diff hunk 解析
npm run test:m4            # M4-B 行号区间重叠 / 20 万行大补丁栈安全 / 密集交错性能护栏 / 降级预算（11 项）
npm run test:m5            # M5 提交工作台回归：真实 store 流程 F1–F7 + 真实 CommitWorkbench.vue SSR 断言 F8 + 自定义渲染器挂载 F9/F9b + 截断计数 F10 + 选区自愈 F11（145 项断言）
npm run test:regression    # 真实打包 Pinia store + Mock IPC（8 组）：Diff 竞态、纯前缀增量游标/空页、截断刷新(>2000)、非前缀交错刷新(NEW-4)、clearSelection 复位 loading、兜底拓扑、5 万已加载前缀快路径(R4-1/2/3)、分支来回切换泳道稳定性
npm run test:gui-perf      # GUI 拖动/缩放帧率实测与录屏（Release EXE + WebView2 CDP 驱动，自动建 10 万提交夹具；需桌面会话，GIF 另需 Python+Pillow；产出 docs/perf/gui-fps.json 与 docs/screenshots/gui-drag-zoom.gif）
npm run typecheck          # vue-tsc 类型检查
npm run build              # 类型检查 + Vite 生产构建（含 conflict.worker 独立分包与 CSP 产物）
cd src-tauri; $env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; cargo test --lib
# Rust 单测（共 48 项，全部在系统临时目录自建仓，不依赖本机固定路径）含：拓扑分页与游标越界保护、
# Diff 精确 numstat 与 "---" 内容行计数、详情 rename 分类与配置解耦（diff.renames=false 无 phantom DELETE）、三点对比 merge-base 退出码区分、
# 刷新截断（>2000）与非截断交错（300 条历史分支）一致前缀 headPage（addedIsPrefix=false）、纯前缀 5 万已加载 addedIsPrefix=true 与 ≤2000 轻量 headPage、工作区超上限 capped 非零退出返回 truncated=true、
# merge-tree 超时保守降级（clean=false / truncated=true / conflictFiles 为空 / note 说明，真实错误仍报 Err，R7-1）、merge-tree 超 4MiB 截断绝不判 clean（26,000 文件大数据用例，单跑约 60~70 秒，慢机可单独 cargo test --lib merge_preview_over_4mib 复核）、
# M3 写操作/Undo CAS/外部 HEAD 漂移拒绝/特殊文件名 pathspec 字面化、M4 分叉归因、
# M5 提交闭环（R1–R17，共 19 项单测）：status -z 解析（含 rename NUL 配对、4MiB 截断、空仓库 headUnborn）、字面路径暂存（含 `[x]` 不误伤同名文件、全部非法路径在校验层拒绝且不启动 git 子进程）、取消暂存/全部暂存/全部取消暂存（尊重 .gitignore、unborn 回退 rm --cached）、提交校验（空/超长/无暂存/合并变基中间态/hook 失败保留状态/无会话拒绝）、多行信息原样落库与 numstat 统计一致、提交撤销（分支 CAS 回退保留暂存、外部新提交后 CAS 冲突出栈且更早条目仍可撤销、根提交删除分支回到 unborn、detached 用 --no-deref 不动任何分支、detached 后外部 `git switch -c tmp` 再撤销返回 HEAD_DRIFTED 保留栈顶（R9-1））、4MiB 截断时 `stagedCount` 由 `diff --cached` 精确统计不随列表缩水（R9-4），
# 窗口工作区适配（window_fit：外框超出工作区时按标题栏厚度缩小并居中、未超出不打扰），
# 以及基于 Tauri mock runtime 的完整 IPC 参数序列化（含 M5 get_worktree_changes / stage_paths / unstage_paths / stage_all / commit_worktree 往返与撤销）+ 外部 git 提交触发 repo-changed 事件验证
```

## 测试与审查报告

- **[docs/TEST_REPORT.md](docs/TEST_REPORT.md)**：测试与验收总报告——自动化测试矩阵（Rust 48 项单测、前端 8 组回归 + M5 145 项断言、M2 9 组、M4 11 项、15 万节点布局压测）、最新实测数据（Release 打开 10 万提交 ~0.48s、10 万提交仓提交 IPC ~0.96s、前端 JS gzip 78.12 kB 等）、专项安全边界验证与审查闭环记录。
- **[docs/reviews/](docs/reviews/)**：十轮独立代码复审报告原文（`round1.md` ~ `round10.md`）。第八轮复审完全签收（0 待修缺陷）；第九轮（M5）指出 2 项 P2（R9-1、R9-2）+ 4 项 P3（R9-3~R9-6），已全部修复（`484eaf8`）并补回归；**第十轮复审完全签收：R9-1~R9-6 全部关闭，0 个新增 P1/P2/P3 待修缺陷，M5 正式关闭**。
- **[docs/perf/gui-fps.json](docs/perf/gui-fps.json) + [docs/screenshots/gui-drag-zoom.gif](docs/screenshots/gui-drag-zoom.gif)**：GUI 拖动/缩放帧率实测原始数据与录屏（`npm run test:gui-perf`）——10 万条已加载：rAF 基线 ~56 fps、拖动/缩放各段 p95 帧间隔 18.2~18.6 ms、HUD 活动帧率 54~56 fps、每帧 JS 绘制 0.3~0.8 ms（峰值 1.6 ms）、全景 6% 可见节点 ≤99 / 标签 ≤14；含 50,400 与 100,000 条两场景、偶发 0.45~0.5 s 单帧停顿的实测与归因（见 [TEST_REPORT §三.1](docs/TEST_REPORT.md)）。

## 已实现（M1 里程碑）
- 三层 Canvas 高性能渲染 + LOD 缩放降级 + 标签池复用
- 横向「星轨」与纵向「紧凑」双布局切换
- 节点拖拽自由排布、悬停邻接边高亮、双击聚焦
- 单选提交详情（元信息、父提交跳转、tree diff 变更文件列表）
- 双选对比模式（带 1、2 序号环与对比方向弧）
- 真实仓库游标分页 + 滚到边缘自动加载
- PR / 评审 / 冲突三色关系弧渲染管线（内置 10 万压测数据附带演示连线）

## 已实现（M2 里程碑）
- **M2-A `.git` 实时监听与增量生长**：`notify` 只监听当前仓库 `.git` 目录（过滤 `objects`/`logs`/`*.lock` 噪音，350ms 静默防抖 + 1.6s 最长合并窗口），后台线程推送 `repo-changed` 事件；`refresh_repository` 在后台重算拓扑并返回差集 `added` 与历史改写标记。外部 `git commit` 自动在 HEAD 前插节点、更新 refs 标签；通过泳道提示（laneHints）、共享拖拽偏移 Map 与相机平移补偿，保证旧节点屏幕像素位置不跳动、拖拽排布不丢失；rebase/amend/reset 历史改写时安全重排并保留有效偏移。顶栏可暂停/恢复监听或手动「立即同步」。
- **M2-B 行级 Diff 查看器与双选对比**：`git diff` 后台解析为按文件组织的 hunk 行级 Diff（双行号列、+绿/-红底色、重命名检测、真实增删行数、二进制与超长补丁保护）；原生轻量 `DiffViewer.vue`（无 Element Plus、无行级评论，文件折叠预算防 DOM 膨胀，可加宽右栏）。支持单提交第一父对比、双选**两点对比**与**三点 merge-base 对比**、工作区与 Stash Diff。
- **M2-C 未提交工作区与 Stash 虚拟节点入图**：`git status --porcelain` 扫描生成 HEAD 未来方向的 `UNCOMMITTED` 青色空心虚线环节点（一键查看全部/未暂存/已暂存 diff 与未跟踪列表）；枚举 `logs/refs/stash` 生成琥珀色 Stash 虚线节点挂到各自基提交。虚拟节点不占用真实 `lanes` 状态机，stash 内部 index 提交不污染主拓扑遍历。
- **M2-D 三方合并冲突预检红绿弧**：`git merge-tree --write-tree --no-messages --name-only -z` 纯内存演练（`CREATE_NO_WINDOW`、不落盘、不改 index），支持分支下拉预检和双选 `将②合入①` / `将①合入②`。干净合并画绿色实线弧（`clean`），冲突画珊瑚红弧并标「N 个冲突文件」徽章；悬停徽章浮出冲突文件列表，点击徽章定位弧线中点，右侧常驻预检卡片可展开完整冲突列表并单独移除。

## 已实现（M3 里程碑：本地 Git 写操作闭环与安全网）
- **M3-A 本地分支 / 标签创建与检出（`ops.rs` + `BranchPanel.vue`）**：顶栏「分支」面板列出本地分支一键切换（`git switch`），支持新建分支（`git branch` / `git switch -c`，起点默认 HEAD 或当前选中提交）、轻量/附注标签（`git tag` / `git tag -a -m`）与标签/提交的游离 HEAD 检出（带中文解释）。子进程统一关闭 stdin、`GIT_TERMINAL_PROMPT=0`、`GIT_EDITOR=true`、Windows 隐藏窗口、超时 kill；分支/tag 名走 `git check-ref-format` 并拒绝 `-` 开头防参数注入。切分支若会覆盖未提交修改，解析 Git stderr 返回结构化 `OpsError { code: 'WORKTREE_DIRTY_CONFLICT', files, message }` 并内联展示文件列表，**绝不使用 `-f` 强切**；`.lock` 冲突友好提示、不自动删锁文件；写成功后立即主动 `refresh_repository` 刷新星轨。写操作仅在已打开的本地真实仓库会话中可用，压测模式下禁用。
- **M3-B 全局 Undo 安全快照**：内存撤销栈（每仓库上限 50 条、重启清空，只撤销 CommitOrbit 自己发起的写操作，不承诺撤销外部终端命令）。顶栏「撤销 ↩」按钮与 tooltip 显示下一次将撤销的操作。检出回退使用 `git switch` 切回原分支（或游离前的 commit），会丢改动的脏工作区直接拒绝且文件保持原样（**绝不 `git reset --hard`**，失败保留栈顶可重试）；新建分支/标签回退使用 `git update-ref -d <ref> <expectedNewOid>` 原子 CAS 删除。若分支在你操作后被外部新提交推进，`git update-ref` 期望值校验（`CAS_CONFLICT`）会拒绝回退、保留外部新提交，并将过期记录移出栈避免卡死后续撤销。
- **M3-C 冲突前路径高亮**：合并预检卡片在存在冲突文件时提供「高亮冲突来源提交」按钮。后端 `find_conflict_commits` 计算 `merge-base` 并用 `git rev-list -n 5000 <mergeBase>..<sha> -- <files>`（文件参数全在 `--` 后、上限 200 个、防 NUL）找出两侧各自改过这些文件的提交。`GraphRenderer` 只遍历当前视口可见候选节点（O(visible)）为源分支侧画珊瑚红加粗外环、目标分支侧画琥珀外环，同时淡化未命中节点与标签、优先分配命中节点的标签槽位；支持一键清除、定位并查看某个来源提交的 Diff，翻页加载更多或实时刷新后高亮自动保持。

## 已实现（M4 里程碑：本地分叉与冲突行级归因）

- **M4-A 分叉归因视图（为什么这两个分支岔开了）**：双选任意两个真实提交/分支头自动分析，也可在预检卡片点「分析分叉归因」。后端 `analyze_divergence` 计算 merge-base、`rev-list --count` 精确计数与最多 5000 条独有提交列表（无共同祖先的 unrelated histories 明确提示不报错）。右栏归因卡展示可点击聚焦的共同祖先、A/B 各自独有提交统计与分批列表（点击任意提交直接看其说明与行级 Diff，不冲掉归因卡），并智能提示「一侧已完全包含在另一侧」。星轨上高亮 A 侧孔雀青与 B 侧琥珀两条分叉链路及亮白双环共同祖先、淡化无关主干；所有绘制仅遍历视口可见候选节点（O(visible)），翻页后自动保持。
- **M4-B 冲突行级归因（到底哪几行撞车了）**：在预检卡展开冲突文件列表，点击任一文件即可打开双栏行级归因（自动加宽右栏，全部基于 git 数据的确定性算法，零 AI 幻觉）。后端用 `git --literal-pathspecs diff` 分别取 `merge-base→目标分支` 与 `merge-base→源分支` 的单文件 patch；前端纯函数 `analyzeConflictOverlap`（由 Web Worker 移出主线程执行，8 秒超时或超预算自动降级为提示）抽出连续编辑块映射回原文件行号区间，区分**区间重叠**（含同点纯插入、插入落入对方删除/修改区内部）与**紧邻边界提示**，用并查集合并传递相交的冲突簇避免重复计行数，生成模板化中文说明（如「两侧都修改了原文件第 42–58 行：目标分支改了 +12/-8 行，源分支改了 +5/-3 行」）与估算合并后行位置。下方并排两栏复用紧凑模式 `DiffViewer` 渲染两侧 hunk、用青色/琥珀左线框高亮重叠改动行，点击区间卡片按钮直接平滑滚动并高亮对应代码行。行级归因结果仅为辅助参考，**是否冲突始终以合并预检 `git merge-tree` 结果为准**。

## 已实现（M5 里程碑：星轨内提交工作台）

- **M5 后端（`ops.rs` / `git_cli.rs`）**：新增 `get_worktree_changes`（`git status --porcelain=v1 -z -uall` 解析 `M `、` M`、`MM`、`A `、`D `、`??` 与 `R  new\0old\0` 重命名 NUL 配对，4MiB 截断标记 `truncated`，空仓库标记 `headUnborn`）、`stage_paths` / `unstage_paths` / `stage_all` / `unstage_all`（逐路径 `git --literal-pathspecs add -- <path>` 与 `restore --staged`，unborn 回退 `rm --cached`；路径空/NUL/绝对路径/`..` 段返回 `INVALID_PATH` 且不启动任何 git 子进程；全部暂存尊重 `.gitignore`）与 `commit_worktree`（`git commit -F -` 提交信息走 stdin 新执行器 `run_git_ops_with_stdin`，60 秒超时映射 `COMMIT_TIMEOUT`；空信息 `EMPTY_MESSAGE`、超长 `MESSAGE_TOO_LONG`、合并/变基/拣选中间态 `REPO_IN_MERGE_STATE`、无暂存 `NOTHING_STAGED`、身份缺失 `IDENTITY_MISSING`、hook 拒绝 `COMMIT_FAILED` 原样透传 stderr，且**不跳过任何 hooks**、不使用 amend/force）。所有写命令必须已在工作台打开本地仓库会话（否则 `SESSION_NOT_FOUND`），`opsBusy` 串行。提交成功后登记 `UndoEntry(kind="commit")`；撤销只用 `git update-ref` CAS 把分支（或 detached 时的 `--no-deref HEAD`）移回旧 OID，改动原地回到暂存区；根提交撤销用 `update-ref -d <ref> <new>` 回到 unborn；提交后校验父提交与当前分支快照，检测到外部并发提交则跳过撤销登记并附 `note`。**任何路径都不改写工作区文件内容，也不用 `reset`。**
- **M5 前端（`CommitWorkbench.vue` + `stores/graph.ts` + `App.vue`）**：选中 `UNCOMMITTED` 节点后右栏升级为提交工作台（自动加宽）：文件列表（复选框立即暂存/取消暂存，后端返回的 `changes` 覆盖本地状态，非乐观翻转；状态徽标如「暂存:修改 · 工作区:修改」；重命名显示旧→新路径；预览统计 `+N −M`；超过 200 行折叠提示「还有 N 项」）、本次提交预览（复用 `DiffViewer` 渲染 `get_worktree_diff(scope="staged")`）、提交信息框（标题联想 datalist 取最近 50 条去重提交标题、`Ctrl+Enter` 提交、按仓库路径保存草稿且 watcher 刷新不清空、切仓库才换草稿）、底部按钮（提交 / 全部暂存 / 全部取消暂存）与内联错误条 / 成功提示（短 sha + subject + 文件数/增删行）。原「全部/未暂存/已暂存」工作区 Diff 收进可折叠详情区。提交成功前缀增量前插新节点（旧节点屏幕零位移）、清空输入、保留 `UNCOMMITTED` 选区；失败保留草稿与暂存态、不刷新不跳选区。压测/非本地模式不渲染提交入口。顶栏「撤销 ↩」可直接撤销提交（label 形如 `提交 "subject"`）。
- **M5 测试**：Rust 新增 R1–R17 共 19 项单测（总数 29 → **48**，含截断 `stagedCount` 精确统计单测）与 M5 IPC camelCase 往返；前端新增 `npm run test:m5`（`scripts/test-m5.mjs`，145 项断言：F1–F7 真实 Pinia store + Mock IPC、F8 真实 `CommitWorkbench.vue` 经 `@vue/compiler-sfc` 编译 + `vue/server-renderer` 服务端渲染断言、F9/F9b 自定义渲染器挂载模拟浏览器原生翻转复选框后失败回滚/成功保持、F10 截断 `stagedCount` 解耦、F11 全量提交后失效虚拟选区自愈）。
- **第九轮复审修复（R9-1~R9-6）**：① detached HEAD 提交后外部在提交顶端建分支并切过去，撤销不再误将符号 HEAD 改写为裸 OID——预检与执行前均校验 HEAD 仍游离，否则 `HEAD_DRIFTED` 并保留栈顶（R17）；② 复选框 `onToggle` 在 `toggleStage` 结束后按 store 真实状态显式回写 `el.checked`，失败时 DOM 勾选态回到原状（F9/F9b）；③ 重开同一仓库（A→A）保留正在编辑的提交草稿（F3）；④ `get_worktree_changes` 新增 `stagedCount`，4MiB 截断时由 `git diff --cached --name-only -z -M` 精确统计，前端 `stagedCount` 优先采用，截断也不会误禁提交（Rust 单测 + F10）；⑤ AGENTS 数字同步（gzip 75.29KB、25 个 IPC 命令）；⑥ 修复提交 `484eaf8` 之后重建 Release EXE；另修正 TEST_REPORT 存量表述矛盾（O-1）。
- **第十轮复审（R10）签收**：对 R9-1~R9-6 逐项核验全部关闭——独立变异测试证实 R17（撤掉「HEAD 仍游离」校验后撤销确实会把符号 HEAD 写成裸 OID）、F9/F9b（删掉 `onToggle` 回写后勾选框失败态考点恰好失败）、F10（改回按 entries 统计后 4 条断言失败）均非空转；基准全绿（Rust 48 项、`test:m5` 145 断言、gzip 75.29 kB、`clippy` 0 警告），**0 个新增待修缺陷（P1/P2/P3）**，仅余 5 条无需改业务代码的观察项。报告见 [docs/reviews/round10.md](docs/reviews/round10.md)，第九轮报告见 [docs/reviews/round9.md](docs/reviews/round9.md)。
- **实测反馈修复（2026-12-31 19:09，演示仓库 `E:\gittestdemo` 实测发现）**：把全部改动提交后 `UNCOMMITTED` 节点消失，但选区仍保留该虚拟 SHA——右栏停在已消失的「工作区未提交」，此时再点真实提交会与它组成「幽灵双选」。修复：`performRefresh` 收敛处按刷新后的 `commits`（含现存虚拟节点）回收失效选区并复位 diff（对 `STASH-*` 被 pop/drop 同样生效），`runUndoLast` 改为按 UNCOMMITTED 节点是否存在刷新工作区列表；新增回归 F11（9 断言），`test:m5` 136 → 145。Release EXE 重建（19:09，14,325,760 字节，sha256 `ef262956…`）并导出 `release/CommitOrbit.exe`。

## 界面视觉与配色（2027-01-01 精修）

- **设计 token 单一来源**：`src/styles.css` 顶部 `:root` 是全应用唯一的颜色 / 圆角 / 间距 / 字号 / 阴影 / 动效来源（73 个变量）；按钮与输入框用 `:where()` 零特异性统一声明基座，组件只写变体；控件密度两级（顶栏/浮层 28px、面板内 24px）；深色细滚动条、`prefers-reduced-motion`、`:focus-visible` 全局生效。
- **可访问性**：`--text-muted` 由 `#64748b` 提亮到 `#7d8ba0`——原值在卡片底上仅 3.69:1、控件底上 3.38:1（低于正文 4.5:1），新值在各层背景为 4.65~5.69:1。
- **统一线性图标**：`src/components/Icon.vue`（24×24 viewBox、`currentColor`、默认线宽 1.7，27 个图标）替换全部字符字形图标，线宽与基线不再受字体回退影响。
- **顶栏与布局层级**：顶栏按「仓库 / 同步 / 引用 / 视图」分组，只保留「打开仓库」一个填充型主操作；状态条左状态右读数、溢出省略；窄窗口（1180/1200px 断点）隐藏次要提示，修复 HUD 与图例互相遮挡。
- **应用图标**：`src/assets/brand.js` 是图标几何的唯一真实来源（圆角画板 + 透明留白 + 描边 + 青色星轨 + 琥珀卫星节点，16/24px 用简化版），`npm run gen:icons` 从它生成 7 档 PNG、多档 ICO（16/24/32/48/64/256）、`favicon.svg` 与顶栏 `brand-mark.svg`——窗口图标、任务栏图标、网页图标、顶栏 logo 永远一致。改图标只改 `brand.js` 后跑 `npm run gen:icons`。
- **泳道配色（邻居感知挑色 + 换色）**：颜色分配由全局计数器改为 `pickLaneColor()`——看左右各 3 条泳道、用预计算的 OKLab 距离矩阵、禁止主线色分给非主线泳道、优先继承（merge 父继承子色 / 泳道沿用旧色）但撞色时重挑。`PALETTE` 同时换掉 10 个与画布语义弧撞车的色位：改前最严重的是 `#5bc48a` vs 可干净合并绿 `#34d399`（ΔE 4.1，几乎同色）与 `#d97762` vs 冲突红 `#f87171`（6.0）；改后与 6 个语义色的最小 ΔE 为 12.0~21.7，最低对比度 5.03:1。**验收用 `npm run test:palette`**：60 个随机仓库 + 增量刷新的相邻撞色对、主线色泄漏、语义撞车节点均为 0，旧节点泳道/颜色零变化。
- **挑色边界已根治**：`pickLaneColor` 除了看左右各 3 条已占用泳道，还会回扫最近 4 行内 `|Δlane| ≤ 3` 的已画节点（`recentMinColorDist`），补齐「槽位刚被释放、节点仍在屏上」的邻居集合。修复前 108 形态 × 40 种子扫描有 14/108 形态（`mergeP ≤ 0.3` 快建快并）撞色，修复后 4320 布局 0 撞色。`npm run test:palette` §6 已把章鱼 8/16 与 6 种快建快并形态全部改为**零撞色断言**。**浅色主题经评估与拍板不做**（只保留深色一套）。

## 代码审查加固（P1 / P2 / P3）

针对 M4 后全面代码审查报告已完成加固：
- **合并预检截断安全**：`run_git_capped` 超限杀进程后保留真实退出码并置 `truncated`（按 `\0`/`\n` 边界截断，stdin 关闭、stdout/stderr 双管道持续排空防 EPIPE、带超时杀进程树），`MergePreview.clean` 在 `truncated=true` 时强制为 `false`，UI 显示「大量冲突（已截断）」；`merge-base` 非 0/1 退出码（如 128）不再误判为「无共同祖先」。R7-1：`merge-tree` 超过 90 秒未完成时不再直接报错，而是返回 `clean:false / truncated:true / conflictFiles:[]` 的保守结果并附 `note`（「合并预检超时，已保守按存在冲突处理」），前端预检卡显示琥珀色说明与「预检超时（保守）」胶囊并按红色冲突弧展示；非法引用等真实错误仍照常报错。
- **行级归因算法与线程加固**：去掉大数组 `Math.min(...arr)` 展开（20 万行补丁不爆栈）；包络扫描线 + 区间超集过滤 + 路径压缩并查集替代 O(E²) 全对合并；工作步数/行数预算超限降级；分析移入 `src/workers/conflict.worker.ts` Web Worker（8s 超时降级，关闭面板主动取消）；「紧邻」文案校准为不保证无冲突。
- **Diff 精确统计与 Undo 安全**：hunk 内按首字符统计并另跑 `--numstat -z --no-ext-diff` 精确增删行；`rev-list` 加 `--literal-pathspecs`；`switch` Undo 校验外部终端 HEAD 漂移（不符返回 `HEAD_DRIFTED`）；子进程统一 `LC_ALL=C`、stdin null 与进程树清理。
- **刷新与分页竞态（含第二/三/四轮复审 NEW-1/2/3/4 与 R4-1/2/3 收尾）**：所有早退分支统一递增 Diff 序号防过期回填，`clearSelection` 同步复位 `activeDiffLoading`/`compareDiffLoading` 防加载态永久卡死；全重复空页自动续拉、无变化刷新不整图重排；`added` 数组上限 2000，返回截断前真实数 `addedTotal` 与前缀判定 `addedIsPrefix`（未截断且 `added` 恰好占满新 order 前 `addedTotal` 条）：**`addedIsPrefix === true` 时走轻量增量快路径**（`headPage` 封顶 2000 条、前端增量前插并按 `freshAdded.length` 偏移游标，不清空 `commitMap`，5 万已加载也不挤出最旧提交、选区保留、载荷从 ~7.7MB 降至 ~0.3MB），**非前缀（`addedIsPrefix=false`，与未加载旧历史交错）或截断时**后端把 `headPage` 扩容为覆盖「已加载旧集+全部新增」的一致前缀切片，前端整体替换并采用其 `nextCursor/hasMore`，彻底消除交错丢新（NEW-1）或丢旧提交（NEW-4）且拓扑 0 违例；普通提交选区未变时刷新不重取 Diff（R4-2）；`loadMoreLocal` 父已加载兜底先经 `orderCommitsTopologically` 稳定拓扑排序再保位置重建；`historyRewritten` 保留已加载深度；`get_graph_page` 锁内只切片锁外解码并拒绝非法游标、防 `offset+limit` 溢出；linked worktree 定位公共 git dir 监听与 stash reflog；三点对比 `merge-base` 仅退出码 1 视为无共同祖先（128 等报真实错误），`commit_numstat_map` 显式 `-M` 与 `get_commit_detail` 显式 rewrite 选项均与用户 `diff.renames` 配置解耦（rename 分类一致、无 0/0 phantom DELETE），`WorktreeOverview.truncated` 在工作区状态超 4MiB 截断时正常返回（`code != 0 && !capped` 才报错）并于顶栏/详情提示。
- **渲染与工程化**：Canvas 每帧 DPR 检测、HUD 统计活动帧总绘制耗时与空闲态、横向拖拽节点裁剪补画、布局 `laneIndex` 加速与 hint 占用检查；开启 Tauri CSP；Rust 测试全部自建仓去硬编码路径，新增 store 级竞态/分页回归测试与 Release EXE 脚本。
- **第六轮复审修复（R6-1 / R6-2 / R6-3）**：横向星轨默认取景为主链（世界 y=0）保留 72px 顶部留白（`viewport.ts` 的 `ORBIT_TOP_PAD` / `orbitDefaultCamera`），打开线性仓库不再贴顶裁切；窗口尺寸变化时 `GraphRenderer.resize()` 以画布左上角为锚重算相机（`anchorCameraOnResize`），最大化/还原不再漂移；默认窗口高度改 860 并在启动时按显示器工作区自动缩小居中（`window_fit.rs`）；README/AGENTS 写明 WebView2 `--no-sandbox` 回退的缘由与覆盖方式。
- **第七轮复审修复（R7-1）**：合并预检 `merge-tree` 超时从「直接报错」改为保守降级（`clean:false / truncated:true / conflictFiles:[]` + `note` 说明，绝不误判可干净合并；`run_git_capped` 用结构化 `GitRunErr.timed_out` 区分超时与其他失败，前端预检卡/弧线徽章同步显示「预检超时（保守按冲突）」）；`preview_merge_with_timeout` 提供测试专用超时参数，新增确定性超时降级单测；超 4MiB 大数据用例由 32,000 文件调整为 26,000 × 173B（输出约 4.5MB 仍超 4MiB）、测试超时放宽到 240 秒，消除慢机 90 秒临界抖动，Rust 单测 29 项全绿。

- **第八轮复审（R8）签收与收尾**：第八轮只读复审对 R7-1 逐项核验全部通过（Rust 单测 29/29，全量约 66 秒；前端真实 store + 真实 `PrecheckList.vue` SSR 26/26 断言通过；`typecheck` / `test:layout` / `test:m2` / `test:m4` / `test:regression` / `build` / `clippy` 全绿），**0 个待修缺陷（P1/P2/P3）**；仅余 4 条观察项 O-1~O-3 无需处理、O-4 仓库卫生已处理（`.workbuddy/` 加入 `.gitignore`）。最终交付的 `src-tauri/target/release/commitorbit.exe` 已基于 `66a9d10` 重新构建，确保包含 R7-1 超时保守降级修复。

## 路线图状态

> **产品原则**：CommitOrbit 始终是**纯本地、零外部服务依赖的轻量单文件桌面工具**（双击 EXE 即用，不要求联网或运行其他服务）。
> 原「对接 CodeHub 云端 API 拉取 PR」与「接入 Ollama 本地大模型解释冲突」方案已于 2026-12-31 **明确废弃**。「为什么会分叉 / 为什么会冲突」全部改由**确定性本地算法**回答。
>
> **截至 2027-01-01，规划中的 M1 → M5 五个里程碑已全部实现**（M5 为星轨内提交工作台：`build` / `test:layout` / `test:palette` / `test:m2` / `test:m4` 11 项 / `test:regression` 8 组 / `test:m5` 145 断言 / `cargo test` 48 项 / `clippy` 0 警告全绿；第九轮复审 R9-1~R9-6 已修复（`484eaf8`）；**第十轮独立复审完全签收（R9-1~R9-6 全部关闭、0 个新增待修缺陷，M5 关闭）**；Release EXE 已在全部代码定稿后重建；**GUI 拖动/缩放帧率实测与录屏已补齐**（§三.1、`docs/perf/gui-fps.json`、`docs/screenshots/gui-drag-zoom.gif`））。2027-01-01 另完成一轮前端视觉与交互精修（见上文「界面视觉与配色」）。前八个阶段的代码审查加固记录如下：M2 之后第二轮复审 NEW-1/2/3 与 R-1/R-2/R-3、第三轮复审 NEW-4/NEW-5/NEW-6、第四轮复审 R4-1~R4-4、第六轮复审 R6-1~R6-3、第七轮复审 R7-1 均已修复并补回归测试；**第八轮复审完全签收，R7-1 关闭**。
>
> **待办候选**：**浅色主题已拍板不做**（只保留深色一套，`GraphRenderer.ts` 仍有画布硬编码颜色，若将来重启需按独立里程碑：token 全覆盖 + 画布主题对象 + 浅色调色板与语义色，见 AGENTS.md 第四节评估）。
