# CommitOrbit（星轨）全面代码审查与质量评估报告

- **审查对象**：`E:\commitorbit`（分支 `main`，HEAD `7123b4079153d27620501412fce6fe4b5b494064`，提交说明为 `feat: CommitOrbit M3 and M4 - local git write ops, undo safety, conflict path and line attribution`）
- **审查范围**：M1–M4 全部业务源码（Rust 后端、`gix` 图遍历、Git CLI 封装、写操作与 Undo、冲突归因、文件监听；Vue 3 / Pinia / TypeScript 前端、布局算法、Canvas 渲染、Diff 与归因交互）。
- **审查纪律**：全程**只读审查，未修改任何业务源码，未 commit / push**。所有写仓库型测试均在系统临时目录（`%TEMP%`）的隔离仓库中执行；未对 `E:\IDEA\codehub` 做任何写操作。测试结束后已清理临时测试仓库、脚本、外部 Cargo harness、浏览器临时配置与测试进程；`git -C /e/commitorbit status --short` 为空，HEAD 保持不变。
- **进度说明**：本地历史记忆停留在 M1/M2 已完成、M3 未开始；实际仓库已提交 M3/M4，`README.md` 与 `AGENTS.md` 声明 M1–M4 全部实现并验收。本次以实际代码和仓库文档为准（记忆已同步修正）。

---

## 一、总体结论

**结论：架构设计、拓扑正确性、包体积、纯本地硬约束表现优秀；但当前不能认定“M1–M4 已全部高质量验收达标”。**

项目主链路（星轨布局、拓扑遍历、分页、增量追加、大仓内存控制、Undo CAS 安全网）扎实，官方基线测试与构建全部通过。但在本次真实生产代码 / 真实 Tauri IPC 压力与边界测试中，确认了 **3 项高严重级缺陷** 和 **一批中严重级正确性/稳定性缺陷**：

1. **合并预检在冲突输出超过 4 MiB 时把真实大量冲突误判为“干净可合并”**：32,000 个冲突文件的真实仓库，真实 `git merge-tree` 退出码为 1、冲突 32,000 个，而 `preview_merge` IPC 返回 `clean: true, conflictCount: 0`。合并预检是 M3 的核心安全承诺，该问题直接破坏其可信度。
2. **M4-B 行级冲突归因在远小于 2 MiB 上限的补丁上就会崩溃或长时间冻结 UI**：约 **586 KiB** 纯删除补丁触发 `RangeError: Maximum call stack size exceeded`；两组仅 **190 KB + 88 KB** 的补丁使主线程同步分析耗时 **1107 ms**（平方级增长）。
3. 此外，M3-C 来源定位漏 `--literal-pathspecs` 导致误归因、Diff 对 `---`/`+++` 内容行漏算、Undo 不感知外部终端切换分支、选区快速切换的异步 Diff 竞态、前插新提交后游标未偏移造成连续空翻页等问题，均有真实运行证据支撑。

**建议**：先修复本报告“高危（P1）”3 项及“中危（P2）”前 6 项，并把对应复现场景固化为自动化测试后，再正式签收 M3/M4；同时建议日常压测与分发使用 `--release` 构建，而非当前文档默认推荐的 Debug 单文件 EXE。

---

## 二、测试矩阵与实测数据

