# CommitOrbit（星轨）代码审查复审与质量复测报告（第二轮）

- **复审对象**：`E:\commitorbit`，`main` 分支 HEAD `4a00fb4`（`fix: harden CommitOrbit per code review (P1, P2, P3)`），父提交 `7123b40`（第一轮审查基线）
- **提交改动量**：`git diff --stat 7123b40..HEAD` = 23 个文件，+1780 / -369
- **复审方式**：只读审查 + 隔离测试（未修改任何业务源码、未 commit/push；仓库 `git status` 复审前后均为干净；仅 `npm run build` / `exe:release` 更新了被 `.gitignore` 忽略的 `dist/` 与 `src-tauri/target/`）
- **测试环境**：Windows，Git Bash / Node 22 / Edge headless（CDP），Rust stable（本机未安装 `rustfmt` / `clippy` 组件，故这两项未执行，不声称通过）

---

## 一、总体结论

**修复质量高，第一轮全部 3 项 P1 与绝大多数 P2 已被真实修复并有独立实证；但本轮新发现 1 项 P1 级数据丢失缺陷、1 项 P2 级 UI 状态卡死缺陷和 1 项 P2 级拓扑兜底缺陷，因此当前版本仍不建议直接签收验收，建议修复这 3 项后再做一次小范围回归即可签收。**

- **已修复（实证通过）**：P1-1（32k 冲突预检不再误判 clean）、P1-2（20 万行删除 51.6 ms 不爆栈）、P1-3（20k 隔行交错 72.1 ms，已入 Worker + 护栏降级）、P2-1、P2-2、P2-4、P2-8、P2-9、P2-10、P3-1~P3-8。
- **部分修复 / 有保留**：P2-3（Undo 漂移校验的 Rust 单测与 IPC 实测均通过，但只覆盖 `switch` 类 Undo）、P2-5（普通场景 1000 前插已修好，但新增提交超过 2000 被截断时游标仍错位，演化为新 P1）、P2-6（不再全量重建、`historyRewritten` 恢复深度、canonical key、锁外解码都到位，但 `added` 截断合同未闭环）、P2-7（绝大多数已修，`compare_commits` 三点对比的 `merge-base` 退出码语义仍未区分）。
- **新发现（需修）**：
  1. **NEW-1（P1）** 单次刷新新增提交 > 2000（`addedTruncated = true`）时，前端**永久丢失第 2001 条之后的新提交**并可能产生拓扑违例（实测丢失 400 / 1000 条）。
  2. **NEW-2（P2）** Diff 加载中调用 `clearSelection()` 后 `activeDiffLoading` **永久为 `true`**，Diff 面板一直显示“正在计算行级 Diff…”。
  3. **NEW-3（P2）** `loadMoreLocal` 的 `parentAlreadyLoaded` 兜底走 `rebuildLocalPreserving`，不会把新提交排到已加载父节点之前，实测产生拓扑违例（子节点索引 400、父节点索引 100）。

---

## 二、测试矩阵与实测数据（本轮）

### 2.1 仓库基线命令

