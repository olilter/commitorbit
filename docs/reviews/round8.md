# CommitOrbit 第八轮代码复审报告

- 审查对象：`E:\commitorbit`，`main` 分支 HEAD `66a9d10`（`fix: degrade merge precheck timeout conservatively`）
- 上轮审查基线：`cbe99e5`（第七轮，报告 `commitorbit-review-report-round7.md`，唯一遗留项 R7-1）
- 审查方式：只读审查（未修改业务源码、未 commit/push）；仅复用/新增 `%TEMP%` 下的独立验证脚本（已清理）；基线测试全量复跑
- 仓库状态：单提交 `66a9d10`，7 文件 +171/-43；`git status --short` 仅有未跟踪的 `.workbuddy/`（见 O-4，非项目代码）

---

## 一、总体结论

**第七轮唯一遗留项 R7-1（合并预检 `merge-tree` 超时直接报错、4MiB 大数据用例贴近 90s 临界）已按建议完整修复并通过独立验证，本轮未引入任何功能回归或新缺陷。**

- Rust 单测 **29/29 通过**，全量 `cargo test --lib` 实测 **66.37 秒**（上轮连续 3 次 90s 超时失败的 `merge_preview_over_4mib_never_reports_clean` 本轮一次通过，且 66s < 240s 测试超时证明走的是真实 `capped` 分支而非超时降级）。
- 新增确定性降级单测 `merge_preview_timeout_degrades_to_conservative_conflict` 通过；超时降级结果严格满足 `clean=false / truncated=true / conflictFiles=[] / note 有说明 / merge_base 保留`，真实错误（非法 rev 等）仍报 `Err`。
- 前端三处（预检卡片、弧线 label/detailHint、高亮按钮禁用）经**真实 Pinia store + 真实 `PrecheckList.vue` 服务端渲染**独立验证，26 项断言全部通过；`npm run build` gzip 71.22 kB 与文档一致。
- 基线 `typecheck` / `test:layout` / `test:m2` / `test:m4`（11）/ `test:regression`（8 组）/ `build` / `cargo clippy --all-targets -D warnings`（0 警告）全绿。

**签收意见：完全签收，R7-1 关闭；本轮无阻塞项、无待修复缺陷（仅 1 条仓库卫生建议与 3 条观察项，均无需改动业务代码）。**

---

## 二、本轮变更范围（`git diff --stat cbe99e5..66a9d10`）

```
 AGENTS.md                       |  14 ++--
 README.md                       |  10 +--
 src-tauri/src/git_cli.rs        | 156 ++++++++++++++++++++++++++++++++++------
 src-tauri/src/ipc_tests.rs      |   1 +
 src/components/PrecheckList.vue |  13 ++--
 src/core/types.ts               |   4 +-
 src/stores/graph.ts             |  16 +++--
 7 files changed, 171 insertions(+), 43 deletions(-)
```

后端：`MergePreview.note`（`skip_serializing_if = "Option::is_none"`）、结构化 `GitRunErr { timed_out, message }` + `From<GitRunErr> for String`、`preview_merge_inner` → `preview_merge_with_timeout`（产品固定 `GIT_MERGE_TREE_TIMEOUT = 90s`，私有函数供单测注入超时）、超时保守降级闭包 `timeout_preview`、两条 `merge-tree` 调用点（含 `--allow-unrelated-histories` 重试）均接入降级、新增确定性单测、4MiB 用例瘦身（32,000×~150B → 26,000×173B，超时 240s）。
前端：`MergePreview.note?: string | null`、`syncLinks` 的 label/detailHint 分支、`PrecheckList.vue` 的琥珀色 note 展示、「预检超时（保守）」胶囊、无 `conflictFiles` 时隐藏「高亮冲突来源提交」。
文档：AGENTS.md 第 15 条契约、接口表、验收标准（29 项 / gzip 71.22 kB / 大数据用例耗时说明）；README 七轮加固结论与 R7-1 描述。

---

## 三、R7-1 逐项核验

| 编号 | 第七轮问题/建议 | 结论 | 证据 |
|---|---|---|---|
| **R7-1a** | `merge-tree` 超时应保守降级而非直接报错（`clean:false, truncated:true, note`） | ✅ **已修复** | 见 5.1、5.2；单测 + 前后端实测 |
| **R7-1b** | 真实错误（非法 rev、merge-base 失败、merge-tree 非 0/1 退出码）不得被吞成保守结果 | ✅ **已满足** | 仅 `Err(e) if e.timed_out` 走降级，其余 `Err(e) => Err(e.into())` 原样上抛；单测断言非法分支仍 `Err` |
| **R7-1c** | 4MiB 大数据用例贴近 90s 临界、慢机抖动 | ✅ **已修复** | 26,000×173B = 4,498,000B > 4,194,304B；测试专用 240s 超时；全量实测 66.37s 通过 |
| **R7-1d** | 前端展示超时说明，不伪造冲突路径、不误判干净 | ✅ **已修复** | 卡片胶囊/琥珀说明/隐藏高亮按钮 + 弧线 label/detailHint，26 项断言通过 |
| **R7-1e** | 文档与实现一致（接口、契约、测试数、gzip 体积） | ✅ **一致** | `preview_merge` 接口表、第 15 条契约、29 项、71.22 kB 逐项比对实测值 |

