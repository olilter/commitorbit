# CommitOrbit 第十轮代码复审报告

- **审查对象**：`E:\commitorbit`，`main` 分支 HEAD `988b57d`（`docs: record round9 fix commit and rebuilt exe`），其父 `484eaf8`（`fix(m5): close round9 review findings`）
- **审查范围**：`git diff 0a0230c..988b57d`（9 文件 +427/−52），即第九轮复审基线 `0a0230c` 之上的两个提交（`484eaf8` + `988b57d`）
- **上轮基线**：第九轮（M5）结论「不通过」——P1=0、P2=2（R9-1、R9-2）、P3=4（R9-3~R9-6）、观察项 O-1~O-11；本轮逐条核验 R9-1~R9-6 是否真正关闭，并对修复本身做边界再攻击与回归确认
- **审查方式**：只读复审。未修改/新增/删除仓库内任何被跟踪文件，未执行任何 `git add/commit/push/checkout/stash/reset`；`npm run build` 仅重写被 `.gitignore` 忽略的 `dist/`，`cargo test`/`clippy` 仅写入被忽略的 `src-tauri/target/`；所有临时脚本、临时 git 仓库与变异测试均在 `%TEMP%`（`/tmp`）执行并已删除；唯一一次 Release EXE 启动烟雾（7 秒后结束进程、无残留）不写仓库文件；未访问网络。审查开始与结束时 `git status --short` 均为空（`git status --porcelain | wc -l` = 0）
- **数据口径**：本报告全部数字均为本次亲自执行所得；无法复现的文档宣称（10 万仓 Release 性能探针、远端 push 映射、GUI 手动清单与截图）标注「未验证」

---

## 一、总体结论

**第十轮复审通过：第九轮 6 项问题（2 P2 + 4 P3）全部关闭，0 个新增待修缺陷（P1=0 / P2=0 / P3=0）；M5「星轨内提交工作台」可完全签收。**

- **R9-1 ✅ 已关闭**：`ops.rs` 在 CAS 预检（`undo_last_inner`，`ops.rs:839-855`）与执行前（`apply_snapshot_undo`，`ops.rs:736-748`）两处均校验「HEAD 仍为游离（`symbolic_head_ref` 为 None）」，命中则返回 `HEAD_DRIFTED`、**保留栈顶**、不改动任何引用；新增真实单测 `r17_...`（`ops.rs:2272`）通过。独立实验确认：`git symbolic-ref -q HEAD` 在游离时 rc=1、挂分支时 rc=0 输出 `refs/heads/tmp`（`pack-refs --all` 后不变、reftable 仓库同样成立）；**未加防护的 `update-ref --no-deref` 仍会把 `.git/HEAD` 写成裸 OID**（证明 r17 非空转、防护必要）；符号 HEAD 指向 unborn 分支时走既有 `CAS_CONFLICT` 出栈路径、仓库零改动；其它 `kind`（switch/ref-update）快照从不使用 `"HEAD"` 作为 `ref_full_name`，不受连带影响。
- **R9-2 ✅ 已关闭**：`CommitWorkbench.vue:57` 改为 `@change="onToggle(e, $event)"`，`onToggle`（`:229-234`）在 `await store.toggleStage()` 后按 store 当前条目显式回写 `el.checked`；`toggleStage` 内部 catch 全部异常并返回布尔（不抛出），故成功/失败/忙时早退三条路径都会回写。**变异测试实证 F9 非空转**：把模板还原成旧写法或仅删掉 `el.checked` 回写一行，`test:m5` 均恰好在 F9 断言失败（`checked=true`），其余 135 项通过。
- **R9-3 ✅ 已关闭**：`graph.ts:725-731` 仅在真正换仓时保存/恢复草稿、首次打开才清空，A→A 保留正在编辑的 `commitMessage`；F3 新增断言通过，**变异回旧逻辑后该断言失败**（实际被清成上一版草稿）。
- **R9-4 ✅ 已关闭**：后端 `WorktreeChanges.staged_count`（`git_cli.rs:103`，`#[serde(rename_all = "camelCase")]` → 前端 `stagedCount`，已核对字段名大小写一致）在 `out.capped` 时由 `git diff --cached --name-only -z -M` 精确统计（`git_cli.rs:819-829, 843-848`）；前端 `stagedCount` 优先取该值、缺失才回退 entries（`graph.ts:292-299`）。独立计数对比：`D + A + R` 三种暂存形态 status 已暂存条目 3 = `diff --cached --name-only -z -M` 3（`-z` 下重命名只输出新名）；`diff.renames=false` 仍 3；`UU` 冲突 1=1；unborn 1=1；`git add -N` 0=0。Rust 新增截断单测与 F10 均通过，**变异为按 entries 统计后 F10 恰有 4 条断言失败**。
- **R9-5 ✅ 已关闭**：`AGENTS.md:42/85` 改为 75.25KB/kB（实测 `npm run build` gzip **75.25 kB**），`AGENTS.md:136` 改为 25 个 IPC 命令（`lib.rs` `generate_handler!` 实数 25 项）；全文 grep 已无 `46 项/118/75.22/71.1/19 个 IPC/14,320,128/16:33` 等旧数字，Rust 48 项、`test:m5` 136 断言与实测一致。
- **R9-6 ✅ 已关闭**：`src-tauri/target/release/commitorbit.exe` = **14,325,760 字节**，mtime `2026-12-31 17:27:28.677`；晚于最后一次代码提交 `484eaf8`（`17:24:06`）3 分 22 秒，晚于全部源码/测试/配置的最新 mtime（`ops.rs` `17:12:39`）约 15 分钟（其后仅 3 个文档文件 `17:27:34-35` 更新）。EXE 内可检出本轮新增的 Rust 文案「当前 HEAD 已不再游离」「当前 HEAD 已指向分支」「HEAD 已不在待撤销的游离提交上」以及结构字段名 `stagedCount`——修复确已编入产物。一次 7 秒启动烟雾：进程存活、工作集 27.7MB、强杀后无残留、仓库仍干净。`docs/TEST_REPORT.md:40`、`AGENTS.md:114`、`README.md:130` 已记录新 EXE 时间/体积。
- **回归面全绿**：`cargo test --lib` **48 passed / 0 failed**（32.37s）；`cargo clippy --all-targets -- -D warnings` 0 警告；`test:m5` **136 断言**；`typecheck` / `build` / `test:layout` / `test:m2`（9 组）/ `test:m4`（11 项）/ `test:regression`（8 组）全绿。撤销仍只用 `update-ref`/`--no-deref`，无 `reset`/`amend`/`--no-verify`/force 新增；`SESSION_NOT_FOUND` 守卫与 `op_lock` 未变；既有 46 项单测原样保留。
- **另有 5 条观察项**（O-R10-1~O-R10-5：1 条文档引用小瑕、2 条极窄边界/残余竞态、1 条报告归档、1 条继承观察项状态汇总），均无需改业务代码，不阻断签收。