| 验证项 | 执行方式 | 结果 | 关键数据 / 说明 |
|---|---|---|---|
| 前端类型检查 | `npm run typecheck`（`vue-tsc --noEmit`） | ✅ 通过 | 退出码 0 |
| 布局压测脚本 | `npm run test:layout` | ✅ 通过 | 15 万节点数据生成 234.5ms、布局 212.6ms、追加 5 万 385.5ms；拓扑违例 0、追加后老节点位移 0；**脚本只断言拓扑/位移，不设耗时阈值** |
| M2 核心回归 | `npm run test:m2` | ✅ 通过 | strict-topology、virtual-nodes、zero-screen-shift、lane-hints、drag-offsets、linear-range、diff-hunks 全部通过 |
| M4 归因测试 | `npm run test:m4` | ✅ 通过 | 8 个用例通过 |
| 前端生产构建 | `npm run build` | ✅ 通过 | 约 1.31s；JS 186.85 kB（gzip **67.82 kB**，与文档 67.8 KB 吻合），CSS 31.55 kB（gzip 6.09 kB） |
| Rust 单元测试 | `cargo test --lib -- --nocapture` | ✅ 通过 | **13 passed / 0 failed**（3.68s）。部分测试硬编码本机绝对路径，见 P3-7 |
| Rust 编译检查 / doctest | `cargo check --all-targets` / `cargo test --doc` | ✅ 通过 | 退出码 0，编译器无警告输出；doctest 0 项 |
| 单文件 Debug EXE | `npm run exe:debug` | ✅ 通过 | `src-tauri/target/debug/commitorbit.exe` 为 23,994,880 字节（约 23 MB，文档称约 22 MB） |
| Rust fmt / clippy | `cargo fmt --check` / `cargo clippy` | ⚠️ 未执行 | **本机 stable 工具链未安装 `rustfmt` 与 `clippy` 组件**。为不擅自改动开发环境未执行 `rustup component add`，不能记为“格式与静态 lint 通过” |
| 硬约束合规 | `package.json`、`Cargo.toml`、全源码 Grep | ✅ 合规 | 无 Element Plus、无 `git2`/libgit2、无星空/星云/装饰动画、无 Ollama/LLM 调用、无 CodeHub API 对接（`codehub` 字样仅出现在文档说明与单测只读路径） |
| 10 万真实提交后端遍历与分页（Release） | 外部 Cargo harness 以 `#[path]` 原样编译生产 `.rs`，经 `tauri::test` 真实 IPC 调用 | ✅ 功能正确 | 201 页拉满 **100,000 个唯一 SHA，父先子后拓扑违例 = 0**；全部翻页 IPC 耗时 **1117.7 ms**；进程工作集 11.1 → 33.8（open 后）→ **61.5 MiB**（全部翻页后） |
| 后端 `openRepository`（Release vs Debug） | 同上，10 万线性提交仓库 | ⚠️ Debug 慢 | Release **475.9 ms**；Debug **5645.8 ms**（相差约 11.9 倍） |
| 无变化 `refresh_repository`（Release vs Debug） | 传 20,000 个 `loadedShas` | ⚠️ 架构放大 | Release **502.3 ms**（added=0）；Debug **7576.3 ms**（added=0）。每次全量重走 `open_and_load` |
| 新分支 3000 提交后刷新（Release vs Debug） | 新增 `refs/heads/fetch-sim` | ⚠️ 注意 Debug | Release **802.3 ms**，added=**3001**，响应 JSON 0.74 MiB；Debug **8469.3 ms** |
| 10 万前端首屏与渲染（Edge headless + CDP，`dist` 生产包） | 已运行的 Edge 冷导航、独立 rAF 采样、包装 rAF 回调计时 | ⚠️ 部分达标 | DOMContentLoaded **436.2 ms**，图与 HUD 就绪约 **464.5 ms**；首屏布局约 78–86 ms（HUD）。深历史连续平移 1057 帧：rAF 回调 JS 平均 **0.3 ms**、p95 **1.2 ms**、max **2.1 ms**；帧间隔均值 17.8 ms（headless 节拍约 56 Hz），p95 **18.4 ms**，>20ms 仅 **1 帧（max 106.6 ms）** |
| Canvas 视口×DPR 底线 | CDP 修改窗口 CSS 尺寸与 DPR | ✅ 达标 | 840×716 CSS px、DPR=2 时两块 Canvas 均为 **1680×1432**，无超限巨型画布（但仅 DPR 变化见 P3-2） |
| 桌面 Debug EXE 冷启动与内存 | PowerShell 启停 `commitorbit.exe` 3 次，测到原生窗口句柄与 WebView2 进程创建 | ❌ 未稳定达到 <0.8s | 原生窗口出现：**1160.7 / 900.5 / 516.8 ms**；WebView2 进程创建：**1332.4 / 1078.7 / 687.6 ms**。主进程工作集约 30.3 MiB，6 个 WebView2 子进程工作集合计约 502 MiB（含共享库页重复计数），进程树合计约 **532 MiB**。3 次均 `CloseMainWindow()` 正常退出 |
| 合并预检上限（真实 IPC） | 32,000 个冲突文件的临时仓库 | ❌ 严重失败 | 见 P1-1：`clean=true, conflictCount=0` |
| M3-C 特殊文件名（真实 IPC） | 同时存在 `a[1].txt` 与 `a1.txt` | ❌ 失败 | 见 P2-1：`a[1].txt` 错误归因到只改了 `a1.txt` 的提交 |
| M4-B 与真实 `git merge-tree` 随机对照 | 临时仓库 120 组随机双侧改动（97 干净 / 23 冲突） | ⚠️ 召回有限 | **误报为强重叠 0/97（0%）**；23 个真实冲突中判为 `conflict-overlap` **6 个（26%）**，判为 `only-adjacent` **17 个（74%）** |

> 浏览器性能口径说明：Edge headless 的 rAF 节拍约为 17.8 ms（约 56 Hz），且渲染后端与桌面 WebView2 GPU 合成环境不同。结果可以证明**前端单帧 JS 绘制开销很低、画布内存守规矩**，但**不能单独作为“桌面 WebView2 10 万提交稳定 60fps”的充分证明**；同时项目自带 HUD 的 FPS/drawMs 口径存在失真（见 P2-14）。

---

## 三、高严重级问题（P1：建议阻断验收）

### P1-1 合并预检在 stdout 超 4 MiB 时把大量冲突误判为“干净可合并”
- **位置**：
  - `src-tauri/src/git_cli.rs:120-144`（`run_git_capped` 超上限 kill 后把 `code` 强制改为 `0`；截断只按 `b'\n'` 找行尾，找不到则硬切 `max_bytes`）
  - `src-tauri/src/git_cli.rs:625-666`（`preview_merge_inner` 以 `merge-tree` 4 MiB 上限调用，`let clean = out.code == 0 || already; if clean { files.clear(); }`）
- **根因链条**：
  1. `git merge-tree --write-tree --name-only -z` 的输出以 **NUL（`\0`）分隔**，正常情况下**没有换行符 `\n`**。
  2. 冲突文件足够多、输出超过 `4 * 1024 * 1024` 字节时，`run_git_capped` 杀掉 `git merge-tree`，随后因找不到 `\n` 把缓冲区硬切到 4 MiB（最后一个路径截成半截字符串），并**伪造退出码 `code = 0`**。
  3. `preview_merge_inner` 看到 `code == 0` 即判定 `clean = true`，清空冲突列表并返回“可干净合并”。
- **实测证据**：
  - 临时 bare 仓库构造 32,000 个双侧修改冲突文件；真实 `git merge-tree` 退出码 **1**，stdout **4.52 MiB**，真实冲突路径 **32,000 个**。
  - 通过 Tauri mock IPC 直接调用生产命令 `preview_merge` 返回：`{"clean":true,"conflictCount":0,"conflictFilesLen":0}`。
  - 对照：冲突数 28,000（输出约 3.95 MiB 未触发 cap）时能正常报告冲突，证明触发点就是 4 MiB cap。
