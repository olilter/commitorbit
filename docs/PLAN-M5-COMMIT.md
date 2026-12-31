# M5 设计任务书：星轨内提交（UNCOMMITTED 节点 → 提交工作台）

> 状态：**已按本任务书实施（2026-12-31）**，验收数据与待办（独立复审）见 `docs/TEST_REPORT.md` 与 `README.md` M5 段。本文档保留为 M5 设计契约与测试点基线，不含实现代码。
> 基线：`4da1580`（本地 `main`）。本文件落盘后**不要与代码混在同一次提交**，先由用户确认再开工。

## 1. 目标

选中星轨上的青色 `UNCOMMITTED` 虚拟节点后，右栏从「只读 diff」升级为**提交工作台**，能在应用内完成：勾选暂存 → 预览本次提交 → 填写信息 → 提交 → 星轨生长出新节点 → 可安全撤销。

**非目标（明确不做）**：`commit --amend`、`--no-verify` / 跳过 hooks、丢弃改动（checkout 文件）、`reset --hard`、交互式 rebase、push / pull、AI 生成提交信息。

**不可违背的底线**（沿用现有产品纪律）：
1. 提交只增历史、不重写历史；任何路径都不碰工作区文件内容。
2. 撤销提交只用 `git update-ref`（带 CAS 期望值），**不用** `reset`。
3. 写操作只在已打开的本地真实仓库会话内可用，压测模式一律拒绝。
4. 子进程沿用 `run_git_ops` 纪律：隐藏窗口、`LC_ALL=C`、禁终端提示、超时杀进程树、`--literal-pathspecs` 防通配符注入。
5. 不新增任何网络依赖。

## 2. 交互与数据流

```text
选中 UNCOMMITTED 节点
   │  store.selectSingle(WORKTREE_SHA) → 右栏切到 CommitWorkbench
   ▼
get_worktree_changes(repo)  ──→  文件列表（path / 旧路径 / index 状态 / 工作区状态 / 是否已暂存）
   │  勾选一行
   ▼
stage_paths(repo, [path]) 或 unstage_paths(repo, [path])   （单文件，立即刷新列表与预览）
   │  列表变化 → 重新拉 get_worktree_diff(scope="staged") 作为「本次提交预览」
   ▼
填写提交信息 → 点「提交」/ Ctrl+Enter
   ▼
commit_worktree(repo, message)
   ├─ 成功：返回 { info: RepoInfo, commit: { oid, subject, files, insertions, deletions } }
   │        → 清空输入、写 UndoEntry(kind="commit")、主动 performRefresh
   │        → 新节点前插生长，旧 UNCOMMITTED 保留剩余改动，已加载老节点像素零位移
   └─ 失败：结构化 OpsError → 工作台内联展示，输入与暂存状态原样保留
```

## 3. 后端接口契约（`src-tauri/src/ops.rs`，全部 `spawn_blocking`）

### 3.1 新增命令

| 命令 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `get_worktree_changes` | `path: String` | `WorktreeChanges { entries: Vec<WorktreeChange>, truncated: bool, headUnborn: bool }` | `git status --porcelain=v1 -z -uall` 解析；`WorktreeChange { path, old_path: Option<String>, index_status: String, worktree_status: String }`。`-z` 下重命名条目形如 `R  new\0old\0`，必须按 NUL 分段正确配对 |
| `stage_paths` | `path: String, paths: Vec<String>` | `UpdateResult { info: RepoInfo, changes: WorktreeChanges }` | 逐路径 `git --literal-pathspecs add -- <path>`；空数组直接拒绝 |
| `unstage_paths` | `path: String, paths: Vec<String>` | `UpdateResult` | `git --literal-pathspecs restore --staged -- <path>`；`headUnborn=true` 时回退为 `git rm --cached -q -- <path>` |
| `stage_all` / `unstage_all` | `path: String` | `UpdateResult` | `git add -A` / `git restore --staged -- .`（unborn 回退 `git rm -r --cached -q -- .`） |
| `commit_worktree` | `path: String, message: String` | `CommitDone { info: RepoInfo, oid: String, subject: String, files: usize, insertions: usize, deletions: usize }` | `git commit -F -`（信息走 stdin；需给执行器加 `run_git_ops_with_stdin` 变体，现有 `run_git_ops` 恒为 `Stdio::null()`）；`COMMIT_TIMEOUT = 60s`（hooks 可能较慢），其余沿用 `OP_TIMEOUT` |

