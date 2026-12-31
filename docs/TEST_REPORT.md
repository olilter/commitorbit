# CommitOrbit（星轨）测试与验收报告

> **评估基线**：`main` @ `66a9d10`（R7-1 修复提交；收尾文档提交为 `4da1580`）
> **评估日期**：2026-12-31
> **最终结论**：M1 → M2 → M3 → M4 四个里程碑全部实现，八轮独立代码审查全部闭环；**第八轮复审完全签收，0 个待修缺陷（P1/P2/P3），项目处于可交付状态**。

本报告汇总项目的自动化测试基线、关键性能实测、专项边界验证与八轮代码审查的完整闭环记录。八轮审查均为**只读独立复审**：不修改业务源码，所有写仓库型验证都在系统临时目录的隔离仓库中执行，不触碰真实项目仓库；每轮报告原文存档在 [`docs/reviews/`](reviews/)。

---

## 一、测试范围与策略

| 层级 | 覆盖内容 | 载体 |
|---|---|---|
| Rust 单元 / IPC 测试 | 拓扑分页与游标越界保护、Diff 精确 numstat 与 `---` 内容行、三点对比 merge-base 退出码语义、刷新截断 / 前缀 / 非截断交错 headPage 合同、工作区超限截断、合并预检 4MiB 截断与超时保守降级、M3 写操作与 Undo CAS / 外部 HEAD 漂移、M4 分叉归因、窗口工作区适配、Tauri mock runtime IPC 序列化 + 外部 git 提交触发 `repo-changed` | `cargo test --lib`（29 项，全部在 `%TEMP%` 自建仓库） |
| 前端回归 | 真实 Pinia store + Mock IPC：Diff 竞态、纯前缀增量游标 / 空页、截断刷新（>2000）、非前缀交错刷新、`clearSelection` 复位 loading、兜底拓扑、5 万已加载前缀快路径、分支来回切换泳道稳定性 | `npm run test:regression`（8 组） |
| 布局算法压测 | 15 万节点生成 / 布局耗时、追加 5 万节点老节点零位移、严格拓扑违例检查、最大泳道数 | `npm run test:layout` |
| M2 功能回归 | 严格拓扑、虚拟节点、镜头补偿屏幕零位移、泳道提示、拖拽偏移、横向星轨默认取景与 resize 相机锚定、Diff hunk 解析等 9 组 | `npm run test:m2` |
| M4 功能回归 | 行号区间重叠归因、20 万行大补丁栈安全、密集交错性能护栏、降级预算等 11 项 | `npm run test:m4` |
| 工程化 | 类型检查、生产构建（gzip 体积 / Worker 分包 / CSP）、clippy 零警告、Release 单文件 EXE 打包 | `npm run typecheck` / `build` / `exe:release`、`cargo clippy --all-targets -- -D warnings` |
| 独立审查复测 | 每轮审查在仓库自带测试之外，另建独立脚本 / 真实 IPC harness / 真实 store 打包 / 真实 SFC SSR / 真实桌面端运行，对报告中的问题进行独立实证 | `docs/reviews/round1.md` ~ `round8.md` |

---

## 二、最新验收实测结果（第八轮复审，基线 `66a9d10`）

| 检查项 | 命令 / 手段 | 结果 | 关键数据 |
|---|---|---|---|
| 类型检查 | `npm run typecheck`（vue-tsc） | ✅ 通过 | 退出码 0 |
| 布局基准 | `npm run test:layout` | ✅ 通过 | count=150,000，layoutMs=226.3；追加 5 万=345.1ms；拓扑违例 0；老节点位移 0；maxLane=16 |
| M2 回归 | `npm run test:m2` | ✅ 通过 | `ok:true`，9 组（strict-topology … orbit-camera-framing、diff-hunks） |
| M4 回归 | `npm run test:m4` | ✅ 通过 | `ok:true`，cases=11 |
| 回归测试 | `npm run test:regression` | ✅ 通过 | `ok:true`，8 组；5 万已加载前缀快路径 headPage=2000、载荷 314.0 KiB、刷新 156.7~169.4ms |
| 生产构建 | `npm run build` | ✅ 通过 | `index-*.js` 195.83 kB → gzip **71.22 kB**；`conflict.worker` gzip 11.21 kB |
| Rust 单测 | `cargo test --lib` | ✅ 通过 | **29 passed / 0 failed**，66.37s（4MiB 合并预检大数据用例一次通过，单跑约 60~70 秒） |
| 静态检查 | `cargo clippy --all-targets -- -D warnings` | ✅ 通过 | 0 警告 |
| 格式化 | `cargo fmt --check` | ⚠️ 已知存量 | 6 个存量文件存在格式漂移（非功能问题，不影响交付） |
| Release 打包 | `npm run exe:release` | ✅ 通过 | 产出 `src-tauri/target/release/commitorbit.exe`（约 14.06 MB，内嵌前端 dist） |
| 独立前端断言 | 真实 `src/stores/graph.ts`（仅 mock `services/git`）+ 真实 `PrecheckList.vue` SSR | ✅ 通过 | 26/26 PASS（store 13 + SSR 13） |
| 独立后端验证 | 单测注入超时 + 真实 IPC 复测 | ✅ 通过 | 超时降级 `clean=false / truncated=true / conflictFiles=[] / note 有说明 / merge_base 保留`；非法 rev 等真实错误仍返回 Err |