---

## 二、本轮变更范围

```
git diff --stat 0a0230c..988b57d   （9 files changed, 427 insertions(+), 52 deletions(-)）
 AGENTS.md                          |  32 ++++---   （数字 48/136/75.25/25 IPC、第九轮修复记录、§8.17 新增 3 条契约）
 README.md                          |  15 +--     （48/136/75.25 kB、R1–R17/F9/F10、第九轮修复摘要）
 docs/TEST_REPORT.md                |  49 ++++---  （R17、截断 stagedCount 单测、F9/F9b/F10、EXE 14,325,760 B/17:27、O-1 表述修正）
 scripts/test-m5.mjs                | 187 ++++++++-  （F9/F9b 自定义渲染器挂载、F10 截断计数、F3 A→A、harness 补 stagedCount）
 src-tauri/src/git_cli.rs           |  64 ++++++   （staged_count 字段、is_staged_entry/count_staged_files、截断计数单测）
 src-tauri/src/ops.rs               |  98 +++++++-  （symbolic_head_ref、cas_conflict_error HEAD 文案、apply/预检双校验、r17 单测）
 src/components/CommitWorkbench.vue |  14 +-     （onToggle 显式回写 el.checked）
 src/core/types.ts                  |   5 +       （WorktreeChanges.stagedCount?）
 src/stores/graph.ts                |  15 +-     （stagedCount 优先后端值；openRepo 仅换仓才换草稿）
```

**后端概述**：`git_cli.rs` 给 `WorktreeChanges` 增加 `staged_count: usize`；新增 `is_staged_entry`（与前端 `isStagedChange` 同口径：`X != ' ' / '?' / '!'`）与 `count_staged_files`（`git diff --cached --name-only -z -M`，8MiB 上限、`GIT_DEFAULT_TIMEOUT` 45s，失败/超时返回 `None`）；`worktree_changes_with_limit` 仅在 `out.capped` 时改用该精确计数，否则直接数 entries。`ops.rs` 新增 `symbolic_head_ref`（`git symbolic-ref -q HEAD`，非 0 或空返回 `None`）；`cas_conflict_error` 对 `"HEAD"` 特化文案；`apply_snapshot_undo` 对 `"HEAD"` 快照在执行 `update-ref --no-deref HEAD <old> <new>` 前先拒绝符号 HEAD（`HEAD_DRIFTED`）；`undo_last_inner` 的 CAS 预检循环对 `"HEAD"` 快照增加「符号 HEAD 且解析值等于 new_oid → `HEAD_DRIFTED` 并保留栈顶」。新增单测 `r17_commit_undo_detached_rejected_when_head_attached_to_new_branch`。

