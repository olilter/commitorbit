# CommitOrbit 第五轮代码审查与市面 Git 工具性能对比

- 仓库：`E:\commitorbit`，`main` HEAD `6fc299e fix: restore prefix fast path in repository refresh`（上一轮 `15a28af`）
- 审查方式：只读审查，不修改业务源码、不 commit/push；所有写仓库测试都在系统临时目录的隔离仓库执行，临时资产已清理
- 本轮改动：6 个文件，+395 / -53（`graph.rs`、`stores/graph.ts`、`core/types.ts`、`scripts/test-regression.mjs`、`AGENTS.md`、`README.md`）

---

## 1. 总体结论

**本轮可签收。**

- 第四轮提出的 3 项问题（**R4-1 前缀刷新退化为全量重建**、**R4-2 刷新无条件重取 Diff**、**R4-3 5 万边界挤出最旧提交/选区**）和文档项 R4-4 全部按建议方案修复，经独立 Pinia store 场景（P1–P7）与 Release 后端实测双重实证。
- **未发现新的功能性缺陷或数据丢失**；基线全部通过（`typecheck`、`test:layout`、`test:m2`、`test:m4` 11 项、`test:regression` 7 组、`build`、`cargo test --lib` 25/25、`cargo check`、`cargo clippy -D warnings` 0 警告、`npm run exe:release`）。
- 仅剩 2 项 P3 性能观察（非本轮引入的回归）与 1 项 P4 可选项：前缀快路径前端仍整图重排（50k 已加载 ~88–105 ms/次）、后端刷新仍是全量 revwalk（10 万提交 ~0.49–0.75 s/次，百万级仓库会线性放大）、`cargo fmt --check` 存量 6 文件未格式化。

---

## 2. 本轮改动核对

| 文件 | 改动 | 核对结论 |
|---|---|---|
| `src-tauri/src/graph.rs:100, 529-534` | `RefreshResult` 新增 `addedIsPrefix`；仅当 `!added_truncated && order[..added_total] == added` 时为 true | 判定顺序与 `added_cached` 构造顺序（遍历 `new_session.order`）一致；`added_truncated=true` 恒为 false；`added_total=0` 也判 true 但前端 `hasAdded=false` 不会走快路径 |
| `src-tauri/src/graph.rs:541-554` | `head_limit`：非前缀/截断 → `loaded+added_total`（≤5 万）；`history_rewritten` → `loaded`；其余（前缀/零新增）→ 封顶 2000 | 三路分支与前端 `historyRewritten` → `prefixFastPath` → `hasAdded` 顺序一一对应；amend 且 added 恰为头部时走 `history_rewritten` 分支，正确 |
| `src/stores/graph.ts:811-813` | `prefixFastPath = hasAdded && !addedTruncated && addedIsPrefix === true`；旧后端缺字段（`undefined`）自动落回 headPage 替换 | 兜底安全（P5 实证） |
| `src/stores/graph.ts:832-874` | 快路径：`freshAdded` 去重后前插、不清 `commitMap`、`nextCursor` 偏移 `freshAdded.length`、`hasMore = shifted < totalCount`、`nextCursor===null` 时保持 null；`freshAdded>0` 或 ref/virtual 签名变化才 `rebuildLocalPreserving`，否则原地更新虚拟节点；仅选中 `WORKTREE_SHA` 时重取 Diff | 与后端前缀合同严格匹配；P1/P2/P6/P7 实证零丢失、零重复、拓扑 0 违例、选区保留、最旧提交不被挤出 |
| `src/stores/graph.ts:886-889` | 非前缀/截断分支去掉 `|| addedTotal > 0` 的 Diff 重取条件 | P3 实证选区未变时 `diffCalls 1 → 1` |
| `src/core/types.ts:124-127`、`scripts/test-regression.mjs`、`AGENTS.md`、`README.md` | 类型、7 组回归（新增 R4-1/R4-2/R4-3 组）、文档同步（gzip 72.57 KB、25 项 Rust 测试） | 文档数值与实测一致 |

---

## 3. 基线验证矩阵