> 「提交信息联想」**不需要后端**：前端直接用 store 里已加载的提交 subject 取前 50 条做 `datalist` 补全。
> 「本次提交预览」**不需要后端**：对已暂存集合取一次现有 `get_worktree_diff(path, "staged")` 即可。

### 3.2 前端/后端共用的错误码（全部走现有 `OpsError { code, message, files, stderr }`）

| code | 触发 | 文案要点 |
|---|---|---|
| `SESSION_NOT_FOUND` | 复用 `require_open_session` | 未打开本地仓库（原样） |
| `INVALID_PATH` | 路径为空 / 含 NUL / 绝对路径 / 含 `..` 段 | 拒绝并提示，不执行命令 |
| `EMPTY_MESSAGE` / `MESSAGE_TOO_LONG` | trim 后为空；> 4000 字符或含 NUL | 「请输入提交信息」/「提交信息过长」 |
| `REPO_IN_MERGE_STATE` | `.git/MERGE_HEAD`、`rebase-merge/`、`rebase-apply/`、`CHERRY_PICK_HEAD` 任一存在 | 「仓库正处于合并/变基/拣选中间态，请先在终端完成或中止后再提交」 |
| `NOTHING_STAGED` | `git diff --cached --quiet` 退出码 0（无暂存差异） | 「没有已暂存的改动」 |
| `IDENTITY_MISSING` | commit stderr 含 `Please tell me who you are` / `unable to auto-detect email` | 提示 `git config user.name/email` |
| `COMMIT_FAILED` | hooks 拒绝 / 其他非零退出 | 原样透传 stderr（沿用 `classify_failure` + `trim_cap` 4000） |
| `COMMIT_TIMEOUT` | 超过 60s（多半是 hook 卡住） | 「提交超时，可能被 hook 阻塞；仓库未被修改」 |
| `INDEX_LOCKED` | 复用 `classify_failure` | 原样 |
| `CAS_CONFLICT` / `UNDO_EMPTY` / `HEAD_DRIFTED` | 复用现有 Undo 路径 | 原样 |

### 3.3 Undo 记录（复用 `UndoEntry` 结构，新增 `kind = "commit"`）

```rust
UndoEntry {
    kind: "commit",
    label: format!("提交 {:?}", subject),          // subject 截断到 40 字符
    prev_head_ref, prev_head_oid,                  // 提交前快照
    expected_head_ref: Some("refs/heads/xxx"),     // 或 None 表示 detached
    expected_head_oid: Some(prev_head_oid + 新提交),// 即 new commit oid
    changes: vec![RefSnapshot {
        ref_full_name: "refs/heads/xxx",           // detached 时为 "HEAD"
        old_oid: prev_head_oid,                    // 首个提交时为 None
        new_oid: Some(new_commit_oid),
    }],
}
```

- 分支场景**完全复用** `check_snapshot_cas` + `apply_snapshot_undo`：`update-ref refs/heads/x <old> <new>`，CAS 失败返回 `CAS_CONFLICT` 并出栈（与现有语义一致）；成功后 index 保持提交后的树 → 改动原地回到「已暂存」，等价 `reset --soft` 且零数据风险。
- detached 场景：`apply_snapshot_undo` 增加 `--no-deref` 分支（仅当 `ref_full_name == "HEAD"`），执行 `git update-ref --no-deref HEAD <old> <new>`。**注意**：不能走普通的 `update-ref HEAD`，否则会顺着 HEAD 去动分支。
- 首个提交（原 HEAD 不存在）：`old_oid = None` → 现有分支走 `update-ref -d <ref> <new>`，删除分支引用回到 unborn 状态，index 保留暂存，语义正确。
- 竞态防护：提交成功后读 `git rev-parse HEAD`；若与预期新提交不符（理论上的外部 push 竞态），或 `HEAD^1` 不等于提交前快照，**不压 Undo 条目**并在结果里附 `note`，避免回退误伤外部提交。