---

## 三、关键性能与边界实测

| 场景 | 实测结果 | 说明 |
|---|---|---|
| 15 万节点全量布局 | layoutMs ≈ 226.3 ms | 追加 5 万节点 345.1 ms，拓扑违例 0，老节点位移 0，maxLane=16 |
| 10 万提交仓库打开 / 刷新 | Release ≈ **0.48s / 0.50s**；Debug ≈ 5.65s / 7.58s | Release 使用 `lto = "thin"`、`codegen-units = 1` |
| 5 万已加载 + 1 个前缀新提交刷新 | 载荷 **314.0 KiB**（优化前 ~7.71 MB），刷新 156.7~169.4 ms | 纯前缀增量快路径，`headPage` 封顶 2000，不清空 `commitMap`、不挤出最旧提交、选区保留 |
| 冲突行级归因（2 万隔行交错） | ≈ 72 ms | 扫描线 + 并查集 + 步数预算，Web Worker 异步执行，8 秒超时自动降级 |
| 20 万行单文件大补丁 | ≈ 51.6 ms，无栈溢出 | 已移除 `Math.min(...arr)` 大数组展开 |
| 合并预检 32,000 冲突文件（>4MiB） | `clean=false, truncated=true`，不再误判干净 | `run_git_capped` 保留真实退出码与截断标记 |
| 合并预检 `merge-tree` 超 90 秒 | 保守降级为冲突（`clean=false, truncated=true, conflictFiles=[], note`） | 绝不误判可干净合并；非法引用等真实错误仍报错 |
| 磁盘 / UI 主线程保护 | 大数据 IO 走 `spawn_blocking`；Canvas 仅视口尺寸 × DPR | 不创建超大 Canvas，不把大数组放进 Vue 深响应式 |

---

## 四、专项安全与边界验证

- **合并预检安全**：`git merge-tree` 纯内存演练（不落盘、不改 index），输出超过 4 MiB 截断时强制 `clean=false` 并展示「大量冲突（已截断）」；超时走保守降级并明确提示；`merge-base` 退出码 1（无共同祖先）与 128（真实错误）区分处理。
- **写操作安全**：分支 / 标签名经 `git check-ref-format` 校验并拒绝 `-` 开头参数注入；切分支前检查工作区、不提供无确认的 `-f` 强切；子进程统一关闭 stdin、`GIT_TERMINAL_PROMPT=0`、`GIT_EDITOR=true`、隐藏窗口、超时杀进程树。
- **Undo 安全网**：只撤销本工具发起的写操作；`switch` 回退前校验外部 HEAD 漂移（`HEAD_DRIFTED`），引用移动回退使用 `git update-ref <ref> <old> <new>` CAS，外部新提交推进后拒绝回退并保留栈顶；绝不 `git reset --hard`。
- **刷新与分页一致性**：统一按 `addedIsPrefix` 分流——纯前缀走轻量增量快路径；非前缀 / 截断走一致前缀 `headPage` 整体替换，保证不丢新、不丢旧、拓扑 0 违例。
- **归因可解释性**：「为什么会分叉 / 为什么会冲突」完全基于 Git 原生数据 + 本地确定性算法，不联网、不调用大模型；行级归因仅作辅助参考，是否冲突始终以 `merge-tree` 预检结果为准。
- **桌面端窗口与渲染**：默认横向星轨保留 72px 顶部留白，窗口 resize 锚定相机；默认窗口按显示器工作区自动缩小居中；Windows WebView2 默认 `--no-sandbox` 回退及其缘由已文档化（仅本进程，加载本地 `dist` + 严格 CSP）。

---

## 五、八轮代码审查闭环记录