| 项目 | 结果 | 实测 |
|---|---|---|
| `npm run typecheck` | ✅ | 退出码 0 |
| `npm run test:layout` | ✅ | 15 万布局 `layoutMs=205`，追加 5 万 `append50kMs=355.9`，`checkedEdges=101170`，违例 0，老节点位移 0，`maxLane=16` |
| `npm run test:m2` | ✅ | `strict-topology, virtual-nodes, zero-screen-shift, lane-hints, drag-offsets, linear-range, diff-hunks` |
| `npm run test:m4` | ✅ | 11 项 |
| `npm run test:regression` | ✅ | 7 组；`[R4-1] headPage=2000 条, 载荷=314.0 KiB, performRefresh=172.0/157.6 ms`（含脚本里 30ms 等待） |
| `npm run build` | ✅ | JS `198.88 kB / gzip 72.57 kB`、Worker `11.21 kB`、CSS `6.19 kB`，1.32 s |
| `cargo test --lib` | ✅ | **25 passed / 0 failed**，34.85 s（含新增纯前缀 5 万提交测试） |
| `cargo check --all-targets` | ✅ | 无警告 |
| `cargo clippy --all-targets -- -D warnings` | ✅ | 0 警告 |
| `cargo fmt --check` | ⚠️ 存量 | 6 文件（attribution/git_cli/graph/ipc_tests/ops/watcher）未格式化，前几轮已注明，非本轮引入 |
| `npm run exe:release` | ✅ | 3m05s，`commitorbit.exe` 13.4 MB |

---

## 4. 独立验证（不改业务源码）

### 4.1 独立 Pinia store 场景（esbuild 打包真实 `src/stores/graph.ts`，仅 Mock IPC 层）

| 场景 | 设定 | 结果 |
|---|---|---|
| P1 5 万已加载 + 1 前缀新提交（liveWatch） | 旧 50,200，已加载 50,000，`nextCursor=50000`，选中已加载最旧提交 | 载荷 **302.3 KiB**（第四轮同场景 7.71 MB，降 ~25 倍）；`headPage=2000`；`performRefresh=105.4 ms`（其中 **`layoutMs=88 ms`** 为整图重排）；刷新后已加载 50,001、最旧提交保留、选区保留、新提交在头部、拓扑违例 0、未重取 Diff（1→1）；续翻到末尾 **50,201/50,201 零重零漏**、拓扑 0 |
| P2 全部已加载（`nextCursor=null`）+ 1 前缀提交 | 旧 50,000 全加载 | 已加载 50,001、`nextCursor=null`、`hasMore=false`、拓扑 0 |
| P3 非前缀交错 300 提交 @ 5,000 已加载 | 时间戳与旧历史交错 | 载荷 851.5 KiB、走 headPage 替换、翻页后 **50,500/50,500 零丢失**、拓扑 0、选区未变不重取 Diff（1→1） |
| P4 截断 2,500 新增 @ 5,000 已加载 | `addedTruncated=true, addedIsPrefix=false` | 载荷 1435.2 KiB、翻页后 **7,700/7,700 零丢失**、拓扑 0 |
| P5 旧后端缺 `addedIsPrefix` 字段 | 5 条前缀新增 | 自动落回 headPage 替换，**1,005/1,005 零丢失**、拓扑 0 |
| P6 前缀快路径 + 选中 `UNCOMMITTED` | 工作区有改动 | 工作区 Diff 重取（1→2），普通 Diff 不重取 |
| P7 连续 5 次 1 提交前缀刷新 | 初始 400/1,000 | 游标 `400→405`、头部为新提交、翻页后 1,005/1,005、拓扑 0 |

### 4.2 Release 后端 100,000 提交仓库实测（外部 Rust bin 直接链接生产 `graph.rs`，`--release`，同 target 复用依赖）

测试仓库：`git init` + fast-import 构造 100,001 个线性提交（时间戳严格递增 1,000 s 间隔），本机 Windows（同一台笔记本）。

| 操作 | 实测（warm，两次） | 关键返回值 |
|---|---|---|
| `open_and_load`（全量 revwalk + refs） | **467–475 ms**（构建后首次 879 ms，冷起始） | `order.len=100001` |
| 首屏 `build_page(0,400)` | 4.0–4.1 ms | 400 条 |
| 分页 20×400（cursor 400→8400） | 66.7–70.3 ms 合计，**3.3–3.5 ms/页** | 8000 条 |
| 刷新：无变化（loaded 400） | 488–497 ms，载荷 62.8 KiB | `addedTotal=0, isPrefix=true, headLen=400` |
| 刷新：纯前缀 +5（loaded 400） | 494–534 ms，载荷 63.6 KiB | `isPrefix=true, headLen=400` |
| 刷新：纯前缀 +1（loaded **50,000**） | 656–683 ms，载荷 **311.4 KiB** | `isPrefix=true, headLen=2000` |
| 刷新：交错 +300（loaded 400） | 743–747 ms，载荷 155.9 KiB | `isPrefix=false, headLen=700` |
| 非前缀一致切片续翻（700 起，limit 2000） | 50 页 | **100,307/100,307，missing=0，dup=0** |
| 进程工作集（持有 100k 会话） | **50.9 MB** | 仅后端会话与对象缓存，不含 WebView2 |