## 4. 任务拆分

> 规模：S ≤ 2h，M ≈ 半天，L ≈ 1 天（按熟手估）；每个开发任务都要求**同时带对应单测**，不留到最后补。

| ID | 任务 | 主要文件 | 产出 / 验收 | 依赖 | 规模 |
|---|---|---|---|---|---|
| **T1** | 工作区文件级状态：`WorktreeChange(s)` 结构 + `status --porcelain=v1 -z -uall` 解析器 + `get_worktree_changes` 命令 | `git_cli.rs`（解析器放在 `parse_status_z` 可单测位置）或 `ops.rs`；`lib.rs` 注册 | 正确解析 `M `、` M`、`MM`、`A `、`D `、`??`、`R  new\0old\0`；4MiB 截断时 `truncated=true`；空仓库 `headUnborn=true` | — | M |
| **T2** | 暂存/取消暂存：`stage_paths` / `unstage_paths` / `stage_all` / `unstage_all` + 路径校验 + `UpdateResult` | `ops.rs` | 单文件与全量开关均可用；特殊文件名（空格、中文、`*`、`:(top)x`、`-x` 开头）不被当通配符/参数；写后返回最新列表 | T1 | M |
| **T3** | 提交执行器：`run_git_ops_with_stdin` + `commit_worktree`（前置校验 → `git commit -F -` → 解析新 HEAD → 压 UndoEntry） | `ops.rs`（+ 必要时小改 `git_cli.rs` 共用执行器） | 所有错误码按 3.2 表返回；多行信息原样落库；成功后 HEAD/父提交/统计字段正确；hook 失败不留半成品 | T2 | L |
| **T4** | Undo 支持 `commit`：CAS 回退移动分支、detached `--no-deref`、unborn 根提交删除分支、`HEAD^1` 竞态不压栈 | `ops.rs`（`undo_last_inner` / `apply_snapshot_undo`） | 提交 → 撤销后：分支回到旧提交、改动仍在暂存区、工作区文件字节不变、再撤销能继续撤销更早操作 | T3 | M |
| **T5** | store 层：`worktreeChanges` / `commitMessage`（按仓库路径保存、刷新不清空）/ `commitBusy` / `commitNotice` / `commitError`；`loadWorktreeChanges`、`toggleStage`、`stageAll`、`unstageAll`、`submitCommit`、`recentSubjects` | `src/stores/graph.ts` | 选中 `UNCOMMITTED` 才加载；写后立即 `performRefresh` 并刷新撤销栈；`opsBusy` 串行；成功后清信息、保留选区；失败保留输入 | T1–T4（可先用 mock 契约开发） | L |
| **T6** | `CommitWorkbench.vue` 组件：文件列表（勾选 + 状态徽标 + `+N −M`）、本次提交预览（内嵌 `DiffViewer`，复用 `get_worktree_diff(scope="staged")`）、提交信息框（datalist 联想、`Ctrl+Enter` 提交）、底部按钮区（提交 / 全部暂存 / 全部取消暂存）、空态与错误条 | 新增 `src/components/CommitWorkbench.vue` | 禁用态正确（空信息、无暂存、busy）；长列表不做 DOM 膨胀（建议上限 200 行 + 「还有 N 项」提示，与 `DiffViewer` 折叠预算一致） | T5 | L |
| **T7** | 右栏接线与样式：`App.vue` 中单选 `WORKTREE_SHA` 时渲染 `CommitWorkbench`，保留原「全部/未暂存/已暂存」diff 视图作为折叠区或切换页；`widePanel` 触发条件扩展；顶栏 Undo tooltip 显示提交标签 | `src/App.vue`、`src/styles.css` | 双选对比 / 预检 / 归因 / 分支面板行为完全不变；压测模式（`mode !== 'local'`）不渲染提交入口 | T6 | M |
| **T8** | Rust 单测（见 §5.1 的 R1–R16，落在 `ops.rs` / `git_cli.rs` 的 `#[cfg(test)] mod`，`ipc_tests.rs` 补 IPC 参数序列化） | `ops.rs`、`git_cli.rs`、`ipc_tests.rs` | `cargo test --lib` 新增用例全绿，且总数从 29 增至约 45；全部临时目录自建仓、不依赖本机路径 | T1–T4 | L |
| **T9** | 前端回归：新增 `scripts/test-m5.mjs` + `package.json` 的 `test:m5`（复用 `test-regression.mjs` 的真实 Pinia store + Mock IPC 方式） | `scripts/test-m5.mjs`、`package.json` | 覆盖 §5.2 的 F1–F8；并补一份 `CommitWorkbench.vue` 的 SSR 断言（对齐 `PrecheckList.vue` 26 断言的做法） | T5–T7 | M |
| **T10** | 手工验收清单执行（§5.3）与性能确认 | — | 10 万提交 Release 仓：修改文件 → 提交 → 新节点生长，老节点屏幕位移 ≤ 1px；已加载 5 万条时提交不丢旧提交；HUD 活动帧无明显劣化 | T7 | S |
| **T11** | 文档与复审素材：`README.md`（M5 功能段 + 交互截图）、`AGENTS.md`（新增提交写操作契约：undo 仅 update-ref、无 amend/force、hook 不跳过）、`docs/TEST_REPORT.md` 补矩阵与实测数据 | `README.md`、`AGENTS.md`、`docs/TEST_REPORT.md` | 现状描述与代码一致；完成后再做一轮独立复审（沿用前八轮流程） | T1–T10 | S |