| 项目 | 命令 | 结果 | 实测数据 |
|---|---|---|---|
| 类型检查 | `npm run typecheck` | ✅ | 退出码 0，无输出 |
| 布局/追加性能 | `npm run test:layout` | ✅ | `count:150000, dataGenMs:202.9, layoutMs:184.9, append50kMs:354.1, checkedEdges:101170, topologyViolations:0, oldNodesMovedAfterAppend:0, mainChainLen:25060, maxLane:16`（已带 2000/3000 ms 宽松阈值） |
| M2 核心 | `npm run test:m2` | ✅ | `strict-topology, virtual-nodes, zero-screen-shift, lane-hints, drag-offsets, linear-range, diff-hunks` 全过 |
| M4-B 冲突分析 | `npm run test:m4` | ✅ | `cases: 11`（含 20 万行删除/新增不爆栈、20000 隔行交错 <600 ms、护栏降级 2 项） |
| 回归脚本 | `npm run test:regression` | ✅ | `groups: ["P2-4-diff-race","P2-5-cursor-and-empty-pages"]` |
| 生产构建 | `npm run build` | ✅ | `conflict.worker-HpiKfutl.js 11.21 kB`、`index-Ch7Jwn5T.css 32.13 kB (gzip 6.19 kB)`、`index-CoeOimxI.js 196.49 kB (gzip 71.83 kB)`，1.36 s |
| Rust 单测 | `cargo test --lib -- --nocapture` | ✅ | **18 passed / 0 failed**（39.76 s，其中 `merge_preview_over_4mib_never_reports_clean` 约 30 s） |
| Rust 全目标检查 | `cargo check --all-targets` | ✅ | 退出码 0，无警告 |
| 文档测试 | `cargo test --doc` | ✅ | 0 项 |
| Release 打包 | `npm run exe:release` | ✅ | 3m02s，产出 `src-tauri/target/release/commitorbit.exe` |
| Release EXE 冒烟 | 启动 3 次并 `CloseMainWindow` | ✅ | 窗口就绪 212 / 62 / 98 ms；1.5 s 后存活；工作集 25.5 / 25.1 / 25.1 MB；3 次均优雅退出（WebView2 子进程另计） |

### 2.2 独立隔离测试（不引用仓库测试代码，在系统临时目录执行，已清理）

| 测试 | 方法 | 结果 |
|---|---|---|
| 真实 IPC：32k 冲突预检 | 外部 Cargo harness 用 `#[path]` 原样编译生产 `git_cli/graph/ops/attribution/watcher.rs`，`tauri::test::mock_builder` + `get_ipc_response` 调真实 `preview_merge` | ✅ `clean:false, alreadyUpToDate:false, conflictCount:31535, truncated:true`，`conflictFiles` 200 条路径全部 `f-…….txt` 完整无半截 token；耗时 29.6 s（32,000 文件 merge-tree 预期量级） |
| 真实 IPC：字面量路径 | 同仓 `a[1].txt` 与 `a1.txt` 并存，`find_conflict_commits(files:["a[1].txt"])` | ✅ `sourceShas:[]`（不误归因），`a1.txt` 命中 dev 提交 |
| 真实 IPC：`---`/`+++` 内容行统计 | dev 提交同时改 `a1.txt`（+1/-1）与 `dash.txt`（+3/-3，含内容为 `++/+++/--/--x/--y` 的行） | ✅ 总计 `additions:4, deletions:4`；文件级 `a1.txt 1/1`、`dash.txt 3/3` |
| 真实 IPC：分页边界 | `get_graph_page(cursor:"abc")`；`limit: u64::MAX` | ✅ 非法 cursor 返回 Err；`u64::MAX` 不 panic 且返回 ≤2000 条 |
| 真实 IPC：Undo 漂移 | `switch_branch dev` → 外部 `git checkout -b external-branch` → `undo_last` | ✅ Err `{code:"HEAD_DRIFTED", message:"当前分支已在外部变更（当前为 external-branch，预期为 dev）…"}`，HEAD 仍为 `external-branch`；切回 `dev` 后 `undo_last` 成功回 `main` |
| 真实 IPC：刷新截断合同 | 临时仓 `fast-import` 注入 3000 个新提交后 `refresh_repository` | ✅ `addedLen:2000, addedTruncated:true, historyRewritten:false, totalCount:3003` |
| 真实 IPC：rename+修改提交 | `git mv a.txt b.txt` 并改 2 行，对比 `get_commit_detail` 与 `get_commit_diff` | ✅ 两者一致：`b.txt RENAME +2/-2`（清除了“`commit_numstat_map` 去掉 `-M` 会导致详情虚高”的疑点，见 §五 R-3） |
| 算法差分 fuzz | 从 `7123b40` 提取旧 `conflict.ts`，与新算法对比 500 组随机双侧单 hunk patch 的 verdict/overlapCount/adjacentCount/overlaps/adjacent/highlights/counts | ✅ `checked=500, mismatches=0`（新旧语义完全等价） |
| 算法性能（新版） | 旧版病态用例直接跑新版 | ✅ 200k 行纯删（1.69 MB）**51.6 ms**（旧版抛 RangeError）；20000 隔行插入组 vs 1 个 2 万行删除组 **72.1 ms**（旧版约 1107 ms），`overlapCount:1, adjacentCount:1, degraded:false`；双向 8000 组 **24.2 ms**，`overlapCount:400`（`maxOverlapItems` 截断），`degraded:false` |
| 真实 Pinia store（Mock 后端） | `esbuild` 打包生产 `src/stores/graph.ts`，仅 mock `services/git`，4 个场景 | A/B/C/D 见 §四（A、B 为新 P1 证据；C 为 NEW-2；D 为 NEW-3） |
| 生产包 CSP/Worker/渲染 | 本地 HTTP（同 `tauri.conf.json` CSP 头）+ Edge headless CDP 跑 `dist/`（两轮） | ✅ 无 JS 异常 / 无 CSP 违规（仅 1 条 404 资源日志，推测 favicon）；Worker `/assets/conflict.worker-HpiKfutl.js` 在 `worker-src 'self' blob:` 下加载成功：`{ok:true, verdict:"conflict-overlap", overlapCount:1}`；DPR 1→2（CSS 尺寸不变）Canvas 自动 1080×816 → 2160×1632；HUD 空闲显示“空闲（无重绘）·最近活动绘制 3.3 ms”，平移时“57 FPS·最近活动绘制 1.2 ms”，松手恢复空闲；rAF 采样 260 帧 `avgFps 56.2, dtP95 18.3 ms, dtMax 19.0 ms, cbP95 1.3 ms, cbMax 2.3 ms`（首轮测试曾出现一次 508.5 ms 尖峰与 37.9 fps，第二轮未复现，判为 headless 环境一次性抖动）；首屏 `DCL 363–426 ms`、`ready 790–809 ms`、`布局 111–145 ms` |