**前端概述**：`CommitWorkbench.vue` 复选框改为 `@change="onToggle(e, $event)"`，`onToggle` 在 `toggleStage` 结束后按 store 当前条目写回 `el.checked`；`graph.ts` 的 `stagedCount` 优先取 `worktreeChanges.stagedCount`（number 类型才用），缺失回退按 entries 统计；`openRepo` 仅在 `prevRepoPath && !sameRepoPath(...)` 时保存旧草稿并加载新草稿、`!prevRepoPath` 时清空，A→A 保留。`test-m5.mjs` 新增极简自定义渲染器（`createMiniRenderer`/`mountWorkbench`）挂载真实 SFC 验证 F9/F9b，F10 验证截断计数解耦与回退，F3 补 A→A 断言。

---

## 三、R9-1~R9-6 逐项关闭核验表

| 编号 | 第九轮问题 | 修复位置（文件:行号） | 独立验证证据 | 结论 |
|---|---|---|---|---|
| **R9-1**（P2） | detached 提交后外部 `git switch -c tmp`，撤销时 `update-ref --no-deref HEAD` 把符号 HEAD 静默改写成游离 OID，`tmp` 仍停在新提交但条目出栈、UI 报「已撤销」 | `ops.rs:448-456`（`symbolic_head_ref`）、`ops.rs:703-705`（`"HEAD"` 文案特化）、`ops.rs:736-748`（apply 前校验，非 CAS 类错误不触发 `remove_undo_entry`，见 `ops.rs:901-906`）、`ops.rs:839-855`（CAS 预检校验并保留栈顶）、`ops.rs:2272+`（r17 单测） | ① `cargo test --lib`：`r17_commit_undo_detached_rejected_when_head_attached_to_new_branch ... ok`（48 passed / 0 failed）；r17 真实驱动 `commit_worktree_inner` → `git switch -c tmp` → `undo_last_inner`，断言 `HEAD_DRIFTED`、`undo_len==1`、`.git/HEAD` 文件逐字节不变、`symbolic-ref==refs/heads/tmp`、`tmp`/`main` 未动、暂存区为空、工作区内容不变；再 `switch --detach` 重试成功且 `tmp` 不动。② 独立实验 E1（见 4.2）：游离 rc=1；`switch -c tmp` / `pack-refs --all` 后 rc=0 输出 `refs/heads/tmp`；**不设防的 `update-ref --no-deref HEAD OLD NEW` 实测仍把 `.git/HEAD` 改成裸 OID（`symbolic-ref` 变为 rc=1）** → r17 若跑在旧代码上必败，非空转；`checkout --orphan`（unborn 符号 HEAD）rc=0 且 `rev-parse --verify HEAD` 失败 → 预检 `read_ref_oid` 返回 `None != new_oid`，走既有 `CAS_CONFLICT` 出栈、零改动；reftable 仓库同套语义成立。③ 其它 `kind`：`create_branch_inner`/`switch_branch_inner`/`create_tag_inner` 只生成 `refs/heads/*`、`refs/tags/*` 快照（`ops.rs:534-545, 605-620, 646-660`），`"HEAD"` 仅由 `commit_worktree_inner` 的游离提交产生，新增校验不会连带影响。④ 漂移拒绝后条目保留在栈顶（`undo_last_inner` 仅在 `CAS_CONFLICT` 时出栈），前端 `runUndoLast` catch 分支 `refreshUndoStack()` 仍显示该条，可重试 | ✅ **已关闭** |
| **R9-2**（P2） | 复选框 `:checked` + `@change` 非乐观失败时 Vue 不 patch 未变化 prop，DOM 保留翻转后的勾选态，与 store/徽标/按钮矛盾 | `CommitWorkbench.vue:57`（`@change="onToggle(e, $event)"`）、`CommitWorkbench.vue:229-234`（`onToggle` 回写 `el.checked`）、`test-m5.mjs:967-1016`（F9/F9b） | ① F9 用真实 SFC + 真实 Vue 3.5.48 自定义渲染器挂载，模拟「先翻转 `checked=true` 再派发 change」，`onStage` 抛 `INDEX_LOCKED` → 断言 `cb.checked === false`、`commitError` 含原因、store 仍未暂存、徽标仍为未暂存；F9b 成功路径 `stagedCount===1` 且 `cb.checked===true`。② **变异测试**（4.2 E3）：模板还原为旧 `@change="store.toggleStage(e.path)"` → `test:m5` 恰 1 条失败「F9 后端失败后勾选框 DOM 必须回滚为未勾选，实际 checked=true」；保留 handler 仅删 `el.checked = ...` 一行 → 同一断言失败。证明 F9 非空转且真正锁定修复点。③ 三路径核对：成功（Vue 先按新 prop patch 为 true，`onToggle` 再写 true）、失败（`toggleStage` catch 后返回 false，`onToggle` 写回 false）、忙时早退（`toggleStage` 返回 false，写回 store 真值）；`toggleStage` 内部 catch 全部异常不会 reject，故 `el.checked` 回写必执行。④ 快速连点：`opsBusy` 同步置位，第二次 change 被早退分支按 store 真值回写，待第一次结束再收敛一致（无中间矛盾态）；「全部暂存 / 全部取消暂存」不经过复选框原生翻转，成功后整表由后端 `UpdateResult.changes` 替换、失败不改列表，天然一致。⑤ 无新增 Vue 警告（`el.checked` 为原生属性赋值），`aria-label`/`title`/`disabled` 不变，SSR 输出与 F8 全绿 | ✅ **已关闭** |
| **R9-3**（P3） | 重开同一仓库（A→A）清空提交草稿 | `graph.ts:725-731`、`test-m5.mjs:567-570`（F3 新增断言） | F3：`commitMessage = 'feat: 重开同仓仍保留的草稿'` → `openRepo(REPO)` 后仍相等，通过；**变异还原第九轮旧逻辑 → 断言失败**（实际变为上一版 `'feat: 草稿标题\n\n正文第二行'`），证明断言有效。逻辑穷举：`prevRepoPath` 为空（首次）→ 清空；非同仓 → 存旧取新；同仓 → 不触碰。`prevRepoPath` 取自 `repoInfo.value?.path`（`:689`），换仓保存/恢复语义与切仓路径一致 | ✅ **已关闭** |
| **R9-4**（P3） | 4MiB 截断时 `stagedCount` 取自被截断列表，可能误判无暂存而禁用提交 | `git_cli.rs:103`（`staged_count`，camelCase 序列化 → `stagedCount`）、`git_cli.rs:812-848`（`is_staged_entry`/`count_staged_files`/截断分支）、`graph.ts:292-299`、`types.ts:115`、`git_cli.rs:1606+`（截断单测）、`test-m5.mjs:1018-1044`（F10） | ① 字段名核对：`WorktreeChanges` 带 `#[serde(rename_all = "camelCase")]`（`git_cli.rs:94-95`），`staged_count` → `stagedCount`，与前端取值键一致（避免「后端加了但名字对不上、仅测试 mock 生效」的假修复）。② 计数语义独立实验 E2：`R  renamed`（`-z` 下只输出新名 `renamed.txt`）+ `A  new.txt` + `D  b.txt` = 3，与 status 已暂存条目 3 一致；`-c diff.renames=false` 因显式 `-M` 仍 3；`UU` 冲突 1=1；unborn 暂存 1=1；`git add -N`（status ` A` 非暂存）0=0。③ Rust 单测 `worktree_changes_truncated_staged_count_is_decoupled_from_entries`：完整 2 项；注入 10B 上限 entries 仅 1 条但 `staged_count=2`；2B 上限 entries 空仍 `staged_count=2`；均通过。④ F10：`truncated=true, entries=[?? u.txt], stagedCount=2` → 头部/预览显示 2、提交按钮可用、不显示「暂存区为空」、截断提示仍在；缺字段时回退 1；**变异为按 entries 统计 → 4 条断言失败**（`stagedCount 实际 0`、按钮 `disabled`、头部计数、误报暂存区为空），证明 F10 有效 | ✅ **已关闭** |
| **R9-5**（P3） | `AGENTS.md` 两处旧数字（gzip 71.1KB、19 个 IPC） | `AGENTS.md:42, 85, 136`；连带 `AGENTS.md:4, 73, 86, 107-114, 316-318, 347, 351`、`README.md:97, 116, 126-130, 149`、`docs/TEST_REPORT.md` 全表 | 实测 `npm run build`：`index-JHQz4YxS.js 209.10 kB → gzip 75.25 kB`、worker 11.21 kB、CSS gzip 7.00 kB；`lib.rs` 注册命令逐项计数 = **25**（`graph` 4 + `git_cli` 8 + `ops` 10 + `attribution` 2 + `watcher` 1）；`cargo test --lib` 48 passed；`test:m5` 136 断言。对 `AGENTS/README/TEST_REPORT` grep `46 项|118|75.22|71.1|19 个 IPC|14,320,128|16:33` 结果为空；PLAN 中 `R1–R16/F1–F8` 属冻结设计书原文（见 O-R10-1） | ✅ **已关闭** |
| **R9-6**（P3） | Release EXE 构建时间早于 `ops.rs` 最终修改与 M5 提交，无法证明与 HEAD 一致 | `src-tauri/target/release/commitorbit.exe`（未跟踪产物）；文档 `TEST_REPORT.md:40`、`AGENTS.md:114`、`README.md:130`；`package.json` 的 `exe:release` = `tauri build --no-bundle`（`beforeBuildCommand` 先 `npm run build`） | ① 时间链：EXE mtime `2026-12-31 17:27:28.677`；代码/测试/配置最新 mtime `src-tauri/src/ops.rs 17:12:39`（其后依次 `test-m5.mjs 17:11:39`、`CommitWorkbench.vue 17:10:55`、`graph.ts 17:10:54`、`types.ts 17:10:53`、`git_cli.rs 17:10:49`，其余均 ≤16:29），其后只有 `AGENTS/README/TEST_REPORT`（17:27:34-35，纯文档）→ **EXE 晚于所有源码/测试/配置**；EXE 也晚于最后一次代码提交 `484eaf8`（17:24:06），仅早于纯文档提交 `988b57d`（17:27:37）。② 体积 14,325,760 字节 = 文档值。③ 内容证据：`grep -a -F` 在 EXE 中检出本轮新增文案「当前 HEAD 已不再游离」「当前 HEAD 已指向分支」「HEAD 已不在待撤销的游离提交上」与 camelCase 字段名 `stagedCount`（前端 JS 为压缩内嵌，`cw-*`/`onToggle` 等明文不可检，与第九轮结论一致，靠 mtime 链兜底）。④ 启动烟雾：`Start-Process` 启动 7 秒后仍存活（WorkingSet 27.7MB），`Stop-Process -Force` 后 `commitorbit` 残留进程 0、仓库 `git status` 仍为空、EXE mtime 未变。⑤ 文档已记录 17:27 / 14,325,760 字节 | ✅ **已关闭** |

