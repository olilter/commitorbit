# CommitOrbit 第九轮代码复审报告

- 审查对象：`E:\commitorbit`，`main` 分支 HEAD `0a0230c`（`docs: record M5 remote push state in AGENTS`）
- 审查范围：`git diff 6b8c709..0a0230c`（17 文件 +3132/-74），M5「星轨内提交工作台」全部改动（含计划、实现、测试与文档）
- 上轮基线：第八轮完全签收（`66a9d10` + 收尾 `4da1580`，0 个待修缺陷）；本轮起点附加文档提交 `6b8c709`
- 审查方式：只读审查（未修改/新增/删除仓库内任何文件，未执行任何 git 写命令；`npm run build` 仅写入被 `.gitignore` 忽略的 `dist/`、cargo 仅写入被忽略的 `src-tauri/target/`）；所有边界实验均在 `%TEMP%` 下一次性临时仓库执行并已删除；未访问网络。审查开始与结束时 `git status --short` 均为空。
- 基准测试内部：本报告所有数字均为本次真实执行所得；无法复现的文档宣称（Release 性能探针、6 秒烟雾、远端 push 状态、GUI 手工清单）均标注「未验证」

---

## 一、总体结论

**第九轮复审不通过：M5 的自动化基线全绿、安全底线（只增历史、不重写、不碰工作区文件、无 amend/`--no-verify`/force/reset、update-ref CAS、路径注入与会话守卫）经逐项核验全部成立；但发现 2 个应修缺陷（P2）与 4 个建议项（P3），需修复 R9-1、R9-2 后再签收。**

- **R9-1（P2，撤销语义）**：detached HEAD 提交后，若用户于外部在提交顶端建分支并切过去（`git switch -c tmp`），再在应用里点撤销：`check_snapshot_cas` 用 `rev-parse --verify HEAD` 解引用符号 HEAD 仍等于新提交 → 预检通过 → `update-ref --no-deref HEAD <old> <new>` 把 `.git/HEAD` 从符号引用**静默改写为旧 OID（脱离 tmp 分支）**；分支 `tmp` 仍停在新提交（撤销并未真正生效），而条目已出栈、UI 提示「已撤销」。已用临时仓库实证（见 4.2 实验 E1）。
- **R9-2（P2，前端交互）**：`CommitWorkbench.vue` 复选框用 `:checked="isStaged(e)"` + `@change` 实现「非乐观暂存」。store 层确实不乐观翻转，但 Vue 3.5 只在该动态 prop 值变化时才 patch（实测 `runtime-core.cjs.js:6087-6091` 与独立实验 E7）：后端失败时 `isStaged(e)` 不变 → `checked` prop 不 patch → 浏览器原生翻转后的勾选态**保留**，界面出现「勾选框已勾选 / 徽标仍为未暂存 / 提交按钮称没有已暂存改动」的自相矛盾，与 PLAN F2「后端失败时勾选框回到原状」不符。
- **P3**：重开同一仓库清空提交草稿（R9-3）；4MiB 截断时 `stagedCount` 取自被截断列表，可能误判「无暂存」而禁用提交（R9-4）；`AGENTS.md` 两处数字未随 M5 更新（R9-5）；Release EXE 构建时间（16:33:59）早于 `ops.rs` 最后修改（16:37:18）与 M5 代码提交时间（16:38:05），交付可追溯性存疑（R9-6，建议重建 EXE）。
- 本次实测基线：`cargo test --lib` **46 passed / 0 failed**（36.47s）；`cargo clippy --all-targets -- -D warnings` 退出码 0；`npm run test:m5` **118 断言**通过；`typecheck` / `test:layout` / `test:m2`（9 组）/ `test:m4`（11 项）/ `test:regression`（8 组）/ `build`（gzip JS **75.22 kB**、worker 11.21 kB）全绿，与 `docs/TEST_REPORT.md`、`README.md`、`AGENTS.md` 的主要数字一致。
- 另有 9 条观察项（O-1~O-9，含 1 条 M5 前存量文档表述冲突、1 条「压测模式」门禁实际不可达、1 条顶栏按钮无效等），均不需改业务逻辑或仅需澄清文档。

---

## 二、本轮变更范围

```
git diff --stat 6b8c709..0a0230c   （17 files changed, 3132 insertions(+), 74 deletions(-)）
 AGENTS.md                          |  49 +-
 README.md                          |  23 +-
 docs/PLAN-M5-COMMIT.md             | 180 +++++++        （新增，设计任务书）
 docs/TEST_REPORT.md                | 103 +++-
 package.json                       |   1 +             （test:m5）
 scripts/test-m5.mjs                | 871 ++++++++++++++   （新增）
 scripts/test-regression.mjs        |   9 +-            （GIT_EXPORTS 同步）
 src-tauri/src/git_cli.rs           | 191 +-            （WorktreeChange(s)、parse_status_z、is_head_unborn、worktree_changes_inner、R1 两个单测）
 src-tauri/src/ipc_tests.rs         |  59 +            （M5 IPC 往返 + 未开会话拒绝）
 src-tauri/src/lib.rs               |   6 +            （注册 6 个新命令）
 src-tauri/src/ops.rs               | 989 +++++-        （stdin 执行器、路径校验、with_open_session、暂存/取消/全部、commit_worktree、Undo commit、R2–R16）
 src/App.vue                        |  61 +-           （工作台接线、panelWide、折叠工作区 Diff）
 src/components/CommitWorkbench.vue | 302 ++++          （新增）
 src/core/commit.ts                 |  70 +           （新增纯函数）
 src/core/types.ts                  |  33 +            （WorktreeChanges/Change/UpdateResult/CommitDone）
 src/services/git.ts                |  29 +            （6 个 invoke 封装）
 src/stores/graph.ts                | 230 +-           （worktreeChanges/commitMessage/commitBusy/commitNotice/commitError/commitPreview/stagedCount/recentSubjects 与 6 个 action）
```

后端概述：`git_cli.rs` 新增 `--porcelain=v1 -z -uall` 解析（rename `new\0old` 配对、4MiB 截断沿用 `run_git_capped` 的 `capped` 语义）与 `headUnborn`；`ops.rs` 新增 `run_git_ops_with_stdin`（stdin 由独立线程写入后关闭）、`validate_worktree_path`（空/NUL/绝对/`..` 拒绝）、`with_open_session`（`require_open_session` + `op_lock`）、`stage_paths`/`unstage_paths`/`stage_all`/`unstage_all`（`--literal-pathspecs` + `--`；unborn 回退 `rm --cached`）、`commit_worktree`（`git commit -F -`，60s `COMMIT_TIMEOUT`，`HEAD^1`/分支快照校验后压 `UndoEntry(kind="commit")`）；Undo 侧 `validate_internal_ref_name` 放行 `"HEAD"`，`apply_snapshot_undo` 对 `"HEAD"` 走 `update-ref --no-deref HEAD <old> <new>`。