> 口径说明：Edge headless 无桌面 WebView2 的 GPU 合成路径，rAF 节拍本身约 17.8 ms；该结果证明**单帧 JS 开销极低、CSP/Worker/DPR/HUD 行为正确**，但不能替代真实桌面 GPU 帧时间验收。CSP 用同字符串响应头模拟，非 Tauri 协议栈本体。

---

## 三、第一轮问题逐项核验表

### P1（全部 3 项均已修复）

| 编号 | 问题 | 状态 | 本轮核验依据 |
|---|---|---|---|
| P1-1 | stdout 超 4 MiB 时 `run_git_capped` 把 `capped` 伪装成 code=0，32k 冲突被误判 clean | ✅ 已修复 | 真实 IPC `preview_merge`：`clean:false, conflictCount:31535, truncated:true`，200 个路径完整；Rust 单测 `run_git_capped_truncates_at_nul_boundary_and_keeps_capped_flag`、`merge_preview_over_4mib_never_reports_clean` 通过；`MergePreview.truncated` 贯通到 `PrecheckList.vue` / `syncLinks` 文案“冲突很多（已截断）”“大量冲突（已截断）…保守处理” |
| P1-2 | 约 586 KiB 补丁即 `Math.min(...arr)` 栈溢出 | ✅ 已修复 | `extractGroupsFromHunks` 改为标量 min/max 循环；20 万行删除/新增用例（`test:m4` 11 项全绿 + 独立脚本 51.6 ms）不再抛 RangeError |
| P1-3 | 主线程平方级冲突分析卡死 | ✅ 已修复 | 扫描线候选对 + 步数预算（1.5M）+ Int32Array 并查集 + 前缀和二分 `approxMergedAt` + 独立 Worker（8 s 超时降级 `createDegradedConflictAnalysis`，`onerror` 回退主线程，`onScopeDispose` 终止）；独立性能 72.1 ms / 24.2 ms；500 组差分 0 mismatch 证明语义未变；Worker 在 CSP 下真实加载成功 |

### P2

