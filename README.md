# CommitOrbit · 星轨

高性能本地 Git 提交星轨工作台。源于 CodeHub「提交星图」的横向泳道与关系弧可视化理念，以 **Tauri 2 + Rust（gix）+ Vue 3 + TypeScript** 独立实现。

核心目标：**10 万级提交也能流畅平移缩放的星轨画布 + 多分支关系（PR / 冲突 / 对比）叠加可视化**。

## 技术架构

```text
Vue 3 + Pinia (UI / 选区 / 面板状态，shallowRef + markRaw 隔离大数据)
        │  Tauri IPC Commands（graph.rs / git_cli.rs）+ Event（repo-changed）
Rust 核心
  ├─ graph.rs：gix 打开仓库，枚举 refs/HEAD/stash reflog，DateOrder 严格拓扑遍历，offset 分页与增量刷新
  ├─ git_cli.rs：git diff 行级补丁与增删行数、status 工作区扫描、merge-tree 三方合并预检（后台 spawn_blocking）
  └─ watcher.rs：notify 监听 .git（过滤 objects/logs/lock 噪音，350ms 防抖）推送 repo-changed
前端星轨引擎
  ├─ src/core/layout.ts   纯函数泳道布局（翻页 append-only；虚拟节点独立分配槽位不污染 lanes）
  ├─ src/core/refresh.ts  工作区/Stash 虚拟提交合成与合并排序（纯函数，子先父后）
  ├─ src/core/diff.ts     unified diff → hunks/带行号行结构（纯函数）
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

### 开发模式运行
```powershell
cd E:\commitorbit
npm install
npm run tauri dev
```
启动后窗口默认展示 **10 万节点模拟星轨压测**。输入本地 Git 仓库路径（如 `E:\IDEA\codehub`）点击「打开仓库」即可查看真实提交星轨、行级 Diff 与合并冲突预检；在终端对该仓库执行 `git commit` 等操作，星轨会自动生长。

### 打包免服务器单文件 Debug EXE（内嵌前端 dist，不依赖 Vite 运行）
```powershell
npm run exe:debug
# 产物：E:\commitorbit\src-tauri\target\debug\commitorbit.exe
```

### 运行自动化验证
```powershell
npm run test:layout        # 10 万布局耗时 / 严格拓扑校验 / 追加 5 万老节点零位移
npm run test:m2            # M2 前插合并严格拓扑 / 镜头补偿屏幕零位移 / 虚拟节点 / Diff hunk 解析
npm run typecheck          # vue-tsc 类型检查
cd src-tauri; $env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; cargo test --lib
# Rust 单测含：拓扑分页、Diff 行数与三方合并预检、工作区与 Stash、notify 防抖过滤、
# 以及基于 Tauri mock runtime 的完整 IPC 参数序列化 + 外部 git 提交触发 repo-changed 事件验证
```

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

## 路线图（纯本地路线：M3 → M4）

> **产品原则**：CommitOrbit 始终是**纯本地、零外部服务依赖的轻量单文件桌面工具**（双击 EXE 即用，不要求联网或运行其他服务）。
> 原「对接 CodeHub 云端 API 拉取 PR」与「接入 Ollama 本地大模型解释冲突」方案已于 2026-12-31 **明确废弃**：前者会把两个独立项目的版本与鉴权耦合在一起，违背本地工具定位；后者需要数 GB 模型与显存/内存开销，与轻量目标冲突，且生成式建议对 Git 初学者有误判风险。「为什么会冲突」改由**确定性本地算法**回答。

- **M3：本地 Git 写操作闭环与安全网（下一步优先实现）**
  - **本地分支 / 标签创建与分支检出**：后台线程执行 `git switch` / `git branch` / `git tag`，做分支名合法性校验与防参数注入；妥善处理 `.lock` 占用、hooks 输出与未提交改动覆盖保护，错误信息可读；写操作后星轨自动刷新。
  - **全局 Undo 快照**：记录 CommitOrbit 发起的写操作前的引用/HEAD 状态，支持一键安全回退（分支指针回退采用 `git update-ref <ref> <old> <expectedNew>` 带旧值校验的 CAS 方式，防止覆盖外部新提交；检出回退先检查工作区安全，**绝不粗暴 `git reset --hard`**）。
  - **冲突前路径高亮**：合并预检出现冲突文件时，一键高亮两条分支自 merge-base 以来**改动了这些冲突文件的提交节点**，一眼定位是谁的哪几个提交引入了冲突。
- **M4：本地分叉与冲突行级归因（纯算法，不用 AI）**
  - **分叉归因视图**：双选任意两个分支/提交，计算共同祖先 merge-base 并在星轨上高亮两条分叉路径、虚化无关主干，给出 ahead/behind 独有提交统计与列表。
  - **冲突行级归因**：基于 `preview_merge` 的冲突文件列表与两侧相对 merge-base 的 Diff hunk，用本地行号区间重叠算法精确指出「哪个文件的哪几行被两边同时修改」，点击直接跳转 `DiffViewer` 对应 hunk 代码行。
