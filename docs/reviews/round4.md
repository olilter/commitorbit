# CommitOrbit（星轨）代码审查复审与质量复测报告（第四轮）

- **复审对象**：`E:\commitorbit`，`main` 分支 HEAD `15a28af`（`fix: resolve round-3 review blockers`），基线 `792c6c1`（第三轮复审）
- **提交改动量**：`git diff --stat 792c6c1..HEAD` = 7 个文件，+447 / -81（Rust：`graph.rs` +223、`git_cli.rs` +64；前端：`stores/graph.ts` +68/-28、`core/types.ts` 2；测试/文档：`scripts/test-regression.mjs` +143、`AGENTS.md`、`README.md`）
- **复审方式**：只读审查 + 隔离测试（未修改业务源码、未 commit/push；复审前后 `git status` 干净；临时资产已全部清理；仅 `npm run build` 更新被忽略的 `dist/` 与 `target/`）
- **环境**：Windows / Git Bash / Node 22 / Rust stable（`cargo clippy -D warnings` 通过；`cargo fmt --check` 见 §二）

---

## 一、总体结论

**第三轮提出的 NEW-4 / NEW-5 / NEW-6 全部按建议方案修复，并经真实 IPC 与独立 Pinia store 双向实证通过；基线套件全绿（24 项 Rust 单测、6 组 store 回归、clippy 0 警告、RELEASE 构建通过）。功能正确性与稳定性本轮未发现阻断项。**

修复质量亮点：NEW-4 没有修补旧游标算术，而是把「只要 `addedTotal > 0` 就统一返回一致前缀 headPage」推广到所有新增场景，前端删除整段 `nextCursor + freshAdded.length` 偏移与 `[...freshAdded, ...realOld]` 拼装，彻底移除游标猜测；NEW-5 抽出 `worktree_overview_with_limit` / `parse_worktree_overview` 可注入上限的纯函数并补了确定性单测 + 真子进程端到端单测；NEW-6 用 `gix::diff::Rewrites::default()`（已核对 gix-diff 0.71 源码：`copies: None, percentage: 0.5, limit: 1000`，不检测 copy，与 `git diff -M50%` 一致）。

**唯一值得关注的新问题是性能/体验回退（R4-1，P2）**：该统一方案使「只要刷新有新增提交」就返回并重建整段一致前缀 headPage。实时监听默认开启（`liveWatch = true`），当已加载集合很大（如 5 万条）时，**每产生 1 个新提交**都会触发约 **7.71 MB** JSON 载荷与一次全量 5 万条重建（Node 下前端 `performRefresh` 实测 **131.5 ms**，不含 IPC 序列化/反序列化；后端还需每次解码最多 5 万条提交）。功能无误、数据零丢失，但属于大仓库下的常态性能回退，建议补一个 `addedIsPrefix` 增量快路径（见 §四 R4-1）。另有 3 项 P3 观察（选区未变仍重取 Diff、5 万边界选区被挤出、文档 gzip 数字未更新）。

**验收建议**：NEW-4/5/6 已清；若接受「大已加载集合下每次新增全量重建」这一已知取舍可立即签收，否则建议先补 R4-1 的增量前缀快路径（后端判定 + 前端保留旧增量分支，约小改动）与 R4-2 的条件收紧，再做一次小回归。

---

## 二、测试矩阵与实测数据（本轮）

### 2.1 仓库基线命令