前端概述：`src/core/commit.ts` 纯函数（`isStagedChange`、徽标文案/色档、200 行折叠、信息校验）；store 新增按仓库路径草稿 Map 与串行 busy 标志；`CommitWorkbench.vue` 文件列表（复选框 + 徽标 + `+N −M`）、`datalist` 联想、`Ctrl+Enter`、提交预览（复用的 `DiffViewer` + `get_worktree_diff(scope='staged')`）、内联错误/成功条；`App.vue` 在 local 模式工作区节点渲染工作台并把原三档工作区 Diff 收进 `<details>`，工作台选中时自动加宽右栏。

---

## 三、PLAN-M5-COMMIT 逐项核验

### 3.1 任务 T1–T11

| ID | 要求 | 结论 | 证据 |
|---|---|---|---|
| T1 | 文件级状态 + `status -z -uall` 解析 + `get_worktree_changes`（4MiB 截断、空仓 headUnborn、注册） | ✅ | `git_cli.rs:759-796` 解析器按 NUL 分段、`R/C` 消耗后随 old 路径且只产出一条；`git_cli.rs:805-829` capped 非零退出放行；`git_cli.rs:1036-1041` 命令 + `lib.rs:65` 注册；R1 两测 + E4 实测 |
| T2 | 暂存/取消暂存四种操作 + 路径校验 + `UpdateResult`（特殊文件名） | ✅ | `ops.rs:1073-1108` 先整体校验（空数组/空串/NUL/绝对/`..` 全拒绝，不启动 git，r6 传不存在目录仍 `INVALID_PATH`）；`ops.rs:1127-1217` 全部走 `--literal-pathspecs <sub> -- <path>`；r2 实证 `a[1].txt` 不吞 `a1.txt`、`-dash.txt`/空格/中文/括号精确暂存；r3 mtime/字节不变；r4 尊重 `.gitignore` 且删除入暂存；r5 unborn 回退 `rm --cached` 并容忍空 index 的 `did not match any files`；E9 实测 `index.lock` 命中 `INDEX_LOCKED` |
| T3 | 提交执行器 `run_git_ops_with_stdin` + `commit_worktree`（错误码、多行、统计、hook 失败无半成品） | ✅（文案小瑕见 O-5） | `ops.rs:169-218` stdin 线程写入；`ops.rs:1280-1420`：空/纯空白→`EMPTY_MESSAGE`，>4000 字符或 NUL→`MESSAGE_TOO_LONG`，中间态→`REPO_IN_MERGE_STATE`，`diff --cached --quiet` 0→`NOTHING_STAGED`、非 1 走 `classify_failure`，超时→`COMMIT_TIMEOUT`，身份缺失三特征→`IDENTITY_MISSING`，锁→`INDEX_LOCKED`，其余→`COMMIT_FAILED` 透传去 ANSI 截 4000 的 stderr；仅 `commit -F -`，无 amend/`--no-verify`/force（全仓 grep 仅测试断言出现 `"--force"` 字符串）；r7/r8/r9/R10/R11 全绿；E3 实测 `post-commit` 失败仍 rc=0、`commit-msg` 追加内容落库、`pre-commit` 改工作区文件属 git 语义 |
| T4 | Undo 支持 `commit`（CAS 移动分支、detached `--no-deref`、unborn 删分支、`HEAD^1` 竞态不压栈） | ⚠️ **主路径全 ✅，detached 外部建分支场景 ❌ → R9-1** | `ops.rs:721-765`/`801-871`；r12（分支回退、暂存保留、mtime 不变、`main@{1}` 可取）、r13（外部提交后 `CAS_CONFLICT`、条目出栈、更早条目可撤）、r14（根提交删分支回 unborn）、r15（detached 无外部变更）全绿；`ops.rs:1366-1368,1378-1408` 父提交/分支快照校验。缺口：`changes[0].ref_full_name == "HEAD"` 时未校验 HEAD 是否仍为游离，E1 实证误改符号 HEAD（见 R9-1） |
| T5 | store：列表/草稿/ busy/ notice/ error/ preview/ recentSubjects 与 6 个 action | ✅（重开同仓清草稿见 R9-3） | `graph.ts:146-155`、`292-305`、`536-549`（仅 `WORKTREE_SHA` 触发加载，F1 实证选真实提交不触发）、`719-723`、`1265-1414`；toggleStage/runStageAllOp/submitCommit 均在入口同步 `opsBusy/commitBusy` 守卫；F2 延迟 Promise 实证在途不翻转、失败保留原状态与错误文案；F5 失败不触发刷新、选区不跳变 |
| T6 | `CommitWorkbench.vue`（列表/预览/信息框/按钮区/空态错误条/200 行折叠） | ⚠️ 非乐观的 DOM 回滚缺失 → R9-2 | `CommitWorkbench.vue:44-71`（200 行 + 「还有 N 项未显示」）、`107-119`（datalist）、`121-129`（`@keydown.ctrl.enter`）、`139-142`（预览）；SSR F8 全绿；E7 实证失败时 `checked` prop 不 patch |
| T7 | 右栏接线/样式/加宽/Undo tooltip/压测不渲染/旧功能不变 | ✅（O-2/O-3 观察） | `App.vue:80-81,113,203-232,332-335`；`App.vue:380-385` tooltip 显示 `提交 "…"`；test:m2 9 组、test:regression 8 组全绿证明双选/预检/归因/分支面板与刷新路径无回归；`mode` 恒为 `'local'`（O-2） |
| T8 | Rust 单测 R1–R16 + IPC 往返 | ✅ | `cargo test --lib`：**46 passed**（29 + git_cli 2 + ops 15），R1–R16 全部存在并通过；ipc_tests 新增 5 命令往返与未开会话拒绝；可选 `IDENTITY_MISSING` 单测未落（计划允许，见 O-10） |
| T9 | `scripts/test-m5.mjs` + `test:m5`（真实 store + Mock + SSR） | ✅（O-2） | 实测 `{"ok":true,"suite":"test:m5","assertions":118}`；esbuild 仅替换 `services/git`，打包的是真实 `stores/graph.ts` 与真实 `CommitWorkbench.vue`（`@vue/compiler-sfc` inlineTemplate）；F6/F8 的「非 local」用非法字面量强写 `mode`（O-2） |
| T10 | 手工验收清单与性能 | ⚠️ **未验证** | 见 O-10：Release 性能探针已移除、GUI 手工清单未执行；本报告以代码走读确认 `reload_info` 口径一致，未复测 10 万仓耗时 |
| T11 | 文档与复审素材 | ⚠️ 不一致处见 R9-5、R9-6 | README/AGENTS/TEST_REPORT 已补 M5 段，主要数字（46/118/75.22 kB）与实测一致；`AGENTS.md:42`、`AGENTS.md:135` 两处旧数字未更新 |

