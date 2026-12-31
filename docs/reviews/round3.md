# CommitOrbit（星轨）代码审查复审与质量复测报告（第三轮）

- **复审对象**：`E:\commitorbit`，`main` 分支 HEAD `792c6c1`（`fix: resolve round-2 review blockers`），基线 `4a00fb4`（第二轮复审）
- **提交改动量**：`git diff --stat 4a00fb4..HEAD` = 12 个文件，+635 / -79（Rust：`graph.rs` +252、`git_cli.rs` +95、`ipc_tests.rs` +2、`ops.rs` 2、`attribution.rs` +1；前端：`stores/graph.ts` +39、`core/refresh.ts` +85、`core/types.ts` +4、`App.vue` +12；测试/文档：`scripts/test-regression.mjs` +199、`AGENTS.md`、`README.md`）
- **复审方式**：只读审查 + 隔离测试（未修改业务源码、未 commit/push；`git status` 复审前后均干净；仅 `npm run build` / `exe:release` 更新被忽略的 `dist/` 与 `target/`）
- **环境**：Windows / Git Bash / Node 22 / Rust stable（本轮 `rustfmt`、`clippy` 组件已可用；`cargo fmt --check` 见 §五）

---

## 一、总体结论

**第二轮提出的 3 个阻断项（NEW-1 / NEW-2 / NEW-3）全部按建议方案修复，独立测试（真实 Pinia store + 真实 IPC）均实证通过；R-1、R-3 也已修复并验证。修复方案收口干净：截断路径改为“后端一致前缀 headPage + 前端整体替换”，并用 3000 个真实提交的 IPC 测试和 4 组 store 场景锁住。**

但仍发现 **1 项 P2 级遗留缺陷（NEW-4）与 1 项本轮新改动的实现缺陷（NEW-5，R-2 未真正生效）**：

- **NEW-4（P2，第二轮之前已存在、本轮未覆盖）**：`added` 未超过 2000（非截断路径）时，前端仍用 `nextCursor + freshAdded.length` 猜测新游标，隐含“新增提交一定是后端 DateOrder 前缀”的假设。当外部 fetch 进来的分支提交时间戳较旧、在 DateOrder 中与旧历史交错时，游标越过未加载的旧提交，**这些旧提交永久从图中消失**（独立 store 实测丢失 236 条旧提交、`hasMore` 直接变 false）。本轮新增的 `addedTruncated` 一致切片路径已经正确处理了交错场景（实测 S3 零丢失），说明修法现成，只需把该路径推广到所有 `added.length > 0` 或让后端下发真实前缀信息。
- **NEW-5（P3，本轮 R-2 实现缺陷）**：`worktree_overview_inner` 在 `out.code != 0` 时直接 `Err`，但 `run_git_capped` 超 4MiB 上限时是 kill 子进程（实测被 `kill_process_tree` 终止的子进程退出码为 `Some(1)`），因此真实超限时返回的是错误而非 `{ truncated: true }`，`WorktreeOverview.truncated` 实际不可达、UI 的“已截断”提示不会出现（store 会静默回退旧值）。修法只需 `if out.code != 0 && !out.capped`（与同文件其它调用方一致）。

**验收建议**：核心阻断项已清零，工程完成度高；建议顺手修掉 NEW-4（P2）与 NEW-5（一行改动）后即可签收，其余为 P3 级边缘/观察项。

---

## 二、测试矩阵与实测数据（本轮）

### 2.1 仓库基线命令