> 说明：无变化/前缀/交错三种刷新的耗时都主要由 `open_and_load` 的全量 revwalk 决定（~470 ms），前缀快路径把「前端载荷 + 后端切片解码」从 5 万条压到 2,000 条，省下约 0.15–0.2 s 与 7+ MB JSON；总耗时仍受全量 revwalk 限制（见 §5 R5-2）。

### 4.3 Release EXE 冷启动（3 次）

| 指标 | 实测 |
|---|---|
| 窗口就绪 | 197 / 52 / 48 ms |
| 1.5 s 后工作集 | 25.2 / 24.9 / 25.1 MB |
| 退出 | 3/3 优雅关闭 |
| 单文件体积 | 13.4 MB |

---

## 5. 本轮问题清单

### 已关闭（第四轮）

| 编号 | 内容 | 结论 |
|---|---|---|
| R4-1 | 统一一致前缀方案导致「有新增就全量重建」 | ✅ 后端 `addedIsPrefix` + 前端增量快路径；50k+1 载荷 7.71 MB → 302 KiB、最旧提交/选区保留 |
| R4-2 | `addedTotal > 0` 无条件重取 Diff | ✅ 两条分支均改为选区变化或 `WORKTREE_SHA` 才重取；P1/P3/回归组 6 实证 |
| R4-3 | 5 万边界最旧已加载提交被挤出、选区清空 | ✅ 快路径不清 `commitMap`，P1 实证保留；两条路径均无挤出 |
| R4-4 | AGENTS gzip 数值落后 | ✅ 已同步 72.57 KB |

### 新发现 / 残留（均非阻断）

| 编号 | 级别 | 问题 | 证据 | 建议 |
|---|---|---|---|---|
| R5-1 | P3（性能/体验） | 前缀快路径在 `freshAdded>0` 时仍调用 `rebuildLocalPreserving` 做**整图重排**，不是增量前插。50,000 已加载每次新增 1 个提交 ≈ `layoutMs 88 ms`、`performRefresh 105 ms`（`stores/graph.ts:854-856`） | §4.1 P1；对比 15 万全量布局 205 ms，线性吻合 | 可为前缀场景加「头部增量前插」布局（或复用 `appendLayout` 的反向版/局部 lane 重算），只对新提交与受影响 lane 重排；或在 1–2 秒内合并多次 watch 刷新。5 万已加载 + 连续提交时才可感知，非日常路径 |
| R5-2 | P3（扩展性，架构既有） | 每次 `refresh_repository` 都 `open_and_load` 全量 revwalk + 重读 refs/stash（`graph.rs:503`）。10 万提交 ~0.49–0.75 s/次；`watcher` 350 ms 静默合并后，连续提交/切分支期间会频繁触发。Sublime Merge 官方对内核级（>90 万提交）仓库做到刷新 ~300 ms，说明头部产品已做增量刷新 | §4.2；`refresh_repository_inner` 首行 | 中期可做「OID 级增量刷新」：记录 `refs` 快照，仅当 refs 变化时从新 tip 沿父边走到已见集合（`gix` 可 `stop` 于已知 commit），无变化时只重读 refs；或把 revwalk 缓存到会话并复用 |
| R5-3 | P4（可选项） | 前缀快路径 `head_limit = loaded.len().clamp(400, 2000)`（`graph.rs:553`）在已加载 3k–50k 时固定解码 2000 条，而前端快路径根本不消费 `headPage`；50k 场景实测多花约 0.15 s | §4.2（+1@50k 656–683 ms vs 无变化 488–497 ms） | 前缀/零新增分支可统一用 `loaded.len().min(400).max(400)` 或 400 常量，仅保留 ≤2000 合同即可 |
| — | 存量 | `cargo fmt --check` 6 文件未格式化 | §3 | 维持现状（避免无关 diff）或单独一次纯格式化提交 |

---