- **衍生影响**：同样的 `code: if capped { 0 }` 与 `\n` 截断逻辑也被 `run_git_small`（4 MiB）用于 `git status --porcelain=v1 -z`（`worktree_overview_inner`）以及 8 MiB `--name-status -z`：超限时同样可能把 `-z` 输出按换行硬切出半个 token 并静默掩盖错误码。
- **修复方案**：
  1. 截断时**保留真实退出码**，并在 `GitOut` 中保留 `capped`；`preview_merge_inner` 若 `out.capped` 为真，应明确返回 `clean: false` 并标记 `truncated: true`（新增字段），**绝不能判为 clean**。同理，`capped` 的 `status`/`name-status` 结果要么解析最后一个完整 NUL token（舍弃残尾），要么向上返回“结果过大已截断”的显式状态。
  2. 提供按分隔符截断参数（`-z` 按 `\0` 截断，普通文本按 `\n` 截断）。
  3. 合并预检也可考虑用 `git merge-tree --write-tree` 的退出码（0=clean，1=conflict）与退出码本身解耦判断，并在 cap 触发时按未知/可能冲突保守展示。

### P1-2 M4-B 补丁解析在约 586 KiB 输入即栈溢出（`Math.min(...大数组)`）
- **位置**：`src/core/conflict.ts:105, 108, 118, 119`（`extractEditGroups` 中 `Math.min(...curOldNumbers)`、`Math.max(...curOldNumbers)`、`Math.min(...curNewValues)` 等展开调用）。
- **根因**：V8 对函数实参展开数量有限制（数万至十余万元素，视栈情况）；连续删除/新增块达到几万个元素时，展开运算符直接抛出 `RangeError: Maximum call stack size exceeded`。
- **实测证据**：构造 200,000 行纯删除补丁，大小仅 **600,021 字节（约 586 KiB，远低于后端 2 MiB 截断阈值）**，调用生产 `analyzeConflictOverlap` 即抛 `RangeError`。
- **修复方案**：改为循环或 `reduce` 维护 `minOld/maxOld/minNew/maxNew` 标量（零数组分配、O(1) 额外内存）；同时为 `extractEditGroups` / `analyzeConflictOverlap` 增加 20 万行纯删除/纯新增块的回归测试。

### P1-3 M4-B 冲突分析在 UI 主线程同步执行，低阈值补丁即可秒级卡死界面
- **位置**：
  - `src/stores/graph.ts:1078-1102`（`openFileConflictAttribution` 在 IPC 返回后直接于主线程同步调用 `analyzeConflictOverlap`）
  - `src/core/conflict.ts:246-253`（`tGroups × sGroups` 全两两嵌套循环）及 `272-279`（对 `overlapEdges` 做 `O(E²)` 并查集两两合并）
- **根因**：分组两两比较在密集交错场景是 `O(G²)`，冲突边并查集合并又是 `O(E²)`（未按根排序去重/路径压缩前两层全扫）；整个计算与随后生成的大量高亮区间都在主线程执行，而大补丁还会在 `DiffViewer` 一次性展开渲染（见 P2-13）。
- **实测证据**：
  - 构造目标侧每隔一行插入、源侧整段连续删除的用例，两侧补丁合计仅 **约 278 KB（190 KB + 88 KB）**（不到 2 MiB 上限的 15%），`analyzeConflictOverlap` 单次耗时 **1107.2 ms**。规模曲线呈明显平方增长：`n=1000` 17.9 ms，`n=5000` 147 ms，交错大组场景达 1.1 s。
  - 另一组 6000 组重叠对场景耗时 405.2 ms。
- **修复方案**：
  1. **算法**：先按区间右端点排序并用“活动区间/扫描线”或区间树只枚举真正相交的 `(tGroup, sGroup)` 对，避免全笛卡尔积；并查集使用标准 `find + union`（按根合并、路径压缩），对重叠边先规范化区间键去重，避免 `E²` 两两比较。
  2. **线程/调度**：行级归因移入 Web Worker 执行（或至少分块 `await` 让出主线程并加执行预算/组数上限），超时或超限给出降级提示。
  3. 前端给 `analyzeConflictOverlap` 加输入规模护栏（如总变更行数 / 编辑块数阈值），超限提示“补丁过大，仅展示原始两侧 Diff”。

---

## 四、中严重级问题（P2：功能正确性 / 稳定性 / 体验受损）

### P2-1 M3-C 冲突来源定位漏 `--literal-pathspecs`，特殊文件名误归因
- **位置**：`src-tauri/src/ops.rs:820-829`（`find_conflict_commits_inner` 拼接 `["rev-list", "-n", "5000", range, "--", ...files]`，未传 `--literal-pathspecs`）。
- **说明**：放在 `--` 之后只能防止 `-` 开头的参数被当成选项，**不能**阻止 Git pathspec 把 `[`、`]`、`*` 等解释为通配/字符类魔法。
- **实测证据**：临时仓库同时有 `a[1].txt` 和 `a1.txt`，dev 某提交只修改了 `a1.txt`。通过真实 IPC 调用 `find_conflict_commits(files: ["a[1].txt"])` 返回的 `sourceShas` **正好包含该 dev 提交 SHA**；而 `git --literal-pathspecs rev-list ... -- a[1].txt` 结果为空。
- **修复**：在 `rev-list` 参数中、`--` 之前加入 `--literal-pathspecs`（同时检查其他拼文件路径的 git 调用保持一致；后端 `attribution.rs` 的 diff 已正确加了 `--literal-pathspecs`）。