| 项目 | 命令 | 结果 | 实测数据 |
|---|---|---|---|
| 类型检查 | `npm run typecheck` | ✅ | 退出码 0 |
| 布局/追加性能 | `npm run test:layout` | ✅ | `count:150000, dataGenMs:210.7, layoutMs:210.5, append50kMs:362, checkedEdges:101170, topologyViolations:0, oldNodesMovedAfterAppend:0, mainChainLen:25060, maxLane:16`（与三轮 191.0 / 355.1 同量级，阈值 2000 / 3000 ms） |
| M2 核心 | `npm run test:m2` | ✅ | `strict-topology, virtual-nodes, zero-screen-shift, lane-hints, drag-offsets, linear-range, diff-hunks` |
| M4-B 冲突分析 | `npm run test:m4` | ✅ | `cases: 11` |
| 回归脚本 | `npm run test:regression` | ✅ | 6 组：`P2-4-diff-race`、`P2-5-cursor-and-empty-pages`、`NEW-1-refresh-added-truncated-contract`、`NEW-2-clear-selection-loading-reset`、`NEW-3-loadmore-topology-guard`、**`NEW-4-refresh-nontruncated-interleaved`** |
| 生产构建 | `npm run build` | ✅ | `conflict.worker-HpiKfutl.js 11.21 kB`、`index-CE_j4kQg.css 32.13 kB (gzip 6.19 kB)`、`index-DUEF8UEs.js 198.12 kB (gzip 72.33 kB)`（较三轮 72.44 kB -0.11 kB），1.26 s |
| Rust 单测 | `cargo test --lib` | ✅ | **24 passed / 0 failed**（37.24 s；新增 3 项：`refresh_non_truncated_interleaved_returns_consistent_head_page`、`commit_detail_detects_rename_even_when_config_disables_it`、`worktree_overview_capped_status_returns_partial_result_instead_of_error`；`cargo test` 串行执行） |
| 全目标检查 | `cargo check --all-targets` | ✅ | 退出码 0，无警告 |
| Clippy | `cargo clippy --all-targets -- -D warnings` | ✅ | 0 警告 |
| 格式检查 | `cargo fmt --check` | ⚠️ 未通过（存量） | 6 个 Rust 文件 rustfmt 差异（`attribution.rs` 11 / `git_cli.rs` 31 / `graph.rs` 37 / `ipc_tests.rs` 13 / `ops.rs` 55 / `watcher.rs` 1 处），与三轮完全一致，非本轮引入；AGENTS.md 已注明存量未全仓 fmt |
| 文档一致性 | AGENTS.md / README.md | ✅（1 处小差异） | 声称 24 项单测、6 组回归、`code != 0 && !capped` 契约、NEW-4/5/6 说明均与代码一致；仅「gzip 后 JS 约 71.8KB」未随构建 72.33 kB 更新（P3 文案） |

### 2.2 独立真实 IPC 测试（外部 Cargo harness 原样 `#[path]` 编译生产模块，Tauri `mock_builder` + `get_ipc_response` 调真实命令）

| 测试 | 关键输出 | 结果 |
|---|---|---|
| NEW-4 非截断交错刷新 | 构造 601 条 main 链 + 拉入 300 条历史分支提交（时间戳横跨 `old[400]` 边界，<=2000 不截断）。`open` 首屏 400 条 → `refresh_repository`：`addedLen=300, addedTotal=300, addedTruncated=false, historyRewritten=false, headLen=700, headNextCursor="700", headHasMore=true, totalCount=901`；headPage 尾部 400 条中含 **245 条新增**（真实交错）；续翻 1 页后拼接 **901 / 901 唯一**、已加载旧提交与全部新增均在 | ✅ |
| 常规单提交刷新 | 702 条链：`open` 400 条 → 外部 `git commit` 1 个提交 → 刷新：`addedTotal=1, addedTruncated=false, headLen=401, nextCursor="401", hasMore=true, totalCount=702`；`head[0]` 为新 tip、`head[400]` 为原已加载末尾 `old[399]` | ✅ |
| NEW-6 `diff.renames=false` 下 rename+修改 | `get_commit_detail`：`[{"path":"b.txt","changeType":"RENAME","additions":2,"deletions":2}]`（**仅 1 条，无 phantom DELETE**）；`get_commit_diff`：`b.txt RENAME 2/2`，两者增删一致；patch 为 2 处 `-/+` | ✅ |
| NEW-5 工作区扫描错误语义 | 干净仓：`hasChanges=false, truncated=false`；非 git 目录：仍返回 `Err("扫描工作区状态失败: fatal: not a git repository ...")`，未被 `!out.capped` 放行吞掉（真实 capped 路径由仓库单测 `worktree_overview_capped_status_returns_partial_result_instead_of_error` 用 16KB 注入上限 + 600 个未跟踪文件验证 `truncated=true` 且不报错） | ✅ |
| 历史改写 + 新增同时成立 | amend HEAD 且 `loadedShas` 含旧 tip：`historyRewritten=true, addedTotal=1, headLen=2, nextCursor=null, hasMore=false, totalCount=2`；新 tip 在 headPage、旧 tip 不在 | ✅ |