## 6. 与市面 Git 可视化工具的性能对比

### 6.1 口径说明（先看这个，再看表）

1. **本机实测（CommitOrbit）**：Windows 11 笔记本，Release 构建，10 万**线性**提交合成仓库（无 merge、无 tag 压力）；「打开 0.47 s」是后端会话加载（revwalk+refs），未含 WebView2 渲染进程内存与端到端首帧；「25 MB」是**未打开仓库**的空窗口工作集，「50.9 MB」是持有 10 万提交会话的进程工作集（不含 WebView2/GPU 进程）。
2. **第三方实测（Nori 对比页，2026-10/12，Apple M4 Pro 24 GB，macOS 27，中位数 3 次）**：口径是「静置 30 秒后 App 及所有 helper 进程 footprint 之和」，仓库为 `git/git`（82,426 提交、1,012 tags，含大量合并）与 `microsoft/vscode`；该测试由 Nori 主导，存在立场偏差，但方法与数字可复现。
3. **厂商数据**（GitKraken 发版说明、Sublime 论坛、Tower 官网、GitSquid 博客）只作参考，非同一评测。
4. **跨系统、跨仓库形态、跨口径的数字不能直接排名**，下表只用于判断「量级位置」。

### 6.2 资源占用 / 启动 / 安装体积

| 工具 | 技术栈 | 安装体积 | 打开大仓库静置内存 | 加载时间 | 来源 |
|---|---|---|---|---|---|
| **CommitOrbit（本机实测）** | Tauri 2 + Rust + 自研 Canvas | **13.4 MB** 单 EXE | 空窗 **25 MB**；10 万提交后端会话 **50.9 MB**（不含 WebView2） | 窗口就绪 **48–197 ms**；10 万后端 open **~0.47 s** + 首屏 400 条 4 ms + 布局 ~0.15 s（合计约 0.6 s 级，未做端到端实测） | 本轮 §4.2/§4.3 |
| Nori | 原生 Swift/AppKit | 45 MB | 72–76 MB | 0.8–1.1 s（git/git、vscode） | Nori 对比页 2026-10 |
| Fork | 原生 Cocoa/WPF | 106 MB | 85–97 MB | 3.2 s（两仓库均 3.2 s） | 同上 |
| Sublime Merge | 自研 GUI 工具包 + 自研 Git 库 | 115 MB | 126–168 MB | 1.9 s（git/git）/ 4.9 s（vscode） | 同上 |
| SourceTree | .NET/libgit2 + git 子进程 | 168 MB | 143–146 MB | 4.6 s / 3.4 s | 同上 |
| GitHub Desktop | Electron | 682 MB | 297–336 MB | 2.5 s（不加载历史列表，口径更轻） | 同上 |
| GitKraken | Electron 36（v11.5.1） | 633 MB | **900–932 MB** | **10.3 s / 9.1 s**，空闲 CPU 5.9–7.1% | 同上 |
| GitSquid | Tauri 2 + Rust | ~25 MB | ~180 MB（~600 提交小仓库） | ~0.7 s | GitSquid 博客（自家产品） |
| lazygit | Go TUI | 18.4 MB 二进制 | 启动 40 MB；**全量载入 82k 历史 716 MB（峰值 788 MB）** | 启动 416 ms；全量历史 1.92 s | heyuan110 2026-09 实测 |
| gitui | Rust TUI（**不画分支图**） | 9.5 MB 二进制 | 31 MB（82k 全量） | 启动 11 ms；全量 484 ms | 同上 |

### 6.3 大仓库交互与算法