### P2-2 Diff 行解析把内容为 `--` / `++` 的变更行漏算，增删统计失真
- **位置**：`src-tauri/src/git_cli.rs:328-334`，以及 `258-281`（`diff` 与 `--name-status` 未加 `--no-ext-diff`）。
- **根因**：进入 hunk 后用 `line.starts_with('+') && !line.starts_with("+++")` 排除文件头。但 hunk 内的删除行内容是 `--` 时输出就是 `---`，内容是 `--x` 时输出 `---x`；新增行内容是 `++` 时输出 `+++`。这些真实增删行被误当成文件头过滤。另外：
  - `additions`/`deletions` 虽对存储预算截断（6 MiB / 单文件 300 KiB）之前的完整 chunk 统计（这点设计合理），但一旦总 patch stdout 超过 **24 MiB**（`patch_out.capped`）被截断，`additions`/`deletions` 就只累加了截断前解析出的部分，而 `src/components/DiffViewer.vue:54` 仍提示省略正文时“统计仍为准确值”。
  - 未加 `--no-ext-diff` 时，若仓库/全局配置了 `diff.external` 或外部 diff driver，`git diff` 输出可能不是标准 unified patch，导致解析失败或统计为 0。
- **实测证据**：真实 git diff 中 `git diff --numstat` 为 `2  2  a.txt`（+2/-2），按当前判断逻辑算出 `additions=0, deletions=0`。
- **修复**：
  1. hunk 内判断改为标准首字符规则：`line.starts_with('+')` 即计新增（文件头 `+++` 只在 `in_hunk == false` 的文件头区解析，或在 hunk 内看 `@@` 计数行数校验），不要按 `+++` 前缀排除；最稳妥是用统一 `parseUnifiedHunks` 行号状态机核对行数。
  2. 全局精确增删统计改用 `git diff --numstat -z --no-ext-diff`（复用文件数/NUL 解析），或从 hunk header `+a,b -c,d` 累加行数，与 patch 文本是否截断完全解耦。
  3. `diff` 参数补 `--no-ext-diff`；当 `patch_out.capped` 为 true 时前端提示“文件过多，Diff 与行统计均可能不完整”或保证统计来自 numstat。

### P2-3 Undo 与分支操作缺少外部 HEAD 漂移校验，可能切走用户在终端刚切的分支
- **位置**：`src-tauri/src/ops.rs:690-732`（`undo_last_inner` 对 `entry.kind == "switch"` 直接调 `undo_switch_head`）；`create_branch(checkout=true)` 同样只 CAS 新建分支 ref，不校验当前 HEAD 仍停在刚切出的分支上。
- **场景**：用户在 CommitOrbit 中从 `A` 切到 `B`（Undo 栈记录切回 `A`），随后在 VS Code / 外部终端切到 `C`，再回 CommitOrbit 点 Undo：当前实现不会检查 HEAD 是否还在 `B`，会把用户直接从 `C` 切回 `A`。虽然工作区脏保护（`would be overwritten`）仍在、不会硬重置丢改动，但会破坏用户外部工作状态预期。
- **修复**：在 Undo `switch` / `create_branch(checkout)` 记录中保存 `fromBranch/fromHead` 与 `expectedHeadBranch`；Undo 前读取当前 HEAD，若当前 HEAD 不等于本工具预期的切换后分支/提交，则拒绝执行并明确提示“当前分支已在外部变更（当前为 X，预期为 Y），请手动切换或重新加载后确认”，而不是盲目切回。

### P2-4 Store 异步 Diff 竞态：部分选区变更路径不递增 `diffSeq`，过期响应回填覆盖
- **位置**：`src/stores/graph.ts:404-435`（`refreshSelectionDiffs`）与 `437-454`（`loadCommitDiff` 用 `req === diffSeq` 校验）。
- **精确范围说明**：`clearSelection()`（第 358 行）**有** `diffSeq++`，是安全的。存在缺口的路径在 `refreshSelectionDiffs`：
  - `sel.length === 0` 分支（429–434）：清空 `activeDiff` 但不递增 `diffSeq`；公开交互中**点击已选中节点取消选择**（`toggleSelect` → 内部 `setSelection([])`）会走到这里。
  - 双选中任一虚拟节点早退分支（419–425）：清空 `activeDiff` 后直接 `return`，不递增 `diffSeq`；公开交互中**在已选真实提交未加载完 Diff 时再点选“未提交（UNCOMMITTED）”节点**即可触发。
  - 单选 stash 但 `stashes` 中已找不到该 stash（412–415 `if (st)` 不成立）时，既不发新请求也不递增序号。
- **实测证据**（打包真实 Pinia store + Mock 慢 IPC 响应）：
  - 对照组 `clearSelection()`：返回过期响应后 `activeDiff` 保持 `null`（正常）。
  - `toggleSelect` 取消到空选区：过期响应返回后，`selectedShas = []` 但 `activeDiff.headLabel = "STALE"`。
  - 追加选中 `UNCOMMITTED` 触发双虚拟早退：`selectedShas = ["s00000099", "UNCOMMITTED"]` 但 `activeDiff` 被填成 `"STALE"`。
- **修复**：把 `diffSeq++` 与 `compareSeq++` 提到 `refreshSelectionDiffs` 入口（每次选区变化统一使旧请求失效，并让后续 `load*Diff` 复用该序号或各自递增，但所有清空/早退分支必须先递增）；单选失效 stash 分支也显式 `activeDiff = null` 并使旧请求失效。