| 项目 | 命令 | 结果 | 实测数据 |
|---|---|---|---|
| 类型检查 | `npm run typecheck` | ✅ | 退出码 0 |
| 布局/追加性能 | `npm run test:layout` | ✅ | `count:150000, dataGenMs:206.9, layoutMs:191.0, append50kMs:355.1, checkedEdges:101170, topologyViolations:0, oldNodesMovedAfterAppend:0, maxLane:16` |
| M2 核心 | `npm run test:m2` | ✅ | `strict-topology, virtual-nodes, zero-screen-shift, lane-hints, drag-offsets, linear-range, diff-hunks` |
| M4-B 冲突分析 | `npm run test:m4` | ✅ | `cases: 11` |
| 回归脚本 | `npm run test:regression` | ✅ | 5 组：`P2-4-diff-race`、`P2-5-cursor-and-empty-pages`、`NEW-1-refresh-added-truncated-contract`、`NEW-2-clear-selection-loading-reset`、`NEW-3-loadmore-topology-guard` |
| 生产构建 | `npm run build` | ✅ | `conflict.worker-HpiKfutl.js 11.21 kB`、`index-CE_j4kQg.css 32.13 kB (gzip 6.19 kB)`、`index-CQWHLm-H.js 198.30 kB (gzip 72.44 kB)`（较二轮 71.83 kB +0.61 kB），1.26 s |
| Rust 单测 | `cargo test --lib` | ✅ | **21 passed / 0 failed**（37.38 s；新增 3 项：`refresh_added_truncated_returns_consistent_head_page_and_added_total`、`commit_numstat_map_keeps_rename_consistency_when_config_disables_renames`、`three_dot_compare_distinguishes_unrelated_from_merge_base_error`） |
| 全目标检查 | `cargo check --all-targets` | ✅ | 退出码 0，无警告 |
| Clippy | `cargo clippy --all-targets -- -D warnings` | ✅ | 0 警告（AGENTS.md 声明属实） |
| 格式检查 | `cargo fmt --check` | ⚠️ 未通过（存量） | 6 个 Rust 文件存在 rustfmt diff（`attribution.rs` 11 / `git_cli.rs` 31 / `graph.rs` 37 / `ipc_tests.rs` 13 / `ops.rs` 55 / `watcher.rs` 1 处）；AGENTS.md 已注明存量代码未全仓 fmt，非本轮回归 |
| Release 打包 | `npm run exe:release` | ✅ | 3m01s，产出 `src-tauri/target/release/commitorbit.exe`（前端重新 build 通过） |
| Release EXE 冒烟 | 启动 3 次 + `CloseMainWindow` | ✅ | 窗口就绪 209 / 61 / 555 ms；1.5 s 后存活；工作集 24.9 / 24.9 / 25.2 MB；3 次均优雅退出 |

### 2.2 独立 store 测试（生产 `src/stores/graph.ts` 打包，仅 Mock IPC 层，Mock 后端按 792c6c1 合同实现）