### 3.2 Rust 测试点 R1–R16（对照 `cargo test --lib` 实跑输出）

| # | 结论 | 证据 |
|---|---|---|
| R1 | ✅ | `status_z_parses_plain_and_rename`（8 条，含 `R  new\0old\0`、` R wt-new\0wt-old\0`）与 `worktree_changes_real_status_rename_unborn_and_truncated`（真实 `git mv` + 未暂存编辑 + 未跟踪、上限 16KiB 截断返回 Ok 部分结果、空仓 `headUnborn` 与暂存后 `A `）均通过 |
| R2 | ✅ | `r2_stage_paths_literal_handles_special_names` 通过；实现见 `ops.rs:1127-1143` |
| R3 | ✅ | `r3_unstage_paths_restores_index`（index 复原、字节与 mtime 不变、回到 ` M`）通过 |
| R4 | ✅ | `r4_stage_all_and_unstage_all_respect_gitignore`（`ignored.log` 不入 index、删除入暂存、取消暂存保留工作区）通过 |
| R5 | ✅ | `r5_unstage_on_unborn_head_uses_rm_cached`（空 index 的 `rm -r --cached -- .` 容忍、stage/unstage 成对）通过 |
| R6 | ✅ | `r6_stage_rejects_invalid_paths_without_spawning_git`（9 组非法输入均 `INVALID_PATH`，含「good + bad」混合列表整体拒绝）通过 |
| R7 | ✅ | `r7_commit_requires_nonempty_message`（空/纯空白/4001 汉字/NUL；HEAD、栈、暂存不变）通过 |
| R8 | ✅ | `r8_commit_nothing_staged_is_rejected` 通过 |
| R9 | ✅ | `r9_commit_refused_in_merge_state`（MERGE_HEAD/rebase-merge/rebase-apply/CHERRY_PICK_HEAD 四态 + 解除后可提交）通过 |
| R10 | ✅ | `r10_commit_creates_commit_with_multiline_message`（`HEAD^1`、`%B` 保留、numstat 对齐、条目标签与 40 字截断、id 递增）通过 |
| R11 | ✅ | `r11_commit_hook_failure_preserves_state`（`pre-commit exit 1` → `COMMIT_FAILED`、stderr/message 含 hook 文本、无 UU 标记）通过 |
| R12 | ✅ | `r12_commit_undo_moves_branch_back_keeping_index_staged`（分支/HEAD 回旧、`diff --cached` 仍在、字节与 mtime 不变、`main@{1}` 可取、可再次提交）通过 |
| R13 | ✅ | `r13_commit_undo_blocked_after_external_commit`（`CAS_CONFLICT`、外提交保留、条目出栈、更早条目仍可撤且不影响外提交）通过 |
| R14 | ✅ | `r14_commit_undo_on_unborn_root_deletes_branch`（分支消失、HEAD 不可解析、index 保留 `first.txt`、文件仍在）通过 |
| R15 | ✅（仅无外部变更场景） | `r15_commit_undo_in_detached_head_uses_no_deref` 通过；**未覆盖**「detached 提交后外部在顶端建分支再撤销」→ R9-1 |
| R16 | ✅ | `r16_commit_rejected_without_open_session` + `ipc_tests.rs` 的 `commit_worktree` camelCase 往返/`kind=commit` 栈顶/`undo_last`/未开会话 `SESSION_NOT_FOUND` 通过 |
| 可选 | ⚠️ 未落单测 | `commit_missing_identity_is_friendly` 未实现为单测（TEST_REPORT 已注明）；本轮也未手工构造缺失身份环境实测 `IDENTITY_MISSING`（代码走读确认三处特征匹配，未验证） |

### 3.3 前端测试点 F1–F8（`scripts/test-m5.mjs` 实跑 118 断言全绿；下列为独立复核结论，不只看脚本通过）

| # | 结论 | 独立复核证据 |
|---|---|---|
| F1 | ✅ | `graph.ts:546-549` 仅在 `sel[0] === WORKTREE_SHA` 调 `loadWorktreeChanges`；F1 断言 `fetchWorktreeChanges` 0→1→仍 1；切仓 `openRepo` 复位并重新拉取 |
| F2 | ⚠️ | store 非乐观（延迟 Promise 实证）+ 失败保留原状态 ✅；但**勾选框 DOM 在失败后不回原状**（E7 + `CommitWorkbench.vue:50-58`）→ R9-2；另 `toggleStage` 失败时 `commitError` 展示 `INDEX_LOCKED` 文案 ✅ |
| F3 | ⚠️ | `performRefresh` 不触碰 `commitMessage`，刷新保留 ✅；A→B 清空、B→A 恢复 ✅；**同仓库重开被清空** → R9-3 |
| F4 | ✅ | `graph.ts:1372-1414`：一次 IPC、清空信息+删草稿、`opsNotice/commitNotice` 含短 sha+subject、`performRefresh` 走前缀增量（F4 断言游标 2→3、totalLoaded 2→3、旧提交保留）、选区仍 `UNCOMMITTED`、撤销栈首条 `提交 "…"`；重复 `loadWorktreeChanges` 由 `wtChangesSeq` 去重 |
| F5 | ✅ | 失败只写 `commitError`，不刷新、不跳选区；`commitBusy` finally 复位 |
| F6 | ⚠️ | 空信息/无暂存/`commitBusy`/连点三次只发一次——store 层 ✅；「非 local」用例通过强写 `store.mode='mock'` 触发，产品内 `mode` 类型为 `'local'` 且无赋值点（O-2） |
| F7 | ✅ | `runUndoLast` 后 `performRefresh` + `loadWorktreeChanges`，`UNCOMMITTED` 复原、暂存数 1、提示「已撤销」 |
| F8 | ✅（静态 SSR） | 真实 SFC 编译渲染：初始/空态/错误条/成功条/截断文案/`headUnborn`/230 项仅 200 行 +「还有 30 项未显示」/四类禁用态与 tooltip/徽标与重命名旧→新/`+3 −1`/datalist 去重上限 50 均通过；不含任何交互事件（点击/Ctrl+Enter）验证，属 SSR 固有限制 |