### P2-5 前插新分支提交后游标未同步偏移，出现连续“翻页 0 条”空窗
- **位置**：`src/stores/graph.ts:686-701`（`performRefresh` 把 `freshAdded` 拼到 `realOld` 前，但不调整 `nextCursor`）与 `741-765`（`loadMoreLocal` 用后端全局 `order` 的数值 offset 做游标，过滤 `commitMap` 已有项后 append）。
- **根因**：后端 `order` 数组因新分支/新提交插入而在头部变长，前端 `nextCursor` 仍是旧的全局下标（如 400）。前插的 1000 个提交已在前端 `commitMap` 中，但游标还落在这些已加载提交区间内，每次取回 500 条都被过滤为空，`nextCursor` 却照常后移。
- **实测证据**：初始加载 400 条 → 外部新增基于 `main[50]` 的 1000 个新分支提交并刷新 → 已加载变为 1400 条，但 `nextCursor` 仍为 `"400"`。随后连续 4 次 `loadMoreLocal()`：
  - 第 1 次：`addedCommits = 0`，`nextCursor` 400 → 900
  - 第 2 次：`addedCommits = 0`，`nextCursor` 900 → 1400
  - 第 3、4 次：各新增 500（游标到 1400 后才开始拿到未加载提交）。
  - 正面结果：整个前插 + 追加过程中**拓扑违例 0**、追加分页阶段**原有节点基准坐标位移 0**。
- **修复**：
  1. 短期方案：刷新后把 `nextCursor` 调整为 `Number(nextCursor) + freshAdded.length`（当游标非空时），使游标仍指向后端 `order` 中“第一条未加载旧提交”的位置；若前插提交插在了未加载游标区间之后，还需去重保护（现有 `commitMap` 过滤已兜底）。
  2. 更稳健方案：后端分页游标从纯数字 offset 改为“最后一条提交的 SHA + 拓扑序号”（或基于不可变快照的 token），避免 refs 集合变化导致 offset 语义漂移；同时空页自动连续拉取直到拿到新节点或 `hasMore=false`（设最大连续空页保护），避免用户滚动到底“卡住不动”。