---

## 四、独立验证结果

### 4.1 命令复跑（均为本次真实输出）

| 检查项 | 命令 | 实测结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 退出码 0（2.7s） |
| 生产构建 | `npm run build` | 通过，1.33s；`dist/index-JHQz4YxS.js` 209.10 kB → **gzip 75.25 kB**；`conflict.worker` 11.21 kB；CSS 37.27 kB → gzip 7.00 kB（与 TEST_REPORT:36、AGENTS:42/85 一致） |
| 布局基准 | `npm run test:layout` | `count=150000`、`layoutMs=182.9`、`append50kMs=368.3`、`topologyViolations=0`、`oldNodesMovedAfterAppend=0`、`maxLane=16`（文档 206.2ms/369ms 为机器波动，阈值 2000/3000ms 未破） |
| M2 回归 | `npm run test:m2` | `ok:true`，9 组：strict-topology、virtual-nodes、zero-screen-shift、lane-hints、drag-offsets、linear-range、branch-switch-lanes、orbit-camera-framing、diff-hunks |
| M4 回归 | `npm run test:m4` | `{"ok":true,"suite":"test:m4","cases":11}` |
| 回归测试 | `npm run test:regression` | `ok:true`，8 组；`headPage=2000 条, 载荷=314.0 KiB, performRefresh=172.7 ms / 156.4 ms`（文档 157~171ms，同量级） |
| M5 回归 | `npm run test:m5` | `{"ok":true,"suite":"test:m5","assertions":136}`（1.87s；较第九轮 118 增加 18 条：F3 A→A 1 条 + F9 6 条 + F9b 4 条 + F10 7 条） |
| Rust 单测 | `cargo test --lib --manifest-path src-tauri/Cargo.toml` | **48 passed; 0 failed**，`finished in 32.37s`，退出码 0（较第九轮 46 增加 2 项：`r17_commit_undo_detached_rejected_when_head_attached_to_new_branch`、`worktree_changes_truncated_staged_count_is_decoupled_from_entries`；`git_cli` 原有 2 项断言亦追加 `staged_count` 校验） |
| 静态检查 | `cargo clippy --all-targets -- -D warnings` | 退出码 0，0 警告（增量缓存命中 `Finished in 0.49s`，源码 mtime 未变故缓存有效） |
| 格式化 | `cargo fmt --check` | 仍失败：`Diff in` 计数 235（第九轮 228，+7 来自本轮新增代码），与「存量不整仓 fmt」策略一致（O-8） |
| Release 产物 | `stat` / `grep -a` / 7s 烟雾 | 14,325,760 B，mtime `2026-12-31 17:27:28.677`；sha256 前缀 `c857ca0169c5156d80a3a504`；新增文案与 `stagedCount` 可检出；7s 存活、强杀后 0 残留 |
| 仓库状态 | `git status --short` / `--porcelain` | 开始与结束均为空（0 行）；`git rev-parse HEAD` = `988b57d5346445e93b7c01c86cd4ece4bcdee46d` |