### 2.3 独立 store 测试（生产 `src/stores/graph.ts` 经 esbuild 打包，仅 Mock IPC 层，Mock 后端按 `15a28af` 合同实现）

| 场景 | 构造 | 结果 |
|---|---|---|
| **R4-S1** 正常单提交前缀刷新 | 旧 701 已加载 400（`nextCursor="400"`），选中 `old[100]`，新增 1 前缀提交；Mock 返回 `headPage=401` | ✅ `totalLoaded 401, nextCursor "401", hasMore true`；选区保留；翻页至结束 `702/702` 唯一、拓扑违例 0；`refreshMs=2`（400 级规模开销可忽略） |
| **R4-S3** 5 万已加载 + 1 个新提交（大载荷常态） | 旧 50000 全加载（`nextCursor=null`），选中 `old[49999]`，新增 1 提交；后端按新合同 `head_limit=min(50000, 50000+1)=50000` | ⚠️ 功能正确但代价显著：**payload 8,088,892 字节（7.71 MB）**；前端 `performRefresh` **131.5 ms**（commitMap 重建 50k + `rebuildLocalPreserving` + compose，不含 IPC 传输/JSON 解析）；刷新后 `totalLoaded 50000, nextCursor "50000", hasMore true`；**选中的 `old[49999]` 被挤出前缀 → 选区被清空**；翻 1 页后 `50001/50001` 恢复且 topo 0 |
| **R4-S4** 6 万已加载 + 1 个新提交 | 旧 60000 全加载（前端只传头 25k+尾 25k = 50000）；Mock headPage 50001 | ⚠️ 刷新后 `totalLoaded 50000`（中间约 1 万条已加载被挤出，`old[35000]` 仍在切片内故选区保留）；翻页后 `60001/60001` 恢复、topo 0（可滚动自愈，非永久丢失） |
| **R4-S5** `historyRewritten=true` 且 `addedTotal=1` | 旧 3 条 amend 为新 3 条；Mock 同时带 `added` 与 `headPage` | ✅ 走 `historyRewritten` 分支：仅剩新历史 3 条、旧 tip 选区清除、`activeDiffLoading=false`、拓扑违例 0、文案「检测到历史改写，已恢复 3 个已加载提交并安全重排」 |
| **R4-S1 附带观察** | 选区 `old[100]` 未变，`addedTotal=1` | ⚠️ `refreshSelectionDiffs()` 被无条件调用：`fetchCommitDiff` 调用数 **1 → 2**（同选区重复取 Diff，见 R4-2） |

---

## 三、第三轮问题逐项核验表