---

## 四、独立验证结果

### 4.1 命令复跑（均为本次真实输出）

| 检查项 | 命令 | 实测结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 退出码 0 |
| 布局基准 | `npm run test:layout` | `count=150000`，`layoutMs=239.6`，`append50kMs=420.5`，`topologyViolations=0`，`oldNodesMovedAfterAppend=0`，`maxLane=16`（文档值 206.2ms/369ms 属机器波动，阈值未破） |
| M2 回归 | `npm run test:m2` | `{"ok":true,...}` 9 组：strict-topology, virtual-nodes, zero-screen-shift, lane-hints, drag-offsets, linear-range, branch-switch-lanes, orbit-camera-framing, diff-hunks |
| M4 回归 | `npm run test:m4` | `{"ok":true,"suite":"test:m4","cases":11}` |
| 回归测试 | `npm run test:regression` | `{"ok":true,...}` 8 组；`headPage=2000 条, 载荷=314.0 KiB, performRefresh=170.5 ms / 171.4 ms` |
| M5 回归 | `npm run test:m5` | `{"ok":true,"suite":"test:m5","assertions":118}`（与 TEST_REPORT/AGENTS 118 一致） |
| 生产构建 | `npm run build` | 通过，1.37s；`index-*.js` 208.88 kB → **gzip 75.22 kB**；`conflict.worker` 11.21 kB；CSS 37.27 kB → gzip 7.00 kB（与 TEST_REPORT 一致；AGENTS:85 一致） |
| Rust 单测 | `cargo test --lib`（src-tauri） | **46 passed; 0 failed**，`finished in 36.47s`，退出码 0（TEST_REPORT 记 32.58s、AGENTS 记 33~70 秒，属负载波动范围） |
| 静态检查 | `cargo clippy --all-targets -- -D warnings` | 退出码 0，无警告（增量缓存命中，`Finished dev profile in 0.51s`） |
| 格式化 | `cargo fmt --check` | 仍失败：6 文件 228 处 diff（attribution 11 / git_cli 46 / graph 38 / ipc_tests 19 / ops 113 / watcher 1），与「存量不整仓 fmt」策略一致（O-8） |
| Release 产物 | `stat src-tauri/target/release/commitorbit.exe` | 14,320,128 字节，mtime `2026-12-31 16:33:59`；与 TEST_REPORT「14,320,128 字节、16:33」一致；但早于 `ops.rs` mtime `16:37:18`（R9-6） |
| EXE 内符号 | `grep -a -c` 关键串 | `commit_worktree`=1、`stage_paths`=1、`headUnborn`=1（M5 Rust 侧已编入）；`cw-commit-btn`=0（Tauri 前端资源压缩内嵌，无法用明文核对） |
| 仓库状态 | `git status --short` | 开始与结束均为空；`git status --porcelain` 0 行 |

### 4.2 边界实验（全部在 `%TEMP%` 一次性临时仓库 / 独立脚本执行，已删除）

| 实验 | 场景 | 真实输出摘要 | 结论 |
|---|---|---|---|
| E1 | detached 提交 `NEW` → 外部 `git switch -c tmp` → `git update-ref --no-deref HEAD OLD NEW`（复刻 `undo_last_inner` 动作） | `update-ref rc=0`；前后对照：`after switch -c tmp: symbolic-ref=refs/heads/tmp HEAD=NEW tmp=NEW`；`after update-ref: symbolic-ref=DETACHED HEAD=OLD tmp=NEW`，`.git/HEAD` 内容变为裸 `OLD` OID，`status` 显示 `M  a.txt` | **R9-1 实证**：HEAD 被静默游离、tmp 分支未回退 |
| E2 | `git commit -F -` 信息清洗（git 2.55.0.windows.3） | `# only comment` → rc=0，subject=`# only comment`；`标题\n\n# 注释行\n正文` → `# 注释行` 保留；CRLF → 存储为 `title line\n\nbody line`；前导空行裁剪；行尾空白裁剪；纯全角空格 → 被 Rust `trim()` 拦截（不会到 git） | 默认 `cleanup=whitespace`：不剥 `#` 行、归一化 CRLF、裁尾空白（O-7） |
| E3 | hook 语义 | `post-commit exit 1` → `git commit` rc=0、HEAD 已推进；`commit-msg` 追加行 → 写入提交信息（subject 仍为首行）；`pre-commit` 改写工作区文件 → 提交成功，文件留在 ` M` | 与实现假设一致，无需处理 |
| E4 | status 体积与顺序 | 4000 个 `node_modules/pkg/mod-i.js`（未跟踪）+ 1 个已暂存 `src/app.js`：总 126,904 B（≈31 B/条），**已跟踪条目 `M  src/app.js` 排在第 1 位**，未跟踪随后 | 4MiB（4,194,304B）约需 13 万条短名未跟踪或约 2.4 万条 173B 长路径记录；被截断内容主要落在未跟踪段，但若已跟踪改动本身超 4MiB，后面的暂存条目会被截掉 → R9-4 |
| E5 | `stash pop` 冲突但无 `MERGE_HEAD` | `git diff --cached --quiet` rc=1；`git commit -F -` rc=128，stderr `Committing is not possible because you have unmerged files / fatal: Exiting because of an unresolved conflict.`；状态 `UU f.txt` | 进入 `COMMIT_FAILED` 并透传 stderr；文案前缀「可能被仓库 hook 拒绝」略偏（O-5） |
| E6 | 未合并条目 `UU` 的取消暂存/暂存 | `git --literal-pathspecs restore --staged -- f.txt` rc=0 → ` M f.txt`；`git add -- f.txt` rc=0 → `M  f.txt`；`git rm --cached -q -- f.txt` rc=0 → `D  f.txt` + `?? f.txt` | 工作台把 `UU` 计为「已暂存」时，取消/重新暂存均可用，无破坏（O-6） |
| E7 | Vue 3.5.48 `createRenderer` 复刻复选框动态 prop 更新（`checked:false` 恒定，`busy` true→false） | `mount patches: type | checked:null->false | disabled:null->false`；`after busy=true patches: disabled:false->true`；`after failure patches: disabled:true->false`（**从未 patch `checked`**）；并核对 `runtime-core.cjs.js:6087-6091`：`if (next !== prev \|\| key === "value") hostPatchProp(...)`；`runtime-dom` 对 `checked` 走 `el[key] = value` | **R9-2 实证**：失败后 Vue 不会回写 `el.checked` |
| E8 | 索引锁 | 手动 `.git/index.lock` 存在时 `git add` rc=128 `fatal: Unable to create '.../.git/index.lock': File exists. Another git process seems to be running...`；`git commit` 同 | 命中 `classify_failure` 的 `is_lock` 模式 → `INDEX_LOCKED`（`ops.rs:340-350, 459-462`） |
| E9 | detached 撤销正向对照（外部 `git switch main` 回旧提交后撤销） | 语义推导 + `rev-parse --verify HEAD` = OLD ≠ NEW → 预检 `CAS_CONFLICT` 并出栈，不触碰任何引用 | 安全；只有「在顶端建分支」这一支有问题（R9-1） |