### 4.2 边界实验与变异测试（全部在 `%TEMP%` 一次性目录执行，已删除）

| 实验 | 场景 | 真实输出摘要 | 结论 |
|---|---|---|---|
| **E1**（R9-1 原语与攻击复现） | 临时仓：`init` → 游离 → 提交 `NEW`；依次检查 `symbolic-ref -q HEAD`、`switch -c tmp`、`pack-refs --all`、未加防护的 `update-ref --no-deref HEAD OLD NEW`、回游离重试、`checkout --orphan foo`；另建 `--ref-format=reftable` 仓重复 | 游离：`rc=1 out=[]`；`switch -c tmp`：`rc=0 out=[refs/heads/tmp]` 且 `HEAD=tmp=NEW`；`pack-refs` 后仍 `rc=0 refs/heads/tmp`；**未防护 `update-ref --no-deref`：rc=0 后 `.git/HEAD` 为裸 OID、`symbolic-ref` rc=1、`tmp` 仍 NEW**；回游离后撤销 `rc=0 HEAD=OLD tmp=NEW`；orphan：`symbolic-ref rc=0 refs/heads/foo`、`rev-parse --verify HEAD rc=128`；reftable：游离 rc=1 / 挂分支 rc=0 `refs/heads/tmp` / 游离撤销 rc=0 | 修复所依赖的判定原语在普通、packed-refs、reftable、unborn 四类仓库均成立；攻击在 git 层仍可复现 → 证明 r17 非空转；修复后挂分支一律 `HEAD_DRIFTED`、unborn 走 `CAS_CONFLICT`，两类均零改动 |
| **E2**（R9-4 计数口径） | 临时仓：`git mv` 重命名 + `git add` 新文件 + `git rm` 删除 + 未暂存修改 + 未跟踪 + 忽略；另测冲突 `UU`、unborn、`git add -N`、`-c diff.renames=false` | `diff --cached --name-only -z -M` 输出 `b.txt\0new.txt\0renamed.txt\0` = 3，与 status 已暂存条目（`D  b.txt` / `A  new.txt` / `R  renamed.txt`）3 一致；`diff.renames=false` 仍 3；`UU f.txt` → 1；unborn → 1；intent-to-add（status ` A`）→ 0 | 截断分支的 `staged_count` 与正常分支的 `is_staged_entry` 计数在各类 XY 形态下同口径，不会在截断时偏高/偏低 |
| **E3**（变异测试，验证新测试非空转） | 将 `scripts/test-m5.mjs` 拷贝至 `/tmp/r10-mut`，注入两处可切换变异：① 组件层：旧 `@change`、或仅删 `el.checked = ...` 回写；② store 层：`openRepo` 还原第九轮逻辑、`stagedCount` 改为只按 entries 统计；基线/各变异分别运行 | 基线 `{"ok":true,"assertions":136}`；`MUT=revert`：`FAILED: 1 assertion(s) failed, 135 passed`（恰 F9「实际 checked=true」）；`MUT=nowriteback`：同一 F9 断言失败；`MUTG=draft`：`FAILED: 1`（恰 F3「重开同一仓库应保留草稿」）；`MUTG=staged`：`FAILED: 4`（全为 F10） | F9/F9b、F3 新断言、F10 均真实锁定各自修复点，不存在「只断言 mock 调用」「只断言 store 字段」的空转；Rust 侧 r17 的非空转由 E1 的未防护攻击输出佐证 |
| **E4**（EXE 产物核对） | `stat` + `find -printf` 全源码 mtime + `grep -a -F` 新字符串 + 7 秒启动烟雾 | 见 4.1 与 R9-6 行 | EXE 与 HEAD 行为一致，满足项目「EXE 晚于最后一次代码提交」证据链 |

