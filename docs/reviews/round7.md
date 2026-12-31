# CommitOrbit 第七轮代码复审报告

- 审查对象：`E:\commitorbit`，`main` 分支 HEAD `cbe99e5`（`fix: frame orbit default view and fit window to work area`）
- 上轮审查基线：`507bdc8`（第六轮，报告 `commitorbit-review-report-round6.md`）
- 审查方式：只读审查（未修改业务源码、未 commit/push）、基线构建与测试、对运行中的新 Release EXE 做实机验证
- 说明：本轮没有新增临时 Rust harness / Node 脚本；除 `npm run build` 与 `npm run exe:release` 更新的 `dist/`、`src-tauri/target/` 外，仓库零改动（`git status --short` 为空）

---

## 一、总体结论

**第六轮提出的 R6-1（横向星轨默认取景裁切，P1）、R6-2（窗口被任务栏遮挡，P3）、R6-3（`--no-sandbox` 需文档化，P3）全部按建议修复，并在真实运行的新 Release EXE 上逐项量测验证通过；本轮改动未引入功能回归。基线 `typecheck` / `test:layout` / `test:m2` / `test:m4` / `test:regression` / `build` / `cargo check` / `cargo clippy -D warnings` 全绿，`npm run exe:release` 成功。**

唯一未通过项是 Rust 单测 `git_cli::tests::merge_preview_over_4mib_never_reports_clean`：在本机当前（明显变慢的）环境下连续 3 次触发 90 秒子进程超时而失败（`cargo test --lib` 27 passed / 1 failed）。经核查该用例本轮源码零改动，属**环境临界 + 测试规模贴阈值**导致的稳定性问题（见 R7-1），不是本轮改动引入的功能回归；但它是项目自身“最低验收标准”的阻塞项，建议顺手调小测试规模或给测试/产品超时留余量。

**签收建议：功能与体验层面可签收；建议按 R7-1 做一处测试/超时调整并单独复跑该单测后即可完全关闭第七轮。**

---

## 二、本轮变更范围（`git diff --stat 507bdc8..HEAD`）

```
 AGENTS.md                   |  16 ++++--
 README.md                   |  17 +++++--
 scripts/test-m2.mjs         |  40 ++++++++++++++-
 src-tauri/src/lib.rs        |  42 ++++++++++++++++
 src-tauri/src/window_fit.rs | 116 ++++++++++++++++++++++++++++++++++++++++++++
 src-tauri/tauri.conf.json   |   2 +-
 src/core/viewport.ts        |  28 +++++++++++
 src/render/GraphRenderer.ts |  33 ++++++++++---
 8 files changed, 277 insertions(+), 17 deletions(-)
```

单提交 `cbe99e5`，内容与第六轮报告的建议一一对应：横向星轨默认相机（`viewport.ts:18-28`）、resize 相机锚定（`viewport.ts:30-40` + `GraphRenderer.ts:205-220`）、补充 `test:m2` 取景/锚定断言（`test-m2.mjs:168-204`）、`window_fit.rs` 工作区适配纯函数及 3 项单测（`window_fit.rs:24-60, 62-115`）+ `lib.rs:14-53` 的 `setup` 调用、`tauri.conf.json` 高度 900→860、README/AGENTS 文档（`--no-sandbox` 说明与窗口适配说明、gzip 71.1KB、Rust 单测 28 项）。

---

## 三、第六轮问题逐项核验

| 编号 | 第六轮问题 | 结论 | 证据 |
|---|---|---|---|
| **R6-1** | 默认横向星轨视角主链贴画布顶边被裁切；`resize()` 不锚定导致最大化后漂移出可视区（P1） | ✅ **已修复（实机量测）** | 见 3.1 |
| **R6-2** | 1440×900 在 150% 缩放小屏上外框超出工作区、底部被任务栏遮挡（P3） | ✅ **已修复（实机量测）** | 见 3.2 |
| **R6-3** | 默认 `--no-sandbox` 的安全取舍未文档化（P3） | ✅ **已文档化且与实现一致** | 见 3.3 |

### 3.1 R6-1 横向星轨取景与 resize 锚定（真实 EXE 像素级测量）

