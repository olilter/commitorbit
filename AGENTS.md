# CommitOrbit（星轨）项目指令（AGENTS.md）

> 本文件是本项目的持久上下文，AI 助手在新对话开始工作前**必须先完整阅读**。
> 最后更新：2026-12-30（M1 完成时）。
> 与用户交流使用中文；用户是本科生（Git 基础尚在系统学习中），涉及 Git 底层概念时多用类比与图示解释。
> 动手改代码前先核对第八节「已踩过的坑」，避免重复犯错。

---

## 一、项目身份与定位（不要和 CodeHub 混淆）

- **项目名**：CommitOrbit（中文品牌名「星轨」，Slogan：*Every commit in orbit. / 让每次提交各归其轨*）。
- **仓库位置**：`E:\commitorbit`（独立 Git 仓库，本地 `main` 分支，**目前无 GitHub 远程仓库**，不要擅自 push 到 CodeHub）。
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
    5. 远期（M4）：可选对接 CodeHub 云端拉 PR 评审弧、本地 Ollama「框选两个分叉问 AI 为什么会冲突」。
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
  - 前端：Vue 3.5 + TypeScript 5.7 + Vite 6 + Pinia 2 + `@tauri-apps/api` 2 + `@tauri-apps/plugin-dialog` 2。**刻意不装 Element Plus / Tailwind**（当前生产包 gzip 后 JS 仅 ~43KB，保持轻量）。
  - Rust：Tauri 2、`tauri-plugin-dialog` 2、`gix` **0.91.0**（默认 features，含并行与编码支持）、`serde` / `serde_json`。**尚未引入 `git2`、`notify`**（M2 计划引入）。

---

## 三、常用命令与验证流程

工作目录均为 `E:\commitorbit`（Bash 工具中路径为 `/e/commitorbit`）：

```powershell
# 桌面热更新开发（推荐，能调真实 Rust IPC；Vite dev 端口固定 5178）
npm run tauri dev

# 打包内嵌前端 dist 的免服务单文件 Debug EXE（双击即跑，无需起 Vite）
npm run exe:debug
# 产物：E:\commitorbit\src-tauri\target\debug\commitorbit.exe（约 22MB）

# 前端类型检查 + 生产构建
npm run build

# 10 万布局耗时 / 严格拓扑 / 追加 5 万老节点零位移验证（纯 Node，不需 Rust）
npm run test:layout

# Rust 单元测试（先加 PATH）
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"; cd src-tauri; cargo test --lib -- --nocapture
```

**修改完成后的最低验收标准**：
1. `npm run build` 通过（内含 `vue-tsc --noEmit`）。
2. `npm run test:layout` 通过（当前实测：10 万布局约 180~200ms，拓扑违例 0，追加 5 万老节点位移 0）。
3. 涉及 Rust 改动时：`cargo test` 通过（注意 cargo 同时只能跑一个，共用 `target` 目录锁，不要并发跑多个 cargo 命令）。

---

## 四、当前进度（截至 2026-12-30）

- 本地 Git 提交历史（2 个 commit）：
  - `ecb9707` feat: CommitOrbit M1 - three-layer canvas orbit graph renderer and gix topo paging
  - `bfa54ea` chore: stabilize pagination tests and cross-platform bundle identifier
- **M1 已完成并实测通过**：
  - Tauri 2 + gix 0.91 本地仓库读取、分支/远程/tag/HEAD 枚举、`DateOrder` 严格拓扑遍历、offset 游标分页、单提交 tree diff 变更文件列表。
  - 三层 Canvas 渲染器（视口固定尺寸底层 Canvas + 交互顶层 Canvas + 按 sha 固定槽位复用的 HTML 标签池）+ 缩放 LOD。
  - 横向「星轨」(`orbit`) / 纵向「紧凑」(`compact`) 双方向切换、节点拖拽自由排布、Hover 邻接边高亮、双击聚焦。
  - 单选看提交详情（右侧栏）、双选对比模式（1→2 序号环与对比弧）。
  - 启动默认进入 **10 万节点压测模式**（带演示关系弧，点「+5 万增量」验证老节点不动）。输入路径（如 `E:\IDEA\codehub` 或 `E:\commitorbit`）或点「浏览…」可打开真实仓库，滚到最左自动翻页（首屏 400 条，续页 500 条）。