| 场景 | 构造 | 结果 |
|---|---|---|
| **S1** 截断 + `nextCursor="400"` | 旧 5000（已加载 400）+ 新增 3000 前缀链；后端 `added=前2000, addedTotal=3000, headLimit=3400` | ✅ 刷新后 `totalLoaded 3400, nextCursor "3400", hasMore true`，已选旧提交保留；翻 10 页至结束：`8000/8000` 唯一、`missingFresh 0`、`topoViolations 0`、`hasMore false` |
| **S2** 截断 + `nextCursor=null` | 旧 300 全加载 + 新增 3000 | ✅ 刷新后 `totalLoaded 3300, nextCursor null, hasMore false`；`missingFresh 0`、`topoViolations 0`、无重复 |
| **S3** 截断 + 交错非前缀 | 旧 5000（时间 `BASE-10i`）+ 新增 2500（时间 `BASE-20k-5`，与旧历史交错；新 order 首条即旧提交）；`headLimit=2900` | ✅ 刷新 `totalLoaded 2900, nextCursor "2900"`；翻页后 `7500/7500` 唯一、`missingFresh 0`、`topoViolations 0`（证明 headPage 方案不依赖“新增在前缀”假设） |
| **S4** `clearSelection`（NEW-2） | `fetchCommitDiff`/`compareCommits` 挂起 Promise | ✅ 清空后 `activeDiffLoading=false, compareDiffLoading=false, activeDiff=null`；旧请求 resolve 后不回填且 loading 保持 false；重新选中后正常进入加载并回填（`FRESH-AFTER-CLEAR`） |
| **S5** `parentAlreadyLoaded`（NEW-3） | 旧 600 已加载 400；下一页返回 `[cChild(parent=cNew), cNew(parent=old[100])]` | ✅ `childIdx 100 < newIdx 101 < parentIdx 102`、`topoViolations 0`、旧节点相对顺序保持 `true` |
| **S6** 截断 + 5 万上限边缘 | 旧 50000 已加载 49500 + 新增 3000 → `headLimit=50000` | ✅ 刷新后 `totalLoaded 50000, nextCursor "50000"`；续翻 6 页后 `53000/53000` 唯一、缺失 0、`topoViolations 0`（自愈） |
| **S7** 非截断前缀（P2-5 回归） | 新增 1000 前缀链 | ✅ `nextCursor "1400"`，翻至结束 `6000/6000` 唯一、违例 0 |
| **S8** 非截断 + 交错（**NEW-4**） | 旧 5000（已加载 400）+ 新增 300（时间 `BASE-100k-51`，交错在旧历史中，`freshBefore400=40`）；后端 `addedTotal=300, addedTruncated=false` | ❌ 刷新后 `totalLoaded 700, nextCursor "700"`；翻至结束 **`totalLoaded 5064 / 5300`、`missingOld 236`**、`hasMore false`、`topoViolations 0`（丢的是旧提交，不是新提交） |

### 2.3 独立真实 IPC 测试（外部 Cargo harness 原样 `#[path]` 编译生产模块，Tauri mock runtime 调真实命令）

| 测试 | 关键输出 | 结果 |
|---|---|---|
| 刷新截断合同 A（截断 + `nextCursor` 非空） | `oldN=800, oldLoadedCount=400, addedLen=2000, addedTotal=3000, addedTruncated=true, historyRewritten=false, headLen=3400, headNextCursor="3400", headHasMore=true, totalCount=3800`；续翻 1 页后 `loadedAll=3800, unique=3800`、新旧 tip 均在、逐页拼接拓扑 0 违例 | ✅ |
| 刷新截断合同 B（截断 + `nextCursor=null`） | `oldN=300, loaded=300, addedTotal=3000, addedLen=2000, headLen=3300, headNextCursor=null, headHasMore=false, totalCount=3300, loadedAll=3300, unique=3300` | ✅ |
| 刷新截断合同 C（交错时间戳） | 800 旧 + 3000 新（新提交时间落在旧时间区间）；`headLen=3400, headNextCursor="3400", totalCount=3800, loadedAll=3800, unique=3800`、拓扑 0 违例 | ✅ |
| R-3：rename+修改 + `diff.renames=false` | `get_commit_detail`：`a.txt DELETE 0/0`、`b.txt ADD 2/2`（总 2/2）；`get_commit_diff`：`b.txt RENAME 2/2`。总数一致、不再出现整文件 30/30 虚高（详见 NEW-6） | ✅（有分类瑕疵） |
| R-3：默认配置 rename+修改 | `get_commit_detail`：仅 `c.txt RENAME 1/1`（无 phantom 条目）与 `get_commit_diff` 完全一致 | ✅ |
| R-2：`worktree_overview` | 干净工作区 `truncated=false`；单文件 `git mv` 后 `staged=1, truncated=false`（rename 双 token 未重复计数） | ✅（真实截断路径见 NEW-5） |
| R-1：`compare_commits` threeDot | 无关 orphan 历史 → Err `两点提交没有共同祖先，无法做三点对比`；隐藏共同祖先松散对象（merge-base 失败）→ Err `计算共同祖先 (merge-base) 失败 (exit 255)：error: Could not read …`，**不含**“没有共同祖先”；两点对比正常 `files ["a.txt","feat.txt"], +2/-1` | ✅ |
| 小仓回归 | `preview_merge` 冲突：`clean=false, conflictCount=1, conflictFiles=["a.txt"], truncated=false`；祖先源：`alreadyUpToDate=true`；非法 cursor 报错；`limit=u64::MAX` 返回 ≤2000 | ✅ |
| 探针：被 `kill_process_tree` 终止的子进程退出码 | `code=Some(1) success=false` | 用于 NEW-5 判定 |