| 能力 | CommitOrbit | 头部商业/开源工具 |
|---|---|---|
| 10 万级提交绘图 | 15 万全量布局 **205 ms**、追加 5 万 **355.9 ms**、拓扑违例 **0**、老节点位移 **0**；平移 **~56 FPS**（第三轮 headless 实测，p95 帧间隔 18.3 ms；渲染路径本轮未改） | GitKraken 官方承认需用 `Max Commits` 限流（默认有限值，帮助文档建议调低）；Git Graph 默认只画最近 3,000 条（大仓库建议 500）；Fork 第三方体验称 8 万提交滚动流畅（非仪器数据）；lazygit 82k 全量 1.92 s/716 MB |
| 刷新延迟（10 万） | 后端 0.49–0.75 s/次（全量 revwalk）；前端 50k 已加载 +1 提交 **105 ms**（其中整图重排 88 ms），载荷 302 KiB | Sublime Merge 开发者称内核级（>90 万提交）仓库加载 7 s、刷新 **~300 ms**（修复后）；GitKraken 11.5.0 称大仓库打开最高提速 480%、分支/标签刷新最高 98%、内存 -20%（相对自身旧版） |
| 大文件差异/冲突诊断 | 20 万行纯删补丁 **51.6 ms**（旧版爆栈）；2 万隔行组 **72.1 ms**（旧版 ~1107 ms）；32k 冲突文件 merge 预检 `truncated=true` 且不误判 clean（约 30 s，为 git merge-tree 自身耗时） | GitButler 曾有 5 万行文件 diff 冻结 ~5 s（改虚拟列表缓解）、2 万+ 文件/1 万分支 monorepo 拖拽 2 s+；同类「冲突/分叉归因」能力在 GitKraken/Fork/Sublime 中未见等价物 |
| 内存与体积 | 13.4 MB EXE、空窗 25 MB | 同类 45–682 MB 安装、72–932 MB 内存 |

### 6.4 对比结论

1. **启动、体积、内存：第一梯队。** 空窗 25 MB / 13.4 MB 单文件 / 50 ms 级窗口就绪，与 Nori（45 MB/72 MB/0.8 s）、Fork（106 MB/85 MB/3.2 s）、Sublime Merge（115 MB/126 MB/1.9 s）处在同一量级，比 Electron 的 GitKraken（633 MB/900 MB/9–10 s）好一个数量级；但要注意我们的 25 MB 是空仓库、50.9 MB 不含 WebView2，严格同口径比较需在真机打开真实 10 万仓库测端到端。
2. **10 万级图谱绘制：有硬指标、可进入第一梯队讨论。** 15 万提交 205 ms 布局、0 拓扑违例、0 老节点位移、56 FPS 平移，且没有靠 `maxCommits` 截断换速度；对比 Git Graph（默认 3,000 条）、GitKraken（需手动限流）是结构性优势。
3. **刷新扩展性：落后于最好水平。** 每次刷新全量 revwalk 使 10 万提交需 0.5–0.7 s，百万级仓库会线性放大到数秒；Sublime Merge 已在内核级仓库做到 ~300 ms 刷新。要守住「超大仓库查看器」定位，R5-2 的增量刷新是必须补的课。
4. **功能广度与产品成熟度：仍不是全能 Git 客户端。** 无 clone/push/pull、无 staging/commit/交互式 rebase/冲突解决入口；与 GitKraken/Fork/Sublime/Tower/SourceTree 的竞争面仅在「极轻量 + 大图 + 冲突/分叉诊断」细分，而这正是第四轮评审的定位（单点极致而非大而全）。

---

## 7. 建议与验收顺序

1. **可立即签收本轮**（功能/稳定性无阻断项，旧 R4-1/2/3 全部关闭）。
2. 若继续迭代性能：优先 **R5-2 增量刷新**（架构收益最大，决定百万级仓库上限），其次 **R5-1 前缀增量前插布局**（50k 已加载每次提交少 80 ms 主线程停顿），顺手做 **R5-3** 一行优化。
3. 若要做对外性能演示：建议在**同一台机器、同一个含合并与 tag 的真实大仓库**上，用「窗口就绪 + 图谱首帧 + 静置总 footprint（含 WebView2 子进程）+ 平移帧率 + 刷新」五项，与 Fork/Sublime Merge/GitKraken 对比录屏，才能形成可直接引用的对比数据。
4. `cargo fmt` 存量可留待一次纯格式化提交，避免污染功能 diff。

---

## 8. 本轮未执行 / 限制

- 未重新跑 headless 浏览器（CSP/Worker/DPR/FPS）：本轮前端只改了 `performRefresh` 分支逻辑，渲染与 Worker 路径零改动，引用第三轮同机实测数据并已标注。
- 未在 GUI 里自动打开 10 万提交仓库做端到端首帧与含 WebView2 的总内存采集（应用无 CLI 打开路径参数）；后端数据为进程内 Release 实测，口径已在 §6.1 说明。
- `cargo fmt --check` 存量 6 文件失败，非本轮引入。
- 市场数据来自公开网页（Nori 对比页、GitKraken/Sublime/Tower 官方文档与发版说明、GitButler/SourceGit issue、lazygit/gitui 第三方实测），非本人复测，已按来源与立场标注。