### 4.3 文档数字逐项比对

| 文档声明 | 来源 | 实测 | 一致 |
|---|---|---|---|
| Rust 单测 46 项（M5 新增 17） | AGENTS:4/86、README:85/129、TEST_REPORT:15/37 | 46 passed（R1=2 项 + R2–R16=15 项） | ✅ |
| `test:m5` 118 断言 | AGENTS:73、README:80/129、TEST_REPORT:17/35 | 118 | ✅ |
| gzip JS 75.22 kB、worker 11.21 kB | AGENTS:85、TEST_REPORT:36 | 75.22 kB / 11.21 kB | ✅ |
| gzip JS 约 71.1KB（「当前生产包」） | **AGENTS:42** | 75.22 kB | ❌ 未更新（R9-5） |
| 「19 个 IPC 命令」 | **AGENTS:135** | `lib.rs` 注册 25 个（M5 +6） | ❌ 未更新（R9-5） |
| test:layout count=150,000、拓扑 0、老节点位移 0、maxLane 16 | TEST_REPORT:31 | 一致（耗时 239.6/420.5ms vs 206.2/369ms） | ✅（波动） |
| test:regression 8 组、314.0 KiB、157~171ms | TEST_REPORT:34 | 8 组、314.0 KiB、170.5/171.4ms | ✅ |
| 全量 `cargo test --lib` 32.58s | TEST_REPORT:37 | 36.47s | ✅（负载敏感，同量级） |
| Release EXE 14,320,128 字节、16:33 构建 | TEST_REPORT:40 | 一致；但早于 `ops.rs` mtime 16:37:18 | ⚠️ R9-6 |
| 10 万仓探针（打开 689ms、changes 69ms、stage 784ms、commit 965ms、undo 248ms） | AGENTS:111、TEST_REPORT:57 | 探针已移除，无法复跑 | 未验证 |
| Release 6 秒启动烟雾未崩溃 | TEST_REPORT:40、AGENTS:110 | 无 GUI 自动化，未验证 | 未验证 |
| 远端 `main` 头 `6cca53d`、树 `7556d163` | AGENTS:113/343 | 禁网，未验证 | 未验证 |
| 手工验收清单 10 项「✅ 自动化覆盖」 | TEST_REPORT:113-124 | #1–#9 有对应自动化或代码证据；#10「切回压测数据」无压测模式可切（O-2）；#6 GUI 帧率未测 | ⚠️ 部分 |
| `docs/TEST_REPORT.md:65`「外部新提交推进后拒绝回退并保留栈顶」 | TEST_REPORT:65（M5 前存量） | 实现与同文 69/91/122 行为「出栈」 | ❌ 存量表述冲突（O-1） |

---

## 五、问题清单

> 无 P1（阻断）问题。P2 共 2 项（R9-1、R9-2），P3 共 4 项（R9-3~R9-6）。

### R9-1（P2，应修）detached 提交后外部在提交顶端建分支并切过去，撤销会把符号 HEAD 改写成游离 OID，撤销未生效且条目被消耗

- **位置**：`src-tauri/src/ops.rs:682-690`（`read_ref_oid` 用 `rev-parse --verify <ref>`，对 `"HEAD"` 会解引用符号 HEAD）、`ops.rs:712-718`（`check_snapshot_cas`）、`ops.rs:724-737`（`apply_snapshot_undo` 对 `"HEAD"` 无条件 `update-ref --no-deref HEAD <old> <new>`）、`ops.rs:815-822, 859-867`（预检通过后执行并出栈；kind=`commit` 不走 `ops.rs:826-856` 的 `HEAD_DRIFTED` 校验）。
- **问题描述**：detached 提交登记的撤销条目为 `RefSnapshot { ref_full_name: "HEAD", old_oid: OLD, new_oid: NEW }`。若用户在外部执行 `git switch -c tmp`（新建分支指向 `NEW` 并切过去，这是「想保留游离提交」的最自然操作），此时 `HEAD` 是符号引用 `refs/heads/tmp`，其解析值仍为 `NEW`。撤销时 `check_snapshot_cas` 通过；`update-ref --no-deref HEAD OLD NEW` 按 git 语义直接覆盖符号引用，把 `.git/HEAD` 写成裸 `OLD`。
- **影响**：① 用户被静默从分支 `tmp` 脱离为游离 HEAD，回到旧提交；② 分支 `tmp` 仍停在新提交，所谓「撤销」并未撤销提交，但条目已出栈、前端 `opsNotice` 显示「已撤销：提交 …」、星轨同时出现 `tmp@NEW` 与游离 `HEAD@OLD`；③ 索引仍是提交后的树，相对 `OLD` 显示为已暂存改动。无提交/文件丢失（`NEW` 仍由 `tmp` 与 reflog 持有），但属于撤销语义错误 + 未经请求的 HEAD 类型改写。
- **复现 / 证据**：E1（临时仓库）：`after switch -c tmp: symbolic-ref=refs/heads/tmp HEAD=NEW tmp=NEW` → `update-ref --no-deref HEAD OLD NEW` `rc=0` → `symbolic-ref=DETACHED HEAD=OLD tmp=NEW`，`.git/HEAD` 为裸 OID。现有 r15 只覆盖「无外部变更」的 detached 撤销。
- **修复建议**：在 `undo_last_inner` 的 CAS 预检（或 `check_snapshot_cas`）中对 `snap.ref_full_name == "HEAD"` 增加「HEAD 仍为游离」校验：`git symbolic-ref -q HEAD` 必须失败（非 0）且 `rev-parse --verify HEAD == new_oid`，否则返回 `HEAD_DRIFTED`（沿用 switch 漂移策略保留栈顶，或按产品决定出栈但必须不改动任何引用）；同时补一条单测：detached 提交 → 外部 `git switch -c tmp` → `undo_last_inner` 返回 `HEAD_DRIFTED` 且 `HEAD`（仍为符号引用 `refs/heads/tmp`）、`tmp`、工作区均不变。附带可考虑：`cas_conflict_error` 对 `"HEAD"` 的文案目前落到「标签/引用在你操作后已被外部修改」，可顺手特化。