### P2-6 实时刷新链路存在后端全量重走 + 前端全量重建 + 历史改写截断三类放大
- **位置与表现**：
  - **前端无新增也全量重建**：`src/stores/graph.ts:701` 在非 `historyRewritten` 分支无条件调用 `rebuildLocalPreserving(nextReal, true)`。用户在终端只执行 `git add`（仅修改 `.git/index`，触发 watcher 事件）且 `freshAdded.length === 0` 时，也会把全部已加载节点重排一次。实测在 Node 纯布局层对 20,000 个已加载提交做无变化刷新，单次前端布局重建耗时 **21.2–34.6 ms**（已超 60fps 单帧 16.7ms 预算，尚未计浏览器 DOM/重绘）。
  - **后端每次刷新全量 revwalk**：`refresh_repository` 每次都重新执行 `open_and_load`（遍历 refs、完整 `DateOrder` walk 并缓存）。Release 下 10 万提交无变化刷新也需 **502.3 ms**；Debug 下需 **7.58 s**。且 `added` 是与后端缓存 `session.order`（全仓库可达提交）做差集，**无数量上限**：若后台一次性 fetch 了 10 万个新提交，单次 IPC 会把 10 万提交全部解码并序列化推给前端，再触发前端 10 万+ 全量重排。
  - **历史改写截断已加载历史**：`graph.rs:471` `head_limit = loaded.len().clamp(400, 2000)` 配合 store `loadedShas` 只传前 20,000 条（`graph.ts:661`）：当发生 rebase/reset 判定 `historyRewritten=true` 时，`graph.ts:675` 直接用 `res.headPage.commits`（最多 2,000 条）替换全部已加载列表。若用户原本已加载 50,000 条历史，rebase 后会被静默裁成最多 2,000 条并把游标重置到 2000。
  - **持锁解码与路径 key 不一致**：
    - `src-tauri/src/graph.rs:419-435`（`get_graph_page`）与 `496-509`（`get_commit_detail`）直接用入参 `path` 做 session Map 查找，而 `open_repository`（338–365）以 `canonical_key` 规范化路径为 key。若前端或后续调用方传入非规范形式（尾斜杠、`/` 与 `\` 差异、`.`/`..`），`ensure_session_in` 会**重复建立一份全量提交遍历会话**，`map.get(&path)` 也查不到规范 key。
    - `get_graph_page` 在持有 `sessions` Mutex 期间调用 `build_page` 解码提交，并发请求只能串行。
- **修复**：
  - 仅当 `freshAdded.length > 0` 或分支 ref 拓扑相关位置变化时才重排，否则只更新 refs 徽标与工作区状态；`git add` 等纯 index 变化走轻量工作区刷新。
  - `added` 分页或设上限（如前 2000 条 + 提示手动加载更多），`loadedShas` 传当前全部已加载集合哈希摘要或分批校验；`historyRewritten` 时按“已加载数量（不封顶 2000，或分多页拉满）”恢复历史切片，避免静默丢节点。
  - 后端所有命令入口统一使用同一个 `canonical_key(&path)?` 解析 session；在锁内只克隆分页所需的 SHA 切片，释放锁后再解码。

### P2-7 后端边界与稳定性细节（溢出 panic、错误码语义混同、子进程管道/超时/locale）
1. **`offset + limit` 无保护加法导致接口 panic**：
   - 位置：`src-tauri/src/graph.rs:374` `let end = (offset + limit).min(total);`；第 430 行 cursor 解析失败静默回退 0；`limit` 无上限。
   - 实测：通过真实 IPC 调用 `get_graph_page` 传 `cursor: "1", limit: 18446744073709551615`（u64 最大值），worker 线程触发 `attempt to add with overflow` panic（日志出现 `tokio-rt-worker panicked at .../graph.rs:374:15`）。因外层有 `spawn_blocking` 的 `JoinError` 兜底，主进程未崩溃，但接口报错且污染 panic 日志。
   - 修复：`offset.saturating_add(limit).min(total)`；限制 `limit` 最大值（如 `1..=2000`）；cursor 非数字时返回明确参数错误而非静默重置为第 0 页。
2. **`merge-base` 非零退出码被一概当作“无共同祖先”**：
   - 位置：`src-tauri/src/attribution.rs:119-123`（以及 `git_cli.rs:612-616, 618-623`）。
   - 精确边界：**超时或进程启动失败**会经 `run_git_strs(...)?` 直接返回 `Err(TIMEOUT)`，不会被吞掉。但 git 正常启动后返回非零退出码时，除退出码 1（确实无 merge-base）外，**退出码 128（对象库损坏、缺父对象、sha 对象丢失等致命错误）也会被误报为 `merge_base_sha: None` 和 0 ahead/0 behind（无关历史）**；`preview_merge` 的 `merge_base` 查询同样静默变 `None`。
   - 修复：区分 `code == 1`（无共同祖先）与 `code >= 128 / 其他`（返回带 stderr 的错误），只有 `code == 1` 才走 unrelated histories 分支。
3. **`run_git_capped` 子进程生命周期与 stderr 读取隐患**：
   - 位置：`src-tauri/src/git_cli.rs:100-145` 及 `base_command`（87–97）。
   - 问题：stdin 未显式设 `Stdio::null()`、**无超时机制**；stderr 线程用 `.take(256*1024).read_to_end()` 读满 256KB 后闭包结束并 **drop 关闭读端**，子进程继续写 stderr 会收到 EPIPE/SIGPIPE 提前失败（或某些忽略写错误的进程进入无人读取状态）；无超时也意味着异常挂起的 git 进程（如锁等待/外部 diff 工具挂起）可无限期占用 worker。
   - 修复：复用或对齐 `ops.rs` 的 `run_git_ops` 管道排空模式（后台线程持续读到 EOF、只保留前 N 字节），stdin 设 `null`，加超时 kill 与 `--no-ext-diff`。
4. **`ops.rs` 超时 kill 后的孙进程管道占用 & 英文错误串匹配**：
   - 位置：`src-tauri/src/ops.rs:164, 181`（超时只 `child.kill()` 后直接子进程，随后 join drain 线程；若 hook 等孙进程继承了 stdout/stderr 写端且未退出，drain 线程永远读不到 EOF，`join()` 仍会无限阻塞）；`239-292`（`classify_failure`、`parse_overwritten_files` 依赖英文 stderr 文本如 `would be overwritten by`、`already exists`），且未给 git 设 `LC_ALL=C`。
   - 修复：启动命令统一注入 `.env("LC_ALL", "C")` 保证英文错误文本可解析；超时时 Windows 使用 Job Object 终止整个进程树（或 `taskkill /T /F /PID` 兜底），drain join 加超时。

### P2-8 M4-B 强重叠规则召回率有限，需校准产品文案预期
- **位置**：`src/core/conflict.ts`（`relateGroups` 强重叠/紧邻分类逻辑）与对应 UI 展示组件。
- **实测对照**：120 组随机双侧改动与真实 `git merge-tree` 对比：
  - 97 个 Git 判定干净合并的文件中，算法判出 `overlapCount > 0` 的数量为 **0**（强重叠规则**无误报**，是很好的安全特性）；
  - 23 个 Git 判定冲突的文件中，仅 **6 个（26%）** 被归为 `conflict-overlap`，其余 **17 个（74%）** 归为 `only-adjacent`（紧邻），`no-overlap` 为 0。
- **解读**：Git 冲突判定的上下文敏感（默认 3 行上下文重叠、删除-插入交错块合并等）比“编辑块直接相交”更宽。项目算法文档已说明相邻行也可能冲突，但 UI/文案若把 `only-adjacent` 描述成“只是挨得近、问题不大”，用户容易低估风险。建议文案统一为“**未检出直接行重叠，但处于冲突上下文邻近区；是否冲突仍以合并预检 `git merge-tree` 为准**”，突出 M4-B 是解释工具而非替代预检的判定器。

### P2-9 HUD 的 FPS 与 `drawMs` 口径失真，不能作为性能验收依据
- **位置**：`src/render/GraphRenderer.ts:330-366`。
- **问题**：
  1. `loop` 无论 `dirtyBase` / `dirtyTop` 是否为 false 都在累计 rAF 间隔算 FPS，第 358 行 `fps: this.dirtyBase || this.drag.mode !== '' ? this.fps : this.fps` 三元两分支完全相同（疑似原本想区分“活动 FPS / 空闲静态显示”，写成了恒等式）。
  2. `lastDrawMs`（341–345）只计时 `renderBase()` 的 JS 提交耗时，既不包含 `renderTop()`（347–349）与 HTML 标签池更新，也不包含浏览器 Canvas 光栅化/GPU 合成时间。实测空闲无任何绘制时 HUD 仍显示 `56 FPS · 绘制 0.4ms`；平移中 HUD 显示 `绘制 0.2ms`，独立包装 rAF 回调测得含顶层绘制的回调 p95 约 1.2ms。
- **修复**：区分“活动绘制帧耗时（含 base+top+标签更新）”与“帧间隔 FPS”，空闲未重绘时 HUD 明确显示“空闲（无重绘）”或最近活动窗口 FPS；删掉恒等三元式。真实 60fps 验收建议用浏览器 Performance trace / WebView2 GPU 合成帧时间，而非自报 HUD。

### P2-10 DiffViewer 紧凑模式与预算边界可导致超大 DOM 一次性渲染 / 跳转错位
- **位置**：`src/components/DiffViewer.vue:130-170`。
- **问题**：
  - `isExpanded`（153–156）：只要 `props.compact && props.diff?.files.length === 1` 就恒为 `true`。M4-B 双栏视图每侧各传 1 个文件的大 patch（最大 2 MiB，可达数万至十余万行），会一次性生成数十万个 `<tr>/<td>` DOM 节点，造成布局与渲染长时间卡顿。
  - `defaultExpanded`（130–145）：第 139–140 行都有 `count > 0` 条件，导致**第一个文件**无论多大（只要预算未超就绕过行数预算）都直接展开。
  - `isJumpLine`（164–170）：`jumpTarget` 同时传 `newLine` 与 `oldLine` 时，任意上下文行或删除行的 `oldLine` 等于目标值也会命中，可能把滚动定位到目标新增行前面的旧行。
- **修复**：紧凑模式单文件同样受展开预算约束（默认只展开冲突行所在区间 ±N 行或设最大自动渲染行数，超出提供“点击展开全文”）；`defaultExpanded` 第一个文件也检查硬上限（如 2200 行）；跳转定位以侧别优先匹配（目标侧只看 `newLine`，来源/旧侧只看 `oldLine`）。

---

## 五、低严重级问题与代码质量改进项（P3）

1. **CSP 关闭**：`src-tauri/tauri.conf.json:26` 为 `"csp": null`。已检查前端组件均使用 `{{}}` 文本插值、`GraphRenderer` 标签池使用 `textContent` 式更新，未发现 `v-html` 注入点，现实 XSS 风险较低；但作为纯本地应用仍建议开启最小 CSP（如 `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src ipc: http://ipc.localhost`）。
2. **纯 DPR 变化不触发 Canvas 重建**：`src/render/GraphRenderer.ts:175-203` 仅用 `ResizeObserver` 监听 stage CSS 尺寸。实测用 CDP 只把 DPR 从 1 改为 2（CSS 尺寸不变）时，Canvas 仍保持 1080×816（旧 DPR），会短暂模糊；改为同时变化 CSS 尺寸后正确变为视口×2。可监听 `window.matchMedia('(resolution: ' + devicePixelRatio + 'dppx)')` 变化或在每帧 loop 检查 `window.devicePixelRatio` 是否变化，变化时调用 `resize()`。
3. **横向拖拽节点的可见性候选裁剪**：`GraphRenderer.ts:369-383`（`collectVisible`）用节点未偏移的 `bx` 计算候选 index 区间，循环内只过滤 `sy` 不过滤 `sx`。用户把节点沿横向拖出较远位置后，该节点可能被候选区间排除而漏画（或反向不在候选范围）。由于 margin 有 420px，常规拖动影响小，建议过滤条件补上 `sx` 或对拖拽偏移节点单独遍历绘制（offsets 数量通常很少）。
4. **宽泳道下 `appendLayout` 的 lane 查找成本与 hint 覆盖保护**：
   - `src/core/layout.ts`（约 202–220 行）`appendLayout` 为每个新提交线性扫描 `lanes` 匹配 sha，在极端多分支超宽泳道下趋近 `O(N × lanes)`；可在 `LayoutState` 中维护 `laneIndex: Map<sha, lane>` 实现 O(1) 查找。
   - hint 回退分支在 `matching.length === 0` 时直接写 `lanes[hint.lane]`，未校验该槽当前是否已被其他预期提交占用；本次 10 万/15 万压测未观测到老节点位移（0），建议加占用检查防极端拓扑覆盖。