| 编号 | 三轮问题 | 状态 | 本轮核验依据 |
|---|---|---|---|
| **NEW-4** | 非截断刷新（`added ≤ 2000`）与旧历史交错时游标越过未加载旧提交，旧提交永久缺失 | ✅ **已修复** | `graph.rs:531-534`：`if added_total > 0` 即令 `head_limit = loaded.len().saturating_add(added_total).clamp(400, 50000)`，不再只在 `added_truncated` 时扩容；`graph.ts:803-831` 条件改为 `res.addedTruncated \|\| (res.addedTotal ?? res.added.length) > 0 \|\| res.added.length > 0`，统一以 `res.headPage.commits` 整体替换重建并采用 `headPage.nextCursor/hasMore`，**彻底删除** `nextCursor = curOffset + freshAdded.length` 与 `[...freshAdded, ...realOld]` 旧逻辑。证据：Rust 单测 `refresh_non_truncated_interleaved_returns_consistent_head_page`（fast-import 300 交错提交，翻页至结束总数=totalCount、零重零漏）；真实 IPC 测试 headPage 700 条中尾部含 245 条新增、续翻后 901/901 唯一；store R4-S1 翻页后 702/702、topo 0；`test:regression` 组 6 新增 2 个交错用例（`freshN=300` × `oldLen 5000/300`）全绿 |
| **NEW-5** | `worktree_overview_inner` 超 4MiB 截断时 `code != 0` 直接 Err，`truncated: true` 不可达 | ✅ **已修复** | `git_cli.rs:644-661` 抽出 `worktree_overview_with_limit`/`parse_worktree_overview`，判错改为 `if out.code != 0 && !out.capped`；单测 `worktree_overview_capped_status_returns_partial_result_instead_of_error` 覆盖三种情形：capped+code=1 返回 `Ok(truncated=true, untracked=1, staged=1, unstaged=0)`、真实故障 code=128 且未 capped 仍 `Err`、注入 16KB 上限 + 600 个未跟踪文件走真实子进程端到端得 `Ok(truncated=true)` 且计数为部分下限；IPC 复测非 git 目录仍报 Err、干净仓 `truncated=false`。`cargo test --lib` 该项通过 |
| **NEW-6** | `diff.renames=false` 时 gix 详情不识别 rename，出现 `a.txt DELETE 0/0` phantom 条目 | ✅ **已修复** | `graph.rs:628-631` 显式 `gix::diff::Options::default().with_rewrites(Some(gix::diff::Rewrites::default()))`；核对 gix-diff 0.71 源码 `rewrites/mod.rs:98-107`：`copies: None, percentage: Some(0.5), limit: 1000, track_empty: false`，不检测 copy、与 `git diff -M50%` 一致；单测 `commit_detail_detects_rename_even_when_config_disables_it` 通过；真实 IPC（`diff.renames=false` + rename + 改 2 行）详情仅 `b.txt RENAME 2/2`，与 `get_commit_diff` 完全一致 |
| 二轮遗留观察 | 截断刷新 5 万条大载荷 | 已演化为常态 | NEW-4 修复后该路径覆盖**所有** `addedTotal > 0` 的刷新，大载荷从「仅截断少见场景」变为「大已加载集合下每次新增都会发生」，详见 R4-1 |

---

## 四、新发现问题与观察

### R4-1（P2，性能/体验回退，不阻断功能正确性）大已加载集合下「每次新增提交」都全量下发并重建一致前缀 headPage

- **位置**：后端 `src-tauri/src/graph.rs:531-534`（`added_total > 0` 即 `head_limit = loaded.len()+added_total`，`build_page` 每次重新解码最多 5 万条提交）；前端 `src/stores/graph.ts:803-831`（每次 `addedTotal > 0` 都 `commitMap.clear()` + 重建 5 万条 `commitMap` + `rebuildLocalPreserving`）。
- **触发条件**：默认开启的 `.git` 实时监听（`graph.ts:100` `const liveWatch = ref(true)`）下，用户已滚动加载大量历史（典型 5 万条），随后仓库每产生 1 个新提交（watch 触发 `performRefresh(true)`）。
- **实测证据（独立 store R4-S3，5 万已加载 + 1 个新前缀提交）**：
  - 后端合同 `head_limit = min(50000, 50000+1) = 50000`，返回整段 5 万条 `headPage`；
  - Mock 载荷 `JSON.stringify(headPage)` = **8,088,892 字节（7.71 MB）**（未计入 IPC 传输与 WebView `JSON.parse`）；
  - 前端 `performRefresh` 实测 **131.5 ms**（Node 22，commitMap 重建 + 全量 `rebuildLocalPreserving` + `composeDisplayCommits`；`test:layout` 15 万布局 210 ms 可交叉印证 5 万量级）；
  - 后端每次还需 `open_and_load` 全量 revwalk + `decode_commits` 最多 5 万条（参照首轮 Release 10 万提交 open 约 476 ms 的量级，此处未单独计时，属估算）；
  - 对比修复前增量路径：仅 1 个新提交的小对象 + 前插，无 7.7 MB 载荷、无全量重排。