| 编号 | 问题 | 状态 | 本轮核验依据 |
|---|---|---|---|
| P2-1 | 漏 `--literal-pathspecs` | ✅ 已修复 | `find_conflict_commits_inner` 的 `rev-list` 前已加 `--literal-pathspecs`；真实 IPC `a[1].txt` → `sourceShas:[]`；单测 `m3c_find_conflict_commits_and_dash_filename` 增加 `a[1].txt` 段 |
| P2-2 | `---`/`+++` 内容行漏算 | ✅ 已修复 | hunk 按首字符 `+`/`-` 计数，优先取 `--numstat -z` 独立统计并加 `--no-ext-diff`；真实 IPC `dash.txt 3/3`、总计 4/4；新增单测 `diff_counts_dash_dash_content_and_numstat_exact` |
| P2-3 | Undo 缺外部 HEAD 漂移校验 | ✅ 已修复（限 switch 类） | `UndoEntry.expected_head_ref/oid` + `undo_last_inner` 校验；单测 `undo_switch_rejects_external_head_drift` 与真实 IPC 均返回 `HEAD_DRIFTED` 且不动 HEAD（未覆盖非 switch 类 Undo，该类操作靠 `update-ref` CAS 兜底，可接受） |
| P2-4 | Store Diff 竞态 | ✅ 已修复 | `refreshSelectionDiffs` 入口统一 `++diffSeq/++compareSeq` 并透传 token；`test:regression` `P2-4-diff-race` 通过。但 `clearSelection` 漏复位 loading，见 NEW-2 |
| P2-5 | 前插后游标未偏移 / 连续空页 | ⚠️ 部分修复 | 普通前插（≤2000）：`shifted = curOffset + freshAdded.length`、`hasMore = shifted < totalCount`；`loadMoreLocal` 有 `MAX_EMPTY_PAGE_FETCHES=8` 空页保护；`test:regression` `P2-5` 通过（1000 新提交）。**但 `addedTruncated=true`（新增 >2000）时游标偏移量用错，见 NEW-1** |
| P2-6 | 刷新链路三类放大 | ⚠️ 基本修复 | 无变化刷新不再全量重排（仅原地更新虚拟节点 subject/tags + `bump()`）；`historyRewritten` 恢复深度 `min(loaded,50000).max(400)`；`loadedShas` >5 万时传头尾各 2.5 万；`added` 上限 2000；`get_graph_page`/`get_commit_detail` 统一 `canonical_key`；锁内只克隆 SHA 切片、锁外解码；`resolve_common_git_dir` 支持 linked worktree 的 stash reflog 与 watcher 根。**遗留：截断合同未闭环（NEW-1）** |
| P2-7 | 后端边界与稳定性 | ⚠️ 基本修复 | `page_slice_from_order` 用 `saturating_add`、`limit.clamp(1,2000)`、非法 cursor 报错（真实 IPC 验证）；`merge-base` 在 `merge_preview/attribution/find_conflict_commits/ops` 中仅 `code==1` 视为无共同祖先；`run_git_capped` 重写为 stdin null + `LC_ALL=C` + 双管道持续排空 + NUL 边界截断 + 超时 `kill_process_tree` + 保留真实退出码；`run_git_ops` 注入 `LC_ALL=C`、`kill_process_tree`、`join_with_timeout`。**残余：`compare_commits_inner` 三点对比第 599–602 行仍以 `code != 0` 统一报“没有共同祖先”；`worktree_overview_inner` 未检查 `run_git_small` 返回的 `capped`（低风险）** |
| P2-8 | 强重叠/邻近文案校准 | ✅ 已修复 | 紧邻文案改为“未检出直接行重叠，但处于冲突上下文邻近区…仍以合并预检为准”；`ConflictAttribution.vue` 增“行级归因不能替代合并预检”说明及 `degraded` 样式 |
| P2-9 | HUD 口径失真 | ✅ 已修复 | `RenderStats.idle`（>500 ms 无重绘）；`lastDrawMs` 含 `renderBase+renderTop`；删除恒等三元式；活动帧独立采样 `activeFpsAcc/Frames`。浏览器两轮实测：空闲“空闲（无重绘）·最近活动绘制 3.3/5.1 ms”，平移“57/56 FPS·最近活动绘制 1.2/0.3 ms”，松手回空闲 |
| P2-10 | DiffViewer 紧凑模式 / 跳转错位 | ✅ 已修复（代码审阅 + 构建/测试通过） | `COMPACT_AUTO_MAX_LINES=4000`；`isExpanded` 删除 `compact && files.length===1` 恒真；`defaultExpanded` 首文件也检查 `perFileCap/budget`；`isJumpLine` 支持 `prefer:'new'|'old'`，`ConflictAttribution.vue` 跳转按侧别只传 `newLine` 或 `oldLine`；紧凑模式折叠提示与文件头点击展开已加。未单独做 DOM 级大文件渲染压测 |