### 4.3 文档数字逐项比对

| 文档声明 | 来源 | 实测 | 一致 |
|---|---|---|---|
| Rust 单测 48 项（M5 新增 19 项：R1–R17 共 18 + 截断 `stagedCount` 1） | AGENTS:4/86/110、README:116/129、TEST_REPORT:15/37/173 | 48 passed（46→48，+2） | ✅ |
| `test:m5` 136 断言 | AGENTS:4/73/110、README:97/108/129、TEST_REPORT:17/35/175 | 136 | ✅ |
| gzip JS 75.25 kB、worker 11.21 kB、CSS gzip 7.00 kB、`index-*.js` 209.10 kB | AGENTS:42/85、TEST_REPORT:36 | 75.25 / 11.21 / 7.00 / 209.10 kB | ✅ |
| 25 个 IPC 命令（含 M5 +6） | AGENTS:108/136 | `lib.rs` 注册 25 | ✅ |
| Release EXE 14,325,760 B、17:27 构建、晚于 `484eaf8` 与全部源码 | TEST_REPORT:40、AGENTS:110/114、README:130 | 一致（17:27:28.677） | ✅ |
| 第九轮 R9-1~R9-6 全部修复、O-1 表述修正 | TEST_REPORT:3/6/65、AGENTS:4/114、README:130 | 与代码一致 | ✅ |
| `test:layout` count=150,000、拓扑 0、位移 0、maxLane=16、耗时 206.2/369ms | TEST_REPORT:31 | 一致；耗时 182.9/368.3ms（波动） | ✅ |
| `test:regression` 8 组、314.0 KiB、157~171ms | TEST_REPORT:34 | 8 组、314.0 KiB、172.7/156.4ms（较上界高 1.7ms，负载波动） | ✅ |
| `cargo test --lib` 约 34s | TEST_REPORT:37 | 32.37s | ✅ |
| 10 万仓 Release 性能探针（689/69/784/965/248ms） | AGENTS:111、TEST_REPORT:57 | 探针已移除，未复测 | 未验证 |
| 远端 `main` 头 `6cca53d`、树 `7556d163` | AGENTS:347 | 禁网，未验证 | 未验证 |
| 手工验收清单 #10「切回压测数据无提交入口」 | TEST_REPORT:124 | 产品 `mode` 恒 `'local'`（O-2 继承） | ⚠️ 继承观察 |