---

## 五、目录结构与核心模块契约

```text
E:\commitorbit\
├── index.html / vite.config.ts / tsconfig.json / package.json
├── scripts/
│   ├── gen-icon.mjs           # 纯 Node zlib 生成图标（改图标跑 npm run icons，勿用 PowerShell Add-Type）
│   └── bench-layout.mjs       # 10 万布局性能与不变量测试脚本
├── src-tauri/
│   ├── Cargo.toml             # crate-type 含 staticlib/cdylib/rlib，lib 名 commitorbit_lib
│   ├── tauri.conf.json        # devUrl http://localhost:5178，csp: null
│   ├── capabilities/default.json # 当前权限：core:default、core:window:default、dialog:allow-open
│   └── src/
│       ├── main.rs            # 调 commitorbit_lib::run()
│       ├── lib.rs             # Tauri Builder 注册 AppState、dialog 插件与 invoke_handler
│       └── graph.rs           # 仓库会话缓存、refs 枚举、拓扑遍历、分页、tree diff、单元测试
└── src/
    ├── main.ts / App.vue / styles.css / env.d.ts
    ├── core/
    │   ├── types.ts           # 与 Rust 对应的 TS 接口（camelCase）+ RelationLink
    │   ├── layout.ts          # 纯函数泳道布局引擎（append-only 增量稳定）
    │   ├── viewport.ts        # 相机/屏幕世界坐标换算、可见候选区间、视口裁剪
    │   └── benchmark.ts       # 确定性 10 万模拟星轨数据生成器
    ├── render/
    │   └── GraphRenderer.ts   # 三层 Canvas 渲染器（脱离 Vue 响应式循环）
    ├── services/git.ts        # Tauri invoke 封装 + isTauriRuntime() 判断
    ├── stores/graph.ts        # Pinia store（大数据用 shallowRef + markRaw）
    └── components/
        └── CommitGraph.vue    # 画布挂载、指针事件（拖动阈值后捕获）、自动翻页触发、参数同步
```

### 5.1 Rust IPC 命令与数据契约（`src-tauri/src/graph.rs`）

所有 Rust 返回 struct 都带 `#[serde(rename_all = "camelCase")]`，前端直接拿到 camelCase 字段：

| 命令名 | 参数（JS 侧 camelCase） | 返回值 | 说明 |
|---|---|---|---|
| `open_repository` | `{ path: string }` | `Promise<[RepoInfo, GraphPage]>` | **Rust 元组序列化成 JSON 数组 `[info, page]`**，不是对象；首屏固定返回 400 条。会规范化路径（去 `\\?\` 前缀）并缓存会话 |
| `get_graph_page` | `{ path, cursor: string \| null, limit: number \| null }` | `GraphPage` | `cursor` 就是 offset 字符串（如 `"400"`），下一页传 `nextCursor` |
| `get_commit_detail` | `{ path, sha }` | `CommitDetail` | 用 `diff_tree_to_tree` 算第一父提交到当前提交的变更（上限 500 文件，目前 additions/deletions 暂为 0，仅有文件路径和 ADD/DELETE/MODIFY/RENAME/COPY） |

关键结构字段：
- `RepoInfo`: `{ path, gitDir, headSha, headBranch, defaultBranch, refs: RefInfo[] }`
- `RefInfo`: `{ name, fullName, sha, kind: 'branch'|'remote'|'tag'|'stash', isHead }`（目前 refs 枚举不含 stash，M2 可补）
- `CompactCommit`: `{ sha, parents: string[], author, time /* unix 秒 */, subject }`
- `GraphPage`: `{ commits: CompactCommit[], nextCursor: string | null, hasMore: boolean }`
- `CommitDetail`: `{ sha, parents, author, email, time, message, files: FileChange[] }`
- `RelationLink`（前端类型）：`{ sourceSha, targetSha, label, status: 'open' | 'reviewing' | 'conflict' }`，对应孔雀青/琥珀/珊瑚红三色关系弧。

新增 Tauri 命令时：在 `graph.rs`（或新模块）加 `#[tauri::command]` → 在 `src-tauri/src/lib.rs` 的 `invoke_handler!` 注册 → 在 `src/services/git.ts` 加前端封装 → 若涉及文件系统写入/新插件，同步检查 `capabilities/default.json` 权限。