代码核对：
- `viewport.ts:18` `ORBIT_TOP_PAD = 72`；`orbitDefaultCamera(view, scale=1)`：`x = -view.width*0.28/scale`、`y = (view.height*0.5 - ORBIT_TOP_PAD)/scale`。代入 `worldToScreen` 可得 `world (0,0) → (0.78·w, 72)`，与注释一致。
- `GraphRenderer.resetView()`（`GraphRenderer.ts:331-346`）orbit 分支改走 `orbitDefaultCamera(this.view, 1)`；compact 分支保持 `scale=1` 与原有 `0.36/0.4` 取景。
- `GraphRenderer.resize()`（`GraphRenderer.ts:205-225`）：首次测量只记录 `view`（`hasMeasuredView=false` 不锚定，且构造函数同步 `resize()`，`setLayout→resetView` 拿到的是真实视口）；之后尺寸变化走 `anchorCameraOnResize`（保持每个世界点在屏幕坐标中的位置不变）。构造/加载时序已核对，`resetView` 不会拿 `{1,1}` 视口取景。
- `test-m2.mjs:168-204` 新增 `orbit-camera-framing`：3 组视口断言主链 `screenY == ORBIT_TOP_PAD`、最新提交在 78%、lane 1 可见；1200×900→1200×800 / 1440×860 / 1000×700 resize 后主链仍在 `[60, h-60]` 且相对偏移不变；尺寸往返回到原位。**通过。**

实机验证（新构建 Release EXE，`commitorbit.exe` 13.41 MB，PID 21296，DPI 150%，启动后自动打开 `E:\commitorbit`，默认横向星轨，13 个提交）：

| 测量项 | 期望 | 实测 |
|---|---|---|
| 主链（世界 y=0）相对画布顶部的 CSS 偏移 | 72 CSS px（108 物理 px @1.5x） | 画布顶物理 y=170，主链节点/连线中心物理 y=277.5 → 偏移 **107.5 物理 px = 71.7 CSS px**（像素取整） |
| 最新提交（HEAD `cbe99e5`）水平位置 | 视口宽度 78% 处 | ≈77%（画布宽 ~1097 CSS，节点中心距画布左 ~847 CSS） |
| 最大化（2240×1400）后主链相对画布顶偏移 | 不变（锚定生效） | 画布顶 159，主链 266.5 → **107.5 物理 px，不变** |
| 还原（2182×1292）后同上 | 不变、窗口回到原位 | 画布顶 188，主链 295.5 → **107.5 物理 px**；窗口矩形还原为 (29,18)-(2211,1310) |
| 切纵向紧凑再切回横向 | 两个方向都能正常出图、切回归位 | 紧凑：竖向主链（x=1432，266 个青色纵线像素），标签/节点完整；切回横向：主链偏移回到 **107.0 物理 px ≈ 71.3 CSS**、同行青色像素数 636 与默认一致 |
| 滚轮缩小 4 档后点「回到最新」 | 恢复 scale=1 与默认取景 | 缩放后主链 rel 280 物理 px → 点击后回到 **107.0 物理 px ≈ 71.3 CSS**（HUD 缩放 100%） |

视觉证据：`commitorbit-round7-orbit-fixed.png`（全窗口，13 个提交主链、标签、HUD「空闲（无重绘）· 最近活动绘制 1.3ms · 可见节点 9/13 · 标签 9」、右侧工作台/合并预检全部可见）；`commitorbit-round7-orbit-top.png`（副栏 + 画布顶部放大：`main`、`fix: frame orbit default view and fit ...`、`cbe99e5` 等两行标签与节点圆完整，上方留白充足，不再贴顶裁切）。

> 观察（P4，非缺陷）：锚定采用“保持屏幕位置不变”，因此窗口最大化后主链仍距画布顶 72 CSS，但“最新提交在 78%”只对初始取景/「回到最新」生效（最大化后相对新宽度约 65%，右侧留白变多）。这符合“不漂移”的设计目标，如需最大化后也重新构图可另议。

### 3.2 R6-2 窗口工作区适配（实机验证）

代码核对：`window_fit.rs:24-60` 纯函数 `fit_outer_to_work_area(outer, inner, work, margin)`：仅当外框尺寸超出「工作区 − 2×margin」时，用 `outer - inner` 得到标题栏/边框厚度，按 `min(outer, avail) - chrome` 换算内框尺寸并居中；未超出返回 `None` 不打扰系统摆放。单测 3 项覆盖：150% 缩放 2240×1400 工作区 2240×1328（外框 2160×1400 → 内框 2160×1242、位置 (40,18)）、已适配不打扰、副屏偏移 + 仅宽度越界时只收窄宽度。`lib.rs:14-53` 在 `setup` 中取 `current_monitor`（回退 `primary_monitor`）、`outer_size/inner_size`、`work_area`，`margin = 12 × scale_factor`，调用 `set_size(PhysicalSize inner)` + `set_position`。