### R9-2（P2，应修）复选框「非乐观暂存」在失败时未回滚 DOM 勾选态，界面与 store 自相矛盾

- **位置**：`src/components/CommitWorkbench.vue:50-58`（`:checked="isStaged(e)"` + `@change="store.toggleStage(e.path)"`），`src/stores/graph.ts:1317-1340`（`toggleStage` 失败只写 `commitError`，状态不变）。
- **问题描述**：浏览器点击复选框时**先原生翻转** `el.checked` 再派发 `change`。Vue 3.5 在 `patchElement` 中对动态 prop 仅在 `next !== prev || key === "value"` 时调用 `hostPatchProp`（`node_modules/@vue/runtime-core/dist/runtime-core.cjs.js:6087-6091`）。`toggleStage` 失败后 `isStaged(e)` 与之前相同，`checked` prop 值 `false→false` 不被 patch，`disabled` 复位后用户可再次点击，而 `el.checked` 仍是翻转后的 `true`；行徽标、`stagedCount`、提交按钮却仍按未暂存计算。
- **影响**：任何暂存/取消暂存失败（真实可触发：其它 git 进程占用 `index.lock` → `INDEX_LOCKED`；文件在刷新间隙被删除/忽略 → `GIT_ERROR`）后，界面出现「勾选框已勾选但徽标写未暂存、底部说没有已暂存改动」的矛盾，误导用户以为已暂存。不涉及数据风险。PLAN F2 明确要求「后端失败时勾选框回到原状」，测试只断言了 store 字段，未覆盖 DOM，故 118 断言全绿仍漏过。
- **复现 / 证据**：E7 用真实 Vue 3.5.48 运行时的 `createRenderer` 记录 `patchProp` 调用：`busy` true→false 两次重渲染仅 patch `disabled`，`checked` 从未被 patch；配合编译产物（`CommitWorkbench.vue` 编译后该 input 为 `_createElementVNode("input", { checked: isStaged(e), disabled: busy.value, ... }, null, 40 /* PROPS */, _hoisted_17)`）可确认。复现步骤：打开有 1 个未暂存文件的工作台 → 外部进程持有 `.git/index.lock` → 点击该文件复选框 → 出现 `cw-error`（INDEX_LOCKED），但复选框保持勾选、徽标仍是「工作区:修改」、`已暂存 0`。
- **修复建议**：在模板改为 `@change="onToggle(e, $event)"`，由组件在 `await store.toggleStage(e.path)` 后**无论成败都显式回写** `(ev.target as HTMLInputElement).checked = isStaged(e)`（失败即还原，成功后与 store 一致）；或改用受控模式（`@click.prevent` 驱动 store，不让浏览器原生翻转）。并补一条可执行断言（组件级渲染后触发 change + 失败 mock，检查 `el.checked === false`）。

### R9-3（P3，建议）重新打开同一仓库会清空正在编辑的提交草稿

- **位置**：`src/stores/graph.ts:719-723`（`openRepo` 中 `if (prevRepoPath && !sameRepoPath(prevRepoPath, info.path)) { commitDrafts.set(...) }`，随后无条件 `commitMessage.value = commitDrafts.get(...) ?? ''`）。
- **问题描述**：通过顶栏「打开仓库」再次选择当前仓库（或路径输入框提交同一路径）时，`prevRepoPath` 与新 `info.path` 视为同仓 → 不保存旧草稿；`commitDrafts` 中也没有该仓的条目（草稿平时只在切仓时写入）→ `commitMessage.value` 被置空。草稿丢失，且不满足「按仓库路径保存、刷新不清空」的直觉。
- **影响**：仅草稿丢失（暂存状态不受影响），触发条件为「用户主动重开当前仓库」，不常见但可复现。
- **复现 / 证据**：代码路径如上；F3 只测了 A→B→A，未测 A→A。
- **修复建议**：改为仅在真正换仓时切换草稿：
  ```ts
  if (prevRepoPath && !sameRepoPath(prevRepoPath, info.path)) {
    commitDrafts.set(repoDraftKey(prevRepoPath), commitMessage.value)
    commitMessage.value = commitDrafts.get(repoDraftKey(info.path)) ?? ''
  } else if (!prevRepoPath) {
    commitMessage.value = ''
  }
  ```
  并在 F3 补一条 A→A 保留草稿断言。

### R9-4（P3，建议）4MiB 截断时 `stagedCount` 由被截断列表计算，可能误判「没有已暂存改动」而禁用提交

- **位置**：`src/stores/graph.ts:292`（`stagedCount = (worktreeChanges?.entries ?? []).filter(isStagedChange).length`）、`src/components/CommitWorkbench.vue:169-178`（`canCommit` 要求 `stagedCount > 0`、禁用原因「没有已暂存的改动」）、`CommitWorkbench.vue:139-141`（`stagedCount === 0` 时预览区显示「暂存区为空」）、`src-tauri/src/git_cli.rs:805-829`（截断时只返回已解析前缀）。
- **问题描述**：`entries` 是 `status --porcelain=v1 -z -uall` 输出前 4MiB 的完整记录；已暂存条目若排在截断点之后，前端 `stagedCount` 为 0，提交按钮被禁用、预览区称暂存区为空，即使索引确实有暂存内容（后端 `commit_worktree` 本身不受影响，`NOTHING_STAGED` 判定用 `git diff --cached --quiet`）。「全部暂存」走 `git add -A` 同样不受截断影响，但回到前端后仍可能因截断算得 `stagedCount=0` 而无法提交。
- **影响**：仅在 status 输出 >4MiB 且被截断点覆盖了全部已暂存条目的仓库出现（E4：已跟踪条目排在未跟踪之前，需约 >4MiB 的已跟踪改动记录排在目标条目之前，例如约 2.4 万个 173B 路径的已修改文件；或 13 万级短名未跟踪条目全部排在后面的情况不触发，因未跟踪在已跟踪之后）。界面已显示截断提示，但「暂存区为空 / 没有已暂存的改动」的提示与事实不符，且用户无法在应用内提交。
- **复现 / 证据**：代码路径 + E4 实测排序与体积（4000 条未跟踪 31B/条、已跟踪条目列首位）。
- **修复建议**：后端在 `WorktreeChanges`（或单独字段）附带由 `git diff --cached --numstat -z`/`diff --cached --quiet` 得出的 `stagedCount`（与列表截断解耦），前端 `stagedCount` 优先取该值（无该字段时回退现状）；或在 `truncated=true` 时把提交按钮的可用条件放宽为「`worktree.staged>0` 或 `stagedCount>0`」并同步预览区文案。