### P3（8 项全部落实或显著改善）

| 编号 | 状态 | 依据 |
|---|---|---|
| P3-1 CSP | ✅ | `tauri.conf.json` 配置 `csp` 与 `devCsp`（`worker-src 'self' blob:`、`connect-src 'self' ipc: http://ipc.localhost`）；生产 `dist` 在相同 CSP 头下加载无违规、Worker 正常 |
| P3-2 纯 DPR 变化 | ✅ | `loop` 每帧检查 `devicePixelRatio`；CDP 实测 Canvas 1080×816 → 2160×1632 |
| P3-3 横向拖出节点漏画 | ✅ | `collectVisible` 增加 `sxMin/sxMax` 过滤并遍历 `offsets.keys()` 补充绘制偏移节点（代码审阅） |
| P3-4 `laneIndex` / hint 占用 | ✅ | `layout.ts` 新增 `laneIndex` 维护 `setLaneSlot`/`lanesExpectingSha`，`appendLayout` O(1) 查找，hint 槽被占用时 `pickFreeForNew(hint.lane)`；`test:layout`/`test:m2` 通过（15 万布局 184.9 ms、追加 5 万 354.1 ms、位移 0、违例 0） |
| P3-5 交互小瑕疵 | ✅ | `BranchPanel.doSwitch` 当前分支早退；`DivergenceCard.pumpSubjectPrefetch` 6 并发调 `store.loadDetail` 补 subject |
| P3-6 linked worktree | ✅ | `resolve_common_git_dir` 读 `commondir`，stash reflog 与 watcher 监听根均使用公共 git dir |
| P3-7 测试自包含 | ✅ | `graph.rs` 单测全部改用 `make_temp_repo`，stash 用例建真实 stash 并断言非空；新增 3 个测试后 `cargo test --lib` 18/18 通过；`test:layout` 增加 2000/3000 ms 阈值断言 |
| P3-8 构建与文档 | ✅ | `package.json` 增 `exe:release`；README 更新 Debug/Release 说明与加固验收声明；本轮 `npm run exe:release` 实测可用（3m02s） |

---

## 四、新发现问题

### NEW-1（P1，数据丢失 + 拓扑违例）单次刷新新增 > 2000 提交时，第 2001 条之后的新提交永久丢失

- **位置**：
  - 后端：`src-tauri/src/graph.rs:490, 527–531, 550–558`（`MAX_REFRESH_ADDED = 2000`；`added_truncated` 后直接 `truncate`，`RefreshResult` 只有 `added_truncated: bool`，**没有返回被截断前的真实新增总数**）
  - 前端：`src/stores/graph.ts:796–815`（`if (nextCursor.value !== null) { shifted = curOffset + freshAdded.length; hasMore = shifted < totalCount }`，而 `freshAdded.length` 是截断后的 2000，不是后端真实前插长度）与 `805`（`nextReal = [...freshAdded, ...realOld]`）
  - 文案：`src/stores/graph.ts:841–842` 提示“新增提交较多，本次已先显示前 2000 条，其余可向左滚动继续加载”，但实际无法加载到
- **根因**：
  1. 后端 `new_session.order` 头部实际插入了 `N`（如 3000）个新提交，但只下发前 2000 个；前端游标只偏移 2000。
  2. `nextCursor !== null`（未加载完旧历史）时：`shifted = curOffset + 2000` 落在后端 `order` 的 `[2000, 2400)` 区间（正是未下发的新提交），下一页从 2400 开始，导致第 2001–2400 条新提交被跳过且**永远不再翻到**。
  3. `nextCursor === null`（旧历史已全部加载）时：代码根本不更新 `nextCursor`/`hasMore`，`hasMore` 仍为 `false`，第 2001–3000 条新提交**没有任何入口可以继续加载**。