---

## 三、第二轮问题逐项核验表

| 编号 | 二轮问题 | 状态 | 本轮核验依据 |
|---|---|---|---|
| **NEW-1** | 刷新新增 >2000 截断时丢失第 2001+ 条新提交并可能拓扑违例 | ✅ **已修复** | 后端 `RefreshResult.added_total`（`graph.rs:97, 523`）、`refresh_repository_inner`（`graph.rs:495-560`）在截断时把 `head_limit` 扩为 `loaded.len()+added_total`（clamp 400..50000，`graph.rs:531-533`）；前端 `graph.ts:803-825` 遇到 `res.addedTruncated` 时以 `res.headPage.commits` 重灌 `commitMap` 并采用 `headPage.nextCursor/hasMore` + `rebuildLocalPreserving`。store S1/S2/S3/S6 与真实 IPC A/B/C 全部零丢失、零重复、零拓扑违例；`refresh_repository_inner` 单测用 fast-import 3000 真实提交覆盖 A/B 场景；`test:regression` 新增 4 组（2500/3000 × cursor 非空/null） |
| **NEW-2** | Diff 加载中 `clearSelection()` 后 `activeDiffLoading` 永久为 true | ✅ **已修复** | `graph.ts:423-435` 在递增 `diffSeq/compareSeq` 前复位 `activeDiffLoading/compareDiffLoading`；`openRepo` 重置路径同步补复位（`graph.ts:716-719`）。store S4 实测清空即 false、过期响应不回填、重新选中正常；`test:regression` 组 4 覆盖单 Diff / 对比 Diff / 再次选中三种情形 |
| **NEW-3** | `parentAlreadyLoaded` 兜底重建不重排致拓扑违例 | ✅ **已修复** | `src/core/refresh.ts` 新增稳定 Kahn 拓扑排序 `orderCommitsTopologically`（最小堆按输入下标保序），`graph.ts:933-941` 在兜底分支先排序再 `rebuildLocalPreserving`。store S5 实测 `childIdx 100 < newIdx 101 < parentIdx 102`、违例 0、旧节点相对顺序保持；`test:regression` 组 5 覆盖 |
| **R-1** | `compare_commits_inner` 三点对比 `merge-base` 退出码未区分 | ✅ **已修复** | `git_cli.rs:602-613`：`code==1` 才报“没有共同祖先”，其它报“计算共同祖先 (merge-base) 失败 (exit N)：stderr”；单测 `three_dot_compare_distinguishes_unrelated_from_merge_base_error` 通过（真实构造对象缺失触发 128），IPC 实测两种错误文本均正确 |
| **R-2** | `worktree_overview_inner` 忽略 `capped` | ⚠️ **实现未生效** | `WorktreeOverview.truncated` 字段、前端 `App.vue` 顶栏 `≥N · 已截断` 与 Diff 面板提示、`refresh.ts` 虚拟节点文案、`types.ts`、`AGENTS.md`/`README` 均已接好；`git_cli.rs:690 truncated: out.capped` 存在，但 `git_cli.rs:645` 仍 `if out.code != 0 { return Err }`，超限 kill 的退出码为 1 → 永远走 Err 分支，`truncated=true` 不可达。详见 NEW-5 |
| **R-3** | `commit_numstat_map` 去 `-M` 依赖默认配置 | ✅ **已修复** | `git_cli.rs:561` 补回 `-M`；单测 `commit_numstat_map_keeps_rename_consistency_when_config_disables_renames`（`diff.renames=false` 下 100 行文件改名改 2 行，numstat 不退化且与 `commit_diff_inner` 一致）通过；IPC 实测两种配置增删总数均与 diff 对齐（`diff.renames=false` 的分类瑕疵见 NEW-6） |
| R-4 | benchmark 首屏分帧优化 | 未改（可选项） | 本轮未改动 benchmark 首屏逻辑，维持二轮观察项，不阻断 |