---

## 五、本轮新发现问题清单

**0 个新增待修缺陷（P1=0 / P2=0 / P3=0）。**

对 `0a0230c..988b57d` 全量 diff 逐行审阅（Rust 守卫、Serde 字段名、前端回写时序、`openRepo` 分支穷举、`count_staged_files` 口径与失败回退、新增测试有效性、文档数字）未发现修复引入的新功能/安全/回归缺陷。审阅中考虑的 4 个候选点经实验与影响评估后均降级为观察项（见第六节 O-R10-1~O-R10-4）。

---

## 六、观察项（无需改业务代码，仅供知悉）

- **O-R10-1（文档引用小瑕，本轮新增）**：`AGENTS.md:351` 改写为「接口、错误码、Undo 记录与测试点（R1–R17 / F1–F10）以 `docs/PLAN-M5-COMMIT.md` 为准」，但 PLAN 是冻结的设计任务书（`docs/PLAN-M5-COMMIT.md` 自身注明「保留为 M5 设计契约与测试点基线」），只定义了 R1–R16 / F1–F8，不含 R17、游离撤销 `HEAD_DRIFTED` 语义、`stagedCount` 字段与 F9/F10。实际权威记录在 `TEST_REPORT.md` §5.1/5.2 与 `AGENTS.md` §8.17。建议下次动文档时改为「设计基线以 PLAN 为准，R17/F9/F10 与第九轮修复契约见 TEST_REPORT §5.1/5.2 与本节第 17 条」。纯表述问题，不影响功能与签收。
- **O-R10-2（R9-1 修复的两处窄边界，本轮新增）**：① `symbolic_head_ref`（`ops.rs:448-456`）在 `git symbolic-ref` 启动失败/超时等 `Err` 情形下与「游离（rc=1）」同样返回 `None`（fail-open），若恰在 git 异常而 `update-ref` 可用时仍可能走 `--no-deref`；实际两者同一 git 二进制、同一仓库，触发概率可忽略。② `apply_snapshot_undo` 内 `symbolic-ref` 与 `update-ref` 两次 spawn 之间仍存在微秒级 TOCTOU 窗口（已由第九轮的「预检→执行」长窗口缩短到该窗口；Git 无「仅当 HEAD 为非符号引用才 update-ref」的原生原子选项，属可接受残余）。后续如需彻底收敛，可让 `symbolic_head_ref` 返回 `Result<Option<String>>` 并在 `Err` 时保守中止。
- **O-R10-3（`count_staged_files` 的极端回退，本轮新增）**：`git_cli.rs:819-829` 使用 8MiB 上限与 45s 超时，输出超限或超时返回 `None` → 回退 `entries_staged`（即退回第九轮行为）。需暂存文件名总长 >8MiB（约 30 万+ 文件）或 diff 超 45s 才触发，实际不可达；此时仍优于/等于旧行为，不构成缺陷。
- **O-R10-4（报告归档，本轮新增）**：`docs/reviews/` 仍只有 `round1.md`~`round8.md`；`README.md:128` 写「八轮独立代码复审报告原文（round1.md ~ round8.md）」，而 `TEST_REPORT.md` 已改为「九轮代码审查闭环记录」并在第九轮行注明「报告由用户提供（未落盘 `round9.md`）」。两份文档口径略不一致；本轮只读不落盘，若后续需要仓库内归档，可由维护者补 `round9.md`/`round10.md`。
- **O-R10-5（继承第九轮观察项状态）**：
  - **O-1 已修**：`TEST_REPORT.md:65` 改为「外部新提交推进后拒绝回退并将过期条目移出栈顶（仓库保持原样）」，与实现及同文其余表述一致。
  - **O-2 仍在**：`mode` 恒 `'local'`，`App.vue` 旧 `v-else` 为死分支，`test-m5.mjs` 的 F6/F8 仍以非法字面量强写 `mode`（仅覆盖防御分支）；无行为影响。
  - **O-3 仍在**：工作台选中时顶栏「恢复窄栏」按钮仍无实际效果（`panelWide = widePanel || workbenchWide`）。
  - **O-4 仍在**：`Ctrl+Enter` 仅绑定 textarea，未判 `ev.isComposing`。
  - **O-5 仍在**：`ops.rs:1349-1356` 非身份/非锁失败统一加「可能被仓库 hook 拒绝」前缀（unmerged files 等措辞略偏，错误码与 stderr 透传诚实）。
  - **O-6 仍在**：`UU/AA/DD` 冲突条目仍按「已暂存」展示并计入 `stagedCount`（E2 实测 `diff --cached` 亦计 1，前后端口径一致）。
  - **O-7 仍在**：`git commit -F -` 默认 `cleanup=whitespace`。
  - **O-8 演变**：`cargo fmt --check` 由 228 处增至 235 处（+7 来自本轮新增代码），仍符合「存量不整仓 fmt、新增与邻近风格一致」策略。
  - **O-9 不变**：`op_lock` 串行覆盖所有写命令，`undo_last` 仍 `require_open_session` + `op_lock`。
  - **O-10 未验证项不变**：10 万仓性能探针（已移除）、远端 `6cca53d`/`7556d163` 映射（禁网）、`IDENTITY_MISSING` 手工环境、`COMMIT_TIMEOUT` 60s；另 GUI 交互截图仍待补。
  - **O-11 不变**：提交/暂存成功后既有 `performRefresh` 触发的刷新又显式调用 `loadWorktreeChanges`/`loadCommitPreview`，由序号去重但多打一次 IPC。