| 轮次 | 审查基线 | 核心发现 | 闭环结果 | 报告原文 |
|---|---|---|---|---|
| 第一轮 | `7123b40`（M3+M4 初次提交） | 3 项 P1（合并预检 >4MiB 误判 clean、586 KiB 补丁栈溢出、主线程平方级归因卡死）+ 多项 P2/P3（pathspec 字面化、Diff 增删漏算、Undo 漂移、Diff 竞态、分页游标等） | `4a00fb4` 集中加固，补回归测试与 Worker 化 | [round1.md](reviews/round1.md) |
| 第二轮 | `4a00fb4` | 一轮 3 项 P1 全部实证修复；新发现 NEW-1（P1：新增 >2000 截断时丢提交）、NEW-2/3（P2：`clearSelection` loading 卡死、兜底拓扑违例） | `792c6c1` 修复并补回归组 | [round2.md](reviews/round2.md) |
| 第三轮 | `792c6c1` | 新发现 NEW-4（P2：非截断交错刷新丢旧提交）、NEW-5（P3：工作区截断 `truncated` 不可达）、NEW-6（P3：phantom DELETE） | `15a28af` 修复 | [round3.md](reviews/round3.md) |
| 第四轮 | `15a28af` | 前三轮阻断项全清；新发现 R4-1（P2：大已加载集合下每次新增全量重建，载荷 7.71 MB）、R4-2~4（P3：无条件下重取 Diff、5 万边界选区挤出、文档 gzip 数字） | `6fc299e` 起补 `addedIsPrefix` 前缀快路径与条件收紧 | [round4.md](reviews/round4.md) |
| 第五轮 | 前缀快路径提交后 | **本轮可签收**；R4-1~R4-4 全部实证修复；余 R5-1/R5-2（P3 性能观察：前缀刷新仍整图重排、后端全量 revwalk） | 前插快路径载荷由 7.71 MB 降至 ~302 KiB；后续泳道稳定提交继续优化 | [round5.md](reviews/round5.md) |
| 第六轮 | `507bdc8` | 实机驱动桌面端发现 R6-1（P1：默认横向星轨主链贴顶被裁切，M1 遗留）、R6-2（P3：小屏窗口被任务栏遮挡）、R6-3（P3：`--no-sandbox` 未文档化） | `cbe99e5` 修复取景、resize 锚定与窗口适配，补断言与文档 | [round6.md](reviews/round6.md) |
| 第七轮 | `cbe99e5` | R6-1~R6-3 在真实 Release EXE 上实证通过；新发现 R7-1（P2：`merge-tree` 超时直接报错、4MiB 用例贴近 90s 临界抖动） | `66a9d10` 超时保守降级 + 确定性单测 + 用例瘦身 | [round7.md](reviews/round7.md) |
| 第八轮 | `66a9d10` | R7-1a~e 逐项核验全部通过，基线全绿，独立验证 26/26 PASS；**完全签收，0 待修缺陷**；O-1~O-3 无需处理，O-4（`.workbuddy/` 未跟踪）建议处理 | O-4 已通过 `4da1580` 将 `.workbuddy/` 加入 `.gitignore` | [round8.md](reviews/round8.md) |

> 说明：审查过程中关闭的阻断项以 P1/P2 计，最终基线实现 **0 个 P1/P2/P3 待修缺陷**。O-1（降级保留 `already_up_to_date`）、O-2（`--allow-unrelated-histories` 重试超时无独立单测）、O-3（生产 90 秒超时取舍）均为经评审确认的有意行为，记录于 `AGENTS.md` 第 15、16 条契约。

---

## 六、复现测试

```powershell
# 前端类型检查 / 生产构建
npm run typecheck
npm run build

# 算法与回归测试
npm run test:layout        # 15 万布局耗时 / 严格拓扑 / 追加 5 万零位移
npm run test:m2            # M2 9 组回归
npm run test:m4            # M4 11 项归因回归
npm run test:regression    # 真实 Pinia store 8 组回归

# Rust 单测（先确保 cargo 在 PATH；cargo 相关命令请串行执行）
cd src-tauri
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
cargo test --lib
cargo clippy --all-targets -- -D warnings

# 单跑 4MiB 合并预检大数据用例（约 60~70 秒，慢机可用）
cargo test --lib merge_preview_over_4mib

# 打包 Release 单文件 EXE
cd ..
npm run exe:release        # 产物：src-tauri/target/release/commitorbit.exe
```

> 环境：Windows 11 / Node.js 22 / Rust stable（`x86_64-pc-windows-msvc`）/ Tauri 2 / WebView2 运行时 / Git CLI。Rust 测试全部在系统临时目录自建仓库，不依赖本机固定路径。

---

## 七、验收结论

| 维度 | 结论 |
|---|---|
| 功能正确性 | ✅ M1–M4 全部实现；八轮审查问题全部闭环；R7-1 降级语义与真实错误区分经独立验证 |
| 前端展示与交互 | ✅ 卡片 / 弧线 / 按钮隐藏 / 兜底提示 / 默认取景 / 窗口适配经真实 SSR 与桌面端实测 |
| 性能与稳定性 | ✅ 15 万节点布局 ~226ms；Release 10 万提交打开 ~0.48s；5 万前缀刷新 ~0.3MB 载荷；大数据用例稳定通过 |
| 工程化 | ✅ typecheck / layout / m2 / m4 / regression / build / clippy / Release 打包全绿 |
| 文档一致性 | ✅ README / AGENTS / 本报告实测数据一致 |
| 待修缺陷 | **0**（P1 / P2 / P3） |