### R9-5（P3，建议）`AGENTS.md` 两处数字未随 M5 更新

- **位置**：`AGENTS.md:42`「当前生产包 gzip 后 JS 约 71.1KB」；`AGENTS.md:135`「lib.rs # Tauri Builder 注册 AppState、dialog 插件与 19 个 IPC 命令」。
- **问题描述**：实测 `npm run build` gzip JS 为 75.22 kB（`AGENTS.md:85` 自己也写 75.22 kB，同一文件前后矛盾）；`src-tauri/src/lib.rs:57-82` 的 `invoke_handler!` 实际注册 **25** 个命令（M5 新增 6 个：`get_worktree_changes`、`stage_paths`、`unstage_paths`、`stage_all`、`unstage_all`、`commit_worktree`），19 是 M5 之前的数量。
- **影响**：只影响文档可信度，后续维护者可能被误导。
- **证据**：4.1/4.3 实测与 `lib.rs:57-82` 逐项计数。
- **修复建议**：`AGENTS.md:42` 改为「约 75.2KB」或删去具体数字只保留「保持轻量」；`AGENTS.md:135` 改为「25 个 IPC 命令」。

### R9-6（P3，建议/交付核验）Release EXE 构建时间早于 `ops.rs` 最后修改与 M5 代码提交，无法证明与最终提交一致

- **位置**：`src-tauri/target/release/commitorbit.exe`（14,320,128 B，mtime `2026-12-31 16:33:59`）；`src-tauri/src/ops.rs` mtime `16:37:18`；M5 代码提交 `52569ea`/`901ef19` 时间 `16:38:05`。相关宣称：`AGENTS.md:110`「Release EXE 已重建（16:33，约 14.32MB）」、`AGENTS.md:311`「后续改动仍需保持『EXE 晚于最后一次代码提交』」、`docs/TEST_REPORT.md:40`。
- **问题描述**：12 个代码/测试/配置文件（`lib.rs`、`git_cli.rs`、`ipc_tests.rs`、`types.ts`、`commit.ts`、`git.ts`、`graph.ts`、`CommitWorkbench.vue`、`App.vue`、`test-regression.mjs`、`package.json`、`test-m5.mjs`）mtime 均早于 16:33:59（4 个文档文件在其后属正常），唯独代码文件 `ops.rs` 在 EXE 构建后 3 分 19 秒又被修改。该修改很可能只是 `#[cfg(test)]` 单测补充（不进入 Release 二进制），但无法从产物侧证实；EXE 内可 grep 到 `commit_worktree`/`stage_paths`/`headUnborn`（Rust 侧 M5 已编入），前端资源为压缩内嵌无法明文核对。按项目自身交付规则，当前 EXE 不满足「晚于最后一次代码提交」的证据链。
- **影响**：交付可追溯性存疑；若 16:37 的 `ops.rs` 改动含非测试代码，则分发 EXE 与 HEAD 行为不一致。
- **证据**：mtime 对照（上文与 4.1）；`git log --format='%h %ci'`：`52569ea`/`901ef19` 均为 `2026-12-31 16:38:05 +0800`。
- **修复建议**：在 HEAD `0a0230c`（纯文档提交）上重新执行 `npm run exe:release`，并在 TEST_REPORT/AGENTS 更新构建时间与大小；或明确注明「EXE 构建于代码文件定稿后、提交前」。

---

## 六、观察项（无需改业务代码，仅供知悉）