**建议顺序**：T1 → T2 → T3 → T4（后端闭环，先用 `cargo test` 把安全网钉死）→ T5 → T6 → T7（前端）→ T8（此时补全 Rust 用例亦可，但 T1–T4 的用例应在各自任务内先写）→ T9 → T10 → T11。整个过程中仓库保持可运行，不出现半截功能。

## 5. 测试点

### 5.1 Rust 单测（临时仓自建，不碰真实仓库）

| # | 用例 | 断言重点 |
|---|---|---|
| R1 | `status_z_parses_plain_and_rename` | `M `、` M`、`MM`、`??`、`A `、`D ` 及 `R  new\0old\0` 均正确；重命名只产出一条记录且带 `old_path` |
| R2 | `stage_paths_literal_handles_special_names` | 文件名含空格、中文、`*`、`:(top)x`、`-dash`、`a b.txt` 全部精确暂存，不误伤同目录其他文件 |
| R3 | `unstage_paths_restores_index` | 暂存后再取消，`git diff --cached --name-only` 恢复原状；工作区文件内容与 mtime 语义不变 |
| R4 | `stage_all_and_unstage_all_respect_gitignore` | `stage_all` 不吞 `.gitignore` 忽略项；untracked 与删除均入暂存 |
| R5 | `unstage_on_unborn_head_uses_rm_cached` | 空仓库首次 `stage` 后 `unstage` 成功，index 清空、工作区文件仍在 |
| R6 | `stage_rejects_invalid_paths` | 空数组、`..\\etc`、绝对路径、NUL 均返回 `INVALID_PATH`，且不执行任何 git 子进程 |
| R7 | `commit_requires_nonempty_message` | 空 / 纯空白 / 超 4000 字符 → `EMPTY_MESSAGE` / `MESSAGE_TOO_LONG`，HEAD 不变 |
| R8 | `commit_nothing_staged_is_rejected` | 无暂存 → `NOTHING_STAGED`，不产生提交对象，栈不变 |
| R9 | `commit_refused_in_merge_state` | 人工写入 `.git/MERGE_HEAD`（及 `rebase-merge/`）→ `REPO_IN_MERGE_STATE`，HEAD 不变 |
| R10 | `commit_creates_commit_with_multiline_message` | HEAD 已推进、`HEAD^1` 等于旧 HEAD、多行信息逐字保留、统计 files/+/- 与 `--numstat` 一致；压入 `kind="commit"` 条目且 id 递增 |
| R11 | `commit_hook_failure_preserves_state` | `pre-commit` 返回 1：错误码 `COMMIT_FAILED` 且 stderr 含 hook 文本，HEAD 未变，暂存内容仍在，未压 Undo 条目 |
| R12 | `commit_undo_moves_branch_back_keeping_index_staged` | 提交后 `undo_last_inner`：分支指回旧 OID，`diff --cached` 仍列出原文件，工作区字节与提交前一致，`HEAD` 仍可解析，提交对象仍能从 reflog 取到 |
| R13 | `commit_undo_blocked_after_external_commit` | 提交后外部再 `git commit` 一次 → undo 返回 `CAS_CONFLICT`，分支停在外部提交，该条目被移出栈，更早条目仍可撤销 |
| R14 | `commit_undo_on_unborn_root_deletes_branch` | 空仓库首次提交后撤销：分支引用消失、HEAD 回到 unborn、index 保留暂存、文件仍在 |
| R15 | `commit_undo_in_detached_head_uses_no_deref` | detached 提交后撤销：HEAD 回到旧 OID，任何分支引用均未被移动 |
| R16 | `commit_rejected_without_open_session` | `AppState` 无会话（压测模式语义）→ `SESSION_NOT_FOUND`，且不会执行 `git commit`；`ipc_tests.rs` 补 `commit_worktree` 参数 camelCase 往返序列化 |