5. **交互小瑕疵**：
   - `src/components/BranchPanel.vue:26`：当前所在分支行未禁用点击切换，点击当前分支也会执行 `git switch` 并压入一条无意义的 Undo 记录（建议对 `branch.name === currentBranch` 禁用切换按钮/忽略点击）。
   - `src/components/DivergenceCard.vue:140-142` 与 `src/App.vue:457-460`：分叉列表只从已加载 `commitMap`/`details` 查 subject，未加载进图的分叉提交只显示 SHA（subject 为空）；点击后能拉详情但无法在图上定位到该节点。建议在 M4-A 返回结构里直接携带 ahead/behind 条目的 `{sha, subject, time}`（或在列表按需批量补 subject），或点击时支持临时加载目标邻域。
6. **linked worktree 边界支持不完整**：
   - `graph.rs` `collect_stashes` 用 `PathBuf::from(git_dir).join("logs/refs/stash")` 读 stash reflog；linked worktree 的 `git_dir` 是 `.git/worktrees/<name>`，而 stash reflog 属于共享的 common git dir，可能漏读 stash。
   - `watcher.rs` 监听 `repo.path()`（worktree git dir）而非 commondir，其他 worktree 写入共享 `refs/heads` 的变更可能收不到监听事件（手动刷新仍可恢复）。
7. **测试自包含性与验收口径**：
   - `src-tauri/src/graph.rs:588` 和 `:637` 单测硬编码 `r"E:\IDEA\codehub"`、`r"E:\commitorbit"`；`stash_refs_and_virtual_sha_are_isolated_from_main_topo` 在仓库无 stash 时 `for` 循环零迭代、**没有任何断言就通过**（换台机器或仓库无 stash 时属于“假绿”）。建议全部改用 `tempfile` 自建仓（项目 dev-dependencies 已具备临时目录能力）并在循环前 `assert!(count > 0)`。
   - `test:layout` 脚本输出 layoutMs/append50kMs 但不断言阈值（本次 15 万布局 212.6ms、追加 5 万 385.5ms）；`AGENTS.md` 记录参考 10 万布局约 186ms，本次 10 万量级实测约 212ms（慢约 14%，机器波动范围内，且无断言兜底）。建议为性能回归设宽松但明确的 CI 阈值（如基线 +50%），并防止 Debug Rust 后端成为日常性能体验的短板。