- **伴随体验问题**：headPage 被 5 万上限截断时，原先已加载的最旧提交被挤出前缀：R4-S3 中选中 `old[49999]` 的用户在自动同步后**选区被清空**（可再向左滚动加载恢复，非数据丢失）；R4-S4 的 6 万已加载场景刷新后回落到 50000 条（其余约 1 万条需重新翻页，翻页后 60001/60001 可恢复）。
- **建议修复（保持 NEW-4 正确性，仅恢复增量快路径）**：
  1. 后端 `refresh_repository_inner` 计算 `added_is_prefix`：新增提交是否恰好占据新 `order` 的 `0..added_total`（且 `added_truncated == false`）；
  2. 若 `added_is_prefix` 为真，`head_limit` 维持旧口径（`loaded.len().clamp(400, 2000)`），返回字段 `addedIsPrefix: true`，不构造大 headPage；
  3. 前端 `performRefresh` 仅在 `!res.addedIsPrefix` 时走一致前缀整体替换分支；`addedIsPrefix` 时恢复「前插 `added` + 游标偏移 `added.length`」的增量路径（DateOrder 下新增恰为前缀时该算术成立，NEW-1 的截断场景与 NEW-4 的交错场景均已被 `added_is_prefix=false` 排除）；
  4. `test:regression` 组 6 增加 `addedIsPrefix=true` 的小载荷断言（如 `headPage.commits.length === 400`），并保留现有交错用例走整体替换分支。
- **若不修**：功能正确、数据零丢失，但大仓库开启监听时每个新提交都会有一次可感知的同步停顿与流量（本地 IPC，7.7 MB 级内存拷贝），建议至少在 README/AGENTS 记录该已知取舍。

### R4-2（P3）选区未变化时每次「有新增的刷新」仍无条件重取 Diff

- **位置**：`src/stores/graph.ts:817`：`if (selectedShas.value.join('|') !== prevSel || selectedShas.value[0] === WORKTREE_SHA || addedTotal > 0) { void refreshSelectionDiffs() }`
- **证据**：R4-S1 中选中 `old[100]` 未变，刷新一次后 `fetchCommitDiff` 调用数 1 → 2。提交 Diff 不可变，新增提交不会改变已选中旧提交的 Diff；该条件会使 Diff 面板每次自动同步都进入 loading 并做一次多余 IPC/解析（对内存/CPU 影响小，但会产生「正在计算行级 Diff…」闪烁）。
- **建议**：去掉 `|| addedTotal > 0`，只保留「选区实际变化（含被挤出/清空）或选中工作区虚拟节点」时刷新；若担心 headPage 整体替换后选区过滤前后字符串相同但内容不同，可比较过滤前后的 `selectedShas` 长度/值（`prevSel` 比较已覆盖）。

### R4-3（P3）已加载 ≥5 万时单次新增会顶掉最旧已加载提交并清空其选区

- 即 R4-1 伴随问题（`head_limit` cap 50000）。数据可通过向左继续滚动重新加载，无永久丢失、拓扑 0 违例；若实现 R4-1 的增量快路径即可同时消除；否则可在文档说明 5 万上限语义。

### R4-4（P3，文档）AGENTS.md 仍写「gzip 后 JS 约 71.8KB」，当前构建产物为 72.33 kB（198.12 kB raw）

- `AGENTS.md:83` 附近；建议随下次改动顺手更新为 72.3KB 左右（非功能问题）。

### 其他确认（不构成问题）

- **gix rewrite 检测开销**：`get_commit_detail_inner` 新增 `Rewrites::default()`（`limit=1000`，最多约 1000×1000 对相似度尝试）仅作用于详情面板的树差异骨架，且仅对同名/新增删除对生效；对常规提交无感，超大 rename 型提交极端情况下可能略增详情耗时，属可接受成本（本轮未观察到延迟问题，未单独计时）。
- **`added_total > 0` 与 `historyRewritten` 同时成立**：后端 `head_limit` 取 `loaded.len()+added_total`，前端优先走 `historyRewritten` 分支并同样采用 `headPage.nextCursor/hasMore`；IPC 实测 amend 场景 `headLen=2, totalCount=2, nextCursor=null, hasMore=false`，一致无异常。
- **`worktree_overview_with_limit` 复用 `run_git_capped`**：`args` 以 `Vec<String>` 传入，行为与旧 `run_git_small` 一致（stdin null、`LC_ALL=C`、双管道排空、NUL 边界截断），且新增可注入上限便于单测。