### 5.2 布局引擎接口（`src/core/layout.ts`）

- 方向 `Orientation = 'orbit' | 'compact'`；`ORBIT_SPACING = { colGap: 156, laneGap: 62 }`，`COMPACT_SPACING = { rowGap: 36, laneGap: 22 }`。
- 核心流程：
  1. `st = createLayoutState(refList, defBranch, orientation)`
  2. `appendLayout(st, commitsSlice, refList, defBranch)` —— **只追加新切片**，传入已排过序的拓扑序 commits（子在前、父在后）。老节点位置严格不变。
  3. `computeMainChain(st, commitMap, defBranch, refList)` —— 计算主线颜色归属。
  4. `applyOffsets(st, offsets)` —— 叠加用户手动拖拽的 `{dx, dy}` 偏移。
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
  - 主色孔雀青 `#2bb8a8` / 亮青 `#5eead4`；关系弧状态色：`open` 孔雀青、`reviewing` 琥珀 `#fbbf24`、`conflict` 珊瑚红 `#f85149`。
- **风格铁律**：Linear / Vercel 式克制专业线框风。**严禁加回星空背景、星云、流星、流光、霓虹发光、闪烁动画**（用户在 CodeHub 曾明确否决并回退宇宙主题扩展）。「星轨 / CommitOrbit」只是品牌命名与几何弧线意象，画面上不要画星空贴图。
- **交互直觉**：看着能点的元素必须真的能点；按钮/拖拽有明确 hover 反馈；自由拖拽阈值建议保持 4px 以上再捕获指针（避免吞 click）。
- **包体积意识**：为保持轻量快速，优先手写简洁的原生 HTML/CSS 组件或按需小工具；不要默认引入 Element Plus 全家桶（这也是移植 CodeHub `DiffViewer.vue` 时不能直接整文件照搬的原因，见下）。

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
   - 树差异：`repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)` 返回 `Result<Vec<ChangeDetached>>`，变体为 `Addition / Deletion / Modification / Rewrite`（`entry_mode.is_tree()` 过滤目录项，`ch.location()` 取路径）。**当前未计算行级增删行数与 patch 文本**（`FileChange.additions/deletions` 暂为 0），M2 做 Diff 查看器时需补 `gix` blob diff（或用 `git diff` 子进程兜底拿标准 unified diff 文本，最省事且天然支持用户 git 配置）。
3. **`open_repository` 返回值是数组**：Rust 返回 `Result<(RepoInfo, GraphPage), String>`，经 IPC 序列化为 `[info, page]`。前端 `openLocalRepository` 已做兼容，新写调用别当对象解构。
4. **`tauri.conf.json` 的 `identifier` 不要以 `.app` 结尾**（如 `com.commitorbit.app` 会触发 macOS bundle 扩展名冲突警告，已改为 `com.commitorbit.desktop`）。
5. **测试仓库提交数假设**：`E:\IDEA\codehub` 本地仓库目前只有 **14 个提交**（不是几百个），`E:\commitorbit` 也只有几个提交。写分页测试断言不要硬编码 `commits.len() == 120` 之类大于实际总量的值（`graph.rs` 测试里已按动态 `page_size` 处理）。
6. **纯浏览器预览限制**：直接 `npm run dev` 在普通 Chrome 里打开时 `isTauriRuntime()` 为 false，压测模式能跑，但「打开本地仓库」会提示无法调用 Rust 接口——这是设计使然，测真实仓库请用 `npm run tauri dev` 或打包后的 EXE。
7. **PowerShell 5.1 语法与编码**：
   - 不支持 `&&` 连接命令，用 `;` 分隔并检查 `$LASTEXITCODE`；Bash 工具（Git Bash）则正常支持 `&&`。
   - PowerShell `>` / `Set-Content` 默认可能写 UTF-16 或 GBK，写代码文件一律用 AI 的 Write/Edit 工具，不要用 shell 重定向写源码。
   - `git commit -m "中文..."` 在部分终端编码下会乱码，提交信息统一用简洁英文（本项目现有 commit 均为英文）。
   - 沙箱会拦截 PowerShell `Add-Type` 动态编译 C#（之前生成图标被拦过），生成图片用 `scripts/gen-icon.mjs`（纯 Node）。