实机验证（本机 2240×1400 物理、150% 缩放、任务栏 72 物理 px → 工作区 2240×1328）：
- 窗口外框矩形 **(29, 18) - (2211, 1310)**，尺寸 2182×1292：底边 1310 ≤ 1328（距工作区底 18 物理 px，即 12 逻辑 px 的 margin），四边均在 2240×1328 内，X 居中（(2240−2182)/2=29）。
- 未最大化状态下底部 HUD「空闲（无重绘）· …」与图例「主线/开放 · 可干净合并 · 评审/标签 · 冲突预警」完整可见（第六轮时被任务栏遮挡）；见 `commitorbit-round7-orbit-fixed.png`。
- 最大化 → 还原后窗口回到 (29,18)-(2211,1310)。`tauri.conf.json` 高度 900 → 860 已生效。

### 3.3 R6-3 `--no-sandbox` 文档化

- `main.rs:8-11` 实现为 `if std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() { set_var(..., "--no-sandbox") }`。
- README「Windows WebView2 启动说明（`--no-sandbox` 回退）」与 AGENTS 第 6 条说明一致：仅本进程 WebView2 生效、外部设任意其他值**或空字符串**均会阻止注入（与 `is_none()` 行为一致）、长期改造方向已写明。本轮实测新 EXE 启动无黑屏，行为与该说明相符。

---

## 四、基线测试与构建结果（HEAD `cbe99e5`）

| 项目 | 命令 | 结果 | 关键数据 |
|---|---|---|---|
| 类型检查 | `npm run typecheck` | ✅ 通过 | 无输出 |
| 布局基准/护栏 | `npm run test:layout` | ✅ 通过 | 15 万：`dataGenMs 253.4 / layoutMs 248.9 / append50kMs 428.4 / checkedEdges 101170 / topologyViolations 0 / oldNodesMovedAfterAppend 0 / maxLane 16`（本轮与 cargo/后台程序并行，且当前机器明显偏慢；上轮 205 / 355.9，阈值 2000/3000） |
| M2 | `npm run test:m2` | ✅ 通过 | `checks` 新增 `orbit-camera-framing`（共 9 组） |
| M4 | `npm run test:m4` | ✅ 通过 | `cases: 11` |
| 回归（真实打包 Pinia store + Mock IPC） | `npm run test:regression` | ✅ 通过 | 8 组；`[R4-1] case7: headPage=2000, 载荷 314.0 KiB, performRefresh 219.8 / 202.0 ms` |
| 生产构建 | `npm run build` | ✅ 通过 | `index.js 195.48 kB (gzip 71.11 kB)`、`conflict.worker 11.21 kB`、`css 32.37 kB (gzip 6.23 kB)`，1.55 s；与 AGENTS/README 标注一致 |
| Rust 编译检查 | `cargo check --all-targets` | ✅ 通过 | 0 警告 |
| Clippy | `cargo clippy --all-targets -- -D warnings` | ✅ 通过 | 0 警告 |
| Rust 格式 | `cargo fmt --check` | ⚠️ 失败（存量） | 6 个文件未格式化（attribution/git_cli/graph/ipc_tests/ops/watcher），与上轮一致，本轮未新增文件，AGENTS 已注明不做全仓格式化 |
| Rust 单测 | `cargo test --lib` | ⚠️ **27 passed / 1 failed** | 失败项 `git_cli::tests::merge_preview_over_4mib_never_reports_clean`（90s 超时），见 R7-1；新增 `window_fit` 3 项均通过 |
| Release EXE | `npm run exe:release` | ✅ 通过 | 5m45s（本轮机器偏慢），`commitorbit.exe` 14,061,056 字节（13.41 MB）；启动后空载工作集 31–32 MB（自动打开了 13 提交仓库） |

---

## 五、新发现问题

### R7-1（P2 · 测试稳定性/环境临界，本轮非代码回归；但不满足自身“cargo test 全绿”验收门槛）

**现象**：`cargo test --lib` 中 `git_cli::tests::merge_preview_over_4mib_never_reports_clean`（`git_cli.rs:1223-1268`，构造 32,000 个长文件名冲突文件，经 `preview_merge_inner` 调用 `git merge-tree`，上限 `GIT_MERGE_TREE_TIMEOUT = 90s`，`git_cli.rs:24/797`）连续 3 次以
`git 命令超过 90 秒未完成，已终止（可能是外部 diff 工具或锁等待挂起）` 失败（全量运行 27 passed / 1 failed；单独运行两次分别 106.37s、100.07s 失败，`ps` 均无残留）。