**可选补充**：`commit_missing_identity_is_friendly`（在临时目录设置 `GIT_CONFIG_GLOBAL=/dev/null` 且清空 `user.name/email` 后执行，断言 `IDENTITY_MISSING`）。若跨平台环境变量隔离不稳，可改为在验收阶段手工验证并在文档注明。

### 5.2 前端回归（`npm run test:m5`，真实 store + Mock IPC）

| # | 用例 | 断言重点 |
|---|---|---|
| F1 | `workbench_loads_only_for_worktree_node` | 选中 `UNCOMMITTED` 触发 `get_worktree_changes`；选中真实提交不触发；切仓库后列表被替换 |
| F2 | `toggle_stage_follows_backend_truth` | 勾选 → 调用 `stage_paths`，用返回的 `changes` 覆盖本地状态（非乐观本地翻转；后端失败时勾选框回到原状） |
| F3 | `commit_message_survives_refresh` | 输入信息后模拟 watcher `performRefresh`：信息、勾选态、焦点内容均不丢；切换仓库才清空草稿 |
| F4 | `submit_commit_success_flow` | 成功后：调用一次 `commit_worktree`；清除信息；`opsNotice` 含短 sha 与 subject；射线刷新走前缀增量路径；选区仍为 `UNCOMMITTED`；Undo 栈首条 label 为「提交 …」 |
| F5 | `submit_commit_failure_keeps_draft` | 后端返回 `COMMIT_FAILED`/`COMMIT_TIMEOUT`：信息与勾选保留、`commitError` 展示、不产生刷新后的选区跳变 |
| F6 | `commit_button_disabled_states` | 空信息 / 无暂存 / `commitBusy` / `mode !== 'local'` 四种场景按钮禁用且不发 IPC；连点只发一次请求 |
| F7 | `undo_after_commit_restores_staged_worktree_view` | 提交后执行 `runUndoLast`：调用 `undo_last`、重新拉取工作区列表，`UNCOMMITTED` 节点重新出现且暂存数量正确 |
| F8 | `commit_workbench_ssr_states` | 组件 SSR 断言：空态文案、错误条、截断提示（`truncated=true`）、超过 200 行折叠提示、按钮禁用态（对齐 `PrecheckList.vue` 的 SSR 测试写法） |