- **实测证据**（独立 Pinia store，Mock 后端严格按新后端合同返回 `added: fresh.slice(0, 2000)`、`addedTruncated: true`、`totalCount: newOrder.length`）：
  - **场景 A**（旧仓 5000 提交，已加载 400，`nextCursor="400"`；外部新增 3000 个基于旧提交的分支链提交）：
    - 刷新后：`totalLoaded: 2400, nextCursor: "2400", hasMore: true, totalExpected: 8000`
    - 连续 `loadMoreLocal()` 直到 `hasMore=false`：`finalTotalLoaded: 7600`，**`missingFreshCount: 400`**（缺失索引区间 `[2000, 2399]`），`topoViolations: 1`（布局索引 2999 的子节点，其父位于索引 2050）
  - **场景 B**（旧仓 300 提交已全部加载，`nextCursor=null`；外部新增 3000 个分支链提交）：
    - 刷新后：`totalLoaded: 2300, nextCursor: null, hasMore: false`，**`missingFreshCount: 1000`**（第 2001–3000 条永远无法加载），`topoViolations: 0`
- **触发场景**：本地仓库执行 `git fetch` / `git pull` / 合并远程大分支后一次带入超过 2000 个提交（用户已提前打开仓库并开着自动刷新或手动刷新）。
- **为何仓库回归测试没拦住**：`scripts/test-regression.mjs` 的 P2-5 场景只构造了 1000 个新提交，未超过 2000，`addedTruncated` 分支未进入。
- **建议修复**：
  1. 后端 `RefreshResult` 增加 `added_total: usize`（`truncate` 之前的 `added_cached.len()`），并在 `added_truncated` 时把 `head_page` 的 `head_limit` 提升到 `loaded.len() + added_total`（受 50k 上限保护），保证“已加载旧集 + 全部新提交”能被一次一致切片返回。
  2. 前端在 `res.addedTruncated` 时不再用 `freshAdded.length` 做游标算术，而是直接采用 `res.headPage` 的提交列表与 `nextCursor/hasMore`（等价于 `historyRewritten` 分支的替换重建路径）：`commitMap` 以 `headPage.commits` 重灌、`rebuildLocalPreserving(nextReal, true)`；若维持增量路径，至少 `nextCursor` 应推进 `added_total` 而不是 `freshAdded.length`，且 `nextCursor === null` 且有截断时应把 `nextCursor` 设为 `String(freshAdded.length)`、`hasMore = freshAdded.length < res.totalCount`，同时确保第 2001+ 个新提交排在旧提交之前（需要拓扑重建而非尾部 append）。
  3. `scripts/test-regression.mjs` 增加 `fresh = 2500/3000` 且 `nextCursor` 分别非空/为空的断言：所有 `fresh` SHA 最终都能被加载、`topoViolations === 0`。

### NEW-2（P2，UI 状态卡死）Diff 加载中 `clearSelection()` 后 `activeDiffLoading` 永久为 `true`

- **位置**：`src/stores/graph.ts:422–432`（`clearSelection` 只清空 `activeDiff/compareDiff/activeDiffError/compareDiffError` 并 `diffSeq++/compareSeq++`，**未置 `activeDiffLoading = false`、`compareDiffLoading = false`**）；`src/stores/graph.ts:537–548` 等（各 loader 的 `finally { if (req === diffSeq) activeDiffLoading = false }` 因 `diffSeq` 已被 `clearSelection` 递增而永不再执行）
- **实测证据**（独立 Pinia store，`fetchCommitDiff` 挂起返回 Promise）：`selectSingle(c0)` 后 `loadingBefore: true` → `clearSelection()` 后 `loadingAfterClear: true` → Promise resolve 后 `loadingAfterResolve: true`、`activeDiff: null`。即 `activeDiffLoading` 无任何路径再复位。
- **影响**：Diff 面板永久停留在加载态（“正在计算行级 Diff…”占位/禁用态），直到用户重新选中一个提交且该次加载成功；对比加载 `compareDiffLoading` 同理。
- **修复**：`clearSelection` 内补 `activeDiffLoading.value = false; compareDiffLoading.value = false`（与 `openRepo`/`historyRewritten` 分支的处理一致，见 `graph.ts:528–529`）；或在各 loader 的 `finally` 中无条件复位 loading 而只对结果回填做 token 校验（需避免旧请求结束把新请求 loading 提前关掉，推荐前者 + 保留 `req === diffSeq` 判断）。