8. **cargo 构建串行**：不要同时开两个后台任务跑 `cargo check` / `cargo test` / `npm run exe:debug`，会因 `target` 目录文件锁互相等待。首次全量依赖编译已完成，后续增量构建 `cargo test` 约几十秒、`exe:debug` 约 30 秒。

---

## 九、CodeHub 可复用资产索引（只读参考 / 移植来源）

当实现 M2 的 Diff 查看器、双选对比、PR 连线、冲突预检时，优先参考以下现成实现（位于 `E:\IDEA\codehub`）：

| 参考内容 | 文件绝对路径 | 复用建议 |
|---|---|---|
| 星图工作台交互（单选/双选状态机、PR 连线 `prLinks`、双选对比、双向 PR 预填） | `E:\IDEA\codehub\frontend\src\views\repo\GraphWorkbench.vue` | 交互逻辑参考，样式与 UI 用 CommitOrbit 自己的原生组件重写 |
| 横向泳道 + 节点拖拽 + 贝塞尔连线初版 | `E:\IDEA\codehub\frontend\src\components\CommitGraph.vue` | 布局思路已吸收进 `src/core/layout.ts`，勿直接搬它的全量 SVG+div 渲染方式 |
| Diff 逐行渲染组件 | `E:\IDEA\codehub\frontend\src\components\DiffViewer.vue` | **注意它依赖 Element Plus（`el-tag`/`el-dialog` 等）** 且 props 是 `{ diff, comments, canComment, commitSha }`。移植时去掉 Element Plus 依赖改为原生标签/弹层，props 收敛为 `{ diff }`，行内评论功能本地工具不需要 |
| 三点 merge-base 对比与 in-core 三方合并冲突预检 | `E:\IDEA\codehub\backend\src\main\java\com\codehub\service\GitDiffService.java`（`previewMerge` 在约 105 行，`planMerge` 在约 127 行，内部用 JGit `ResolveMerger`） | 参考算法语义（merge-base、clean merge 判据、冲突文件列表收集），在 Rust 侧实现等价物 |

### Rust 侧 M2 技术选型提示
- **`.git` 监听**：引入 `notify` crate（推荐 `notify = "6"` 或最新稳定版，查 `rsproxy.cn` 索引确认版本），只 watch `repo.path()`（即 `.git` 目录），过滤 `.git/objects` 高频写入噪音（或在防抖窗口内合并处理），用 `app.emit("repo-changed", payload)` 推给前端；前端收到事件后调用「增量刷新会话」命令更新 refs + 重新遍历拓扑差集。
- **三方合并冲突预检（不落盘、不改 index）**：
  - 方案 A（推荐先评估）：纯 `gix` 生态（`gix-merge` crate，0.91 对应的版本可在本地 cargo registry 源码查 `gix` 的 `Cargo.toml` 依赖确认），在内存里做 tree merge，返回冲突文件列表。
  - 方案 B（务实兜底）：在内存/临时目录用 libgit2（`git2` crate，但会引入 C 编译依赖，Windows 编译时间增加）或调 `git merge-tree` CLI（`git merge-tree --write-tree --no-messages <branch1> <branch2>`，现代 git 支持，退出码非 0 即有冲突，解析输出拿冲突文件名，**零 C 依赖、最快落地**，推荐优先用 `git merge-tree` 做预检 MVP，后续再下沉到 `gix-merge` 去外部 git 依赖）。注意在 Rust 代码里捕获 `Command` 的 `CREATE_NO_WINDOW`（Windows 下 `std::os::windows::process::CommandExt`）避免每次弹黑框。