- **O-1（存量文档矛盾）**：`docs/TEST_REPORT.md:65`「外部新提交推进后拒绝回退并保留栈顶」与实现及同文件 69/91/122 行「CAS 冲突并把过期条目出栈」矛盾；该句在 `6b8c709` 中已存在，非 M5 引入，建议顺手改为「拒绝回退并移出过期栈顶」。
- **O-2（压测门禁不可达 + 测试写法）**：`src/stores/graph.ts:85` 为 `ref<'local'>('local')`，全仓仅 `graph.ts:693` 赋值 `'local'`，不存在非 local 模式；`App.vue:203` 的 `v-else` 旧界面为死分支，`CommitWorkbench.vue:170` 的 `store.mode === 'local'` 恒真。`test-m5.mjs` 的 F6（第 593 行 `store.mode = 'mock'`）与 F8（第 797 行 `'benchmark'`）绕过类型强写非法字面量，`storeFixMode()`（第 862 行）为空函数；PLAN §5.3 #10「切回内置压测数据无提交入口」无法手工执行。属历史移除压测模式后的遗留防御代码，行为无害；若保留，建议在测试注释中写明「仅覆盖防御分支」。
- **O-3（UI 文案/行为）**：工作台选中时 `panelWide = widePanel || workbenchWide`（`App.vue:334-335`），顶栏按钮 `@click="widePanel = !widePanel"`、标签在「恢复窄栏 / 已自动加宽」间切换（`App.vue:80-81`），但点击「恢复窄栏」面板仍保持加宽，属无效果按钮。
- **O-4（键盘边界）**：`Ctrl+Enter` 仅绑定在 textarea（`CommitWorkbench.vue:128`），焦点在「提交标题联想」输入框时无效；该输入框只在 `change`（失焦/选中 datalist/回车）时才回写 `commitMessage`（`CommitWorkbench.vue:107-116, 208-217`），若直接点提交按钮，blur 先于 click 触发 `change`，实测语义正确。未处理 IME 组字中的 Ctrl+Enter（`ev.isComposing`），中文输入法下理论上有提前提交风险。
- **O-5（错误文案）**：`ops.rs:1349-1356` 所有非身份/非锁失败都加前缀「可能被仓库 hook 拒绝」，包括 E5 的 unmerged files（`stash pop` 冲突但无 `MERGE_HEAD` 时不会命中 `REPO_IN_MERGE_STATE`）；错误码 `COMMIT_FAILED` 且原样透传 stderr，行为诚实，仅前缀措辞略偏，可考虑改为「提交失败（可能是 hook 拒绝、未解决冲突或其它 Git 拒绝）」。
- **O-6（未合并条目展示）**：`src/core/commit.ts:12-14` `isStagedChange` 仅排除 `' '`/`'?'`/`'!'`，`UU`/`AA`/`DD` 等冲突条目会被显示为「已暂存」并计入 `stagedCount`。E6 实测：对 `UU` 点击取消暂存会 `restore --staged` 成 ` M`（保留冲突标记内容），重新勾选会 `git add` 标记为已解决，点提交会被 git 拒绝为 `COMMIT_FAILED`；无数据风险，仅展示与提示不够精确（M5 非目标不包含冲突解决）。
- **O-7（提交信息清洗语义）**：`git commit -F -` 默认 `cleanup=whitespace`（E2 实测）：`#` 行保留、CRLF 归一化为 LF、裁行首空行与行尾空白。故 R10/TEST_REPORT 的「多行信息逐字保留」严格说是「按 git whitespace 规则保留」；若用户自设 `commit.cleanup=strip`，仅含 `#` 注释行的信息会被 git 清成空并报 `Aborting commit due to empty commit message`，映射为 `COMMIT_FAILED` 而非 `EMPTY_MESSAGE`（仍不产生提交）。
- **O-8（格式化）**：`cargo fmt --check` 仍失败（6 文件 228 处 diff，其中 `ops.rs` 113 处含 M5 新增段），与 AGENTS「存量不整仓 fmt、新增代码风格与邻近代码一致」的既有策略一致，非本轮引入的新问题。
- **O-9（竞态防护正向确认与串行面）**：`ops.rs` 的 `op_lock` 覆盖 `undo_last`、`create_branch`、`switch_branch`、`create_tag` 与全部 M5 写命令（`ops.rs:901,1026,1044,1062,1117`），后端写操作严格串行；前端 `runUndoLast`/`runCreateBranch` 只检查 `opsBusy` 不检查 `commitBusy`，提交进行中仍可排入撤销/切分支请求，但会被后端 `op_lock` 排队在提交完成后执行，无交错破坏（仅可能产生「提交完成 → 立即执行先前点击的切分支/撤销」的延迟生效，属可接受的 UX 边界）。`toggleStage` 在途时 watcher 触发的 `loadWorktreeChanges` 由 `wtChangesSeq` 丢弃过期响应，未发现覆盖新状态的窗口。
- **O-10（无法复现的宣称，未验证）**：① Release 性能探针（打开 689ms、`get_worktree_changes` 69ms、`stage_paths` 784ms、`commit_worktree_inner` 965ms、`undo_last_inner` 248ms）——探针已移除，且 10 万提交仓构建成本高，本轮未复测；② Release EXE「6 秒启动烟雾未崩溃」——无 GUI 自动化，未执行；③ 远端 `6cca53d`/树 `7556d163` 与 4 个 M5 提交的远端映射——本轮禁网，未验证；④ `IDENTITY_MISSING` 错误码分支——未落单测，本轮也未构造清空 `GIT_CONFIG_GLOBAL`/`user.name/email` 的环境实测，仅代码走读确认三处特征匹配；⑤ `COMMIT_TIMEOUT` 60 秒超时映射——未真等 60 秒，仅代码走读确认 `TIMEOUT → COMMIT_TIMEOUT`（`ops.rs:1319-1327`）。
- **O-11（性能/重复请求钝感）**：`submitCommit` 成功路径与 `toggleStage`/`runStageAllOp` 成功后既有 `performRefresh` 触发的 `refreshSelectionDiffs → loadWorktreeChanges`，又显式再调一次 `loadWorktreeChanges`/`loadCommitPreview`，由序号去重但会多打一次 `get_worktree_changes` 与 `get_worktree_diff(staged)`（F4 断言 `fetchWorktreeChanges >= 2` 即由此）；对提交延迟（<1s 目标）影响很小，供后续精简。

---

## 七、验收结论

| 维度 | 结论 |
|---|---|
| 功能正确性（T1–T4、R1–R16） | ⚠️ 主路径全部正确（46/46 单测、6 个 IPC 注册、分支/unborn/detached 无外部变更/外部提交 CAS 冲突均实证通过）；**detached + 外部建分支场景撤销语义错误 → R9-1（P2）** |
| 安全边界 | ✅ 不 amend/`--no-verify`/force/`reset`（grep 实证）；`git commit -F -` 走 stdin；hooks 不跳过、失败透传 stderr 且仓库原样；路径先校验再放 `--` 且 `--literal-pathspecs`（R2/R6）；写命令均过 `with_open_session`（`SESSION_NOT_FOUND`，R16）；工作区文件字节/mtime 不变（R3/R12）；外部并发提交不压/不执行撤销（r13） |
| 前端交互（T5–T7、F1–F8） | ⚠️ 非乐观 store、草稿跨刷新保留、busy 串行、200 行折叠、datalist、预览、错误/成功条、`UNCOMMITTED` 选区保持均 ✅；**失败时复选框 DOM 不回原状 → R9-2（P2）**；重开同仓清草稿（R9-3）、截断时 `stagedCount` 误判（R9-4）、顶栏按钮无效（O-3）、标题框无 Ctrl+Enter（O-4） |
| 测试覆盖（T8–T10） | ✅ `cargo test --lib` 46 passed / 36.47s；`cargo clippy --all-targets -- -D warnings` 0 警告；`test:m5` 118 断言；`typecheck`/`test:layout`/`test:m2`/`test:m4`/`test:regression`/`build` 全绿；⚠️ F2 未覆盖 DOM 回滚、R15 未覆盖外部建分支、非 local 门禁用例不可达（O-2）；T10 性能探针与手工清单未验证（O-10） |
| 文档一致性（T11） | ⚠️ 主要数字（46 / 118 / 75.22 kB / 14,320,128 B）与实测一致；`AGENTS.md:42`、`:135` 未更新（R9-5）；TEST_REPORT:65 存量表述冲突（O-1）；EXE 时间链存疑（R9-6）；多份文档「独立复审待补」本轮完成 |
| 回归面 | ✅ `apply_snapshot_undo` 仅对精确 `"HEAD"` 放行 `--no-deref` 分支，其他 undo 路径（分支/标签/switch）行为逐字未变，`validate_internal_ref_name` 放宽不引入外部可控引用（条目只由后端内部创建）；`graph.ts` 的刷新/分区逻辑仅新增 `loadWorktreeChanges` 调用与草稿复位，未改 `addedIsPrefix`/游标/拓扑分支；test:m2（9 组）、test:regression（8 组）、test:layout 全绿 |
| 新增缺陷数 | **6 项：P1 0 / P2 2（R9-1、R9-2）/ P3 4（R9-3~R9-6）**；另有 O-1~O-11 观察项 |

**最终意见：第九轮复审不通过，需修复 R9-1（detached 撤销缺少「HEAD 仍为游离」校验，导致静默改写符号 HEAD 且撤销未生效）与 R9-2（复选框失败态 DOM 未回滚），建议同批处理 R9-3~R9-6 后进入第十轮复核。除上述问题外，M5 的安全底线、错误码映射、路径注入防护、会话守卫、提交撤销主路径与自动化基线均达到可交付水平，无需回退或重做。**