### NEW-3（P2，兜底路径拓扑违例）`loadMoreLocal` 的 `parentAlreadyLoaded` 重建不重排新提交

- **位置**：`src/stores/graph.ts:906–914`（检测到新提交的父已在已加载集合中时调用 `rebuildLocalPreserving(nextReal, true)`，其中 `nextReal = [...realOld, ...newCommits]`，即新提交总排在旧集合之后）
- **实测证据**（场景 D）：旧链 600 条已加载 400 条，下一页返回一个父为已加载 `oldOrder[100]` 的新提交；加载后 `childIndex: 400, parentIndex: 100, topoViolations: 1`。场景 A 中因 NEW-1 跳过区间，第 2999 号布局节点的父位于第 2050 号索引，同样违例 1 条。
- **说明**：该分支本身是“游标漂移兜底”（P2-5 注释），在正常后端分页顺序下不应出现；NEW-1 修复后触发概率进一步降低。但作为兜底路径反而制造了拓扑违例，属于修复引入的新缺陷。
- **修复**：`parentAlreadyLoaded` 时不要简单拼接后 `rebuildLocalPreserving`，而是让新提交参与一次完整拓扑排序（如把 `nextReal` 传给 `buildLayout`/重建路径，或仅对“父已加载、自身在尾部”的新提交做前插并局部重排），并加断言/单测保证 `topoViolations === 0`。

---

## 五、其他观察与残余小项（P3，不阻断）

- **R-1 `compare_commits_inner` 三点对比 `merge-base` 退出码未区分**：`src-tauri/src/git_cli.rs:599–602` 仍 `if mb_out.code != 0 { return Err("两点提交没有共同祖先…") }`。对象库损坏（128）会被误报为“没有共同祖先”。与 P2-7 第 2 项同源但漏改，仅影响错误文案/语义，不崩溃。
- **R-2 `worktree_overview_inner` 未检查 `run_git_small` 的 `capped`**：`git_cli.rs:629–634` 用 4 MiB 上限读 `status --porcelain -z`，超限时按 NUL 截断、真实退出码仍为 0，但 `out.capped` 被忽略，超大工作区会静默少列文件且无 `truncated` 提示。低频边缘。
- **R-3 `commit_numstat_map` 去 `-M` 的再确认**：真实 IPC 实测 `git mv a.txt b.txt` 且改 2 行时，`get_commit_detail` 与 `get_commit_diff` 一致（`b.txt RENAME +2/-2`）。原因是 `git diff` 默认 `diff.renames=true`，无需显式 `-M`。残余风险仅在用户显式设置 `diff.renames=false` 时：详情面板的 rename 文件增删会变为整文件行数，与 `get_commit_diff`（显式 `-M`）不一致。建议 `commit_numstat_map` 加 `-c diff.renames=true` 或补回 `-M` 保证两处口径恒定。
- **R-4 首屏 10 万 benchmark 分拆的体验观察**：`setTimeout(() => { if (!layout.value && mode === 'benchmark') loadBenchmark(100000) }, 0)` 让 DCL 提前（首轮同步 436 ms → 本轮 363–426 ms），但 headless 下自测“图就绪”总耗时 790–809 ms（首轮 464 ms；口径可能不同/含环境波动），且 10 万数据生成（布局 111–145 ms）仍落在首帧后的主线程宏任务里，用户可见前仍可能被阻塞一帧。建议 benchmark 模式分帧生成（如每帧 5000 条）或仅在空闲回调中执行；该项属体验优化，不影响真实仓库模式（真实仓库首屏只渲染当前页）。
- **R-5 未执行的验收项**：
  - `cargo fmt --check` / `cargo clippy`：本机 Rust 工具链未安装 `rustfmt`/`clippy` 组件，两轮均未能执行，建议在 CI 或补装组件后执行。
  - 10 万提交 Release 后端 open/refresh 性能与桌面 EXE 真实窗口性能：本轮未重建第一轮的外部 10 万仓库性能 harness，沿用第一轮 Release 数据（open 475.9 ms / refresh 502.3 ms）作为参考；本轮 `graph.rs` 的 `open_and_load` 与 revwalk 路径未改，`refresh_repository` 仅增加 `new_set` 去重与截断逻辑（O(n) 哈希），预计持平。Release EXE 冷启动本轮实测 62–212 ms（窗口就绪）。