---

## 四、基线测试与独立验证结果

| 检查项 | 命令/手段 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck`（vue-tsc） | 通过 |
| 布局基准 | `npm run test:layout` | count=150,000，layoutMs=226.3，追加 5 万=345.1ms，拓扑违例 0，老节点位移 0，maxLane=16 |
| M2 回归 | `npm run test:m2` | `ok:true`（9 组：strict-topology … orbit-camera-framing, diff-hunks） |
| M4 回归 | `npm run test:m4` | `ok:true`，cases=11 |
| 回归测试 | `npm run test:regression` | `ok:true`，8 组；5 万已加载前缀快路径 headPage=2000、载荷 314.0 KiB、刷新 156.7~169.4ms |
| 生产构建 | `npm run build` | 通过；`index-*.js` 195.83 kB → **gzip 71.22 kB**，`conflict.worker` gzip 11.21 kB，与 AGENTS.md 记载一致 |
| Rust 单测 | `cargo test --lib` | **29 passed / 0 failed**，`finished in 66.37s`；大数据用例一次通过（无 60s+ 告警以外的失败） |
| 静态检查 | `cargo clippy --all-targets -- -D warnings` | 0 警告 |
| 格式化 | `cargo fmt --check` | 仍为存量 6 文件漂移（上轮已记录，非本轮引入；新增代码风格与邻近代码一致） |
| 独立脚本（`%TEMP%`，只读引用源码） | ① 真实 `src/stores/graph.ts`（仅 mock `services/git`）跑 `runMergePrecheck`；② `@vue/compiler-sfc` 编译真实 `PrecheckList.vue` + `vue/server-renderer` 渲染 | **26/26 断言 PASS**（store 13 + SSR 13），详见 5.2 |

---

## 五、深度走读与独立验证细节

### 5.1 后端降级语义（`src-tauri/src/git_cli.rs`）

1. **结构化错误改造无副作用**：`run_git_capped` 返回 `Result<GitOut, GitRunErr>` 后，全部既有调用方——`run_git_small`（`map_err(String::from)`）、`git_cli.rs:412/416/423/679` 的 `?`（经 `From<GitRunErr> for String` 零改动转成原错误文案）、`git_cli.rs:593` 的 `if let Ok(...)`——行为与文案与改动前逐字等价；`clippy` 无警告。
2. **降级只覆盖 merge-tree 步骤**：`resolve_commit`（非法 rev）、`merge-base` 失败（非 0/1 且未 capped）、`is-ancestor` 等均在 `run_mt` 之外，失败仍返回 `Err`；`run_mt` 非 0/1 退出码且未 capped 的错误在归并后照常 `Err`。`preview_merge_with_timeout` 是私有函数，产品入口 `preview_merge_inner` 硬编码 `GIT_MERGE_TREE_TIMEOUT`（90s），未被测试参数污染。
3. **降级结果字段自洽**：`clean:false`、`truncated:true`、`conflict_count:0`、`conflict_files:[]`、`merge_base` 与 `already_up_to_date` 保留（二者在 merge-tree 之前已算出）、`note` 带实际超时秒/毫秒数；两次 `run_mt`（首次与 `--allow-unrelated-histories` 重试）均匹配 `Err(e) if e.timed_out` → 同一 `timeout_preview` 闭包，无遗漏路径。
4. **序列化形状**：`MergePreview` 为 `rename_all = "camelCase"`，`note` 不受改名影响；`skip_serializing_if = "Option::is_none"` 使正常预检不输出该键（`ipc_tests.rs:156` 新增断言已覆盖）；`previewMerge` IPC 直通 `invoke<MergePreview>`，无中间裁剪。
5. **`Duration::ZERO` 确定性**：`run_git_capped` 轮询顺序为 `try_wait → out_total 超限检查 → elapsed >= timeout`，零超时在首次轮询（子进程刚 spawn，Windows 启动 git 需数毫秒以上）即命中 `kill_process_tree` 并返回 `timed_out=true`；单测通过正常 90s 预算对照组（`conflict_files == ["hello.txt"]`、`note.is_none()`）排除「把正常结果误判超时」的假阳性。
6. **4MiB 用例规模核算**：文件名 `f-xxxxx-`（8B）+ 160×`x` + `.txt`（4B）= 172B，含 `-z` NUL 分隔 173B/条；26,000 × 173 = **4,498,000B > 4,194,304B（4MiB）**，仍必然触发 `capped`。本机全量 66.37s 通过，远低于 240s，证明命中的是真实截断分支；断言对 `capped` 与超时降级两条路径均成立（`!clean && truncated && !already_up_to_date`）。

### 5.2 前端验证（真实 store + 真实 SFC 渲染，26/26 PASS）

**A. store 层（打包真实 `src/stores/graph.ts`，仅 mock `services/git`）**

| 断言 | 结果 |
|---|---|
| A1/A2 超时 payload 经 `runMergePrecheck` 写入 `precheckResults` 时 `note` 保留 | PASS |
| A3/A4 弧线 `status === 'conflict'`、`label === '预检超时（保守按冲突）'` | PASS |
| A5 `detailHint` 含「超时」「保守」，文案为「合并预检超时，系统保守按存在冲突处理且不列出冲突文件（红色弧）…」 | PASS |
| A6 `conflictFiles` 为空数组（不伪造路径） | PASS |
| A7/A8 空列表时 `toggleConflictHighlight` 不调用 `find_conflict_commits`，给出「没有可用的冲突文件列表」兜底提示 | PASS |
| B1/B2 截断但无 `note`（旧路径）仍为「冲突很多（已截断）」+ conflict | PASS |
| C1/C2 正常冲突「1 个冲突文件」且保留文件列表；D1 干净 / 已包含元数据 `clean/可干净合并` | PASS |

**B. `PrecheckList.vue` 真实 SSR 渲染**

| 断言 | 结果 |
|---|---|
| E1~E4 超时降级条目：胶囊「预检超时（保守）」、「pc-timeout-note」琥珀色说明、卡片 `pc-card conflict` 红色冲突样式、`note` 全文展示 | PASS |
| E5~E8 空 `conflictFiles` 时隐藏「高亮冲突来源提交」；不显示 4MiB 截断旧文案；不渲染空折叠区；「分析分叉归因」保留 | PASS |
| E9~E11 截断无 note 对照组：仍显示「大量冲突（已截断）」+ 高亮按钮 + 旧提示 | PASS |
| E12/E13 干净、已包含对照组：文案正确且无高亮按钮 | PASS |

### 5.3 文档与实测值比对

| 文档声明 | 实测 | 一致 |
|---|---|---|
| Rust 单测 29 项 | 29 passed | ✅ |
| 全量 `cargo test --lib` 约 67 秒 | 66.37s | ✅ |
| 大数据用例单跑约 60~70 秒 | 全量中占约 60 余秒（墙钟 66.37s） | ✅ |
| gzip 后 JS 约 71.22 kB、Worker 11.21 kB | 71.22 kB / 11.21 kB | ✅ |
| `note` 正常结果不序列化、降级时 `conflictFiles=[]` | ipc_tests 断言 + 单测 + store 实测 | ✅ |
| 胶囊/弧线双文案「预检超时（保守）」「预检超时（保守按冲突）」 | SSR/store 实测 | ✅ |

---

## 六、观察项（均无需改动业务代码，仅供知悉）

- **O-1（P3，理论边界）**：降级结果保留 `already_up_to_date: already`，而前端 `isClean = p.clean || p.alreadyUpToDate` 会优先走绿色「已包含」。若极端情况下 `is-ancestor` 在 30s 内成功、`merge-tree` 却在 90s 超时，卡片会显示「已包含」而不显示 `note`——但该结论事实正确（目标分支已包含源分支全部提交，无需合并，不存在误判为可干净合并的安全问题），且前者 30s 成功的前提下后者几乎不可能超时；因此无需处理。若追求与 AGENTS 第 15 条字面严格一致，可在降级分支把 `already_up_to_date` 固定 `false`（可选）。
- **O-2（P3，覆盖度）**：`--allow-unrelated-histories` 重试路径的超时降级无独立单测（两次调用共用同一 `timeout_preview` 闭包、匹配条件相同，风险极低）。
- **O-3（P3，产品行为）**：生产默认仍为 90s；超大冲突集在很慢的机器上会表现为等待 90s 后得到「预检超时（保守按冲突）」，用户需按提示用真实 `git merge` 复核。这是本轮有意的保守取舍，已在 README/AGENTS 写明。
- **O-4（仓库卫生，建议处理）**：`E:\commitorbit\.workbuddy\` 为今日 14:04 生成的未跟踪目录（内含 1 个 1.3KB 的工作日志 `memory\2026-12-31.md`），导致 `git status --short` 出现 `?? .workbuddy/`。它不是项目代码，建议加入 `.gitignore` 或移出仓库目录，保持工作区干净。

---

## 七、验收结论

| 维度 | 结论 |
|---|---|
| 功能正确性（R7-1 超时降级 + 真实错误区分 + 4MiB 截断） | ✅ 通过（Rust 29/29 + 单测断言 + 前后端实测） |
| 前端展示与交互（卡片/弧线/按钮隐藏/兜底提示） | ✅ 通过（26/26 独立断言） |
| 性能与稳定性（大数据用例不再临界失败、gzip 体积无异常增长） | ✅ 通过（66.37s 全绿，71.22 kB） |
| 工程化（typecheck / layout / m2 / m4 / regression / build / clippy） | ✅ 全绿 |
| 文档一致性（AGENTS.md / README.md） | ✅ 一致 |
| 新增缺陷 | 无（0 个 P1/P2/P3 待修项；仅 O-1~O-4 观察/建议） |

**最终意见：第八轮复审通过，可完全签收。M1~M4 全部里程碑与 R2~R7 七轮审查问题（含 R7-1）均已闭环，项目处于可交付状态。**