**归因（已排除本轮回归）**：
- 本轮 8 个改动文件不含 `git_cli.rs`/`graph.rs`；失败用例直接调用纯 Rust 函数 `preview_merge_inner`，不经过 Tauri 窗口/`window_fit`。
- 同载荷手动裸跑 `git merge-tree --write-tree --no-messages --name-only -z <A> <B>`（32,000 文件、145B 文件名）实测 **70.53 s**，输出 4,256,041 字节（>4 MiB）；第二轮同测试（真实 IPC，独立 harness）为 **30.3 s** 通过。即本机当前整体比第二轮慢 ~2.3×，该用例的 90s 超时余量仅 ~20%，`cargo test` 环境下叠加 setup/IO 抖动即越线。
- 结论：产品路径在第二轮已证明“超过 4 MiB 仍判 `clean:false, truncated:true` 且不出现半截路径”；当前是**测试规模贴着超时阈值**的问题。

**产品侧含义（应知情）**：在较慢机器上，3 万+ 冲突文件的合并预检会走到超时分支——`preview_merge_inner` 返回 `Err("git 命令超过 90 秒未完成…")`，不会误判 `clean`，但用户拿不到 `truncated:true` 与冲突文件前 200 条清单（而是看到错误提示）。

**建议（任选其一或组合）**：
1. 测试瘦身：`n` 降到 ~26,000 并把文件名 pad 加长（如 130–140 字符）使输出仍 >4 MiB（26,000×~170B≈4.4MB），merge-tree 耗时约降 20%；或为 `preview_merge_inner` 增加仅测试可见的超时参数（默认仍 90s）；
2. 产品降级：`run_git_capped` 超时且该调用是“预检”语义时，返回保守结果 `clean:false, truncated:true, conflictFiles:[]` + 说明“预检超时，保守视为存在冲突”，避免大仓库只看到报错；
3. 在 AGENTS「最低验收标准」旁注明该用例耗时 30–100s 且对环境敏感，慢机/CI 可单独跑；本次实测显示它可能单独耗时 ~100s。

### R7-2（P4 · 观察，不要求修改）
`fit_main_window` 在 `setup` 回调执行，窗口先按配置 1440×860 创建再被缩小/居中；正常机器上无感，极慢机器上可能出现一帧尺寸跳变。可接受。

### R7-3（P4 · 观察，不要求修改）
resize 锚定后「最新提交位于 78%」仅在初始取景与「回到最新」成立（见 3.1 说明）；若产品希望最大化后重新构图，可在 resize 不处于“用户已手动平移/缩放”状态时重新 `resetView()`，当前行为不构成缺陷。

---

## 六、结论与建议顺序

1. **R6-1 / R6-2 / R6-3 全部关闭**：代码、单测（`test:m2` 新增 `orbit-camera-framing` 断言块、`window_fit` 3 项）、真实 EXE（像素级 71.7 CSS px、最大化/还原锚定、切视图往返、滚轮+回到最新、窗口外框 2182×1292 落在 2240×1328 工作区内）三方一致。
2. **无新增功能缺陷**；本轮改动影响面小且边界清晰（新增纯函数 + 两处调用点 + 配置 + 文档 + 测试）。
3. **建议按 R7-1 调一下测试规模/超时（或加保守降级）**，然后单独复跑 `cargo test --lib` 使 28/28 在本机稳定全绿；此项完成后第七轮可完全签收。
4. 文档一致性：README/AGENTS 中 gzip 71.1KB、Rust 28 项与实测一致；`fmt` 存量 6 文件问题仍未处理（延续上轮，不属本轮引入）。

---

## 七、当前环境状态（审查结束时的留存）

- 仓库：`E:\commitorbit` 工作区干净，HEAD `cbe99e5`；仅 `dist/`、`src-tauri/target/`（被 gitignore）随本轮构建更新。
- 运行中的桌面端：本轮构建的 Release EXE（PID 21296，13.41 MB）仍在运行并已打开 `E:\commitorbit`，显示修复后的默认横向星轨视图（主链距顶 72 CSS px、13 个提交完整可见），窗口尺寸已被 `fit_main_window` 适配到工作区内。可自行关闭或继续操作。
- 证据文件（工作区）：`commitorbit-round7-orbit-fixed.png`、`commitorbit-round7-orbit-top.png`；上轮证据图保留：`commitorbit-round6-orbit-clipped*.png`、`commitorbit-round6-compact-ok.png`。临时截图已全部清理。