8. **构建产物建议**：`package.json` 提供 `exe:release`（`tauri build --no-bundle --release`）脚本，并在 README 中说明 Debug EXE 在 10 万提交下首次打开约 5.65s、全量刷新约 7.58s（Release 分别约 0.48s / 0.50s），避免用户按文档直接运行 Debug EXE 误判“大仓卡顿”。

---

## 六、值得肯定的工程质量（正面结论）

1. **纯本地与去 CodeHub 化硬约束 100% 合规**：依赖表干净，无 Element Plus、无 libgit2（`git2`）、无 Ollama/LLM 调用、无云端 API；CSS 中无星空渐变、无 `@keyframes` 装饰动画（仅有一处普通面板阴影 `box-shadow`），视觉定位与 M4 本地确定性归因边界执行到位。
2. **拓扑正确性与内存控制过硬**：
   - 真实 10 万提交仓库拉满全部 201 页，**100,000 个唯一 SHA，父子拓扑违例 0**。
   - Rust Release 后端在全部翻页后进程工作集仅 **61.5 MiB**（open 后 33.8 MiB）；Debug 下也仅 66.8 MiB。
   - `appendLayout` 分页追加保持老节点坐标不动（store 实测追加阶段位移 0），`test:m2` 零屏移与 lane-hints 用例扎实。
3. **性能底线架构落实到位**：Canvas 尺寸严格等于视口 × `min(dpr, 2)`（实测精确到像素）；固定 260 个 HTML 标签槽位循环复用；`shallowRef`/`markRaw` 隔离大数组；`collectVisible` 利用主轴坐标与 index 的线性关系实现 O(1) 候选区间求取，无需每帧遍历 10 万节点；大 IO 均走 `spawn_blocking` 与 offset 分页；单帧 JS 回调开销实测 p95 约 1.2ms。
4. **Git 子进程写操作与 Undo 安全设计良好**：`run_git_ops` 做了 stdin 关闭、`GIT_TERMINAL_PROMPT=0`、`GIT_EDITOR=true`、Windows `CREATE_NO_WINDOW`、超时 kill 与双管道持续排空（存前 N 字节但读到 EOF，防管道写满死锁）；分支/标签/切换写操作对非安全目标做校验，Undo 更新 ref 使用 `git update-ref` 期望值 CAS 校验且**不使用 `reset --hard`**，冲突覆盖保护交给 Git 原生检查。
5. **IPC 契约与模块可测性较好**：`ipc_tests.rs` 用 Tauri mock IPC 覆盖了 camelCase 参数与主要序列化往返，还有真实 `repo-changed` 事件链路测试；后端 M4 归因 patch 2MB 截断做了 UTF-8 边界安全处理并向 UI 返回 `truncated` 黄色提示；强重叠算法在 120 组随机 fuzz 中保持 **0 误报**。
6. **包体积控制优秀**：生产 JS gzip **67.82 kB**（与文档标称 67.8 KB 几乎一字不差）、CSS gzip 6.09 kB，在包含 Vue 3 + Pinia + 完整布局/渲染/Diff 功能的桌面应用里非常轻量。

---

## 七、建议修复优先级路线图

1. **第一批（立即修复，阻断验收）**：
   - P1-1：`run_git_capped` 不再把 `capped` 伪装成 `code=0`；`-z` 输出按 NUL 边界截断；`preview_merge` 对 `capped` 保守判非 clean 并显式提示结果过大。
   - P1-2：去掉 `Math.min/Math.max(...数组)`，改循环标量统计。
   - P1-3：`analyzeConflictOverlap` 改区间相交筛选 + 标准并查集去重合并，移入 Web Worker 或分片执行并加输入规模护栏。
2. **第二批（核心正确性与安全网，紧随第一批）**：
   - P2-1：`rev-list` 补 `--literal-pathspecs`。
   - P2-2：hunk 行解析修正 + `--numstat -z` 精确统计 + `--no-ext-diff`。
   - P2-3：Undo `switch` / `checkout` 前校验当前 HEAD 仍为预期分支。
   - P2-4：`refreshSelectionDiffs` 入口统一使旧 `diffSeq`/`compareSeq` 失效。
   - P2-5：前插后修正 `nextCursor` 偏移 + 空页连续拉取保护。
   - P2-6：`freshAdded` 为空时不全量重排；`historyRewritten` 不静默把已加载历史裁到 2000 条；后端统一 canonical key 且锁外解码；`added` 设上限/分页。
3. **第三批（健壮性、文案与工程化收尾）**：
   - `offset.saturating_add(limit)` 与 limit/cursor 校验、`merge-base` 仅 code==1 视为无共同祖先、`run_git_capped` 管道持续排空 + 超时 + stdin null、`LC_ALL=C` 与进程树超时清理（P2-7）。
   - HUD 指标口径修正（P2-9）、DiffViewer 紧凑模式行预算与跳转定位修正（P2-10）、M4-B 邻近冲突文案校准（P2-8）。
   - 开启最小 CSP（P3-1）、补 `exe:release` 脚本、将 `graph.rs` 硬编码路径测试改为自包含临时仓库并加非空断言、补齐关键复现场景的回归测试。
   - 若追求 `<0.8s` 桌面冷启动指标：用 Release EXE 重测，并考虑压测数据延迟到首帧之后生成（当前 store 初始化即同步 `loadBenchmark(100000)`，见 `graph.ts:1105`，增加约 80ms 首帧前 JS 工作）及减少首次 WebView2 环境冷创建开销。