---

## 五、值得肯定的改进质量

1. **NEW-4 修得彻底而非打补丁**：把「一致前缀切片」从截断特例提升为所有新增场景的统一合同，直接删掉前端游标算术与拼接代码（-40 行），从根上消除「新增一定是前缀」的隐含假设；交错场景（300 新提交与未加载旧历史时间戳交错，headPage 尾部含 245 条新增）经真实 IPC 与 store 双重验证零丢失、零重复、拓扑 0 违例；`historyRewritten` 与新增并存的交叉场景也验证无冲突。
2. **NEW-5 可测性设计到位**：不只改一行 `!out.capped`，还抽出 `worktree_overview_with_limit(repo_path, max_bytes)` 与纯函数 `parse_worktree_overview`，既覆盖 capped+code=1 / 真实错误 code=128 / 真子进程超限端到端三条路径，也不用在测试里造 4MiB 真实 status 输出，测试快且确定性高。
3. **NEW-6 依据库实现精准选型**：`gix::diff::Rewrites::default()` 经核对确为 `copies=None, percentage=0.5, limit=1000`，与注释、与 `git diff -M` 语义一致，并在 `diff.renames=false` 下经单测 + 真实 IPC 双向验证分类与增删一致。
4. **文档与合同同步**：`AGENTS.md` 接口表与安全契约、`README.md` 路线图与回归说明、`types.ts` 注释均同步更新为「`addedTotal > 0` 即一致前缀」新合同，回归组 6 的 Mock 后端也按新合同返回 `addedTotal` 与扩容 `headPage`；`cargo clippy --all-targets -- -D warnings` 0 警告、24 项单测全部自包含临时仓、构建产物 gzip 72.33 kB 仍轻量。
5. **未发现回退**：第二轮 NEW-1/2/3、R-1/R-3 与第三轮修复路径相关的测试（`test:regression` 6 组、Rust 24 项、交错/截断 IPC 场景）全部通过；`test:layout` 15 万 210.5 ms / 追加 5 万 362 ms 与前三轮同量级。

---

## 六、结论与后续建议

| 维度 | 评价 |
|---|---|
| 功能正确性 | ✅ NEW-4（非截断交错丢旧提交）、NEW-5（worktree capped 不可达）、NEW-6（rename 分类）全部实证修复；与 `historyRewritten`、截断、常规单提交等组合场景交叉验证通过；未见新回归 |
| 稳定性 | ✅ 24 项 Rust 单测、6 组 store 回归、typecheck/m2/m4/build、clippy `-D warnings` 全绿；真实 IPC 5 项独立测试全过；无崩溃/死锁/永久丢失（5 万边界被挤出的提交可滚动恢复） |
| 性能 | ⚠️ 核心基准（15 万布局 210.5 ms、追加 5 万 362 ms、冲突分析护栏、首屏）无回退；但 **R4-1**：大已加载集合（5 万）下每次新增提交 7.71 MB 载荷 + 前端 131.5 ms 全量重建，属常态路径回退 |
| 测试充分性 | ✅ 新增 3 项 Rust 单测 + 组 6 两个交错 store 用例 + 独立 IPC/store 验证覆盖 NEW-4/5/6；缺口：`addedIsPrefix` 增量快路径若实现需补小载荷用例、R4-2 条件收紧需补「选区未变不重取」断言 |

**建议收尾顺序：**

1. **R4-1（P2，性能/体验，建议修）**：按 §四方案增加 `addedIsPrefix` 判定，仅在新增非前缀（截断或交错）时走一致前缀替换，前缀场景恢复增量前插（同时消除 R4-3 的 5 万边界选区被挤出问题）。
2. **R4-2（P3，1 行）**：`graph.ts:817` 去掉 `|| addedTotal > 0`，仅在选区变化或工作区节点选中时刷新 Diff。
3. **R4-4（P3）**：更新 `AGENTS.md` 中 gzip 体积数字；后续可单独提交一次全仓 rustfmt。