### 5.3 手工验收（Release EXE，配合 §T10）

1. **基本闭环**：改动 1 个文件 → UNCOMMITTED 出现 → 勾选 → 预览只剩该文件 → Ctrl+Enter 提交 → 节点生长、提示短 sha、UNCOMMITTED 消失（或仅剩其他未暂存改动）。
2. **部分暂存**：改 3 个文件只勾 1 个 → 提交后 UNCOMMITTED 保留 2 个改动，`git show --stat` 仅 1 个文件。
3. **中文 / 空格 / 通配符文件名**：`测试 文件*.txt` 能正确勾选与提交。
4. **hook 行为**：仓库放入 `pre-commit` 直接 `exit 1` → 错误条显示 hook 输出，工作区与暂存态完好；hook `sleep 70` → 60s 后 `COMMIT_TIMEOUT`，`git status` 正常。
5. **合并中间态**：制造冲突使 `MERGE_HEAD` 存在 → 提交按钮给出明确中文阻断提示，不出现「提交了半个合并」。
6. **大仓性能**：10 万提交仓、已加载 5 万条时提交 → 新节点即时出现、旧节点不跳、选区不丢；提交耗时 < 1s（不含 hook）。
7. **外部并发**：在终端 `git add` 另一个文件 → 工作台列表随 350ms 防抖刷新，已填信息不丢。
8. **撤销链**：新建分支 → 提交 → 撤销 ×2 → 分支消失且改动回到暂存；期间从终端追加一次提交后按撤销 → 得到「CAS 冲突 + 已移出栈」提示，仓库不动。
9. **detached HEAD**：游离检出后提交 → 星轨新节点无分支标签但有提示；撤销后 HEAD 回到原点，任何分支未动。
10. **压测模式**：切回内置压测数据，右键/右栏均无提交入口。

## 6. 风险与取舍

| 风险 | 处理 |
|---|---|
| hooks 任意输出 / 卡死 | 上限 2MiB 截断 + 60s 超时杀进程树；错误透传但去 ANSI、截 4000 字 |
| `git commit` 不改写工作区，但 hook 可能改文件 | 文档明示「hook 的行为由仓库配置决定」；Undo 仅回退引用，并提示暂存态 |
| `status -uall` 遇超大未跟踪目录变慢 | 4MiB 截断 + `truncated` 提示；暂存/取消单文件不依赖完整列表，「全部暂存」走 `git add -A` 不受列表截断影响 |
| Windows 路径分隔符与大小写 | 列表中的路径原样取自 git 输出（恒为 `/`），传给 git 时原样回传，不做本地化拼接 |
| 外部进程同时 `git commit`（极端） | 提交后校验 `HEAD^1` 与快照一致才压 Undo 条目，否则只提示不登记撤销 |
| 分页/刷新竞态 | 提交成功走现有前缀增量刷新（`addedIsPrefix`）路径；`UNCOMMITTED` 的刷新沿用 `performRefresh` 中已有虚拟节点重建逻辑，不新增分支 |

## 7. 提交与发布策略（仓库现状提醒）

本地 `main`（`6b8c709`）与 GitHub 远端 `main`（`5720eac`）因时区规范化 SHA 不同但文件树一致。M5 落地后：

1. 本地按 T1–T11 分批提交（建议 3 个提交：后端与单测 / 前端与回归 / 文档），**不要** `push --force`；
2. 同步到远端时按既有做法：以本地树为准重建提交并把远端 `main` 快进到同一文件树（或先 `git fetch origin` 后用 `git push --force-with-lease` 对齐），并在 README 记录新的基线 SHA；
3. 重新 `npm run exe:release`，确认 EXE 时间戳晚于最后一次代码提交。