---

## 十、下一步路线图（M2 → M4，建议按序推进）

用户当前大概率要在新对话里直接开始 **M2**。建议优先顺序：

1. **M2-A：`.git` 实时监听 + 增量刷新（体验最直观）**
   - 引入 `notify` 监听当前打开的仓库 `.git` 目录，防抖 ~300ms。
   - Rust 增加 `refresh_repository` 或内部会话失效重建机制（注意：重建 `RepoSession` 后，前端若全量重排会破坏用户拖拽的 offsets；优先做「保留已加载提交坐标，追加新出现提交」的增量合并逻辑）。
   - Tauri 事件 `repo-changed` 推送，前端 store 订阅并在卸载时 `unlisten`。
2. **M2-B：完整行级 Diff 查看器**
   - 后端补 `get_commit_diff` / `compare_commits`（支持单提交和双选两提交对比；双选对比可先直接两点 tree diff，也可像 CodeHub 一样提供 merge-base 三点对比选项）。
   - 返回结构化文件 + hunks/lines（或 unified diff 文本前端解析）。移植 CodeHub `DiffViewer.vue` 的行号渲染思路但去 Element Plus、去行级评论，保持原生轻量，替换/丰富右侧详情栏的文件列表。
   - 顺带补真实 `additions` / `deletions` 统计。
3. **M2-C：未提交工作区与 Stash 虚拟节点入图**
   - 扫描工作区与 index 差异（排除未跟踪的大目录噪音），非空时在 HEAD 旁（时间轴未来方向 +1 列）合成一个虚线圆环节点（固定伪 sha 如 `UNCOMMITTED`，注意别和真实 40 位 hex sha 冲突，类型上加 `virtual?: 'worktree' | 'stash'` 字段），点击右侧显示未暂存/已暂存 diff。
   - 枚举 `refs/stash` 及 reflog 或 `refs/stash` 祖先链，生成 stash 节点挂点（`RefInfo.kind` 已预留 `'stash'`）。
4. **M2-D：冲突预检红绿关系弧**
   - 在图上选中两个分支头（或 hover 分支关系时）调预检命令，clean 显示绿/青色弧，冲突显示红色弧并在徽章标「N 个冲突文件」，hover 徽章浮出冲突文件名列表。
5. **M3 / M4（远期，未获用户明确要求前不提前做）**
   - M3：全局 Undo 快照、分支/标签创建与检出（写操作注意 hooks、锁冲突、错误可读提示）。
   - M4：连接 CodeHub 云端 REST API 拉真实 PR 数据叠加评审弧（注意 CodeHub 接口返回格式是 `Result` 包装、成功码 `code === 0`、JWT 鉴权）；接入本机 Ollama（`http://127.0.0.1:11434`）做分叉/冲突解释。

---

## 十一、新对话建议开场白（用户可直接复制发给新对话）

> 工作区请定位到独立项目 `E:\commitorbit`（CommitOrbit 星轨，不是 CodeHub）。请先阅读 `E:\commitorbit\AGENTS.md` 和 `README.md` 了解 M1 现状、四条性能底线和环境坑点（跑 cargo 前先加 `%USERPROFILE%\.cargo\bin` 到 PATH）。然后继续实现 M2，先和我确认从哪一项开始（建议顺序：`.git` 实时监听自动生长图谱 → 完整行级 Diff 查看器与双选对比 → 未提交工作区/Stash 虚拟节点入图 → 三方合并冲突预检红绿弧）。不要修改 `E:\IDEA\codehub` 的代码，不要引入 Element Plus 或星空装饰。