---

## 四、新发现问题

### NEW-4（P2，非截断刷新路径丢旧提交）`added ≤ 2000` 且新增提交与旧历史交错时，游标越过未加载旧提交，旧提交永久缺失

- **位置**：`src/stores/graph.ts:828-845`（`else` 非截断分支；`graph.ts:838` `const shifted = curOffset + freshAdded.length; nextCursor.value = String(shifted); hasMore.value = shifted < res.totalCount`）与 `graph.ts:805`（`nextReal = [...freshAdded, ...realOld]`）；后端对应 `graph.rs:523-543`（仅 `addedTruncated` 时给一致前缀 headPage，非截断时 `head_limit = loaded.len().clamp(400, 2000)`，`added` 不保证是 `order` 前缀）
- **根因**：前端假设“后端 `added` 全部排在 `order` 头部”。当外部 fetch 进来的分支提交时间戳较旧时，git DateOrder 会把它们与旧提交交错：
  - 刷新后前端把 300 个新提交全放头部、`nextCursor = 400 + 300 = 700`；
  - 但真实 `order` 中 `old[400]` 的位置是 `400 + freshBefore400 = 440`；
  - 位置 `440..699` 区间内尚未加载的旧提交（`old[400]` 之后约 236 条）被游标直接跳过；翻页到 `totalCount` 后 `hasMore=false`，这些旧提交再也无法通过滚动加载（只能重开仓库）。
- **实测证据（store S8）**：旧 5000 条（已加载 400，`nextCursor="400"`）、外部新增 300 条交错时间戳分支提交（`addedTotal=300, addedTruncated=false`）：
  - 刷新后：`totalLoaded: 700, nextCursor: "700", hasMore: true`
  - 翻页至结束：`totalLoaded: 5064 / 5300`、**`missingOld: 236`**、`missingFresh: 0`、`topoViolations: 0`、`hasMore: false`
- **与 NEW-1 的区别**：NEW-1 是 `added > 2000` 截断时丢失新提交；NEW-4 是 `added ≤ 2000` 时丢失**旧提交**。两者同源（游标偏移假设 `added` 是前缀）；本轮已修好截断路径（S3/C 交错场景零丢失），但非截断路径仍是旧逻辑。
- **现实触发**：打开仓库加载前 400 条（最新）→ `git fetch` 拉入一个历史较长的远程分支（其 tip 早于当前已加载边界，例如基于 main 数百个提交前的分支）且新增 ≤2000 条 → 手动或自动刷新。
- **建议修复**（与 NEW-1 统一，改动很小）：
  1. 后端 `refresh_repository_inner`：不再只在 `added_truncated` 时扩容 `headPage`，只要 `added_total > 0` 就令 `head_limit = loaded.len().saturating_add(added_total).clamp(400, MAX_LOADED_SHAS_FOR_REWRITE)`（`added_truncated` 仅保留为 `added` 数组 >2000 的标记）；
  2. 前端 `performRefresh`：只要 `res.addedTotal > 0`（或 `res.added.length > 0 && res.headPage.commits.length > realOld.length`）就统一走现有 `addedTruncated` 的一致切片替换分支（`graph.ts:803-825`），废弃 `shifted = curOffset + freshAdded.length` 与 `[...freshAdded, ...realOld]` 拼装；
  3. `scripts/test-regression.mjs` 组 3 增加非截断交错用例（`freshN=300`、旧时间戳交错），断言 `missingOld === 0`、`topoViolations === 0`、`totalLoaded === totalCount`。

### NEW-5（P3，本轮 R-2 实现缺陷）`worktree_overview_inner` 在超 4MiB 截断时返回 Err，`truncated: true` 不可达