---

## 六、值得肯定的改进质量

1. **修复不是“打补丁”，而是有系统性**：`run_git_capped` 从“读满即停 + 伪装成功”重写为“持续排空 + 边界截断 + 保留真实退出码 + 进程树超时”，同时在 `MergePreview` 类型、后端结果与前端文案三层贯通 `truncated`，并用 32k 文件的真实 IPC 单测锁住。
2. **算法重写有等价性证明**：500 组随机 patch 新旧实现输出 0 差异，性能从“爆栈/秒级”降到 24–72 ms，且加入降级护栏（`degraded`）与 Worker 8 s 超时双保险，不是靠牺牲语义换性能。
3. **自包含测试质量明显提升**：Rust 单测从硬编码本机路径改为 `make_temp_repo`，stash 用例真正建 stash 并断言非空，新增的 NUL 截断、dash 行统计、Undo 漂移用例都能复现原缺陷；`test:m4` 扩到 11 项；`test:regression` 用真实 store 打竞态与游标。
4. **前端工程细节到位**：`teleport`/Worker/`onScopeDispose` 清理、DPR 每帧检查、`idle` 状态、横向拖出节点补画、`laneIndex` O(1) 查找、首文件预算检查；生产包 gzip 仅 71.83 kB（较上轮 +4.0 kB，换来 Worker 分包与护栏），仍属轻量。
5. **安全边界未退化**：CSP 已开启且生产构建在 CSP 下无违规；无 Element Plus/`git2`/Ollama/云端调用；`exe:release` 脚本可真实产出可运行、可优雅关闭的 Release EXE。

---

## 七、验收结论与建议顺序

**结论：第一轮问题修复率约 90%（P1 3/3、P2 8/10 完整修复 + 2 项部分、P3 8/8），修复方向与工程质量均值得肯定；但 NEW-1 是新引入的 P1 数据丢失缺陷（刷新截断合同未闭环），NEW-2 是用户可直接感知的 UI 卡死，NEW-3 是兜底路径拓扑违例。因此“本轮修复后可签收”不成立，建议按以下顺序收尾后再验收：**

1. **必改（阻断签收）**
   - NEW-1：`added_total` 合同 + 前端 `addedTruncated` 采用 `headPage` 一致切片重建（或正确偏移 + 拓扑重建），并补 2500/3000 新提交 × `nextCursor` 非空/null 的回归测试。
   - NEW-2：`clearSelection` 复位 `activeDiffLoading`/`compareDiffLoading`。
   - NEW-3：`parentAlreadyLoaded` 路径保证新提交排到父节点之前（或改为一致切片重建后自然消失），补 `topoViolations === 0` 断言。
2. **顺带修（低成本）**
   - R-1 `compare_commits_inner` `merge-base` 仅 `code==1` 视为无共同祖先；
   - R-2 `worktree_overview_inner` 检查 `out.capped` 并透出截断提示；
   - R-3 `commit_numstat_map` 补回 `-M`（或 `-c diff.renames=true`）保证与 `get_commit_diff` 口径恒定；
   - `scripts/test-regression.mjs` 增补 NEW-1/NEW-2/NEW-3 场景。
3. **可选收尾**
   - R-4 benchmark 首屏分帧生成；
   - 补装 `rustfmt`/`clippy` 并执行；在 CI 增加 `cargo clippy -- -D warnings` 与 `test:layout` 阈值校验。
