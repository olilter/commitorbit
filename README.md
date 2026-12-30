# CommitOrbit · 星轨

高性能本地 Git 提交星轨工作台。源于 CodeHub「提交星图」的横向泳道与关系弧可视化理念，以 **Tauri 2 + Rust（gix）+ Vue 3 + TypeScript** 独立实现。

核心目标：**10 万级提交也能流畅平移缩放的星轨画布 + 多分支关系（PR / 冲突 / 对比）叠加可视化**。

## 技术架构

```text
Vue 3 + Pinia (UI / 选区 / 面板状态，shallowRef + markRaw 隔离大数据)
        │  Tauri IPC (Commands: open_repository / get_graph_page / get_commit_detail)
Rust 核心 (src-tauri/src/graph.rs)
  ├─ gix 打开本地仓库，object_cache 加速，读取本地/远程分支、标签、HEAD
  ├─ rev_walk(Sorting::DateOrder)：与 git log --date-order 一致的严格拓扑序（子先于父）
  ├─ 首次遍历仅缓存轻量拓扑骨架（OID + 父节点），内存中按 offset 游标 O(1) 分页
  └─ 每页仅解码当前 limit 条提交的标题/作者/时间；提交详情走 diff_tree_to_tree 树差异
前端星轨引擎
  ├─ src/core/layout.ts   纯函数增量稳定泳道布局（append-only，翻页老节点坐标零变化）
  ├─ src/core/viewport.ts 视口候选下标 O(1) 区间定位（利用主轴世界坐标线性关系）
  └─ src/render/GraphRenderer.ts  三层渲染器（脱离 Vue 响应式循环）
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
启动后窗口默认展示 **10 万节点模拟星轨压测**。输入本地 Git 仓库路径（如 `E:\IDEA\codehub`）点击「打开仓库」即可查看真实提交星轨与变更文件列表。

### 打包免服务器单文件 Debug EXE（内嵌前端 dist，不依赖 Vite 运行）
```powershell
npm run exe:debug
# 产物：E:\commitorbit\src-tauri\target\debug\commitorbit.exe
```

### 运行自动化验证
```powershell
npm run test:layout        # 10 万布局耗时 / 严格拓扑校验 / 追加 5 万老节点零位移
npm run typecheck          # vue-tsc 类型检查
cd src-tauri; cargo test   # Rust 拓扑、分页与详情读取测试
```

## 当前已实现（M1 里程碑）
- 三层 Canvas 高性能渲染 + LOD 缩放降级 + 标签池复用
- 横向「星轨」与纵向「紧凑」双布局切换
- 节点拖拽自由排布、悬停邻接边高亮、双击聚焦
- 单选提交详情（元信息、父提交跳转、tree diff 变更文件列表）
- 双选对比模式（带 1、2 序号环与对比方向弧）
- 真实仓库游标分页 + 滚到边缘自动加载
- PR / 评审 / 冲突三色关系弧渲染管线（内置 10 万压测数据附带演示连线）

## 路线图（M2 ~ M4）
- **M2**：三方合并冲突预检（红/绿弧实时标在图上）、`notify` 监听 `.git` 实现外部 `git commit` 自动生长星轨、未提交工作区与 Stash 虚拟节点入图、完整 Diff 查看器（复用 CodeHub `DiffViewer.vue` 思路）。
- **M3**：全局 Undo 快照、本地分支/标签创建与检出、冲突前路径高亮。
- **M4**：可选连接 CodeHub 云端拉取 PR 评审弧、接入本机 Ollama 实现「框选两个分叉问 AI 为什么会冲突」。