- **位置**：`src-tauri/src/git_cli.rs:640-647`（`if out.code != 0 { return Err(format!("扫描工作区状态失败: {}", out.stderr)); }`）与 `:690`（`truncated: out.capped`）
- **根因**：`run_git_small` → `run_git_capped` 输出超过 4 MiB 时会 `kill_process_tree` 强制结束 git（`git_cli.rs:194-202`），被终止进程的退出码非 0（本机探针实测 `git_cli::kill_process_tree` 终止 `git hash-object --stdin` 后 `code=Some(1)`；Unix 下为 `-1`），`out.code != 0` 成立 → 直接返回 `Err`，后面的 `WorktreeOverview { truncated: out.capped }` 永远执行不到。其它调用方（`run_diff_and_parse`、`preview_merge`）都已用 `!out.capped` 放行，唯独这里漏了。
- **实际表现**：工作区状态输出 >4MiB（约十万级变更条目）时，`get_worktree_overview` 返回错误；store `refresh` 中 `fetchWorktreeOverview(path).catch(() => worktree.value)` 静默沿用旧值，`openRepo` 中 `.catch(() => null)` 使工作区节点缺失——**新增的“已截断/≥N”提示永远不会出现**，R-2 仅完成了数据模型与 UI 接线，行为仍未修复。
- **修复**：`git_cli.rs:645` 改为 `if out.code != 0 && !out.capped { return Err(...) }`；并补一个可直接验证 `capped` 的测试（或为 `worktree_overview_inner` 抽出可注入上限的测试入口）。

### NEW-6（P3，`diff.renames=false` 时详情分类瑕疵）gix 详情不识别 rename，出现 0/0 的 phantom DELETE 条目

- **位置**：`src-tauri/src/graph.rs:611`（`repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)`，`None` 选项使 gix 沿用仓库 `diff.renames` 配置）与 `git_cli.rs:552-568`（numstat 已显式 `-M`）
- **实测（IPC，`diff.renames=false`）**：
  - `get_commit_detail`：`[{"path":"a.txt","changeType":"DELETE","additions":0,"deletions":0},{"path":"b.txt","changeType":"ADD","additions":2,"deletions":2}]`
  - `get_commit_diff`：`[{"path":"b.txt","changeType":"RENAME","additions":2,"deletions":2,"oldPath":"a.txt"}]`
  - 默认配置（`diff.renames=true`）：详情仅 `[{"path":"c.txt","changeType":"RENAME","additions":1,"deletions":1}]`，与 diff 完全一致。
- **评估**：本轮补 `-M` 后增删**总数**已与 diff 对齐（2/2，不再退化为整文件 30/30），只是用户显式关闭 `diff.renames` 时详情多出一条 `a.txt DELETE 0/0`，且 `b.txt` 标为 ADD 而非 RENAME。影响仅限该非默认配置下的详情面板展示。
- **修复**：给 gix 调用传显式 rewrite 检测选项（不读取用户 `diff.renames`），或在 `get_commit_detail_inner` 中把“0/0 的 DELETE + 同次 ADD”合并/忽略，保持与 `get_commit_diff`（显式 `-M`）分类一致。

### 其他观察（P3，不阻断）

- **超 5 万已加载 + 截断刷新**：前端加载超过 50,000 条时 `loadedShas` 只传头 25k + 尾 25k（共 50000），后端 `head_limit = min(50000, loaded+addedTotal)`，一致切片替换后已加载集合会回落到 50,000 条（超出部分的旧提交需重新向左滚动加载；选中其中的提交会被取消选中）。与 `historyRewritten` 既有 50k 上限口径一致，可接受；建议后续在文档说明。
- **单次大载荷**：截断刷新时 `headPage.commits` 最多 5 万条（IPC JSON 体量与前端 `rebuildLocalPreserving` 一次性布局；按 `test:layout` 15 万布局 185 ms 估算 5 万约 60–70 ms 主线程停顿），仅发生在“已加载接近 5 万且一次新增 >2000”的少见场景。
- **`cargo fmt --check` 仍失败**：6 个 Rust 文件存在 rustfmt 差异（AGENTS.md 已注明存量未全仓格式化），非本轮引入；建议后续单独做一次纯格式化提交以便 CI 接入 `fmt --check`。
- **仓库回归脚本未覆盖 NEW-4**：`test:regression` 组 3 的 4 个用例全部是 `addedTruncated=true`（2500/3000），建议纳入 NEW-4 的非截断交错场景。