---

## 七、验收结论

| 维度 | 结论 |
|---|---|
| R9-1（P2，detached 撤销） | ✅ 已关闭：预检 + 执行前双校验 `symbolic_head_ref`，`HEAD_DRIFTED` 保留栈顶、零引用改动；r17 真实单测通过且经 E1 证明非空转；unborn / packed-refs / reftable / 其它 kind 均核验无副作用；残余微秒级 TOCTOU 见 O-R10-2 |
| R9-2（P2，复选框 DOM 回滚） | ✅ 已关闭：`onToggle` 成功/失败/忙时三路径均回写 `el.checked`；F9/F9b 真实 SFC 挂载通过，变异测试证明去修复即失败；全部暂存/取消路径无同类问题 |
| R9-3（P3，重开同仓草稿） | ✅ 已关闭：A→A 保留，F3 断言经变异验证有效 |
| R9-4（P3，截断 stagedCount） | ✅ 已关闭：后端 `stagedCount`（camelCase 字段名核对）截断时由 `diff --cached --name-only -z -M` 精确统计，E2 证明与 entries 口径一致；Rust 单测 + F10 通过且经变异验证有效 |
| R9-5（P3，AGENTS 旧数字） | ✅ 已关闭：75.25 kB、25 个 IPC 与实测一致，全文旧数字清零（Rust 48 / test:m5 136 同步） |
| R9-6（P3，EXE 时间链） | ✅ 已关闭：17:27:28.677 构建、14,325,760 B，晚于 `484eaf8` 与全部源码/测试/配置；新增文案与 `stagedCount` 在 EXE 内可检；7 秒烟雾存活无残留；文档已记录 |
| 功能与安全不变量 | ✅ 撤销仅用 `update-ref`/`--no-deref`，无 `reset`/`amend`/`--no-verify`/force 新增；`SESSION_NOT_FOUND` + `op_lock` 守卫未变；既有 46 项单测全部保留通过（48/48） |
| 前端与回归面 | ✅ `typecheck`、`build`、`test:layout`、`test:m2`（9 组）、`test:m4`（11 项）、`test:regression`（8 组）、`test:m5`（136 断言）全绿；R9-2/R9-3/R9-4 触达的刷新、草稿、选区、徽标逻辑无回归 |
| 文档一致性 | ✅ 主要数字（48 / 136 / 75.25 kB / 25 IPC / 14,325,760 B / 17:27）与实测一致；O-1 已修正；仅余 O-R10-1（AGENTS 对 PLAN 的引用措辞）与 O-R10-4（round9 报告未落盘仓库）两处纯文档观察 |
| 新增缺陷数 | **0：P1=0 / P2=0 / P3=0**；观察项 O-R10-1~O-R10-5 |
| 仓库状态 | ✅ 审查开始与结束 `git status --short` 均为空，HEAD 仍为 `988b57d`；临时脚本/临时仓库/变异测试目录已全部删除 |

**最终意见：第十轮复审通过，可完全签收。**

第九轮全部问题（R9-1、R9-2 两项 P2 与 R9-3~R9-6 四项 P3）均已真正关闭，新增回归测试（Rust R17 + 截断单测、前端 F3 A→A / F9 / F9b / F10）经独立变异实验确认有效而非空转，修复未引入任何新缺陷，安全底线与既有不变量保持完好，自动化基线与 Release EXE 证据链完整。**可以关闭第九轮全部问题并签收 M5（星轨内提交工作台）。**