---

## 五、值得肯定的改进质量

1. **NEW-1 修复方案正确且合同清晰**：没有在旧“游标算术”上继续打补丁，而是后端新增 `added_total` 并在截断时返回覆盖“已加载旧集 + 全部新增”的一致前缀切片，前端整体替换并直接采用 `headPage.nextCursor/hasMore`，把“偏移量猜测”彻底移除；`AGENTS.md` 接口表同步更新为可执行的契约，并用 fast-import 3000 真实提交的 Rust 单测 + 3 个真实 IPC 场景 + 4 个 store 场景交叉锁死。交错时间戳（非前缀）场景也零丢失，说明方案对 DateOrder 变化稳健。
2. **NEW-3 修复讲究稳定性**：`orderCommitsTopologically` 用输入下标做最小堆的 Kahn 排序，保证旧节点相对顺序不变，仅把乱序新提交挪到已加载父节点之前；且用 `Assertions` 校验旧相对顺序保持（S5 `oldRelativeOrderPreserved: true`）。
3. **NEW-2 修复干净**：先复位 loading 再递增序号，旧请求 finally 不覆盖新状态，stale 响应不回填，且清空后重新选中依然正常。
4. **R-1/R-3 修得彻底**：`merge-base` 退出码用“隐藏松散对象”这种真实手段测试 128 分支，而非仅 mock；`commit_numstat_map` 补 `-M` 并加了针对用户配置 `diff.renames=false` 的专项回归；同时验证两处口径一致。
5. **工程纪律**：`cargo clippy --all-targets -- -D warnings` 0 警告；Rust 测试 21 项全部自包含在临时仓；`test:regression` 从 2 组扩到 5 组且基于真实 Pinia store；Release 打包可复现（3m01s，EXE 优雅退出）；生产包 gzip 72.44 kB 仍轻量。

---

## 六、结论与后续建议

| 维度 | 评价 |
|---|---|
| 功能正确性 | 第二轮 3 项阻断 + R-1/R-3 全部实证修复；R-2 仅接线未生效（一行修复）；NEW-4 为二轮前遗留的少数据丢失路径（P2） |
| 稳定性 | 构建/21 项单测/clippy/5 组回归/Release EXE 启动关闭全部通过；无崩溃、无卡死、无 CSP 退化 |
| 性能 | 无回退证据；新增路径在常态下不增加开销，仅截断刷新时有一次性 5 万条载荷/布局（可接受） |
| 测试充分性 | 新增回归精准覆盖 NEW-1/2/3、R-1/R-3；缺口仅 NEW-4 非截断交错场景与 R-2 capped 分支 |

**建议按以下顺序收尾（均为小改动）后签收：**

1. **NEW-4（P2）**：统一 `added_total > 0` 时 backend 扩容 `headPage` + 前端走一致切片替换分支，并在 `test:regression` 增加非截断交错用例（断言 `missingOld=0 / topoViolations=0 / totalLoaded=totalCount`）。
2. **NEW-5（P3，1 行）**：`worktree_overview_inner` 改为 `if out.code != 0 && !out.capped { return Err(...) }`。
3. **NEW-6（P3，可选）**：显式配置 gix rewrite 检测或过滤 0/0 的 phantom DELETE 条目。
4. **可选**：`test:regression` 补 R-2 capped 分支；后续单独提交一次全仓 rustfmt 以启用 `cargo fmt --check`。
