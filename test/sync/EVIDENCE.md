# M6 协调层 RED/GREEN 证据

环境：Node 22.22.3，macOS；无第三方依赖。全部测试使用隔离 loopback WebDAV 与合成数据，没有用户 profile、真实凭据或真实 WebDAV。

上游来源（本次运行）：

| 依赖 | 来源 | 提交 |
| --- | --- | --- |
| M3 planner | 已合入 main | `f5dba38`（含 `8605c85` recordDigest / 52d0f5f undo coverage） |
| M2 vault / peer / Docker-free WebDAV | 已合入 main | `ff10882`（含 `fd38b3c`、`9bed77e`） |
| M4 snapshot | merged main | `33d717e` |
| M5 desktop transaction | wt-5 工作树 | `bcac71b`（R8 契约提交；文档 tip `d5b86f6`；reviewer-i 指出 rollback-failed） |
| M10 WebDAV lock/repair | main | `f727960` |
| M10 lock 写适配 | 仅契约（未合入 main） | 最终 `revisionToken`/`etag` 分离契约；未执行真实 Apache |

## 测试命令

```bash
# 依赖尚未全部合入时的真实运行（把 M2/m3/M4 真实模块复制到影子工作区）
cd .tower/worktrees/wt-6
test/sync/harness.sh
```

harness 输出：

```text
# tests 109
# pass 109
# fail 0
# skipped 0
# duration_ms ~18s
```

worktree 直接运行（当前 `src/snapshot` 尚未合入 main）：

```bash
node --test test/sync/*.test.mjs
# tests 81 total, pass 12, fail 0, skipped 69
# 跳过原因：requires M2 vault and M4 snapshot branches; run test/sync/harness.sh
# 8 个不依赖上游的是 adapter before-image、rows.unset/remove、state 损坏/保留测试
```

这不是伪装通过：依赖缺失时集成断言不会执行；真实行为证据只来自上面的 109/109 harness。

## RED 基线（回溯可运行基线，非 contemporaneous）

原始实现期间的行为级 RED 没有在中间提交中留存；早期只观察到 loader/示例数据错误（`TypeError: plan.stateDigest is not a function`、`INVALID_FILE_LAYOUT`、skill marker 缺失），这些**不算**行为 RED。为验证测试确实能因行为缺失而失败，使用 `/tmp/m6-baseline` 复制当前源码/测试，并对生产代码做 5 处**仅用于基线**的弱化（不改测试）：

1. `readPeers` 直接返回本地版本、跳过认证 peer/DSH 版本门禁；
2. `observationMatches` 直接返回 `{ok:true}`，跳过 head/peer/local/override/plan 重验；
3. `preview` 强制 `mode:'bidirectional'`，使 follower 预览/应用可能发布；
4. `reconcilePublish` 把 `unknown` 直接当作 `conflict-remote`，取消落地/未落地核对；
5. `detectLocalOverrides` 返回空数组，关闭字段级“仅本机保留”。

运行：

```bash
cd /tmp/m6-baseline
node --test test/sync/*.test.mjs
# tests 27, pass 17, fail 10
```

失败全部是断言级（不是导入/链接错误），代表输出：

| # | 测试 | 预期 | 实际 |
| --- | --- | --- | --- |
| 2 | DSH 版本差暂停 → 升级 | blocked | ready |
| 3 | follower 只拉取 | follow-server | bidirectional |
| 8 | 分类关闭保留 | 远端 0 变更 | 1 变更 |
| 12 | 字段级仅本机保留 | local-override 存在 | 不存在 |
| 13 | 双方改同一字段冲突 | conflict | ready/非冲突 |
| 17 | 发布 unknown 已落地 | applied | stale-preview |
| 18 | 发布 unknown 未落地 | unknown | stale-preview |
| 22 | 并发远端变更 | stale-preview | applied |
| 23 | 缺失/伪造 peer 记录 | blocked | noop |
| 27 | M7 门面/撤销持久化 | follow-server / applied | bidirectional / 其他 |

## GREEN 覆盖（81 项）

`test/sync/coordination.test.mjs`（13）：

- 初始化发布 + 服务器采纳，双方 items 与字节快照完全一致；
- 错误口令：本机字节、远端文件列表、快照对象零变化；
- DSH 版本差：preview/apply/syncNow 全部 blocked、零本机/远端写入；升级后对齐，再经获批预览建立新 head（parent 指向旧 head）；
- follower：只 pull，远端请求无 PUT/DELETE/MKCOL，head generation 不变；保留被替换副本；撤销恢复本机；
- 同项冲突：整份计划暂停，本机零变化；错误 choice 集合 → stale-preview；显式 `remote` choice 后应用并可撤销；
- 首次加入服务器快照：需 `confirmFirstPull:true`，本地独有项/被覆盖值进入替换摘要与副本，撤销恢复；
- 撤销保护：受影响键有新编辑 → `newer-local-edits`，无部分撤销；分类关闭时仍用未过滤捕获恢复 instruction 文件；M3 `recordDigest` 持久化且与原记录一致；
- restore/restoreUndo：错误 tag → stale-preview，正确 tag 后拉取服务器，再撤销恢复；
- 分类关闭与排除保留：远端 instruction 内容不被覆盖，本机禁用分类值保留，重新开启后 noop；
- `ambiguous-kind` / `ambiguous-category`：计划不生成删除/覆盖，远端两种原值都保留；
- status：无口令、无原始 ETag/URL/配置值；devices/version/transaction/headGeneration 正确；
- 自动同步配置：0/3/15/30/60 校验、nextPollAt、模式与调度独立；
- 字段级覆盖：拉取后本机改回覆盖前值 → `localOnly` `local-override`，不 pull/push；`resumeFollow` 未知 ID blocked、正确 ID 后下一次预览拉取；双方都改同一字段 → 正常 conflict，不据改回推断胜出。

`test/sync/uncertainty.test.mjs`（11）：

- `publish` 返回 unknown 但实际已落地：读 head/修订后视为已提交，仅一次发布，`recover` 清理；
- unknown 未落地：pending `remote-unknown`、本机零变化、不盲重试，`recover` 判定未应用，重新预览后一次成功；
- 本机 `unknown` 有真实副作用：重新捕获后匹配计划后摘要 → applied；
- 已知 `rolled-back`：明确 blocked/回调状态，本机保持可用；
- `restart-pending`：pending + transaction.restartRequired，base 不前进；重启后预览 noop 并清理 pending；
- 预览后远端并发变更：stale-preview，本机零写入，head 不变；
- 缺失 peer 记录 → `peer-version-missing`；HMAC 伪造 → `passphrase`，均零写入；
- 无效 head：status 显示 invalid + tag；错误 tag stale；伪造 peer 时拒绝修复且原对象仍在；恢复有效 peer 后修复成功，quarantine 保留原字节；正常 head 拒绝修复；
- 自动 tick：首次加入 blocked（不自动 seed）；follow-server 只拉取零远端写入；bidirectional 可合并/推送；同项冲突暂停且 lastResult 更新；关闭调度后 noop；重复并发 tick 串行且无重复应用；
- M7 门面：schemaVersion 1、preview/apply/status 形状、`confirmFirstPull`/`seed` 分离、undoRevision、dispose 后重启复用持久化 M3 撤销记录。

`test/sync/desktop-port.test.mjs`（9）：

- `buildDesktopPort` 把 M4 capture/project 结果映射为 M5 request（packages/rows/order/files/approvals/planRevision/localDigest），文件字节从 snapshot blobs 解析；
- projection blocked 时不调用 M5，返回 `projection-blocked` 与 refusals；
- `createDesktopPort` 用 M5 `hostAdapter` 的 `transactionOptions`/`readInventory`/`pluginConfigs` 组装 M4 capture 与 target，事务暴露 `localDigest` 时透传，approvals 进入 request；
- 真实 M4 `projectSnapshot` 的 file writes 携带 `contentDigest`/`mode`，blob Map 进入 M5 request，删除 descriptor 单独传递，`rows.applied`/installed slot 被保留；
- 真实 M5 `planPortableWrites` 接受 bridged write+blobs，`planPortableDeletes` 接受 scoped delete；
- approvedSnapshotDigest 已变化的 apply 被 adapter 拒绝（local-changed-after-approval），不调用 M5。

## 真实组件与替代边界

- 真实：loopback HTTP WebDAV、M2 `createWebDavTransport/createVaultStore/createPeerRegistry`（HMAC + 认证 `dshVersion`、条件 PUT、head CAS、history/quarantine）、M3 `buildPlan/createUndoRecord/undoPlan`（recordDigest/absentKeys）、M4 `snapshotEntries/snapshotFromEntries`（独立 digest/ref/mode/allowlist）。
- 替代：M5 Desktop 事务实现已在 wt-5 提供 `hostAdapter`/`createDesktopTransaction`，但尚未合入 main；M6 已实现 `createDesktopPort` glue 并用 stub M4/M5 验证参数映射。真实 Host mount 仍需 M7 注入 live ctx 后在 macOS Desktop 上重跑。
- M10 仅按契约接入 `revisionToken`/`qualifyWriteStrategy`；M6 未运行真实 Apache mod_dav，也没有 M10 代码可测。弱 ETag 且无 token 的拒绝路径写入了引擎，但未用真实弱 ETag 服务验证。

## 已知正确性限制

- peer 版本与 head 发布不是同一原子跨资源条件：保证为效果前重验 + head CAS + 事后可检测，而非原子阻止并发升级；文档已明确。
- 字段级覆盖按“当前远端该字段值等于上次应用值”判断，未遍历全部历史修订证明“从未变化”；远端该字段改动后再改回理论上无法区分，这是当前可检测边界。
- 首次服务器采纳需要 `confirmFirstPull:true`；自动 tick 永不确认/不发布首写。
- `repairRemote` 只能使用已保存的有效 revision 建立新 head（parent=null），历史链可能不连续；M2 保留原对象与 quarantine。
- 真实 M4 最终分类/顺序键（`order:bundles` / `order:rows`）由 adapter 映射；旧 `order:enabled-plugins` 不做推断。


## R1（reviewer-a）修复证据

### 对照基线（同一新测试，旧实现 d9454bf）

```bash
# /tmp/m6-r1-red: git archive d9454bf src/sync + 当前 test/sync + M4 ed6c520 + M5 c71d8fb
node --test test/sync/review-r1.test.mjs test/sync/desktop-port.test.mjs
# tests 19, pass 5, fail 14
```

失败为断言级，代表对照：

| 测试 | 预期 | 旧实现 |
| --- | --- | --- |
| M4/M5 bridge request | applied/committed | 断言失败（无 blobs/delete/applied） |
| approved snapshot moved | rejected | committed（覆盖新编辑） |
| repair wrong pass/missing/mismatch peer | blocked | repaired |
| file-too-large omission | blocked, remote preserved | noop/删除远端 |
| field override persistence | override persists | 丢失/可被 push |
| category reopen | category-rejoin pull | noop/无确认 |
| both upgraded old head | migration confirmation + new source | noop 旧 head |
| pending publish | operation-pending fence | 状态缺失/可再发布 |
| restart after committed write | resume one local apply + undo | 卡住/无 operation |
| missing revision apply | stale-preview | 接受 |
| conflict/pending redaction | no raw values | 原始值出现 |
| M10 opaque token | digest token used | 原始 ETag 被当作 token |
| durable undo file bytes | restored after restart | 无持久 blob |

### 当前修复后（同一命令）

```bash
HARNESS_DIR=/tmp/m6-r1 test/sync/harness.sh
# tests 43, pass 43, fail 0
```

### R1 覆盖映射

- P1.1：真实 M4 `projectSnapshot` + 真实 M5 `planPortableWrites/planPortableDeletes` 形状测试；request 只含变更文件、`contentDigest/mode`、blobs Map、`files.deletes`、`rows.applied`、installed slot；`approvedSnapshotDigest` 在 adapter 写前复验。完整 M5 transaction apply/rollback 需 M5 联合环境，未在本任务声称已跑。
- P1.2：pre-publish 本机/head/peers 复验 + adapter approvedSnapshotDigest；undo/restore/restoreUndo 同样传 approved digests 并在成功后比较完整快照；M5 写锁前拒绝 `local-changed-after-approval`。
- P1.3：持久 write-ahead `state.operation`（phase/target/undo/localActions/blobs），效果前持久化；所有变更入口 fence `operation-pending`；automatic tick 不覆盖 pending；recover 处理 prepared/remote-pending/remote-committed/local-pending/local-unknown、head 未变/被取代、M5 committed/rolled-back/unknown/needs-attention，并仅用已提交修订补齐一次本地应用；重启测试恢复 undo。
- P1.4：repair 复用完整 peer gate（含本机记录）、完整 DSH 版本、base 解密/来源版本核对；unsupported head 分类拒绝；repair unknown 写入 operation；missing peer/版本不符/错误口令均零覆盖。
- P1.5：omission 与 base/remote 键覆盖绑定；任何威胁键使整次同步 blocked；undo 仅对未被 omission 覆盖的缺席键生成 absentKeys。
- P1.6：`rejoinCategories` 持久化；重开分类单独 server-authoritative 首同步合并，`category-rejoin` 确认，撤销恢复本机历史；其他分类保持三方规则。
- P1.7：独立 `fieldOverrides` 台账，仅可移植 plugin setting 叶；无关 apply 不清除；`resumeFollow` released 后 forced server pull，成功后移除。
- P1.8：要求本机+对端全部认证记录与完整版本一致；head deviceId 已配对；升级后旧 head source 用 `migration` 显式确认重建；发布前后 peer/head 重验；follower 仍 pull-only。
- P1.9：`token`/`revisionToken` 不透明值优先，raw weak ETag 拒绝；qualification 只在 connect/首次写入，facade 缓存已限定 store；token 变化在发布前拒绝 stale；测试 M10 token 传给 publish、weak ETag fail-closed。
- P1.10：apply 必须带精确 revision；`seed`（初次发布）与 `confirmFirstPull`（首次采纳/分类重开/来源迁移）分离并通过 syncNow 传递；facade preview generation mismatch 清除引擎预览。
- P2.11：conflict/pending/recovery DTO 统一 redacted；raw evidence 仅留在本机 operation/undo；测试检查设置值、validator/etag/口令不出现。
- P2.12：本节即新旧实现对照与真实 M4/M5 形状证据；仍有未执行项见下。
- P2.13：harness 不再 `rm -rf` 调用方路径，只在 `HARNESS_DIR` 下创建唯一子目录并在退出时清理。

### R1 未完成/环境限制

- 未运行真实 M5 transaction `apply()` 的完整 add/replace/delete/rollback 联合环境（仅真实 M4 projection + M5 只读 plan 函数）；M5 c71d8fb 的 delete plan 已通过，但端到端写入/回滚需 M7/M5 联合 smoke。
- 未运行真实 Host mount、实际 rc.4→rc.5 Desktop 或 Apache mod_dav；M10 只按最终 token 契约接入，未执行 Apache 弱 ETag/锁模式。
- M4/M5 尚未合入 main；harness 从 wt-4 ed6c520、wt-5 c71d8fb 复制真实模块。合入后需在同一固定 SHA 重跑。
- 跨资源版本门禁仍是“效果前重验 + CAS + 事后可检测”，非原子；WAL 只覆盖单一协调器进程，多个协调器同时写同一 vault 仍由 head CAS/fence 检测，不能证明完全串行。


## R2（reviewer-b）修复证据

### 对照基线（同一新测试，旧实现 2824e0d）

```bash
# /tmp/m6-r2-red: git archive 2824e0d src/sync + 当前 tests + M4 6894cf7c + M5 5ae7e07
node --test test/sync/review-r1.test.mjs test/sync/desktop-port.test.mjs test/sync/state.test.mjs
# tests 32, pass 19, fail 13
```

失败包括：adapter request shape、真实 M4→M6→M5 语义/字节、first-adopt noop 未确认、established noop 不推进 base、全局 omission 删除、字段 release 跨禁用分类、repair running version/landed recovery、恢复 auth/head、undo/restore uncertain、state 损坏。

### 当前修复后

```bash
HARNESS_DIR=/tmp/m6-r1 test/sync/harness.sh
# tests 59, pass 59, fail 0
```

真实依赖 pin（脚本会校验并在缺失/不匹配时 `exit 2`）：

- M4 `4377cbf`
- M10 `f727960`
- M5 `3cb4dfaf3a5f56aa73555fcf85189f6e4b1185be`（R2/R3 历史 pin；当前 R4/R5 pin 为 `c377b5f`）

### R2 覆盖映射

- P1.1：`affected` 对文件使用 raw `before/after {digest,mode}`（非 M4 语义 fingerprint）；`rows.applied`/`rows.unset`、包 `remove`、M4 `projected.orders` + `managedSlots`、target `protectedRowIds/protectedPackages/bundleOrder/rowOrder` 传入；真实 M4 capture/projection + 真实 M5离线事务 fixture 已完成 AGENTS 替换、skill 新增与删除（status committed/restart-pending，实际字节正确）；M4 protected row 在 bridge 前拒绝。
- P1.2：canonical snapshot proof 只覆盖最终 items 及其可达 blob（不并入已删除/无关 blob）；apply/restore/undo/recovery 同一证明；真实 M4→M6→M5 fixture 写入 v2 并删除 old 文件。
- P1.3：remote candidate `revisionId/sealedDigest` 在发布前持久化；UNDO/RESTORE/RESUNDO 也在应用前持久化 operation（localActions/expected/restoreRecord），失败后 recover 可补齐；facade 全方法串行；automatic summary 重新读取状态；recover auth/head/peer/before-image 校验后再 replay；M5 restart-pending 保持 pending；unknown undo/restore 回归。
- P1.4：recover 先做 head/peer/认证与 committed revision 检查，失败不应用；恢复应用传 affected/blobs；M5 `needs-attention`/`invalid-journal` 保持 unknown。
- P1.5：repair 绑定 running version 与全部 peer 记录，写前 adjacent peer 复查，实际 generation 来自结果，unknown 以 target revision 核对；错误 running/passphrase/missing peer 均 blocked。
- P1.6：global/truncation omission 阻断全部 map；category/root/subtree 结构化匹配避免 root 子串误伤；隐私/device-local 字段 omission 不当作缺席删除。
- P1.7：source migration 仅 bidirectional 可写；follower preview noop、不 publish。
- P1.8：noop 先确认后改 base；established automatic noop 推进 base，后续编辑不再误冲突；followOnce 同序。
- P1.9：release 过滤禁用分类/rejoin 交叉；completion 只清除已完成 rejoin；status 从独立 ledger 计算 override。
- P2：state 文件损坏/非法 operation 抛 StateError；undo blob 保留上限 64MB；adapter 不再全局缓存 blob；weak-ETag DTO 不含 raw 值；harness 唯一 mktemp 子目录 + pin 校验；真实 M4→M6→M5 fixture 已加入。

### R2 未完成/限制

- 真实 M4→M6→M5 fixture 只覆盖 portable file writes/deletes（M5 offline status restart-pending），未执行 Host live apply/rollback 或 rc.4→rc.5 restart；M5 74/74 自证。
- 未运行 Apache mod_dav/M10 实际锁模式；token 契约按最终文本实现。
- 多协调器进程并发仍由 head CAS/fence 检测，非跨资源原子。


## R3（reviewer-c）修复证据

### 对照基线（reviewer-c 的 synthetic probes，旧实现 e9c58b8）

```bash
# /tmp/m6-c: e9c58b8 src/sync + reviewer-c probes + M4/M5
node --test test/sync/reviewer-c-probes.harness.mjs
# tests 15, pass 2, fail 13
```

失败覆盖：repair candidate 前无 WAL/他人修复误归属、pull-only 新 head/running version recovery、automatic noop 采用未批准 head、syncNow first-adopt noop 未确认、undo 被无关 omission 阻断、damaged revision repair 无路由、JSON null state、rejoin 部分完成被清除、recovery ledger、最终 CAS token 替换、row follower deletion、explicit restore override。

### 当前修复后

```bash
HARNESS_DIR=/tmp/m6-c3 test/sync/harness.sh
# tests 80, pass 80, fail 0
```

新增真实依赖 pin（R3 当时）：M4 `04af7b7`（hostCwd/private-boundary），M5 `3cb4dfaf3a5f56aa73555fcf85189f6e4b1185be`；R4 起 M5 为 `f6dc728`。harness 显式运行实际 probes（`reviewer-c-probes.harness.mjs`, `review-m4-m5-effects.harness.mjs`）并归档 pinned commit；worktree 直接运行只执行 8 个不依赖上游的测试，其余显式 skip。

### R3 覆盖映射

- P1.1：engine/adapter 统一 code-unit item 顺序 + 可达 blob digest/mode 校验；真实 M4 mixed-case capture→M6 engine/bridge→真实 M5 pull/undo 通过；真实 rows.unset 与 package remove/order 维度按 M4 `managed*` 传入，protected row 在 M5 前拒绝。
- P1.2：M4 `projected.orders` 只传 requested/managed 维度，未请求 rows/present 省略；row follower deletion 走本地效果（remote-only guard 只拒绝无法表达的远端 row/order 删除）；真实 fixture 覆盖 add/replace/delete 与 undo。
- P1.3：repair operation 在 `prepareHeadRepair`/`repairHead` 前持久化 exact original/candidate generation/bytes/digest；他人设备相同 revision 的修复被识别为 superseded，不再误报 repair-recovered；M10 seam 已接入，legacy M2 fallback 保留。
- P1.4：recovery 先验证 running DSH 版本、全部配对记录、已提交/已观察 head revision/generation、peer fingerprint，再做 M5 recover/replay；pull-only 新 head 和 running-version 变体均 blocked；undo/restoreUndo 可离线仅用 local proof（明确 scope）。
- P1.5：pre-CAS 同时比较 generation/revision/raw head digest/opaque validator；同 generation 的字节/validator 替换拒绝；persist 实际 write guard；reconcile token 优先。
- P1.6：所有 no-op 走 apply 的确认/base reducer；automatic noop 用预览观察的 generation 再核对，head 变化返回 stale；first-adopt syncNow 未确认 blocked、确认后 noop 并记录 base。
- P1.7：operation 持久化 `rejoinCategories/releasedKeys`，completion 只清除本次实际完成项；恢复也走同一 reducer 并 `updateFieldLedgerFromActions`；显式 restore bypass override 并采用服务器值。
- P1.8：undo/restoreUndo 使用 affected-key omission proof，不再被无关 capture omission 阻断；undo 本地 proof 足够时 remote 读取 best-effort，恢复本地操作可在无远端可用时推进。
- P1.9：damaged referenced revision 通过 M10 `prepareHeadRepair`（若存在）/兼容 publish fallback 修复，status 区分 missing/hash-mismatch/forbidden/auth/unavailable，仅 missing/hash-mismatch 生成确认 tag；原始 head 内容保留在 operation/quarantine id，不覆盖未观察数据。
- M8/F0：connect 在连接验证前显式 `ensureNamespace`（loopback 空 DAV 测试验证集合创建）；`secrets.webdav().vaultId='default'` 原样使用，缺省由 base+username 派生；connectionId 绑定 base+user+vault。另：capture 透传 `hostCwd/approvedSourceRoots` 并纳入 proof；`private-boundary-unavailable` 按全局 omission 阻断。
- P2：state 读前 stat 限额、写前序列化限额、phase-specific WAL 校验、JSON null 拒绝、retained blobs 校验；repair DTO 不含 revisionToken/raw validator；status 测试改为拒绝 raw validator 而非合法 `writeStrategy:'etag'`；harness 唯一 mktemp + pinned archive + 缺失即 exit 2。

### R3 未完成

- M10 的真实 lock lifecycle/Apache 未由 M6 执行。
- M7/M8 live Host/Desktop mixed-case facade F0/F1/F2 需用下一 pinned assembly 重跑；M6 已给出 connect namespace/vaultId 与 connection binding。
- 跨协调器分布式原子性仍为效果前重验+CAS/fence+事后检测。


## R4（reviewer-d）修复证据

### 对照与验证

- reviewer-d 在 M10 `ac351da` 下指出 78/80（2 个是合法 `writeStrategy:'etag'` 字符串断言）；修复后（R4 当时）同一 M6 代码在 M10 main `f727960`、M4 `4377cbf`、M5 `3cb4dfa`/`f6dc728` 的 harness 为 **84 tests / 84 pass**；R5 扩展到 M5 R4 `c377b5f` 后为 93/93。
- 新增 landed-uncertain publish recovery、M10 prepared repair、row/order scope、automatic no-op、connection rebind、validator 泄漏字段检查等回归；reviewer-c 的 15 probes 仍全绿。
- M5 R3 契约（`f6dc728`）新增真实 M4→M6→M5 leaf unset 回归：同一 row 含可转移 `watch` 与 device-local `dshHome`，远端仅撤 `watch`；M6 请求只含 `rows.unset:[{rowId,field:'watch'}]`、无 `rows.deletes`、`order:null`，M5 写入后 `watch` 移除、`dshHome` 与其他 leaf 保留，engine undo 恢复 `watch` 且设备本地字段仍在。
- 真实 M4→M6 port 对整行 `plugin-row:` 删除在调用 M5 前返回 `rejected/unsupported-effect`（`row-removal-unsupported`），patch 字节不变；engine preview 对远端整行删除返回同一稳定诊断并保持两侧不动。
- worktree 直接运行（R4 当时）：**62 total，8 pass / 54 explicit skip**（M4/M5 未合 main）；R5 为 67/8/59。

### R4 覆盖

- P1.1 landed publish：recovery 先按 `target.revisionId` 识别实际落地的 candidate，再校验 generation/validator/raw/peer/running version；新增 loopback lost-reply 测试（initial seed 与已建立同步后的 publish 各一：fresh engine 返回 applied，base 指向实际 head）。
- P1.2 repair identity：prepared M10 candidate 的 `candidateDigest/generation/bytes/original/observedHead` 持久化并在恢复时按实际 bytes/generation 匹配；exact-landed 成功、unchanged-original 明确 not-applied、superseded 清 fence；legacy M2 路径保留本地 quarantine bytes；damaged revision 与 invalid head 两形式均走 WAL。
- P1.3 CAS：pre-CAS 独立比较 raw head digest 与 opaque validator；raw 变化即 stale；仅 raw 相同（已限定策略的 token 转换）允许 validator 变化；实际 guard 持久化后再 dispatch；post-commit 比较 revision/generation/validator/raw（token 转换按同 raw 允许）。
- P1.4 Desktop scope：order 只传实际变化的维度；row/order 删除在 preview、engine execute 与 port 入口一致拒绝（`unsupported-effect`），remote-only 与 local-only 不再一个 ready 一个拒绝；真实 M4 order 双键测试只传 bundles，protected row 预拒绝。M5 R3 只表达 `rows.unset` leaf 删除，M6 不再发送 `rows.deletes`；整行删除要求回 preview/port 的稳定诊断，不做“成功但行仍在”的 committed 报告。
- P1.5 automatic no-op：统一走 `apply` 的确认/重算/状态 reducer；local edit 或后续 head 变化返回 stale，不再直接 read/write pre-preview state；duplicate audit 由 engine exclusive + facade serial 化。
- P1.6 release/rejoin completion：operation 持久化 `releasedKeys/rejoinCategories`；正常/恢复/undo 使用同一 transition，release 只消费实际 restore 的 key，rejoin 只清除实际完成分类，recovery 更新 ledger。
- P1.7 local undo：undo/restoreUndo 的 local proof 可在无远端可用时完成；recovery 在 committed/observed revision 不可读时优先使用 operation retained blobs，不要求远端快照。
- P1.8 connection rebind：facade 端口现在都产生 `connectionId`（base+user+vault）；connect 在 namespace/registration 前绑定/校验 pending，变化且无 pending 清 base/preview/undo/ledger，pending 拒绝；vaultId 使用显式 default/派生值并持久化。
- P2：status/repair 泄漏测试改为检查内部 validator 字段和 raw 值（不再匹配合法 strategy label）；state 要求 owner identity、remote-pending target、phase-specific proof；JSON null/超限/坏 WAL 继续 fail closed；harness 按 M4/M5/M10 exact commits 归档并缺失即 exit 2。

### R4 未完成

- M8/M7 live F0/F1/F2 仍需真实打包 assembly；M6 已保留 F0 namespace/connection binding。
- 真实 Apache lock-mode lifecycle 由 M10 自测；M6 侧 harness 使用 M10 main store，未启动 Apache。
- 跨协调器分布式原子性仍非单一事务；结构有效但 revision forbidden/unavailable 的 head 仍只报告、不自动修复。


## R5（reviewer-e）修复证据

### 验证

- harness：M4 `33d717e`、M5 R8 `bcac71b`、M10 `f727960` → **109 tests / 109 pass / 0 fail / 0 skip**。
- worktree 直接：**67 total / 8 pass / 59 explicit skip**。
- `git diff --check` clean；EVIDENCE 的 probe 文件名与计数已修正。

### R5 覆盖

- P1.1 recovery：新增 superseded 终态（`remote-superseded` 清 WAL）与已建立 publish 落地丢回执恢复；early gate 在此前 revision 基础上比较 generation/validator/rawDigest，Desktop 效果前再次读取 head/peers，完成前验证 committed revision 可读。landed/superseded/initial/established 走同一分类路径。
- P1.2 repair：prepared API 覆盖 `invalid-head` 与 `damaged-revision` 两形式，candidateDigest/candidateGeneration/candidateBytes/original 在 dispatch 前落 WAL；malformed prepared landed 恢复按实际 bytes 匹配；damaged revision 原 head 完好时新 probe 断言 `repair-not-applied` 且清 WAL；已知拒绝清 WAL；legacy path 在发布前写 quarantine bytes。probe 校验 candidateDigest 与 WAL 一致，他人修复用自己的 prepared candidate 模拟并归类 superseded。
- P1.3 CAS：pre-CAS 独立校验 rawDigest 与 token；同 raw 的 token 变化在非 etag 资格转换下 stale；readback 优先 token/revisionToken；post-commit 不再用比较中的 observation 补齐 raw，validator 变化需显式 etag 转换。新增 same-revision token-only stale probe。
- P1.4 Desktop：preview/apply 只拒绝本地 row/order 删除；纯远端 delete 走发布快照；undo/restoreUndo 允许 order restore；package actions 仅转发 affected 中的 plugin keys。真实 M4 双 order key fixture 现在包含 `order:rows`，并断言只传变化 bundles、rows 维度为 null（仍是 request spy，未执行真实 M5 order toggle）。
- P1.5 auto audit：`note()` 的 read-modify-write 进入 engine `exclusive`，不再与 WAL 写并发。
- P1.6 completion：同步/恢复/no-op 统一走 `completeOperation`；operation 持久化 `excludedKeys`，恢复重放使用同一 scope；no-op 消费已匹配的 released fields。
- P1.7 undo base：undo/restoreUndo recovery 的 `headForBase=null` 且跳过 changed-peer 门禁；新增 landed undo lost-reply + 无关新 head 测试，断言本地恢复与原 base 不变。
- P1.8 connection：`status`/`preview` 只读检查，不写 state；`connect` 在 namespace/register 前拒绝 pending rebind；只读遇连接变化返回 `connection-changed`；connect 持久化实际选定 vaultId。测试覆盖 pending rebind 零 DAV 请求与只读不写 state。
- P1.9 migration：preview 不再把 conflict 覆盖为 ready；bidirectional migration 对 ready/pull-only 也 force publish；新增 pull-only migration 发布新 source 的测试。peer version mismatch DTO 增加 devices 版本数据。

### R5 未完成/限制

- P1.5 只有代码路径，未加确定性并发测试；P1.4 真实 M5 order toggle/undo 未执行（仅 request shape spy + 真实 M5 文件/leaf）。
- P1.2 legacy quarantine、etag qualification transition 尚无独立测试；P1.6 replay excluded scope 与 no-op release 无独立测试。
- 未运行 Apache live lock、M5 live Host apply、M7/M8 打包 F1/F2；跨协调器原子性仍非单事务。


## R6（reviewer-f + 真实 B adoption）修复证据

### 真实 B 首采用

- 根因：`unsafeOmission` 把无 `path` 的 plugin-scope provenance omission 当作覆盖所有 changed file（`key.includes('')`），导致 `projection-incomplete`；真实 global/private-boundary 拒绝仍保留。
- 修复：只有 file category（instruction/skill）或 `global` omission 能阻断文件效果；blocked apply 返回 `refusals`（M7-safe `{area,reason,category?,name?}`，最多 20，无 path/值）。
- 测试：plugin provenance omission 不再阻断文件效果；global private-boundary omission 仍拒绝且 DTO 无 path。
- M5 R5 确认“零文件写入也可 committed”；M6 现在在 expected file actions 与 writes/deletes 均为空时返回 `projection-incomplete/no-file-effects`，并在 `desktopOutcome.request` 暴露 writes/deletes/blobs/roots/changedLocalItems 安全计数。pin 已交 M8 复跑 A/B isolated adoption。

### reviewer-f 覆盖

- P1.1（部分）：`prepared` 阶段的 target superseded 也清 WAL；纯拉取/恢复遇新 head 且本机未应用时清 WAL 并返回 `stale-preview/remote-superseded`；repair 恢复不执行 Desktop recover；但完整 M5 journal/plan identity 绑定与 committed target 全观察比较仍未实现。
- P1.2（部分）：纯拉取恢复 base 选择未修（仍可能留旧共同基线）；followOnce/restore category scope 未修；本次仅保留既有行为。
- P1.3：移除 prequalified store 的 ETag 例外（同 raw token 变化一律 stale）；`reconcilePublish` 从同一 read 返回 `rawDigest` 并持久化；新增 token-only stale probe 仍绿。
- P1.4：repair 必须同时提供 `expectedHeadGeneration` 与 `confirmationTag`（缺失返回 `invalid-request`），prepared 两形式与 candidate WAL 保留；legacy 无精确 candidate 的恢复保持 unknown；repair recovery 不调用 Desktop recover；新增 damaged 原 head 完好 `repair-not-applied` probe。
- P1.5（部分）：新增纯 enabled-row reorder 在 M5 前的 `unsupported-effect/row-order-unsupported` 拒绝与单测；M5 R5 bundle-order 非 last 替换仍要求显式 order，M6 尚未自动补发。
- P1.6：undo/restoreUndo recovery 使用 `headForBase=null`、跳过 running-version/changed-peer、local-only 不再读取远端 blob；landed undo base 不变测试保留。
- P1.7（部分）：未绑定 WAL 现在归类 `unbound-pending` 并在 connect/read-only/绑定前拒绝；但已绑定连接变化后的 rejected 调用仍可能先 reset 再返回拒绝。
- P1.8：first join（无共同 base）不再合并 category rejoin/released 计划，先走 waiting/seed 语义；既有 rejoin/seed 测试仍绿。
- P1.9（部分）：partial-category no-op 不再推进全局 base（新增测试）；部分分类 ready 执行仍未收窄/阻断。
- P2：`git diff --check` clean；EVIDENCE 计数更新；README 仍声明部分 M5 行为，需后续校正。

### 未完成

- P1.1/P1.2/P1.5/P1.7/P1.9 的完整语义（M5 journal 绑定、纯拉取 verified base、bundle-order 自动补发、reset-on-reject、partial ready 阻断）未全部实现；真实 M5 order toggle、Apache 与 M7/M8 packaged F1/F2 未运行。


## R7（reviewer-f 五项收尾）证据

- P1.1：恢复前读取本机快照并比较持久化 `localDshVersion`；读取只读 `desktop.status()`，invalid/needs-attention journal 与方向/planRevision 不匹配即 `desktop-journal-needs-attention`/`desktop-transaction-mismatch`，不调用 recover；落地 committed 且 generation/validator/raw 均可比较时要求完整一致。M5 只读 identity 的 id/digests 字段已向 M5 owner 提出；当前只绑定可用字段，缺 identity 时不盲目 recover。
- P1.2：纯拉取重放 `headForBase` 使用 committed → remoteBefore → approvedHead revision；新增 replay pure-pull 测试断言 base 指向实际服务器 revision。
- P1.5：package 替换/移除 managed 非 last slot 时，若 order 未变化也发送 `order:{bundles: target.bundleOrder, managedSlots}` 作为声明不变量；纯 enabled-row reorder 在 M5 前 `row-order-unsupported` 拒绝。
- P1.7：未绑定 WAL 拒绝 rebind；facade `apply`/`syncNow` 在连接 reset 后返回 blocked/stale/conflict 时恢复操作前 state（base/undo/ledger/connection），新增“refused apply 保留旧 state”测试。
- P1.9：partial-category ready 且无 rejoin/release 时 `scoped-base-unsupported` 拒绝；no-op 不推进未选分类 base；first join 先于 rejoin。
- 未完成：M5 journal id/digest 绑定等待 M5 owner 只读 contract；真实 M5 order toggle/Host apply、Apache、M7/M8 packaged F1/F2 未运行。


## R8（category baseline / ownership transition / M5 journal binding）证据

- 类别基线：持久化 subset（如关闭 instruction）在 subset 内正常 preview/apply，不因 partial 被 generic 拒绝；完成时不再推进全局 base（fullCategoryScope 才推进），因此后续重开分类会 pull 服务器未采用变更而不是误判本地编辑。新增 persisted-subset→rejoin 测试（P19/F2 形态）。ad-hoc 覆盖 categories 且无 rejoin/release 的 ready 仍 `scoped-base-unsupported`（safe override）。
- 连接 ownership：mutating 调用遇到已绑定连接变化时不再 reset+restore，而是返回 `blocked/connection-changed` 并要求显式 `connect`；connect 只在成功验证/注册后持久化新连接，失败保留旧 state。未绑定 WAL 仍拒绝。旧的“refused apply 保留 state”测试改为断言零写入的 `connection-changed`。
- M5 绑定：recovery 读取只读 `desktop.status()`；journal 缺 `id`/`planRevision` 时返回 `unknown/desktop-transaction-unverified` 且 pending 保留、`recover()` 不调用（新增测试）；direction/planRevision/可用 digest 不匹配返回 `desktop-transaction-mismatch`。M5 的 id/digest 字段仍等待 owner 契约。


## R9（M5 R6 identity binding / omission selector / automaticTick）证据

- M5 R8 `bcac71b` pin；`desktop-port` 的 recover 透传 options；engine 从 M5 result/status 持久化 `desktopTransactionId`、dshVersion、mode，并在恢复时只读 `status()` 比对 id/direction/planRevision/dshVersion/mode 与 caller semantic `approvedSnapshotDigest/approvedLocalDigest/expectedAfterSnapshotDigest`。缺字段或不一致 → `desktop-transaction-unverified`/`desktop-transaction-mismatch`，pending 保留，不调用 mutating recover。M5 reviewer-g 指出这些语义 digest 仍与 profile control digest 混用，M6 因此对真实 M5 保持 fail closed，等待 M5 R7 分离字段；M7 不接收 raw journal proof。
- `desktop-port` recover 接受 `{expectedTransaction, runningHost}`；engine `recover(options)` 校验 runningHost inventory dshVersion 与 operation pinned version 后才传给 M5。
- 文件 omission 选择器改为使用 item 顶层 category（修复 `item.value.category` 误读）；真实 root-ancestor-symlink omission 仍阻断并返回 bounded `{area,reason,category,name}`，无 path/值。
- automaticTick 在 blocked/conflict/stale/confirmation 时不覆盖 foreground `lastPreview`；settled no-op tick（head 未变）在 apply 返回 noop 后恢复 foreground preview，因此 owner 的后续 apply 仍绑定；真正写数据的 tick 正常 consume。新增 conflict 与 settled-noop 两个 foreground→tick→apply 测试。
- 未完成：M5 semantic/control digest 分离（reviewer-g finding 8）未落地；真实 M5 join 的 recovery 仍 fail closed。Apache/live Host/M7/M8 packaged F1/F2 未运行。


## R10（M7 review-e interface seams / M5 R7 semanticIdentity）证据

- M5 R8 `bcac71b`；`desktop-port` apply 发送 `semanticIdentity:{approvedSnapshotDigest,approvedLocalDigest,expectedAfterSnapshotDigest}`；engine 从 M5 result/status 持久化 transactionId、journal state/startedAt/envelopeDigest/desktop mode。
- recovery 只读 `status()` 并要求 id/direction/planRevision/dshVersion/desktop mode/state/startedAt/envelopeDigest 与持久化 operation 一致；semantic approved* 必须来自 M5 semanticIdentity（不得为 raw control digest）。缺失或不等 → `desktop-transaction-unverified`/`desktop-transaction-mismatch`，pending 保留，不 mutate。匹配后传完整 `expectedTransaction`（id,direction,planRevision,dshVersion,state,startedAt,envelopeDigest,approved*）。
- facade `recover(options)` 不再丢弃 M7 trusted `runningHost:{pid,bootId,inventory}`；M6 校验 pid 正整数/bootId/loaded inventory/dshVersion pinned 后透传。M7 不接收 raw journal identity。
- sync mode（planner `mode`）与 M5 `live|offline` transaction mode 分离：只比较持久化 desktop mode，不与 planner mode 混用。
- `configure` 仅在 effective settings/newly-enabled 变化时清 foreground preview；未变化 mirror 保留，随后 blocked/settled-noop tick 也保留；changed intent 后 owner apply 返回 stale。实际 facade 回归覆盖 preview→unchanged configure→blocked tick→apply、recover runningHost 透传、intent change stale。
- M5 reviewer-h：restart-pending evidence 仍 provisional，M6 只透传 trusted Host 证据并 fail closed；真实 M4→M6→M5 expected-journal recovery 与 M7/M8 packaged F1/F2 尚未运行。


## R11（实际 M4→M6→M5 pending journal / R8 rollback）证据

- pin：M4 merged `33d717e`、M5 R8 `bcac71b`、M10 `f727960`；harness 109/109，direct 81/12/69。
- 真实 file-only offline apply（无 verifyNow/host）：M5 `restart-pending` + `.dshsync/transaction.json`；M6 `pending`，目标文件按 M5 写入。真实 `status()` 的 id/direction/planRevision/dshVersion/state/startedAt/envelopeDigest、semanticIdentity 三个 digest 与 rawBefore/rawAfter 均等于 M6 durable operation；desktop-port 已发送 semanticIdentity。
- 真实 M5 `recover({expectedTransaction:{id:'wrong-in-lock-id'}})` → `rejected/desktop-transaction-mismatch`、`targetUntouched:true`，journal 不变、文件不变；该非竞态用例只证明 precheck rejection/no-effect，不声称到达 writer-lock 第二次比较。M6 wrong persisted id → blocked mismatch 无 mutation。
- R8 `recover({rollbackAfterQuit:true})` 实际结果（review-i 一致）：M5 把 portable 文件恢复到之前状态（本 fixture 为 absent），但 journal 变 `rollback-failed`（reason `packaged-no-restart`，code `previous-state-mismatch`/loaded-origin-unverified）且没有删除；M6 返回 `unknown`，code 保留 `previous-state-mismatch`，transaction.reason `rollback-failed`，coordinator operation 仍为原 pending、未被误清或误提交；identity 字段保持不变。pull 未产生远端写入（远 head 不变）。
- reviewer-i/M5 依赖：rollbackAfterQuit 的 inverse 需要用独立的 disk-restoration proof，不能靠 loaded-origin；修好后同一测试的正向分支应变为 M5 `rolled-back` + journal 删除 + M6 `desktop-rolled-back`（operation 清空、文件 absent、无远端写）。测试分支已保留并会切换。
- 未完成：M5 inverse proof/重启 trusted Host provider（R8 `runningHostProvider` 需内部返回 `{pid,bootId,profileDir,inventory}`；M7 不提供 renderer identity）；restart activation 不声称已通过。


## 合并后的 M5 恢复契约验证

- 使用 M4 `33d717e`、合并后的 M5 `a8c3a786e0ac3df8f175c86555299a3368d265ed`（已评审产品提交 `8e8f240`）和 M10 `f727960`。隔离 harness 覆盖真实 M4 快照投影、M6 协调器和 M5 离线事务，不使用用户目录或凭据。
- 文件覆盖后执行 `rollbackAfterQuit`：M5 日志和 M6 待处理操作均清除，原文件内容及 `0644` 模式恢复；核对远端 head 未变化且恢复期间无 PUT、DELETE、MKCOL 或 MOVE。错误事务 ID 只证明前置拒绝且文件、日志未变，不声称执行了锁内第二次校验。
- 有效的延迟事务必须同时满足 `direction=apply`、`mode=live`、`state=restart-pending`、`reason=row-not-yet-addressable`，且 M5 日志与 M6 持久化记录的 `rawAfterDigest` 均为 null，才允许在继续恢复时保留该 null。其他状态仍按缺少证明拒绝。
- M5 返回 canonical identityVersion 1 时，旧记录仅接受与当前 canonical envelope 严格对应的双前缀形式。首次回归在修改前返回 `desktop-transaction-unverified`；修改后，延迟事务可返回 pending，错误 reason 仍被拒绝。若 M5 报告已完成但没有提供已验证的完成后控制映像，M6 保留待核对状态，不报告成功。
- 当前 M7 安装路径由内部 Host adapter 构造已解析的 `runningHost`，包含进程、启动、profile 和 inventory；该结论来自源码检查，并非真实重启验证。M5 在写锁内验证观察。真实 Desktop 重启、已完成控制映像的身份绑定回读以及最终打包验收仍待验证。


## M12 延迟恢复回执集成

- 隔离 harness 使用已合并 M5/M12 `9b9af955384043df9c877a823d09fcc67b8be503`（已评审 M12 tip `084c5f6db4ad4e3a902c80d1f0b818e69747528f`）、M4 `33d717e` 和 M10 `f727960`：113 项通过、0 项失败、0 项跳过。已重基线工作树直接运行 `node --test test/sync/*.test.mjs` 为 82 项通过、0 项失败、0 项跳过。打包后的双 Desktop 验收另行进行。
- M6 仅在原操作已绑定 `apply/live/restart-pending/row-not-yet-addressable` 且原 `rawAfterDigest` 为 null 时消费回执。要求 `lastCommitted.state=committed`，回执版本、事务 ID、方向、计划、DSH 版本及三个语义摘要均匹配持久化操作；回执提供已验证的控制映像摘要。M6 再读取实际 `localDigest()` 和新本机快照，分别匹配控制摘要及预期语义快照。缺少回执、其他事务、控制文件变化、语义状态变化或读取失败均保持待核对，不重放 apply；公共结果不包含内部摘要。
- RED：加入完整回执但尚无消费逻辑时，M6 返回 `desktop-after-image-unverified`，未完成操作。GREEN：相同回执与实际证明匹配后返回 `desktop-receipt-verified`。另一个 RED 显示服务器快照读取失败时仍可完成回执；修复后，M6 在 Desktop 恢复或消费回执前读取、解密并解码已批准的修订。普通读取失败和口令不匹配均保留待处理操作，不调用 Desktop mutator 或写远端。缺少 Desktop `status()` 时也保持 `desktop-transaction-unverified`。
- `m12-receipt.harness.mjs` 使用 M12 候选的真实 M5 deferred writer 和 `status()/localDigest()` 产生已提交回执，恢复后由真实 M4 捕获可移植 `watch` 字段，再由新 M6 engine 消费真实 M5 回执；控制文件后来变化时保持待核对，恢复原值后完成，未再次调用 apply/recover，也未写远端。M5 使用 synthetic Host；M6 的待恢复 WAL 和语义快照来自单独 synthetic Desktop，测试不是同一次 M4→M6→M5 deferred apply。
- 另一个单流程测试使用实际 M4 捕获与投影，由 M6 预览、确认并持久化操作，再调用真实 M5 writer。该操作安装可移植插件并因新行尚不可寻址而进入 deferred；M5 pending 日志中的事务 ID 和三个语义摘要均与 M6 操作一致，`rawAfterDigest` 为 null。测试创建新的 synthetic Host 后，真实 M5 完成恢复；包装层模拟成功响应丢失，随后新 M6 engine 从真实 `status()` 读取回执并完成。两端快照均包含 `watch:true`，插件只安装一次，恢复期间无远端写入。该 Host 为测试替身，不代表打包 Desktop 的真实重启。
- 合并版回执的 `rawAfterDigest` 覆盖控制文件是否存在及文本内容，不覆盖权限位；M5 从已保存的 after-image 验证存储的权限证明。M6 同时核对新读取的控制内容摘要和语义快照；当前权限位不会被额外纳入该回执摘要。测试确认仅改变控制文件权限时 `localDigest()` 和原回执保持不变。
- 打包 Desktop 的真实重启和 Host 观察尚未验证。M7/M8 的最终验收另行进行。

- 包顺序契约：实际 M4 捕获与投影经 M6 端口把非末位受管槽位替换交给真实 M5 时，请求带完整有效 bundle 序列与 `managedSlots`，M5 不以 `bundle-order-unrecoverable` 拒绝；该请求在第二个 fixture 上由真实 M5 再次执行，受管槽位成员保持不变。精确数组顺序的保留由 M5 自身的 `R6-7b` 用例覆盖。

## R12（reviewer-g 七项 P1）修复证据

pin：M4 `33d717e`、M5 与已合并 M12 `9b9af955`（M12 评审 tip `084c5f6`）、M10 `f727960`。隔离 harness 121 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 89 项通过、0 项失败、0 项跳过。RED 依据为 reviewer-g 第一轮评审中独立复现的 12 项断言。

- P1.1 共同基线：状态新增 `categoryBases`。`advanceBase` 在全量范围写 `baseRevisionId` 并清空分类基线，在子集范围只更新已处理分类的 revision，未处理分类保留旧 revision；apply、followOnce、restore 与各 no-op 分支共用同一完成器。新增测试：全量 follow 拉取后基线等于服务器 head；子集 follow 不把未拉取的分类记成共同历史，之后全量预览对该分类仍为 pull。
- P1.2 首次加入：首次加入按实际启用范围构建计划，未采纳的分类并入 rejoin，按服务器权威合并；子集首次采用后自动 tick 不再要求再次确认。
- P1.3 恢复：undo、restore、restoreUndo 的 `desktop.apply` 补充 `expectedAfterSnapshotDigest`；restart-pending 分支在写状态前捕获 M5 日志身份；恢复允许「本机快照未变化且双方 after 摘要均为 null」的静止回滚。新增真实 M4→M6→M5 场景：显式 restore 产生真实 restart-pending 日志，`recover({rollbackAfterQuit:true})` 返回 `desktop-rolled-back`，待处理操作清空，文件回到原内容。
- P1.4 先发布后拒绝：Desktop 端口新增只读 `preflight`，复用真实 M4 投影判断本机效果是否可表达；引擎在既含本机动作又需发布远端时先执行预检，被拒即 blocked，远端 head 不变。端口级与引擎级各有一条测试。
- P1.5 已发布但本机未生效：本机快照摘要等于已批准快照、且没有同 ID 的 Desktop 待处理日志时，按 `stale-preview/remote-superseded` 结束操作并清空待处理记录，后续同步不再被阻断。
- P1.6 修复目标可读性：修复落地后需读取、解密并解码候选修订；读取失败返回 `unknown/repair-target-unverified` 并保留待处理操作与日志。
- P1.7 旧未绑定连接：绑定前先用旧记录的共同基线验证口令；口令错误返回 `passphrase` 且不写 `connectionId`，状态字节保持不变。`connection-changed` 与 `passphrase` 由统一的写入口守卫返回，覆盖 apply、syncNow、followOnce、resumeFollow、automaticTick、undo、restore、restoreUndo、repairRemote、recover 和 follow。
- P2：`state.mjs` 按阶段校验 `prepared` 的证明字段，并校验 `remote-committed` 的 committed 观察（含修复分支）；`src/sync/README.md` 按实际行为更新效果 scope、依赖状态与未完成项。
- 未验证：打包 Desktop 的真实重启、Apache 实时锁定、M7 与 M8 的 F1/F2 验收；`undo` 与 `restoreUndo` 仍各读取一次远端 head，该项属可选优化，未在本轮处理。


## R13（reviewer-h 六项 P1）修复证据

精确父提交 `64c4cf2dbf0a4772ff904be954f6463ed3ccaaf6`。隔离 harness（pin M4 `33d717e`、M5 与已合并 M12 `9b9af955`、M10 `f727960`）133 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 100 项通过、0 项失败、0 项跳过。

RED 记录（在精确父提交上执行 `node --test test/sync/review-r2.test.mjs`）：10 条用例中 8 条失败。另在父提交上追加真实迁移用例（`m13-preflight.harness.mjs`）也失败，合计 11 条中 9 条按预期失败。其中「撤销不推进基线」在父提交上实际通过，不属 RED；「设备版本门禁拒绝保留状态文件」由 `review-r3.test.mjs` 在父提交上失败，属 R14 的证据。

- P1.1 完成范围：父提交上「恢复后的子集 follow 记入共同历史」「子集恢复记入共同历史」两条断言失败（第三条「撤销不推进基线」在父提交上通过）。现由 `categories` 与 `excludedKeys` 显式记录完成范围，`advanceBase` 只推进本次实际采用的分类，撤销与撤销恢复的完成范围为空。已验证同步、无变更、恢复与恢复重放共用同一个完成器。
- P1.2 写入证明与日志身份：父提交上「恢复重放缺少完成后证明」「挂起的撤销恢复未绑定日志身份」两条断言失败。现由 apply、restore、两种撤销及其恢复重放发送同一组证明字段，并在挂起前捕获 M5 日志身份。
- P1.3 发布前检查：新增真实 M4→M6→M5 的 `m13-preflight.harness.mjs`，关闭 HMR 的 fixture Host 在迁移确认后返回 `live-hmr-required`；父提交上远端 head 已推进且结果为 `pending`。现由 Desktop 端口的只读预检调用 M5 自身的 `preflight`，被拒即 blocked，远端 head 不变。
- P1.4 已发布混合操作：父提交上「本机未变化且无 Desktop 日志时仍永久阻断」一条断言失败。现要求本机快照摘要等于已批准快照，且只读 Desktop 状态明确没有对应日志，才能按 `stale-preview/remote-superseded` 结束操作；状态读取失败或日志身份未绑定时保持待处理。
- P1.5 绑定时机：父提交上「口令错误的新设备仍写入 `connectionId`」一条断言失败。现由引擎在口令与版本门禁通过后才提交绑定，门面在拒绝路径不写状态文件；旧记录的分类基线同样参与口令验证。
- P1.6 重绑定：父提交上「连接到新 vault 后分类历史仍指向旧位置」一条断言失败。显式连接到不同 vault 时清空包括分类历史在内的连接所属状态；空分类范围保持为空，不写入只含 null 的分类映射。
- P2：恢复落地候选持久化同一份完整 head 观察（revision、generation、validator、raw digest）；`state.mjs` 校验 `remote-committed` 的完整观察字段、操作的分类与排除项，并规范化 `categoryBases`；`src/sync/README.md` 新增 R13 段说明完成范围、写入证明、发布前检查、恢复观察、绑定时机与重绑定。
- 未验证：打包 Desktop 的真实重启、Apache 实时锁定、M7 与 M8 的 F1/F2 验收；`undo` 与 `restoreUndo` 仍各读取一次远端 head，reviewer 标为可选优化，本轮未处理。


## R14（reviewer-i 三项 P1）修复证据

精确父提交 `9f9688126bd9a1ef7181c3900e041e6d949cafb6`。隔离 harness（pin M4 `33d717e`、M5 与已合并 M12 `9b9af955`、M10 `f727960`）139 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

RED 记录（精确父提交上的独立断言）：

- `test/sync/review-r3.test.mjs`：「自动同步遇 peer 版本不一致仍改写真实状态文件字节」失败（真实 `coordinator.json` 文件字节比较，非 memory store JSON）；「自动同步遇错口令」在父提交上已通过。
- `test/sync/m14-recovery.harness.mjs`：「真实 M4 文件单项投影到达 M5 时不带任何行效果」失败（父提交把未批准的 `fs-check` 行 `watch`/`disabled` 交给 M5）；「指针变动后凭真实受信回执完成恢复」失败（父提交返回 `local-verified-applied`，未走回执凭据）。

- P1.1 恢复凭据：稳定指针与指针变动两条路径共用同一份证明（`verifyLandedProof` / `verifyReceiptProof`）：本机完成后摘要必须匹配，原修订必须可读可解密可解码，Desktop 必须给出本次操作的可信回执且其原始状态与当前控制映像一致。`settleNeverApplied` 把 `invalidJournal` 视为未知而不是没有日志，因此不可读日志保留待恢复记录。
- P1.2 效果范围：Desktop 端口按已批准的行与叶字段构造 `rows.rows`/`rows.changes`/`rows.applied` 与 `rows.unset`；只有文件获批时显式传空集合；范围外的投影拒绝不再阻断本次效果。真实 M4/M5 夹具确认文件单项事务到达 M5 时 `rows` 为空。
- P1.3 自动入口的拒绝：门禁拒绝（错口令、peer 版本不一致）没有走到计划，因此不写 `lastResult`，真实 `coordinator.json` 字节保持不变；返回值仍带诊断信息。
- P2：删除 `DSHSYNC_DEBUG_SNAPSHOT` 调试分支（此前会把本机 item 值与 blob 标识写入 `console.log`）；普通成功发布在同一次 head 读取中取得完整观察，因此 `committed.rawDigest` 不再是 null。
- R13 证据更正：父提交 `64c4cf2` 上的 RED 合计 11 条中 9 条失败，「撤销不推进基线」在父提交上通过；「设备版本门禁拒绝保留状态文件」归入本轮 R14 证据。
- 未验证：打包 Desktop 的真实重启、Apache 实时锁定、M7 与 M8 的 F1/F2 验收；`undo` 与 `restoreUndo` 仍各读取一次远端 head，reviewer 标为可选优化，本轮未处理。


## R15（reviewer-j 两项 P1）修复证据

精确父提交 `c012a7f850af367c4e40c7cbd05ac79f2dfff329`。隔离 harness（pin M4 `33d717e`、M5 与已合并 M12 `9b9af955`、M10 `f727960`）145 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

RED 记录（精确父提交上的独立断言）：

- `test/sync/m15-scope.harness.mjs`（真实 M4→M6→M5）：「真实 M4 行停用到达 M5 时带已批准的行效果」失败（父提交把 `rows.rows/changes/applied` 全部丢弃，行保持启用）；「真实 M4 行启用到达 M5 时带已批准的行效果」同样失败；「普通发布记录同一次 head 读取的原始摘要」失败（父提交的 `committed.rawDigest` 为 null）。「真实 M4 单叶更新只带已批准的叶」在父提交上已通过。
- `test/sync/m16-recovery.harness.mjs`：「纯远端发布从已认证修订完成恢复」失败；「普通桌面提交从已提交事务身份完成恢复」失败。两条在父提交上分别停在 `recovery-head-changed` 与收据缺失分支，并保留 WAL 阻断后续同步。

- P1.1 三类完成路径分开：`verifyLandedProof` 现在区分纯远端发布（只需已认证原修订，不需要本机收据）、普通桌面提交（需要已提交事务身份与本机语义快照一致，普通提交没有 M5 收据）、绑定延迟事务（仍然必须由 M5 收据证明，raw after-image 门禁保持不变）。延迟事务的信任边界在指针稳定与指针变动两种情形下不变：`settleNeverApplied` 仍把 `invalidJournal` 视为未知而不是没有日志。
- P1.2 插件行键按 M4 契约解析：`plugin-row:<encoded-id>#<plugin>` 与 `plugin-config:<encoded-id>#<plugin>#<field>` 共用一份解析，行停用与叶字段分别筛选对应的行效果与拒绝理由；`rows.unset` 同样按解析后的完整键筛选。
- P2 普通成功发布在同一次完整 `readHead` 观察中取得 revision、generation、validator 与 raw digest，`committed.rawDigest` 不再是 null；未知的回读分支仍保留原样。
- 真实回归补齐：文件单项、真实行停用、真实行启用、真实单叶更新、纯远端发布恢复、普通桌面提交恢复、受信收据（指针稳定与指针变动）、原始状态不一致的受信收据、不可读日志加指针变动。
- 未验证：打包 Desktop 的真实重启、Apache 实时锁定、M7 与 M8 的 F1/F2 验收；本轮未改动 M5 任何行为，`src/desktop/**` 保持不变。


## R16（reviewer-k 三项 P1）修复证据

精确父提交 `aca9a30973891f17a67eb0854c54fe64aa55838d`。隔离 harness（pin M4 `33d717e`、M5 与已合并 M12 `9b9af955`、M10 `f727960`）148 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

RED 记录（精确父提交 `aca9a30` 上独立断言，`test/sync/m17-identity.harness.mjs`）：3 条全部失败。

- 「纯远端发布在本机后续编辑后于稳定指针恢复」失败：父提交返回 `local-changed-after-failure`，清掉 WAL 并丢失共同基线。
- 「纯远端发布在本机后续编辑后于指针推进时恢复」失败：父提交返回 `recovery-head-changed` 并一直保留 WAL，后续 apply 仍被 fence。
- 「上一次 M5 提交不得被记作本次写入」失败：父提交把调用前已存在的 `lastCommitted.transactionId` 写入新的 WAL。

- P1.1 纯远端恢复不再依赖本机字节：`completeRemoteOnly` 先证明持久化的提交与原修订（修订可读、可解密、可解码），再把已批准发布的原修订记为范围内共同基线；本机后续编辑既不被读取也不被改写。指针稳定与指针推进两条路径共用这一判断，因此指针推进时不再永久阻断。本机编辑保留在原处，后续预览按该编辑比较。
- P1.2 写入身份协议集中到 `writeThroughDesktop`：apply、重放、restore、undo、restoreUndo 五个写入口都经由它，成功时只记录 writer 返回的本次事务 ID；回执丢失时只接纳能归属本次调用的证据——挂起日志必须带本次 plan revision，或已提交记录必须是调用前不存在的那个事务。延迟事务仍要求 M5 收据与其 raw after-image。
- P1.3 不再把上一次提交当作本次：写入前先读取 `lastCommitted.transactionId`，回执丢失时若状态里的已提交事务仍是调用前那一个，则不记录任何身份，操作保留待核对。
- P2 证据：`m15-scope.harness.mjs` 现在断言真实 M4/M5 的结果而不只是请求——fixture 的运行期清单如实报告 Host 持有的启停状态，测试断言停用与启用确实落在 M5 与运行期清单上，单叶更新断言运行期叶值；`m16-recovery.harness.mjs` 移除了调试输出与未使用变量。
- 真实回归覆盖：纯远端发布在稳定指针与指针推进下的本机后续编辑、已发布修订成为共同基线、上一次提交不被误归属；文件单项、真实行停用与启用的结果、真实单叶更新、受信收据（指针稳定与指针变动）、原始状态不一致的受信收据、不可读日志加指针变动均保留。
- 未验证：打包 Desktop 的真实重启、Apache 实时锁定、M7 与 M8 的 F1/F2 验收；本轮未改动 M5 任何行为，`src/desktop/**` 保持不变。

## R17（tower 源码核对：写入前状态不可观测）修复证据

精确父提交 `6273be5914e240cef04bc7112245e3911d609c16`（本轮改动之前的 tip）。Tower 在源码层指出两处与既定绑定规则不符，均确认为真实缺陷：

- `readPriorCommittedId()` 把「读取失败/无 `status()`」与「确实没有提交」都返回 `null`，而 `captureDesktopTransactionId` 只在 prior 非 `null` 时拦截，于是写入前状态读不到时会无条件认领当前 `lastCommitted`。
- 挂起日志谓词 `typeof journal.planRevision !== 'string' || journal.planRevision === planRevision` 允许日志缺失 plan revision 时仍被认领。

RED 记录（精确父提交 `6273be5`，`test/sync/m17-identity.harness.mjs` 新增两条）：2 条失败、其余 3 条通过。

- 「写入前状态不可观测时不得认领已提交记录」失败：父提交把调用前的 `tx-fake-1` 记为本次写入身份。
- 「挂起日志未带本次 plan revision 时不得认领」失败：父提交把 `tx-unrelated-journal` 记为本次写入身份。

修复：

- `readPriorCommittedId()` 改为三态：`undefined` 表示不可观测（`status()` 抛错、返回非对象、`invalidJournal === true`、或根本没有 `status()`），`null` 表示观测到确实没有提交，字符串表示观测到的既有提交。
- `captureDesktopTransactionId` 在 prior 为 `undefined` 时直接返回，不认领当前 `lastCommitted`；只有 prior 为 `null`（证明调用前无提交）或与当前记录不同（证明这是新提交）才绑定。
- 挂起日志必须带本次 plan revision 才认领；`planRevision` 缺失或与本次不符一律不认领。
- 这两条只收紧归属证据，不改变已绑定身份后的验证路径：`verifyReceiptProof`、`verifyLandedProof`、延迟收据的 raw after-image 门禁均未改动。

结果：隔离 harness 150 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

## R18（reviewer-l 三条 P1 与 P2 证据）修复证据

精确父提交 `8cfde649cd983814fc200b002115f4c8a11ea3fe`。用 reviewer-l 留下的 ordinary fixture（`test/sync/reviewer-l-ordinary.mjs`，纯顺序的 loopback DAV + 真实 M4/M5 端口）复现：父提交 **16/21**，5 条失败，与评审报告逐条一致。

RED 记录（精确父提交 `8cfde64`；目录 `/tmp/m6-r18-parent`，用 `git show 8cfde64:src/sync/engine.mjs`，校验和 `015a29c…` 与父提交一致）：

- `local-unavailable`：指针已确认上传落地，但本机捕获暂不可用 → 父提交 `recovery-capture-failed`。
- `pointer-not-written`：修订体已上传、`head.json` 写 503 未生效，另一设备首发（`parent` 为 null）→ 父提交仍 `applied/remote-only-recovered` 并把尝试修订当基线。
- `advanced-after-lost-commit`：上传已落地、另一设备在其上追加 → 父提交 `stale-preview/remote-superseded` 并清 WAL。
- 离线 M5 写出 `restart-pending` 日志、仅回复丢失 → 父提交 `applied`，推进基线并暴露 undo。
- 本机 undo 已提交、随后 DAV 离线 → 父提交 `recovery-snapshot-unverified` 保留 WAL。

修复：

- **统一的纯远端分类器** `classifyRemoteCommit`：落地证据只有三种 —— 持久化的四字段 committed 观察、当前指针正是该修订、当前指针的 `parent` 正是该修订。修订体与历史记录本身不是落地证据（vault 先 PUT 修订、后提交指针）。指针明确无关时判未落地（无指针或未动 → `write-not-applied`；被其他设备推进到无关修订 → `remote-superseded`）；其余 unknown，保留待核对，不猜测。
- **纯远端结案前移**：在 `captureLocal` 与任何 Desktop 调用之前完成，保留本机后续编辑，共同基线取原始已发布修订，范围取操作自己的分类。
- **P1.2 共用规则** `matchedPendingJournal`：命中本次事务身份（未绑定时按本次 plan revision）的挂起 Desktop 日志一律保持 pending；同一次调用与恢复重放共用同一规则，不推进基线、不暴露 undo。
- **P1.3 本机撤销**：`verifyLandedProof` 对 undo/restoreUndo 不再读取远端修订，只用可信本机 after-image 与已提交事务身份；共同基线不变。
- 既有语义保持不变：未落地且指针未动返回 `noop/write-not-applied`，被其他设备推进返回 `stale-preview/remote-superseded`（`review-r1.test.mjs:1208`）。

GREEN：`test/sync/reviewer-l-ordinary.mjs` 21/21。

### P2 错口令独立 RED

评审指出原任务一指定的错口令行为缺少独立 RED（只有回溯弱化基线）。新增 `test/sync/m18-passphrase-bytes.harness.mjs`：错口令时预览与应用都必须返回 `passphrase`，本机字节与服务器文件集合逐字节不变，并在同一环境下确认正确口令仍能预览（证明拒绝来自口令而非坏环境）。

关于 RED，需要如实区分两件事：

- 原始实现期间不存在可运行的协调层，因此「协调层拒绝错口令」这一行为的 contemporaneous RED 无法重建；早期记录里的 5 处弱化只覆盖其他行为。
- 能做的是**灵敏度探针**，不是原实现 RED：在精确父提交 `8cfde64` 的临时副本 `/tmp/m6-pass-red2` 里只关闭口令门禁（`readRemote` 把解密失败当作空的可用快照、peer 的 `invalid-mac`/`rejected` 门禁关闭），该用例失败：期望 `passphrase`，实际得到 `unexpected`，说明断言确实依赖该门禁；未弱化的代码上通过。此探针仅作灵敏度证据，不计入 R16–R19 的原实现 RED。

结果：隔离 harness 178 项通过、0 项失败、0 项跳过（含 R19 后新增的 6 条）；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

## R19（tower 精确提交复核）修复证据

精确父提交 `2a5761f`（R18 的 tip）。Tower 复核冻结 tip 时指出三点，均确认为真实问题：

- `classifyRemoteCommit` 的 `committed-observation` 只检查 `revision` 是字符串，因此只带修订 ID 的兼容记录会被直接当作已落地。
- 推进共同基线前没有真正读回并解密该修订：原修订暂不可读或口令错误时仍可能推进基线。
- `recover()` 的本机 undo/restoreUndo 分支仍启动 `store.readHead()` 与 `readPeers()`，把本机证明与可选远端状态混在一起。

修复：

- **完整观察才算 committed 证据**：只有 generation、validator、rawDigest 三者齐备的 committed 记录才是落地证据；只带修订 ID 的兼容记录回退到当前可核验的 head/parent 证据，指针证据不足时保持 pending，不清操作。兼容状态仍可加载（`src/sync/state.mjs` 未改）。
- **推进基线前读回修订**：`completeRemoteOnly` 在推进共同基线前必须 `readRevision` 并用当前口令解密解码。修订暂不可读 → `unknown/remote-base-unreadable`；口令错误 → `unknown/passphrase`；两者都保留操作、基线不动。真实回读与已被后代推进两个正常场景仍按原发布修订推进基线。
- **本机撤销不触网**：`recover()` 对 undo/restoreUndo 完全跳过 `readHead()` 与 `readPeers()`，本机证明与可选远端状态分开。

RED 记录（精确父提交 `2a5761f`，目录 `/tmp/m6-r19-parent`，engine 校验和 `3641e0e…` 与父提交一致）：`test/sync/m19-recovery-proofs.harness.mjs` 6 条中 3 条失败。

- 「已提交的观察在原修订暂不可读时保持待核对」失败：父提交推进了共同基线。
- 「已提交的观察在口令错误时保持待核对」失败：父提交推进了共同基线。
- 「本机撤销重放不触网且保持旧基线」失败：父提交的恢复仍读取远端指针。

另外 3 条（兼容记录经当前指针落地、兼容记录经后代落地、兼容记录在无指针证据时保持待核对）在父提交上已通过，说明兼容读取路径本身未被破坏。

结果：隔离 harness 178 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

## R20（reviewer-m 三条 P1）修复证据

精确父提交 `928adbc`。先用 reviewer-m 的 ordinary fixture 复现：其 `independent.mjs` 在该父提交上 **2/6**，四条失败与报告一一对应（`/tmp/m6-r20-parent`，`src/sync/engine.mjs` 校验和 `6e1594d…` 与父提交一致）。

RED 记录：把同一套顺序 fixture 写成 `test/sync/m20-recovery-gates.harness.mjs`，在精确父提交上 **4 条失败、3 条通过**：

- 「M5 在回执丢失且状态读取抛错时保持 pending」（两种时序：调用后状态读即失败、已绑定后第二次读失败）→ 父提交返回 `applied`，推进基线并生成 undo。
- 「纯远端发布在两次后续已提交指针之后仍可结案」→ 父提交返回 `remote-commit-unverified`，后续 `apply` 被 `operation-pending` 围栏锁死。
- 「两端升级到同一完整版本后可结案已证明的纯远端发布」→ 父提交持续返回 `recovery-peer-changed`。

通过的 3 条（说明既有正路径未被破坏）：歧义链保持待核对（父提交本就不解析链）、本机撤销离线零 DAV、普通 M5 重放一次成功结案。

修复：

- **`matchedPendingJournal` 三态**：`journal` / `none` / `unobservable`。`unobservable`（`status()` 抛错、返回非对象、`invalidJournal === true`）不再等同于「没有挂起事务」，一律保持 pending、保留已绑定身份、不推进基线、不生成 undo。可观测的普通提交、延迟收据与回执恢复不受影响。
- **`committedHeadChain`**：从本次读到的当前指针出发，沿 `parent` 回溯 vault 已提交历史记录，链长有界（32），每一环必须唯一命中；歧义或断链返回 `null`（保持待核对）。`classifyRemoteCommit` 新增 `verified-ancestor` 证据，只在链中出现原修订时成立。孤立修订体与链外历史记录不参与。
- **纯远端结案前移**：移到 peer 指纹比较之前，但仍保留运行版本一致性检查与 `readPeers` 的认证/两端版本一致性门禁。指纹比较只保留给可能执行写入或本机应用的路径。

Vault 契约：祖先关系由既有 `readHead()` 的 `head.parent` 与 `store.listHistory()` 提供，`src/vault/**` 未改动，未发现契约缺口。

关于 reviewer-m fixture 的说明：其第 3 条在成功时会因断言消息 `nextSync.code`（`nextSync` 为 `null`）抛 `TypeError`，所以该用例从未在成功路径上通过；这是 fixture 的急切求值缺陷，不是产品行为。仓库内 `m20` 用例用同样的顺序场景与等价断言覆盖了该行为。

结果：隔离 harness 185 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

## R21（reviewer-n 两条 P1 与 P2）修复证据

精确父提交 `d7d334f6e27cfcde17d2003106680cb55cd08b97`。先用 reviewer-n 的独立 ordinary fixture 复现：其 `independent-n.mjs` 在该父提交上 **7/12**，五条失败与报告逐条一致（`/tmp/m6-r21-parent`，`src/sync/engine.mjs` 校验和 `0c20caa…` 与父提交一致）。

RED 记录：同一套顺序 fixture 写成 `test/sync/m21-ancestry-and-activation.harness.mjs`，在精确父提交上 **5 条失败 / 7 条通过**：

- 「目标自身历史缺失」→ 父提交持续 `remote-commit-unverified`，后续 `apply` 被 `operation-pending` 阻断。
- 「目标之前的旧基线历史缺失」→ 父提交同样持续阻断（已证明的前缀被无关后缀否决）。
- 「兼容观察的多级祖先」→ 父提交在兼容记录处提前退出，绕过多级证据。
- 「已绑定后第二次状态读取失败」→ 父提交持续 `desktop-receipt-unavailable`，不调用激活恢复。
- 「两次状态读取均失败」→ 父提交持续 `desktop-transaction-unverified`，无补绑定路径。

通过的 7 条（既有正路径未被破坏）：完整四字段、当前指针、兼容直接父链、正常多级、缺失中间保持待核对、中间 GET 临时故障恢复、认证对齐升级。

修复：

- **针对性祖先搜索** `committedAncestorOf`：以目标为参数，从本次读到的当前指针出发，只走中间已提交头的历史记录；某个中间头的 `parent` 命中目标即成功。目标自身的历史记录与更旧祖先不再需要，因此「目标历史缺失」与「旧基线历史缺失」都能结案。中间记录缺失、歧义、成环或越界 → inconclusive → 保留 pending。孤立修订体与链外记录不参与。
- **兼容观察同路**：只带修订 ID 的兼容记录不再提前退出，走同一条祖先证据路径；它与指针证据冲突时保持 pending，不清操作。
- **区分 offline 激活与 live deferred**：`isDeferredOperation` 收窄为 live deferred（`row-not-yet-addressable` 或 live 模式的 `restart-pending`）。普通 offline packaged 激活用该次提交身份、raw after-image 与预批准摘要正向证明，不要求这条路径本就不产生的回执；live deferred 的回执与 raw mismatch 门禁未动。
- **无身份 WAL 的补绑定**：`journalMatchesOperation` 要求日志带当次 plan revision、方向 `apply`、本机 DSH 版本与三项预批准语义摘要，且身份字段完整；`bindJournalIdentity` 在只读校验后**持久化绑定**，再交给 M5 的 guarded recover。

Vault 契约：仍只用既有 `readHead().head.parent` 与 `store.listHistory()`，`src/vault/**` 未改动，未发现契约缺口。

P2 回归补齐：m21 覆盖「恢复状态可读后结案」「缺失历史保持待核对」「兼容观察走同一路径」「多级成功后的下一次真实 apply」「远端写请求计数不变」「本机捕获与写入均为零」。

结果：隔离 harness 197 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

## R22（reviewer-o 两条 P1 与 P2）修复证据

精确父提交 `654e2a4481319c25c81c6fd57a4eb02b9bec028b`。先用 reviewer-o 的独立 ordinary fixture 复现：其 `independent-o.mjs` 在该父提交上 **4/6**，两条失败与报告逐条一致（`/tmp/dshsync-m21-parent` 一类的干净归档；engine 校验和 `cebf7cb…` 与父提交一致）。

RED 记录：同一套场景写成 `test/sync/m22-attempt-identity.harness.mjs`，在精确父提交上 **3 条失败 / 3 条通过**：

- 「同计划、不同 raw 批准的真实 M5 日志」→ 父提交把这次独立调用认作本次事务，推进基线、生成撤销并清掉两个日志。
- 「同计划、同 raw 的独立正常 M5 调用」→ 父提交同样误认（这正是语义摘要与控制镜像都相同时无法区分的情形）。
- 「已知直接后继取代了本次尝试」→ 父提交持续 `remote-commit-unverified`，被无关的旧历史缺失拖住。

通过的 3 条（既有正路径未被破坏）：不同计划的对照仍安全拒绝；已激活的普通 M5 写入恢复后可以撤销并继续同步；m22 的未绑定对照仍安全拒绝。更正（reviewer-p 指出）：第三条并不是「多级祖先仍被读回」，而是 `m22-attempt-identity.harness.mjs:153–187` 的 「a bound operation only accepts the journal of its own call」——该用例的 WAL **未绑定**，独立调用只传了裸 plan 修订与另一份 raw 摘要，没有构造当次的 wire 修订或原语义摘要，因此它独立验证的是「未绑定 + 不同 raw」这一形状，并不独立验证「已绑定同 wire」或「同 raw」本身；多级祖先由 m21 套件另行通过。

修复：

- **每次调用的身份**：`desktopAttemptId` 在写前持久化进 WAL；`writeThroughDesktop` 把 `planRevision` 覆盖为「已批准预览 plan 修订 + 调用标识」后再交给 writer，五个写入口（apply/replay/restore/undo/restoreUndo）统一经它，因此普通提交、live deferred receipt 与兼容已绑定 WAL 的比较都用同一身份。M5 的 `planRevision` 是不透明的非空字符串（`src/desktop/transaction.mjs:283/1039/1048`，从不结构化解析），事务 ID 由 M5 自己生成、M6 无法指定，因此**现有合同即可承载该身份，未改动 M5，也不存在跨使命 API 缺口**。M6 自己的 WAL 与返回值仍保留已批准的预览 plan 修订。
- **原批准 raw before-image**：`journalMatchesOperation` 现在要求日志的 `rawBeforeDigest` 等于 WAL 的 `approvedTransactionDigest`；写的是另一份本机控制镜像的日志不再被认领。
- **判定顺序**：根指针与已知 pre-attempt 指针的直接后继移回需要查历史之前，直接后继即足以证明条件写被取代；兼容观察与指针冲突、必要中间记录缺失仍保留 pending。

契约影响：Desktop 日志的 `planRevision` 现在含调用标识，因此仓库内构造日志的用例改为按本次操作构造该标识（`review-r1`、`review-r2`、`m12`、`m20`、`m21`、`review-m4-m5-effects`、`reviewer-l-ordinary`）；reviewer-n 的独立 fixture 中同样有一处等值断言需要按新格式比较，只改该断言后 12/12 通过，行为无回归。

P2 回归补齐：`m22` 增加「同计划同 raw 的独立调用」对照、恢复后的撤销与下一次实际同步断言，以及 DAV 修改请求计数与本机后续字节不变的断言。

结果：隔离 harness 203 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 102 项通过、0 项失败、0 项跳过。

## R23（reviewer-p 四条 P1）修复证据

精确父提交 `5cdf51b0c0e7e652436a58305c979fe665bfb60d`。先用 reviewer-p 的独立 ordinary fixture 复现：其 `independent-p.mjs` 在该父提交上 **4/9**，四条失败与报告逐条一致（`/tmp/m6-r23/tip`，engine 校验和 `bcaccae…` 与父提交一致；`parent/` 为该评审所用的 pre-R22 引擎对照）。

RED 记录：同一套场景写成 `test/sync/m23-ownership-states.harness.mjs`，在精确父提交上 **4 条失败 / 6 条通过**，四条失败与报告一一对应：

- 「未知回执不认领另一笔真实 M5 写入：挂起」→ 父提交仅凭语义 after-image 返回 `applied`，推进基线、生成撤销并清 WAL。
- 「未知回执不认领另一笔真实 M5 写入：已提交」→ 同上。
- 「未知回执不认领另一笔真实 M5 写入：已提交后恢复」→ 同上。
- 「读到无活动日志后恢复不以无身份调用 M5」→ 父提交不带 `expectedTransaction` 调用 `desktop.recover`，另一笔事务被实际提交。

通过的 6 条（既有正路径未被破坏）：真实日志在两种状态失败后恢复、撤销并继续同步；未改动的 before-image 重放复用同一 wire 修订且只写一次；普通重放返回事务 ID 后结案；M13 可关联证明的普通提交结案；旧版未绑定记录不认领同裸 plan 的独立日志。

修复：

- **共享归属状态** `desktopOwnership(op)`：`matched-journal` / `unmatched-journal` / `absent` / `unobservable`。所有恢复入口统一使用；不匹配的活动日志与不可观测状态都不产生完成、基线推进或撤销。
- **未知完成需要归属证据**：普通提交的裸 `lastCommitted` 事务 ID 不再被认领。可接受的是本次 writer 直接返回的 ID（`desktopIdentitySource = 'writer'`），或 M13 的 `status().lastCommitted.proof`：`{identityVersion:1,id,direction:'apply',planRevision,dshVersion,approvedSnapshotDigest,approvedLocalDigest,expectedAfterSnapshotDigest,rawBeforeDigest,rawAfterDigest,verificationState:'verified'}`，消费者核对 `lastCommitted.transactionId`、durable wire identity、已批准语义、raw before（须等于 WAL 的 `approvedTransactionDigest`）、`localDigest()` 到 raw after；已有 bound ID 时必须等于它。无 proof 或 `unverified` 保持兼容/未知。真实 deferred 仍只走 `lastCommitted.receipt`。
- **旧版未绑定记录**：`journalBelongsToOperation` 在没有 attempt 标识时不再按裸 plan 修订回退绑定，只接受该操作已持有的同一事务 ID；已绑定的旧记录仍按原路径结案。
- **带 WAL 的恢复只做有身份的 M5 恢复**：`desktop.recover` 只在存在经精确校验的日志（`recoveryExpectedTransaction`）时调用，且必带 `expectedTransaction`。

连带影响（如实记录）：普通提交丢失回执在**当前 M5 合同**下无法关联，因此保持待核对；相关既有断言改为新语义并注明 M13 依赖，另新增 M13 证明形状的正例（调用内即可验证完成）与「普通重放返回事务 ID 后结案」的正例。`m16` 中「普通提交按已提交身份完成恢复」一分为二：无关联证明时保持待核对，有 M13 证明时结案。

M13 依赖：M13（Desktop 侧 ordinary committed proof）实现已绿（focused 7/7、既有 receipt 196/196、Desktop 全套 426/426），但尚未合并；真实端口的集成用例需在 M13 精确提交合并后收齐。

结果：隔离 harness 215 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 103 项通过、0 项失败、0 项跳过。

## R24（M6 普通证明必须读回当前控制镜像）修复证据

精确父提交 `7270daae8b3245354f5fe6571e0258f0cdceef1c`（M13 的 reviewer-a 就该 tip 报出 finding：普通证明在没有新鲜 raw 镜像时也能通过）。

缺陷：`correlatedCommitProof` 把 `desktop.localDigest` 当作可选，读取抛错时映射为 `null`，而 `null` 会跳过比对分支，于是「缺失 localDigest」与「localDigest 抛错」两种情况下普通证明仍然通过，未读回当前控制镜像的操作被记为完成。

修复：raw after 比对改为**强制** —— `desktop.localDigest` 必须存在、不得抛错、返回值必须是可用摘要，且必须等于 proof 的 `rawAfterDigest`；否则分别返回 `desktop-local-digest-unavailable` 或 `desktop-after-image-unverified`，操作保持待确认。proof 自身的 `rawAfterDigest` 也必须是可用摘要。deferred receipt 路径与已绑定的旧版路径未改动。

RED 记录（精确父提交 `20748069`，目录 `/tmp/m6-r24-parent`，engine 校验和 `97e1007…` 与父提交一致）：`test/sync/m24-local-digest-proof.harness.mjs` 7 条中 **2 条失败**：

- 「普通证明在缺少 localDigest 时保持待确认」→ 父提交返回 `applied`（缺陷本体）。
- 「普通证明在 localDigest 抛错时保持待确认」→ 父提交返回 `applied`（缺陷本体）。

父提交上已通过的 3 条（空摘要、无效摘要、陈旧摘要）在本轮被显式钉住返回码，与父提交的宽松判断行为一致。

GREEN：同一文件 7/7，覆盖「缺失 / 抛错 / 空值 / 无效值 / 陈旧」五种否定输入、「当前值匹配」的正例，以及「有效证明在后续本机编辑后不再匹配」。

结果：隔离 harness 222 项通过、0 项失败、0 项跳过；工作树直接运行 `node --test test/sync/*.test.mjs` 103 项通过、0 项失败、0 项跳过；reviewer-p 独立用例 9/9、reviewer-n 独立用例 12/12。

M13 依赖：M13 仍在返工，本轮只完成 M6 侧独立消费方检查；正式联调与送审等 M13 精确合并提交。

## R25（真实 M4→M6→M13 集成准备）证据

本轮的集成矩阵放在 `test/sync/m25-m13-integration.harness.mjs`，全部使用真实 M4/M5 端口、真实 loopback DAV 与普通顺序 fixture。矩阵断言的是**规则**：普通提交只有在 pinned Desktop 能把它与本次调用关联时才结案（writer 直接 ID 或可关联的 ordinary proof），否则保持待确认。因此同一套用例可以在不同 pin 上运行并给出可复现的行为差异。

三个 pin 的实测（每处均为 `bash test/sync/harness.sh`，命中 exact 归档）：

| Desktop pin | 套件结果 | 普通丢回执 file-only | registry 行启停 | 离线 guarded 激活 | 独立尝试 | 陈旧 raw |
| --- | --- | --- | --- | --- | --- | --- |
| M5 `9b9af955`（出厂） | 229/229 | pending（无 proof 字段） | pending | applied/`desktop-commit-verified` | 未认领 | pending |
| M13 `f9dbfca`（旧候选） | 229/229 | pending（`proof.verificationState = 'unverified'`） | pending | applied | 未认领 | pending |
| M13 `7b8ffec`（新候选） | 229/229 | **applied**（可关联证明） | **applied** | applied | 未认领 | `desktop-after-image-unverified` 且保持 pending |

原始 status 佐证（同一 fixture，直接读真实 `transaction.status()`）：

- `9b9af955`：`lastCommitted` 有 `state`/`transactionId`，**无** `proof`、**无** `receipt`。
- `f9dbfca`：`lastCommitted.proof = { verificationState: 'unverified' }`（每一例，含 file-only 与 registry 行启停）。
- `7b8ffec`：`lastCommitted.proof.verificationState = 'verified'`，普通 file-only 与 registry 行启停都能结案。

失败记录保留：`f9dbfca` 下普通场景全部无法收齐（`unverified`），这是该候选的固有限制；新候选 `7b8ffec` 已能产出证明。两者都**未合并**，本轮的 pending 结果一律不作为验收通过。

fixture 更正：stale-raw 用例原先误用不存在的 `port.profileDir`；现在改用 `files.profileDir` 编辑**真实控制文件**并保留**真实 `localDigest()`**，因此在 `7b8ffec` 下可精确验证 `desktop-after-image-unverified` 且 operation 持续 pending、基线与撤销都不推进。

既有正例保持：真实 file-only 与 registry 行启停的丢回执结案、重建协调器的结案、恢复后的撤销与下一次真实同步、独立本机尝试不被认领、旧版已绑定记录仍按原路径结案。

依赖：M13 仍在修持久化完成证据问题，`7b8ffec` 不是已合并依赖；等最终合并的精确 pin 到位后用同一套件复跑，再提交正式完成报告。

## R26（默认 harness 显式要求普通证明 + 真实重建恢复）证据

`test/sync/m25-m13-integration.harness.mjs` 的默认期望改为**显式**：pinned Desktop 必须产出 verified 的 ordinary proof，且协调器必须结案该普通提交。M13 一旦回归（不再发证明），套件会直接失败，而不是把每个普通场景悄悄变成 pending。

旧 pin 的诊断期望保留在显式开关后：

```bash
MATRIX_EXPECT=legacy node --test test/sync/m25-m13-integration.harness.mjs
```

`test/sync/harness.sh` 的默认 Desktop pin 已指向 `7b8ffec68874176ce056360e96072ee9e42d4f03`（M13 冻结候选，`M5_WORKTREE`/`M5_SHA` 仍可覆盖）。

「重建协调器」用例改为塔台要求的真实流程：真实 ordinary live 写入成功，但 reply 与 Desktop status 同时暂不可用 → 断言留下原 WAL、基线未推进、撤销未暴露、写入仅一次；随后 status 恢复，用新 coordinator 真正 `recover()`，断言：

- `recovered.code` 为 `desktop-commit-proof-verified`（或 `desktop-commit-verified`）；
- 原位比对真实 `proof.rawAfterDigest` 与恢复后的 `localDigest()` 相等；
- 共同基线推进到已发布修订、撤销暴露、operation 清空；
- **无二次 writer 调用**（`writeCalls === 1`）。

实测（`7b8ffec` 精确归档）：`verificationState='verified'`、`rawAfterDigest` 与真实镜像一致、`recovered.code='desktop-commit-proof-verified'`。

默认 harness 在 `7b8ffec` 上 **230/230**；在旧候选 `f9dbfca` 上默认期望 **3 条失败**（正是普通证明缺失的三例），而 `MATRIX_EXPECT=legacy` 下 **8/8** 通过。这说明默认套件确实能捕获 M13 回归。

否定例仍独立保留：独立编辑的独立尝试不被认领、旧 pin 的 `desktop-commit-unproven`、陈旧 raw 的 `desktop-after-image-unverified`。

## R27（预绑定普通提交的证据边界）证据

复现目录 `/tmp/m6-red`（engine 取自精确父提交 `01e76a0`，`shasum` 与 `git show 01e76a0:src/sync/engine.mjs` 一致，其余为当前测试与 `7b8ffec` 精确归档的 M4/M5 端口）。

新增 `test/sync/m27-prebound-fallback.harness.mjs`，10 条用例全部使用普通临时 fixture（`makeFixture` 的一次性 profile、loopback DAV、真实 M4/M5 端口），覆盖塔台要求的四类形状：

1. **现代 unverified**：`lastCommitted.proof` 存在但 `verificationState='unverified'` → 保持 pending，`desktop-commit-unproven`，基线与撤销不推进。
2. **现代缺 proof**：Desktop 报告提交但不带 proof → 保持 pending，`desktop-commit-unproven`。父提交会把它当成已完成并清掉 WAL。
3. **现代 proof 陈旧**：proof 的 raw after 与当前控制镜像不符 → `desktop-after-image-unverified`，保持 pending。
4. **已绑定旧记录**：无调用标识的旧 WAL 记录，保留原身份与原镜像门禁 —— 有可读当前镜像时按镜像相等结案；只有历史前像时，仅当 `desktopRawBeforeDigest === approvedTransactionDigest` 才结案；前像不符则保持 pending。
5. **状态不可读**：Desktop status 抛错 → `desktop-status-failed`，记录保留。
6. **旧记录的镜像不可读 / 失配**：不得回退到历史前像，保持 pending。

父提交 `01e76a0` 上 **10 条中 4 条失败**（现代三例 + 旧记录前像不符），修复后 **10/10 通过**。

修复（`src/sync/engine.mjs`）：预绑定分支不再仅凭事务 ID 结案。

- 带**每次调用标识**的记录，只要 Desktop 报告 `lastCommitted.proof`，该证明即裁决：verified 才通过，unverified / 无法关联 / 读回当前控制镜像不匹配一律保持待核对，**不退化为绑定 ID**。
- 没有 proof 可查时（真正的旧记录，或写该提交的 Desktop 早于证明协议），记录保持自己的身份与 raw 镜像门禁：需要可读且等于记录值的当前控制镜像；无调用标识的旧记录另有历史前像这一条确证路径。
- **无调用标识的旧记录即使面对会报告 proof 的 Desktop，也只按原身份与原镜像门禁结案**，不被现代证明改判、不铸新证明；真正的 deferred receipt 路径完全未改动。

与 M13 的契约协调（经 tower）：M13 侧采用「持久普通证明协议标记存在 ⇒ `lastCommitted.proof` 必定 verified 或 unverified，只有 M13 之前的普通记录才省略 proof」的形状；M6 侧据此把「proof 存在」视为现代写者，「proof 缺失」视为旧协议，二者不再靠 `semanticIdentity` 猜测。公开 DTO 不新增字段、不透露内部证明。

既有断言调整：`m20`/`m22`/`m23` 三处断言结案 code 为 `desktop-commit-verified`，现在普通提交由证明结案，code 为更强的 `desktop-commit-proof-verified`；这三处放宽为二者皆可（与 `m25`、`reviewer-l` 一致），行为未退化。

## R28（raw before 严格相等、proof 结构、旧 WAL 重放）证据

复现目录 `/tmp/m6-red`（engine 取自精确父提交 `25cf4f9`，`shasum` 与 `git show 25cf4f9:src/sync/engine.mjs` 一致；其余为当前测试与 `7b8ffec` 精确归档的 M4/M5 端口）。

新增 `test/sync/m28-raw-before-and-proof-types.harness.mjs`，18 条用例，全部为普通临时 fixture（一次性 profile、loopback DAV、真实 M4/M5 端口）。

父提交 `25cf4f9` 上 **18 条中 13 条失败**，修复后 **18/18 通过**。

### raw before 必须严格相等

- proof 缺 `rawBeforeDigest` / `rawBeforeDigest` 不是摘要 / `rawBeforeDigest` 为 null → 父提交会结案（proof 与 WAL 只要「都是字符串」才比，任一缺失即放行），修复后 `desktop-commit-unproven`。
- proof 的 `rawBeforeDigest` 与 WAL 批准的前像不同 → `desktop-before-image-unverified`，保持 pending。

### 存在但不可用的 proof

`proof` 为 null / 字符串 / 数字时，父提交会把 `committed.proof ?? null` 当成「没有 proof」，落到「本次 writer 直接返回的事务 ID」这条通行分支而错误结案。修复后一律 `desktop-commit-unproven`，基线与撤销都不推进。

### 旧 WAL 重放进新 writer（可达性已确证）

塔台要求先用真实 fixture 判定可达性。可达：**会**发生。

fixture 让一次普通拉取的真实 writer 从未运行（返回 `unknown`），随后把持久记录改成旧格式（无 `desktopAttemptId`、无绑定事务），再让 `recover()` 走重放路径。父提交上：

- 重放写给 writer 的 `planRevision` 是**裸的已批准修订**（`desktopAttemptId` 为 `undefined`），任何同计划的独立调用都能用它冒充本次写入，也无法与本次调用关联；
- 重放丢回执后拿不到可关联的普通证明。

修复后重放前会持久化一次新的 `attempt-<uuid>` 并清掉旧绑定（`desktopTransactionId`、`desktopIdentitySource`、`desktopRawAfterDigest`），因此：

- 写给 writer 的 `planRevision` 是 `<已批准修订>#<本次重放标识>`，且该标识在写入前已持久化；
- 重放丢回执时，升级后的 writer 报告 verified 的普通证明，重建的协调器以 `desktop-commit-proof-verified` 结案；
- 已绑定事务的旧记录重放时同样丢弃旧绑定，避免旧事务被误当作本次重放的完成身份。

### 保留的既有行为

- Desktop 明确**不报告** proof 时，无调用标识的旧记录仍按其历史前像结案（`desktop-commit-verified`），不因新增的严格判断而被删掉。
- 真正需要 M5 回执的 deferred 路径未改动。
- 明确 unverified 的现代 proof 仍只保持 pending，不降级。

与 M13 的合同协调（经 tower）：M13 保持 `localDigest`/receipt 格式不变，普通 status 只读核对当前已批准 control 与受影响文件的内容/权限，漂移时发内部 `{verificationState:'unverified'}`，不新增公开字段。M6 侧既有「明确 unverified 不降级」的规则直接适用；等正式合并 pin 到位后，再把「普通丢回执 + 受影响文件权限被 chmod 改变」的两种情形纳入真实端口测试。

## R29（普通证明的已应用状态权限漂移，真实 Desktop 端口）证据

塔台此前欠下的两个真实端口权限漂移用例已补齐，加入 `test/sync/m28-raw-before-and-proof-types.harness.mjs`，使用**真实 Desktop 端口**（`buildDesktopPort` + 真实 M4 capture、真实 loopback DAV）与 M13 精确 pin `46d99e9de2fd905a4d664f1cad43cb7965791b9c`（`M5_SHA` 覆盖；默认 pin 仍为 `7b8ffec`，未改动）。

优先独立验证，不串行等待 M13 的锁文件复评。

### 两个漂移用例

一次真实的普通拉取真正提交、回复丢失，WAL 留下待核对记录（丢回执时协调器不绑定事务 ID；由普通证明负责关联本次调用）。随后对**已应用状态**做真实 `chmod`，再调用 `recover()`：

1. **真实 portable 文件**：把 `agents-home/AGENTS.md` 从 `0o644` 改为 `0o600`。文件模式按 `normalizeMode` 仍属 `0o644` 类，因此协调器的语义快照不变 —— 只有 Desktop 自己重新核对已应用文件时才能发现漂移。
2. **真实 control 锁文件**：把 profile 的 `pnpm-lock.yaml` 从 `0o644` 改为 `0o600`。该文件不在协调器的同步项里，同样只有 Desktop 的已批准 control 模式核对能发现。

两个用例都断言：

- 漂移后 Desktop 的普通证明变为 `{verificationState:'unverified'}`；
- `recover()` 不结案，code 为 `desktop-commit-unproven`；
- WAL 保留原操作（若已绑定事务 ID 则保持不变），共同基线不推进，撤销不暴露；
- **不重新发布**（loopback DAV 写请求计数不变）、**不重放 writer**（`apply` 调用 0 次）、**不调用带身份的恢复**（`recover` 调用 0 次）；
- 已应用文件内容不变（`approved pull\n`）。

### 健康正例

同一 fixture、不改动权限：`recover()` 结案为 `desktop-commit-proof-verified`，同样断言不重新发布、不重放 writer，WAL 清空且共同基线推进到已发布修订。

### 能力探测与 pin 边界

`ordinaryProofCurrentState`（当前已批准 control 模式 + `portableWriteUnchanged` 的精确模式与内容核对）是 M13 新 pin 才有的。用例先做真实探测：提交后 `chmod`，若 Desktop 仍报告 `verified`，说明该 pin 不做已应用状态复核，用例显式 `SKIP`（消息写明原因）而不是假装通过。

- 在 `46d99e9` 上：两条漂移用例真实执行并通过（无跳过），健康正例通过。
- 在默认 pin `7b8ffec` 上：两条漂移用例跳过，健康正例通过 —— 默认套件保持全绿。

**合并后必须收紧**：M13 正式合并 pin 到位后，这两条用例应改为强制断言（去掉探测跳过），否则新 pin 若回归「不再复核已应用模式」会被跳过掩盖。这一点同时写进本轮 interim 报告。

实测：`46d99e9` pin 下 m28 21/21；隔离套件与直接套件结果见本轮报告。

## R29 收尾（默认 pin 切到 M13 正式合并提交；权限漂移用例改为强制）

M13 的正式合并提交 `5c240a448aa38faf7875ebe215086426f143f5b9` 已在 main；M6 已 rebase 到 main（`3c946e2`）。

### harness 默认 pin

`test/sync/harness.sh` 的默认 Desktop pin 由冻结候选 `7b8ffec` 改为 **`5c240a448aa38faf7875ebe215086426f143f5b9`**（main 上的 M13 正式合并）。该合并提交自带 `src/desktop`（含新 vendored YAML 读取器）与 `test/desktop/helpers.mjs`，因此默认 `M5_REPO` 改为从**本仓库**取（`$ROOT`），不再硬依赖一次性的 `wt-13` 工作树存在；`M5_WORKTREE` 与 `M5_SHA` 仍可覆盖，用于对其他候选做诊断。

### 权限漂移用例改为强制

两条真实端口用例（portable 文件 `chmod`、control 锁文件 `chmod`）不再「探测后跳过」：

- 默认：漂移后 proof **必须**变为 `unverified`，协调器必须保持 pending、不重新发布、不重放 writer、不调用带身份的恢复；healthy 正例必须结案为 `desktop-commit-proof-verified`。Desktop 若不做已应用状态复核，用例直接失败。
- 旧 Desktop 对照放到显式诊断开关下，消息写明该 pin 实际报告的状态：

```bash
MATRIX_EXPECT=legacy node --test test/sync/m28-raw-before-and-proof-types.harness.mjs
```

实测：合并 pin 下 m28 + m25 共 29 例 → 27 通过、2 条按上述诊断开关显式跳过（消息为 `legacy diagnostic: the pinned Desktop reports unverified after the drift`），0 失败。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并提交 `5c240a4`）：**261/261，0 跳过**（两条权限漂移用例真实执行并通过）。
- `git diff --check main...HEAD` 干净；工作树干净。


## reviewer-p r1（针对旧 tip `5cdf51b` 的四条 P1）在当前 tip 的对应证据

reviewer-p 的 round-1 评审针对的是 R22 时期的 tip `5cdf51b0c0e7e652436a58305c979fe665bfb60d`，四条 P1 在 R23–R28 已逐条修复；当前 tip 由塔台 rebase 到 main 后继续。当前树里逐条对应的 fixture（全部在 261/261 的隔离套件内）：

| reviewer-p 的 P1 | 当前 tip 的修复 | 当前 fixture |
|---|---|---|
| 1. 未匹配的活动日志被记为本次同步完成 | R23：统一的归属状态 `desktopOwnership` = matched-journal / unmatched-journal / absent / unobservable，所有恢复入口共用；不匹配的活动日志与不可观测状态一律不产生完成、不推进共同基线、不暴露撤销 | `m23-ownership-states.harness.mjs:70`「an unknown coordinator write does not claim a separate real M5 write: parked / committed / committed then recovered」 |
| 2. 普通提交的较新事务 ID 被认领为本次写入 | R23：未知完成必须有归属证据 —— 裸 `lastCommitted.transactionId` 永不认领，只接受本次 writer 直接返回的 ID 或 M13 可关联的普通证明 | `m23:285`「an ordinary replay that returns its transaction id settles the operation」、`m23:315`「an ordinary commit with M13 correlated proof settles the operation」（无证明则保持 pending） |
| 3. 旧版未绑定 WAL 认领同计划同 raw 的独立日志 | R23：无调用标识的旧记录不能按裸 plan 修订回退绑定独立日志；已绑定的旧记录仍按原路径结案 | `m23:366`「a legacy unbound record never adopts a journal with the same bare plan revision」 |
| 4. 读到空日志后仍无身份地提交另一笔 M5 事务 | R23：带 WAL 的恢复只在存在经精确校验并持久化绑定的日志时才调用 M5，且必带 `expectedTransaction`；读到空日志改为只读结案验证或受 before-image 保护的重放 | `m23:235`「recovery does not call M5 without an expected identity after seeing no active journal」 |

P2 文档更正已写入上文 R22 段落（第三条通过项实为 m22 的未绑定对照，不是多级祖先；多级祖先由 m21 覆盖）。

该评审绑定的是旧 tip，结论需在当前 tip `c0f1489` 上重新复评。

## R30（reviewer-q r1 的三条 P1：归属、peer 围栏、活动日志门禁）证据

reviewer-q 的 round-1 评审针对 tip `85bc921`，三条 P1 全部复现。使用评审自己的独立脚本 `/tmp/dshsync-m6-review-q.FedYvl/tip/test/sync/independent-q.mjs`（其 `parent/` 是真实的 pre-R22 引擎 `654e2a4`）在本仓库环境复跑：精确父提交 `85bc921` 上 **4 条中 3 条失败**（稳定指针对照通过），修复后 **4/4 通过**。

同时新增 `test/sync/m30-recovery-guards.harness.mjs`（6 条，全部为普通合成 fixture + 真实 M4/M5 端口 + loopback DAV）：精确父提交 `85bc921` 上 **6 条中 3 条失败**，修复后 **6/6 通过**。三条失败与评审的三条 P1 一一对应；另三条为必须保留的正例。

### P1.1 旧版未绑定操作认领独立普通提交

无调用标识、无绑定的旧记录，其普通证明只带**裸 plan 修订**。同计划、同 raw、同语义摘要的另一次独立调用与它无法区分，因此它不得认领该提交。

修复（`src/sync/engine.mjs` `correlatedCommitProof`）：证明必须指名本次调用 ——

- 带调用标识的记录由**持久 wire 身份**指名：proof 的 `planRevision` 必须等于 `<已批准 plan 修订>#<调用标识>`（原有比较）；
- 无调用标识的旧记录只能由**已经绑定的那笔事务**指名：`bound !== null && bound === proof.id`。

正例保留：旧记录**已绑定**那笔事务时仍按原路径结案（m30 第 2 条）；带**新调用标识**的旧 WAL 重放仍由现代证明结案（m28 第 24–26 条）。

### P1.2 双方升级至同版后仍被旧 peer 指纹锁住

peer 指纹围栏防的是「对着已经变化的 peer 重放计划」。本机效果**已经落地且仍可证明**时不需要重放任何东西。

修复（`src/sync/engine.mjs` `recover()`）：指纹围栏处先尝试**只读结案** —— 用同一份 Desktop 观察排除活动/不可观测日志后，`completeWhenLocallyLanded` 消费普通证明；证明的 raw before/after、三个语义摘要与调用标识证明都成立时才结案。结案只推进共同基线与撤销：不重放 writer、不重新发布、不调用带身份的恢复。

保持不变：单端升级仍返回 `recovery-peer-version-mismatch` 且状态完全一致（版本一致性检查在指纹围栏之前）；配对认证与旧计划重放的阻断不变；`localOnlyRecovery`（undo/restoreUndo）仍不走这条路径。

### P1.3 指针推进后越过活动 Desktop 日志门禁

推进后的恢复路径此前先调用 `completeWhenLocallyLanded`，`verifyLandedProof` 先消费旧的 `lastCommitted`，函数末尾才看活动日志。

修复（`src/sync/engine.mjs`）：新增共享的 `localProofGuard(op)` —— 用**同一份**可观察的 Desktop 状态分类（`matched-journal` / `unmatched-journal` / `absent` / `unobservable`），只有 `absent` 才允许消费本机完成证明；该观察同时传给 `verifyLandedProof`（新增可选参数），避免结案跨越观察之后才出现的事务。稳定指针路径本来就在日志检查之后结案；推进后的路径现在用同一条规则。

审计：`completeWhenLocallyLanded` / `verifyLandedProof` 的调用点共三处 —— 推进后的指针分支（已加守卫）、`remote-committed`/`local-pending`/`local-unknown` 阶段分支（位于日志检查之后）、以及 `completeWhenLocallyLanded` 自身。`mapLocalApply` 的调用路径本来就先取归属状态。没有别的推进指针捷径。

### 保留的正例（m30）

- 旧版**已绑定**记录仍结案它绑定的那笔事务；
- 稳定指针 + 无关活动事务仍阻断，状态逐字节不变；
- **健康的推进指针**（无活动事务）仍结案已落地的效果并推进基线 —— 推进指针不是问题，活动事务才是。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`）：**267/267，0 跳过**。
- `git diff --check main...HEAD` 干净。

## R31（reviewer-r r1 的两条 P1：只读结案的远端证据门 + 结案边界的活动日志门）证据

reviewer-r 的 round-1 评审针对 tip `0d0bd57`。用评审自己的独立脚本 `/tmp/dshsync-m6-review-r.1795938506/tip/test/sync/independent-r.mjs` 在本仓库环境复跑：精确父提交 `0d0bd57` 上 **4 条中 2 条失败**（正是两条 P1；健康混合正例与错误口令对照通过），修复后 **4/4 通过**。

同时新增 `test/sync/m31-settlement-boundary.harness.mjs`（4 条）：精确父提交 `0d0bd57` 上 **4 条中 2 条失败**，修复后 **4/4 通过**。

### P1.1 双端版本对齐后的只读结案绕过混合发布的已提交指针校验

混合操作发布了修订并记录了该次提交的**完整观察**（revision、generation、validator、raw digest）。只把 DAV 的当前指针换成同修订号、不同 generation/ETag/原始字节的有效指针后：旧版本控制组返回 `recovery-head-representation-changed`（WAL、base、undo 保持），双端登记同一版本后同一指针却让 `recover()` 返回 `applied/desktop-commit-proof-verified`，推进基线、开放撤销并清 WAL —— 推进后的分支在 `targetLanded` 的完整校验之前返回。

修复（`src/sync/engine.mjs` 新增 `remoteEvidenceAllowsSettlement(op, recoveryHead)`）：peer 对齐后的只读结案**先跑正常的远端证据门**，用的是恢复中已经读到的那份认证观察（不重新读指针）——

- 当前指针正是本次发布的候选修订时，持久记录的 generation、validator、原始摘要必须**完全一致**；表示变了 → `recovery-head-representation-changed`，fail closed；
- 指针确实前进时，只认已支持的合法推进证据（已验证的直接后继 `head.parent === candidate`，或已验证的已提交祖先 `committedAncestorOf`）；
- 其余（未知、无法判定）→ `recovery-head-changed`，fail closed。

**可解密的不可变修订体不再代替指针校验**：`verifyLandedProof` 读回修订体只说明那一版内容可读，不说明当前指针代表什么。

### P1.2 稳定指针路径消费了与活动 Desktop 日志同一次读取返回的普通证明

暂扣本次 writer 请求后，稳定指针恢复的**第一次** `desktop.status()` 观察干净（无活动日志、无普通证明）；在交回该观察之前提交原请求并留下一笔无关的 `restart-pending` 事务。**第二次**实际状态同时返回该活动日志与原事务的 verified 普通证明。稳定分支调用不带观察参数的 `completeWhenLocallyLanded`，读到这第二份状态，却在检查其中的 journal 前消费证明 → `applied/desktop-commit-proof-verified`、推进基线、开放撤销并清 WAL。

修复：把活动日志门禁从各个调用点移到**消费凭据的那一处** —— 新增共享的 `statusWithoutActiveTransaction(status)`，`verifyLandedProof`、`verifyReceiptProof` 与 `settleNeverApplied` 都用它。检查与读取用的是**同一份 status 对象**，中间没有第二次 status 读取，因此在两次读取之间出现的事务无法溜过去。稳定指针、推进后的指针、以及 guarded recovery 之后的回执读取都因此遵守同一条规则。

同时按塔台要求把 R30 引入的调用点旁路 `localProofGuard` 去掉：R30 的「推进指针不越过活动日志」现在由结案边界本身保证，不再有第二个只挡某个调用点的旁路。

### 保留的正例

- 健康的混合发布在双端对齐后仍**只读结案**（`desktop-commit-proof-verified`，基线推进到已发布修订，撤销开放，不重新发布、不重放 writer）—— m31 第 1 条；
- 错误快照口令在双端对齐后仍**不能**结案混合操作（blocked，状态逐字节不变）—— m31 第 3 条；
- R30 的两个正例仍在 `test/sync/m30-recovery-guards.harness.mjs`：双端对齐后的普通拉取只读结案、**健康的推进指针**仍结案已落地效果。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`）：**271/271，0 跳过**。
- `git diff --check main...HEAD` 干净。

## R32（reviewer-s r1 的三条 P1：证明入口的观察、否定结案、完成表示归属）证据

reviewer-s 的 round-1 评审针对 tip `6b1c489`。用评审自己的独立脚本 `/tmp/dshsync-m6-review-s.zPycYI/tip/test/sync/independent-s.mjs` 在本仓库环境复跑：精确父提交 `6b1c489` 上 **7 条中 3 条失败**（正是三条 P1；健康即时丢回执、确实未开始的清理、健康混合对齐结案通过），修复后 **7/7 通过**。

同时新增 `test/sync/m32-completion-evidence.harness.mjs`（7 条）：精确父提交 `6b1c489` 上 **7 条中 3 条失败**，修复后 **7/7 通过**。

### P1.1 即时同步丢回执时消费了与活动日志同一次读取返回的普通证明

`mapLocalApply` 查完 `desktopOwnership(op)` 却没用它的 status，`correlatedCommitProof(op)` 另读一次且没检查这份观察里的活动日志 → 返回 applied、推进基线、开放撤销、清 WAL，而独立日志继续活跃。

修复（`src/sync/engine.mjs`）：**普通证明入口自己核对承载它的那份状态** —— `correlatedCommitProof` 在消费证明之前用承载该证明的**同一份** status 对象排除活动、失效或不可观测的日志，检查与读取之间没有第二次 status 读取；`mapLocalApply` 把已经观察到的归属状态一并传下去，由同一个入口统一裁决，控制方不再另做一次读取。

### P1.2 指针推进后把已提交的本机写入误报为未应用并清 WAL

`settleNeverApplied` 先读本机镜像、再读 Desktop 状态；恢复期间原请求正好在这次状态读取里真正提交，于是状态带着原 wire plan 修订、原事务 ID 与匹配当前 raw after 的 verified 证明，而该函数只看日志是否为空 → 返回 `stale-preview/remote-superseded` 并清 WAL。文件已经写入，基线仍为空。

修复：**否定结案也要看当次完成证据**，且两次观察按安全顺序收集 ——

- Desktop 观察**在前**：其中若有任何当次完成证据（已提交的事务 ID，或指名本次调用 wire 身份的普通证明，**即使它无法验证或自相矛盾**），就不能报告未应用；
- 本机镜像读回**在后**：两次读取之间才落地的效果由这次读回发现（镜像已不是批准前镜像）。

结果是保留待核对记录（随后由共享的确证结案路径以完整 after-image 确认落地）。**确实从未开始的写入**仍按原路径清理（`remote-superseded`，WAL 清空、基线不动）。

### P1.3 成功 CAS 回读把同修订的新指针误记为本次提交

`reconcilePublish` 只比对 revision，直接以修复后的 head（不同 generation、validator、原始字节与父指针）替换成功回复的观察，随后再次读到同一结果就通过完整门禁，实际覆盖批准的本地文件并清 WAL。

修复：**成功 CAS 的回复拥有它的身份** —— 新增 `publishIdentityMatches(published, current)`，第一次回读必须与成功回复一致：generation 相同、head 指针的**强 ETag**（若两侧都有）相同、Vault 的**便携摘要 token**（若两侧都有）相同；回读的 raw 摘要取自这份匹配观察。同一修订号的修复（表示变了）或已推进的指针都不再被记作本次提交的表示，改为 `head-representation-changed` → 保持待核对，不在旧批准下执行本机写入。

### 保留的真回归

- 健康即时丢回执仍结案（applied、基线推进、撤销开放、一次 writer、零 DAV 修改）；
- 确实未开始的拉取在指针推进后仍清理（WAL 清空、基线与撤销不动）；
- **对齐后的混合操作仍按原已发布修订结案**（1 个与 2 个真实后继各一例）：基线停在原发布的修订、当前远端指针保留、零 Desktop 重放、零 DAV 写入、本机效果只发生一次 —— 远端只读结案与真正的混合成功都保住；
- 修复过的同修订指针不再触发本机写入（writer 调用 0 次、文件未变、基线与撤销不变）。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`）：**278/278，0 跳过**。
- `git diff --check main...HEAD` 干净。

## R33（reviewer-t r1：成功 CAS 的身份必须在 WAL 边界持久化）证据

reviewer-t 的 round-1 评审针对 tip `b779343`，一条 P1：用真实 Vault 的 repair 把同一修订设为不同 generation、摘要与原始字节的新根后，**首次** apply 正确保留 `remote-pending/head-representation-changed`（`op.committed` 为空、Desktop writer 0 次）；但用同一 WAL **重建协调器**再 `recover()` 时，恢复只按修订号匹配就把刚被拒绝的修复表示存成 `op.committed`，随后再次调用真实 writer → `applied/local-resumed`，本机文件被覆盖、共同基线推进、撤销开放、WAL 清除。

用评审自己的独立脚本 `/tmp/dshsync-m6-review-t.ho2yLf/tip/test/sync/independent-t-dav.mjs`（强 ETag 与真实 Vault DAV 锁两种传输合同）在本仓库环境复跑：精确父提交 `b779343` 上 **4 条中 2 条失败**（两种合同各一条「恢复拒绝被修复的指针」；两条健康混合通过），修复后 **4/4 通过**。

同时新增 `test/sync/m33-publish-identity.harness.mjs`（4 条）：精确父提交 `b779343` 上 **4 条中 2 条失败**，修复后 **4/4 通过**。

### 修复（WAL 边界）

- **成功 CAS 回复的身份在回读之前持久化**：新增 `publishIdentityOf(published)`，记录成功回复的 revision、generation、head 指针的 ETag 与 Vault 的便携摘要 token；条件写成功后就写进 WAL（`op.publishIdentity`），**早于**第一次回读。
- **回读必须与该身份一致**：新增 `storedIdentityMatches(identity, headRead)` —— 修订号相同、generation 相同，并按**写入模式**核对校验值：强 ETag 模式比强 ETag，锁模式比便携摘要 token；缺失校验值无法确认即 fail closed。
- **恢复按存下来的身份认领**：`recover()` 采纳同一候选修订前先比对存下来的身份；不符就保持围栏（`remote-pending` / `head-representation-changed`），不重新分类为已批准的指针，不重启过期的本机写入；重复重启仍然拒绝。只有匹配的观察才会被采纳，并由**那份**观察填入 committed 的 raw 摘要。
- 完整的老版本完成记录、已批准的普通混合发布、合法推进的指针仍按原路径只读结案；错误口令与 peer 围栏不变。

### 两种传输合同的真实端口回归（m33）

隔离套件现在把 M10 的 `test/vault` 一并归档，`test/sync/helpers/world.mjs` 可按需启动 Vault 自己的锁服务器，因此两种写入合同都在真实端口上跑：

- **强 ETag** 与 **DAV lock**：健康混合发布仍一次写入结案（基线推进到已发布修订、撤销开放、一次 writer、零 DAV 修改、随后 recover 为 nothing-to-recover）；
- 两种合同下，被修复的同修订指针都**跨重启**被拒绝：首次 apply 保留 `remote-pending/head-representation-changed`、writer 0 次、本机文件/基线/撤销不变；重建协调器的 `recover()` 再次拒绝（零 DAV 写入、指针保持原样、writer 0 次、WAL 仍在）；**第二次重启**依旧拒绝。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`）：**282/282，0 跳过**。
- `git diff --check main...HEAD` 干净。

## R34（reviewer-u r1：持久证据与分类）证据

reviewer-u 的 round-1 评审针对 tip `c121ff0`。用评审自己的真实磁盘 WAL 矩阵 `/tmp/dshsync-m6-review-u.Sjl5rz/tip/test/sync/independent-u-wal.mjs`（强 ETag 与真实 Vault DAV 锁两种合同，旧记录由精确父 `b779343` 的引擎生成）在本仓库环境复跑：精确父提交 `c121ff0` 上 **15 条中 9 条失败**（与评审记录的 6 通过 / 9 失败一致），修复后 **15/15 通过**。

同时新增 `test/sync/m34-publish-evidence.harness.mjs`（6 条）：精确父提交 `c121ff0` 上 **6 条全部失败**，修复后 **6/6 通过**。

### P1.1 旧 WAL 重放已被拒绝的混合写入

旧记录只有候选与空 `committed`、并已明确拒绝过该表示，没有存下成功身份。修复：采纳候选修订需要**存下的成功身份**或**完整的 committed 观察**，两者皆无就保留围栏 —— 不认领、不重放本机写入。带完整 committed 观察的真旧记录仍按原路径只读结案。

### P1.2 截断读回抹掉刚保存的候选

成功 CAS 之后，畸形或不可读的指针读回不再清除 WAL：`reconcilePublish` 的 `current.invalid` 改为保持待核对（候选与身份留在记录里），恢复路径的 `headRead.invalid` 同样保留记录而不是清空。精确恢复原指针后记录仍能结案一次（本机效果一次、零 DAV 写入）。

### P1.3 DAV 锁恢复按 ETag 外观猜写入模式

修复：成功 CAS 时捕获 Vault 实际使用的 `store.writeStrategy` 并随观察持久化（`op.publishStrategy`）；**首次回读与所有恢复路径共用同一条匹配规则** `publishObservationMatches` —— **lock 模式**比较指针字节的内容 token（服务器顺带给出的强 ETag 只随元数据变化时不再误判），**strong 模式**按合同精确比较强 ETag。ETag 的外观不再用于猜模式；未改 Vault。

### P2 纯发布结案绕开成功发布身份

`classifyRemoteCommit` 的「当前指针正是候选修订」分支现在先按存下的成功身份核对指针，不符即保持待核对；相符时结案使用**原来的** generation，而不是替代指针的 generation。带完整 committed 观察的旧记录仍按原身份结案。

### 保留的真回归

- 健康的混合发布仍一次写入结案（强 ETag 与 DAV lock 两种合同）。
- 被修复的同修订指针在两种合同下都跨两次重启被拒绝：零 writer、零 DAV 写入，本机文件/基线/撤销不变，WAL 保留候选与身份。
- 精确恢复原指针后结案一次（本机效果一次、零 DAV 写入）。
- 带完整 committed 观察的老记录仍在合法后继下只读结案（基线停在原发布修订、当前指针保留、零 DAV 写入）。
- 恢复期间出现畸形观察时，已发布候选仍在记录里。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`）：**288/288，0 跳过**。
- `git diff --check main...HEAD` 干净。

## R35（reviewer-v r1：未知结果的收尾、显式修复、成功身份与写入模式）证据

reviewer-v 的 round-1 评审针对 tip `21b7796`。用评审自己的聚焦脚本 `/tmp/dshsync-m6-review-v.d0sqnn/focused/test/sync/independent-v.mjs`（真实 M4/M13、强 ETag 与真实 DAV 锁）在本仓库环境复跑：精确父提交 `21b7796` 上 **8 条中 6 条失败**（与评审记录的 2 通过 / 6 失败一致），修复后 **8/8 通过**。

同时新增 `test/sync/m35-unknown-outcome.harness.mjs`（11 条，两种传输合同）：精确父提交 `21b7796` 上 **7 条失败**，修复后 **11/11 通过**。

### P1.1 真实丢回执后的未知结果被永久围栏

真实 PUT 回复被丢弃、随后 head GET 暂时 503，WAL 只记录 `reconcile-read-failed`（无 `committed`、无 `publishIdentity`）。修复：**结果未知也要能收尾** —— 仅当本机镜像仍是批准前镜像、Desktop 既无活动日志也无指名本次调用的完成记录、当前指针正是本次候选且修订可读可解密时，才按当前指针收尾（混合一次本机写入、纯发布只读）。绝不从修订号重建身份，也不在旧拒绝记录上重放旧批准；条件不满足则保持围栏。

### P1.2 保留的发布记录挡住同一设备的显式修复

修复：当旧发布的本机效果确证未发生（Desktop 既无活动日志也无指名该调用的完成记录）时，显式修复可以接管它的记录；**旧结果作为 `superseded` 审计原子地写进修复操作**，其余确认标签、损坏字节、DAV 条件、配对同版本与可解密基线核验照旧；失败时旧证据与围栏都保留。

### P2.1 确认成功的发布被宣告「从未写入」

修复：记录里若有成功条件写的身份（或完整的已提交观察），指针回到发布前的表示意味着**发布后被替代**，按 `published-superseded` 留下审计结果（混合与纯发布两侧），而不是 `write-not-applied`；真正从未写入的记录仍保留原结果。

### P2.2 强 ETag 恢复绕过存下的校验值

修复：本机写入重放之前增加**所有权复核** —— 记录里那次发布的 raw 摘要必须与当前指针字节一致，且按**实际写入模式**的校验值必须成立（lock 用内容 token，strong 用强 ETag）。强 ETag 模式下仅 ETag 变化即保持待核对、零本机写入；锁模式仍按内容 token 合法恢复。

### 保留的真回归

- 旧版已拒绝记录仍保持围栏（R34 的 m34 用例全绿）。
- 健康混合发布仍一次写入结案；对齐后按原已发布修订只读结案、合法后继仍只读结案（m35 第 11 条、m32/m33 全绿）。
- 错误口令与 peer 围栏、严格回执与本地 undo 行为不变。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`）：**299/299，0 跳过**。
- `git diff --check main...HEAD` 干净。

## R36（tower pre-review hold：未知 CAS 必须重新批准，修复接管须核前像）证据

塔台在 R35 提交后下了 pre-review hold，明确要求**不要送 `56665cc` 复评**：未知 CAS 在 `engine.mjs` 的 same-revision 分支从无法关联的指针填充 `op.committed` 并放行旧本机 writer，在「原始响应不可观测」时重新引入了同修订修复的歧义。R36 按 hold 的取舍重做该分支。

### 精确 RED（引擎 = `56665cc`，测试 = 新 m35）

用 `git show 56665cc:src/sync/engine.mjs` 替换隔离沙箱引擎，跑新的 `test/sync/m35-unknown-outcome.harness.mjs`：**17 条中 8 条失败**，全部落在 hold 指出的三点：

- `etag`/`lock` 混合丢回执：返回 `applied`（且 writer 被调用），新策略要求 `stale-preview` + 零 writer。
- `etag`/`lock` 同修订修复+不可观测响应：writer 调用 **1** 次，新策略要求 **0** 次。
- `etag`/`lock` raw 漂移、语义漂移后显式修复：返回 `repaired`，新策略要求 `blocked/operation-pending`。

`21b7796` 对照同样暴露 predecessor 的两个 P1（混合被永久围栏、显式修复被围栏挡住），说明本轮测试能同时区分 predecessor、被 hold 的 tip 与修复后的行为。

### 修复

1. **混合未知 CAS 只做只读 re-preview 终态**：`unknownPublishMaySettle` 对非纯远端发布同时要求新鲜 **raw**（`desktop.localDigest()` 等于 `approvedTransactionDigest`）与**语义**（`fullSnapshotDigest(captureLocal())` 等于 `approvedSnapshotDigest`）before-image，再加一次 Desktop 观察（无活动日志、无指名本次调用的完成记录）；新增 `revisionDecrypts` 核验候选修订可读、可解包、可解码。满足后混合操作只清活动围栏，记录 `stale-preview` / `publication-unresolved` / `reconciled:'unresolved'`，base/undo 不动，**不调用 writer、不发布**；后续新 preview + apply 才是用户批准路径。纯远端发布保留 `applied` 只读结案。
2. **显式修复接管必须核 before-image**：`supersedablePublication` 增加与上面相同的 raw + 语义 before-image 校验；任一漂移即返回 `null`，`repairRemote` 以 `operation-pending` 围栏拒绝，指向不变。
3. **旧证据挺过修复终态**：`superseded` 记录保留旧发布的 `identity`（revision/generation/etag/digest）与 `observed`（revision/generation/validator/rawDigest），并另存为有界的 `state.supersededPublication` —— 修复成功清掉 `state.operation` 后仍在。

### GREEN 与保留的真回归

- `m35` 新套件（17 条，两种传输合同）在新引擎上 **17/17 通过**。
- 保留：健康且身份匹配的发布仍一次写入结案；旧版明确拒绝的观察仍保持围栏（m34）；纯远端正例仍 `applied` + 零 writer；成功身份下指针回退仍按 `published-superseded` 审计；写入模式（lock 内容 token / strong ETag）仍决定恢复；合法后继仍只读结案。

### 已知的按设计变更

reviewer-v 的聚焦脚本 `/tmp/dshsync-m6-review-v.d0sqnn/focused/test/sync/independent-v.mjs` 的第 1 条仍期望混合丢回执后 `applied`（父版本语义）。按本轮 tower hold，混合的正确行为是 `stale-preview` + 零 writer + 新 preview/apply 后才落地，因此该脚本第 1 条会按设计失败；这不是回归，m35 已用同场景断言新语义。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`，含 m35 新增 6 条）：**305/305，0 跳过**。
- `git diff --check` 干净。

## R37（reviewer-w r1：即时回读、定时入口与可重试证据）证据

reviewer-w 针对 tip `c0d5092` 报告三个 P1：即时 `reconcilePublish` 在无成功身份时仅凭候选修订可读就认领并放行旧 writer；重启终态清围栏后 `automaticTick` 可自行 preview+apply；候选修订体临时 503 会把未知发布永久改写成 `head-representation-changed`。

### 精确 RED 与计数对齐

- 精确 `56665cc` 引擎 + R36 的最终 m35（`git show c0d5092:test/sync/m35-unknown-outcome.harness.mjs`）：**7 通过 / 10 失败**，与 reviewer-w 报告一致。此前 R36 记录的 8 条行为失败之外，另 2 条是修复终态 `state.supersededPublication` 审计字段在该 tip 上不存在；两个计数现已对齐。
- 同一 `56665cc` 引擎跑 R37 新 m35（23 条）：**7 通过 / 16 失败**，新增 6 条（两种写模式 × 即时同修订修复、候选 503 后重读、重启+定时门）全部失败。
- reviewer-w 的独立探针 `/tmp/dshsync-m6-review-w.yRok2r/tip/test/sync/independent-w.mjs`（真实 M4/M13、强 ETag 与真实 DAV 锁）：在该 tip 上 **0/5**，修复后 **5/5**。日志中的现场值：即时场景 `publication-unresolved/stale-preview`、writer 0、本地文件不变、base/undo 不变；503 场景 outage=`publication-evidence-unavailable`、记录 reason 前后都是 `reconcile-read-failed`、恢复后 `publication-unresolved`；定时场景 tick=`fresh-approval-required`、DAV 写入 0。

### 修复

1. **一个保守边界，而不是各处回退**：新增 `classifyUncorrelatedPublication(op, revisionId)`，即时 `reconcilePublish` 与重启 `recover` 都调用它。它复用同一组证明：新鲜 raw+语义 before-image、一次 Desktop 观察（无活动 journal、无指名本次调用的完成记录）、候选修订可读可解包可解码。结果为 `remote-only`（纯远端正例，只读结案）、`mixed-unchanged`（混合，只读 re-preview 终态）、`pending`（证据不可用或可能有本机效果）。混合终态在两条路径上都不写 `op.committed`、不调用 writer、不发布。
2. **持久的新批准门**：混合终态把有界 `state.freshApproval`（scope/reason/旧操作与目标修订/`previewedRevision`）写进 state，跨重建保留。`automaticTick` 与 `followOnce` 在门下返回 `stale-preview/fresh-approval-required`，零 writer、零 DAV 写入；显式 `apply` 在门下若没有新 preview（或带 `automatic`）也拒绝。显式 `preview()` 仍可读，并把新生成的 plan revision 记到门上；只有显式 `apply()` 用该 revision 成功（`applied`/`noop`）才清门。M7 门面无需新 UI API——`automatic` 只是 `automaticTick` 内部传入的私有选项。
3. **可重试证据与已拒绝表示分开**：`publicationBeforeImageEvidence` / `revisionEvidence` 保留“暂不可用”的原因；`recover` 在证据不可用或可能有本机效果时保持 pending 并**保留原 reason**（例如 `reconcile-read-failed`），返回 `publication-evidence-unavailable`，不再改写成 `head-representation-changed`。只有真正观察到与发布身份不符的表示（带成功身份或已记录的 committed 观察）才进入该硬拒绝；旧的已拒绝记录仍保留围栏。
4. **保留**：已知成功身份的正常发布、恢复、撤销/恢复路径、纯远端 `applied`、修复接管的 raw/语义门、`state.supersededPublication` 审计均不变。

### 新增用例（`test/sync/m35-unknown-outcome.harness.mjs`，两种写模式）

- 即时 `apply` 的同一调用内发生同修订修复：`stale-preview/publication-unresolved`、零 writer、本机字节/base/undo 不变、修复指针原样保留、修复后零额外 DAV 写入、门已置位。
- 候选修订体先 503 后恢复：首次恢复 `pending/publication-evidence-unavailable` 且原 reason 与 WAL 保留；恢复可读后 `publication-unresolved` 只读终态；随后显式 preview+apply 成功并清门。
- 重启后连续两次 `automaticTick`、一次 `followOnce` 与无新 preview 的 `apply` 都被 `fresh-approval-required` 拒绝（零 writer、零 DAV、文件不变）；显式 preview+apply 成功后门清除，后续 tick 恢复正常。
- 既有 17 条继续覆盖重启丢回执、纯远端、同修订修复、漂移拒绝、修复接管与审计保留。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`，含 m35 新增 6 条）：**311/311，0 跳过**。
- `git diff --check` 干净。

## R38（reviewer-x r1：截断回读、M7 冲突批准、noop/迁移消费、只读预览）证据

reviewer-x 针对 tip `c1a3738` 报告 2 个 P1 与 2 个 P2：丢回执后的第一次回读若遇到截断指针会被当成 `failed/head-invalid` 清掉 WAL，之后定时任务未经批准写入；M7 的正常冲突预览无法解除新批准门；成功的显式 `noop` 不清门；只读 `preview()` 会改写 `coordinator.json`。

### 精确 RED

- 精确 `c1a3738` 引擎 + R38 新 m35（33 条）：**25 通过 / 8 失败**——失败恰为 4 个新场景 × 2 种写模式：截断首次回读、门后冲突选择、显式 noop 清门、只读预览不改状态文件。定时/跟随/错 revision 的审计用例在父版本已通过。
- reviewer-x 的真实 M7 探针 `/tmp/dshsync-m6-review-x.ntTn5P/tip/test/sync/independent-x.mjs`（真实 M7 `service.preview/apply/pollOnce`、强 ETag 与 DAV lock）：评审记录 **4/12**，修复后 **12/12**。

### 修复

1. **一次畸形回读不是「从未发布」**：`reconcilePublish` 的 unknown 分支遇到 `current.invalid` 不再返回 `failed`，改为 `unknown/head-invalid`；`executePlan` 保留候选、WAL 与原 reason。后续真实读取进入同一只读 re-preview 判定，指针仍无效时由显式修复按既有 raw/语义前像校验接管。
2. **门禁授权只在进程内**：持久 `state.freshApproval` 只保留唯一 `id` 与待确认边界；显式 `preview()` 不写 `coordinator.json`，把 gate id、新 plan revision 与本次输入（mode/categories/choices/authority）记在内存。`ready`、`noop` 与 `conflict` 预览都可授权；M7 冲突选择仍在 `apply` 提交，由既有重算与 `choice-set-mismatch` 拒绝缺失、过期或不完整选择。
3. **原子消费**：门只在成功结果（`applied`、`noop`，含迁移）与完成/base/undo 的同一次 `writeState` 中清除；不再有第二次落盘，也不会在早返回路径（noop/迁移）漏清。`apply` 同时校验 gate id、revision 与 preview 输入，`automaticTick`/`followOnce` 继续等待。
4. **审计**：`automaticTick`、`followOnce`、错误 revision 的 owner `apply` 均不消费门，状态文件与远端/本机目标保持不变；随后同一进程内的显式正确 `apply` 成功清门。

### 新增用例（`test/sync/m35-unknown-outcome.harness.mjs`，两种写模式）

- 首次回读截断：WAL 与候选保留（reason `head-invalid`），零 writer；指针恢复后 `recover()` 只读终态，`automaticTick()` 返回 `fresh-approval-required`，DAV 零写入。
- 门后冲突预览：缺失/错误选择被拒绝且门保留；完整显式选择成功应用并清门。
- 显式 `noop`：成功后门清除，后续 tick 不再被门拒绝。
- 只读预览：`coordinator.json` 字节不变，零 writer、零 DAV。
- 审计：定时、跟随、错误 revision 都不消费门。

### 真实 M7 定向

用 reviewer-x 的 M7 服务树（真实 `src/plugin/service.mjs` 与其 Vault）替换为本引擎后单独运行 `node --test test/sync/independent-x.mjs`：**12/12**，覆盖 ready 预览经定时/跟随/错 revision 拒绝后正确应用、无门禁冲突、门后冲突选择、显式 noop 清门、预览不改状态文件、截断回读保留发布。该 M7 视图不在默认隔离套件内，按塔台要求单独运行；默认 harness（M10 pin `f727960`）仍覆盖同一引擎的新 m35 场景。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`，M10 `f727960`，m35 共 33 条）：**321/321，0 跳过**。
- 真实 M7 定向：**12/12**。
- `git diff --check` 干净。

## R39（reviewer-y r1：部分分类批准不得解除整次未知发布的审批门）证据

reviewer-y 针对 tip `95a2729` 报告一个 P1：门的授权校验包含分类，但**消费时没有核对分类是否覆盖原待确认范围**。在真实 M7 上，用丢回执的混合发布建立门（原操作未落地的本机效果是 `instruction`），随后只预览并显式应用 `skills` 分类得到 `noop`，磁盘门被整体清除；下一次 `pollOnce()` 未经指令预览或批准就执行真实 writer，覆盖 `AGENTS.md` 并推进基线。

### 精确 RED

- 精确 `95a2729` 引擎 + R39 新 m35（37 条）：**33 通过 / 4 失败**——失败恰为 2 个新场景 × 2 种写模式：部分分类 noop 不得清门、无分类证据的历史门需全量覆盖。
- reviewer-y 的真实 M7 脚本 `/tmp/dshsync-m6-review-y.PmPbmL/m7/test/sync/independent-y.mjs`：评审记录 **2/4**（两个失败是同一分类范围缺口），修复后 **4/4**。
- reviewer-x 的 R38 真实 M7 脚本仍 **12/12**（本改动无回归）。

### 修复

1. **门持久最小相关分类范围**：`armFreshApproval` 记录 `categories`，取自原未决操作**尚未落地的本机效果**（`localActions[].item.category` / `previousLocal.category`），取不到时退回计划的分类集。历史门没有该字段时，读取端按全量 `instruction/plugin/skill` 保守要求。
2. **覆盖决定**：`freshApprovalCovers(gate, approved)` 要求批准的分类集包含门仍需要的全部类别。显式 `apply` 在授权与输入校验之后应用该决定；**部分分类的合法 `apply`/`noop` 仍可在自己范围内成功**，但 `consumeFreshApproval` 置 false，门保留原分类。
3. **原子消费不变**：全范围覆盖的成功结果（`applied`、`noop`、migration）仍在与完成/base/undo 同一次 `writeState` 中清门；noop 与迁移早返回同样适用。定时、跟随、重建后的进程内无授权等行为不变。
4. 保留：全范围显式 noop 清门、冲突预览与完整选择、成功显式确认、多次调度零 Desktop/DAV 效果。

### 新增用例（`test/sync/m35-unknown-outcome.harness.mjs`，两种写模式）

- 部分分类（`skill`）显式 noop：成功返回 `noop`，门 id 与 `instruction` 范围保留；重建协调器后 `automaticTick`/`followOnce` 仍 `fresh-approval-required`，零 writer、指令文件不变；随后一次全范围 preview+apply 成功并清门。
- 历史门（手工移除 `categories`）：部分分类 noop 不清门，需全范围显式批准才释放。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`，M10 `f727960`，m35 共 37 条）：**325/325，0 跳过**。
- 真实 M7 定向：reviewer-y `independent-y.mjs` **4/4**，reviewer-x `independent-x.mjs` **12/12**。
- `git diff --check` 干净。

## R40（reviewer-z r1：连续未知发布不得缩小审批门的分类范围）证据

reviewer-z 针对 tip `58835bc` 报告一个 P1：第一次未知混合发布建立 `freshApproval.categories=['instruction']`；用户只批准技能分类做了一次混合应用，该次 CAS 也丢回执；重启恢复时 `armFreshApproval` 无条件重写门，范围变成 `['skill']`；再重启即可用技能批准清门，随后普通的 `pollOnce()` 在未批准指令的情况下真实写入 `AGENTS.md`。即时与重启两个未知终态都走同一个赋值函数，都会缩小旧范围。

### 精确 RED

- 精确 `58835bc` 引擎 + R40 新 m35（41 条）：**37 通过 / 4 失败**——失败恰为 2 个新场景 × 2 种写模式：第二次未知混合发布不得缩小门范围、无分类证据的历史门使新门保持全量。
- reviewer-z 的真实 M7 脚本 `/tmp/dshsync-m6-review-z.uFnKgn/m7/test/sync/independent-z.mjs`：评审记录 **0/2**，修复后 **2/2**。
- reviewer-z 的精确 M10/公开 facade 脚本 `/tmp/dshsync-m6-review-z.uFnKgn/pinned/test/sync/independent-z-m10.mjs`：评审记录 **0/2**，修复后 **2/2**。
- reviewer-x 的 R38 脚本仍 **12/12**、reviewer-y 的 R39 脚本仍 **4/4**（无回归）。

### 修复

`armFreshApproval` 建立新门时：

1. 读取旧门仍需要的分类（`requiredFreshApprovalCategories`，历史无证据/格式异常按全量 `instruction/plugin/skill` 保守回退）；
2. 取新操作受影响分类（`relevantFreshApprovalCategories`，取不到时全量）；
3. **两者取并集并排序**写入新门，因此范围只能累积、不能缩小；
4. 轮换新 `id` 并清空进程内 `freshApprovalAuthorization`，旧授权不可能用于新门。

即时 `executePlan` 终态与重启 `recover` 终态共用这一个函数，重复的部分批准与多次重启都遵守同一累积规则；已知的全范围显式成功仍在完成/base/undo 的同一次落盘中原子清门。

### 新增用例（`test/sync/m35-unknown-outcome.harness.mjs`，两种写模式）

- 第一次未知混合发布后门为 `['instruction']`；制造技能双向分歧并让技能混合发布也丢回执；恢复后新门 id 轮换、分类为 `['instruction','skill']`。技能分类的显式应用可以成功（writer 1 次），但指令文件保持 `shared base`、门保留；重建后的 `automaticTick`/`followOnce` 仍拒绝；最后一次全范围批准成功并把指令拉取为 `pull server edit` 后才清门。
- 旧门缺少 `categories` 时，新的技能未知发布得到全量 `['instruction','plugin','skill']` 门；技能批准不能清门，定时仍拒绝。

### 最终结果

- 直接套件 `node --test test/sync/*.test.mjs`：**103/103，0 跳过**。
- 隔离套件（默认 pin = M13 正式合并 `5c240a4`，M10 `f727960`，m35 共 41 条）：**329/329，0 跳过**。
- 真实 M7 定向：reviewer-z `independent-z.mjs` **2/2**、`independent-z-m10.mjs` **2/2**、reviewer-y **4/4**、reviewer-x **12/12**。
- `git diff --check` 干净。

## M14（跟随端精确 registry 安装：stage 父目录缺失）证据

精确 registry 安装先在专用 stage 父目录里解析一份一次性 profile 副本，验证通过后才动实盘 profile。调用方给的路径其自身目录可能尚不存在（生产环境是插件状态目录下的 `join(stateDir, 'stage')`），`mkdtemp` 因此抛 ENOENT。

抛出点在 `stageInstall` 内部，发生在事务 journal 落盘**之前**，异常逃出 `apply`，在同步层表现为持久 `unexpected`，而不是类型化失败。

### 精确 RED（跟随端）

`test/sync/m36-follower-stage-root.harness.mjs`：leader 发布 `@tt-a1i/archify-dsh@1.1.0` 的精确 registry 项，follower 用真实 M5 事务 + 真实 M4 投影，在尚不存在的 stage 父目录下跟随安装。

回退修复（`b983e02^` 的 `src/desktop/util.mjs` + `src/desktop/stage.mjs`）后：

```
{"status":"unknown","code":"local-apply-unknown","operation":"follow",
 "pending":{"reason":"unexpected","transaction":{"state":"unknown","reason":"unexpected"}}}
```

与线上观察到的持久 `unexpected` 完全一致，且失败点正落在 follow 这一步。

### 修复

`ensureStageRoot()` 在第一份一次性副本之前以 0700 私有创建 stage 父目录；已存在的父目录保持自身权限与 owner。无法创建的父目录转为类型化 `install-failed` + `targetUntouched`，不再有文件系统异常逃出事务。

### 最终结果

- `node --test test/desktop/*.test.mjs`：**503/503，0 失败**（含新增 6 条）。
- 隔离套件 `test/sync/harness.sh`（Desktop pin 抬到 `b983e02`）：**330/330，0 跳过**（新增 m36 跟随端 1 条）。
- 跟随端 GREEN：`followOnce()` 返回 `applied`，profile 内 `@tt-a1i/archify-dsh` 为 `1.1.0`，stage 父目录以 0700 私有创建且为空。

### 跟随端的类型化拒绝（stage 父目录不可写）

stage 父目录已存在但无法容纳一次性副本（属主 mode `0500`）时，`mkdir({recursive:true})` 成功而 `mkdtemp` 抛 `EACCES`；旧实现里该异常逃出 `apply`，跟随端只能看到 `unexpected`。

准备 stage 父目录与分配一次性副本现在同属一个错误边界，拒绝因此是类型化的：

- 修复前（基线实现）：`"reason":"unexpected"`，`pending.transaction.reason` 同为 `unexpected`。
- 修复后：`"reason":"install-failed"`，`pending.transaction.reason` 同为 `install-failed`；profile 未被写入（`node_modules/@tt-a1i/archify-dsh` 不存在）；既有 stage 父目录保持 `0500` 且没有残留副本。

### 最终结果

- `node --test test/desktop/*.test.mjs`：**506/506，0 失败**（含 r33 新增 3 条）。
- 隔离套件 `test/sync/harness.sh`（Desktop pin 抬到本次修复提交）：**331/331，0 跳过**（m36 新增 1 条）。

## M15 行级覆盖范围（ROWCOVER）

### 问题

一条贡献行（contribution row）的 id 无法解析时，Host 会报一条原始行记录，capture 又会把它转成一条行级 omission。这条行不确定被重复带过 capture 边界三次（capture 自身一次、`inventory.rowOmissions` 转换一次、Desktop 端口原样再带一次）。两种形状都会过度覆盖：

- 原始记录没有 `category`/`scope`/`path`，`omissionCoversItem` 落到 `return !omission.scope && !omission.path` → **覆盖全部键**，连无关的 instruction 文件一起挡住；
- 转换后的 omission `scope` 是行的名字，对非文件项用 `item.key.includes(scope)` → **把完全观察到的 package 项也判为未观察**（`plugin:@tt-a1i/archify-dsh` 含有行名）。

结果是跟随端无法对自己的 head 出预览。

### 修复

行级不确定只描述一个插件的行与配置，描述不了 package：capture 独立观察 package（名称/槽位/版本/来源/内容指纹）。因此：

1. `src/sync/omissions.mjs`（新增）：判定行级 omission（`scopeKind:'row'` 或行级 reason），给出 `plugin-row:`/`plugin-config:` 键所属的插件名，并提供 `mergeOmissions()`——同一条行覆盖只保留一份。
2. `src/sync/engine.mjs`：`omissionCoversItem` 对行级 omission 走新分支，只覆盖该插件的 `plugin-row:`/`plugin-config:` 键；package 项、无关文件、其它插件的行都不在其范围内。其余 omission（global、截断、work-limit、未知形状）保持原有的全量覆盖，仍然 fail closed。
3. `src/sync/desktop-port.mjs`：Host 的原始行记录在边界转成 `scopeKind:'row'` 的 omission，不再原样进入引擎；capture 自身产生的同一条行覆盖与之合并为一份。

`src/snapshot/capture.mjs` 未改：固定 pin 的 M4 capture 与当前分支逐字节相同，改它会让分支与 pin 出现差异，而固定 pin 套件覆盖不到。

### RED / GREEN（`test/sync/row-coverage.test.mjs`，6 条）

旧引擎 + 旧端口跑新用例：**4 失败 / 2 通过**。

```text
not ok 1 - a fully observed package with a duplicate row uncertainty does not fence the preview
not ok 2 - a row that cannot be verified still fails closed on the row it hides
not ok 3 - a config field the row uncertainty hides still fails closed
ok 4 - a package the capture could not observe still fails closed
ok 5 - an unknown global omission still fences every key
not ok 6 - the desktop port carries the row coverage once and never the raw host record
# tests 6
# pass 2
# fail 4
```

RED 症状与 M14 报告一致：

```text
{"status":"blocked","code":"local-capture-incomplete",
 "keys":["file:instruction/agents-home/AGENTS.md","plugin:@tt-a1i/archify-dsh"],
 "omissions":[{"category":null,"scope":null,"path":null,"reason":"row-id-unresolved"},
              {"category":"plugin","scope":"@tt-a1i/archify-dsh","path":"entry:archify","reason":"row-id-unresolved"}]}
```

端口 capture 里同一条行覆盖出现 3 次（capture 2 次 + 原始 Host 记录 1 次）。修复后 6/6 通过：跟随端预览 `ready`；被挡住的键只剩真正看不见的那一行（或那个配置字段）。

### 保留的护栏

- 真正无法核实的托管行：远端 `plugin-row:` 键仍然 `blocked local-capture-incomplete`，键列表精确到该行；
- 行级不确定遮住的配置字段：远端 `plugin-config:` 键仍然被挡；
- package 本身没被观察（package 级 omission）：package 项仍然被挡；
- 明确的 unknown/global omission：仍然覆盖全部键。

### 最终结果

- `node --test test/sync/row-coverage.test.mjs`：**6/6**。
- `node --test test/sync/*.test.mjs`：**109/109，0 跳过**。
- `node --test test/snapshot/*.test.mjs`：**162/162**。
- 隔离套件 `test/sync/harness.sh`（默认 pin：M4 `33d717e`、M5 `03c6fb5`、M10 `f727960`）：**337/337，0 跳过**（含 M14 合入后的 m36 跟随端用例）。
- 全量 `node --test test/*/*.test.mjs`：**1213 通过 / 0 失败 / 3 跳过**（跳过的 3 条是需要真实 Apache mod_dav 的既有用例）。
- `node --test test/desktop/*.test.mjs`：**506/506，0 失败**（M14 合入后不变）。

### 与 M14 的整合

本节在 M14 合入 `main`（`cd13c717`）之后由 worker 在 `wt-15` 内 `git rebase main` 自行完成：唯一的冲突是 `test/sync/EVIDENCE.md` 两处尾部追加，解析结果保留 M14 与 M15 两节（顺序为 M14 在前、M15 在后），未改动任何其它文件；`harness.sh` 与 stage 相关用例保持 M14 合入后的原样。

### 第二轮：reviewer-a round 1 的 P1/P2

reviewer-a 在 `290373c` 上给出 2 个 P1 与 3 个 P2，结论是"两条合成的双向场景成功发布了真实未观察数据的删除"。本轮把 capture omission 从"一个松散形状"改成**带主题的归一化记录**，主题决定它能遮住什么。

#### 归一化后的主题与覆盖范围（`src/sync/omissions.mjs`）

| 主题 | 触发 | 覆盖范围 | 匹配方式 |
| --- | --- | --- | --- |
| `global` | `category:'global'`、截断、work-limit、私有边界不可用、不认识的主题 | 全部键 | — |
| `none` | device-local / secret / protected / row-excluded / built-in-not-portable / self-package | 不覆盖任何键 | — |
| `file` | `category:'skill'/'instruction'` | 该 root 下的文件 | root + 路径前缀 |
| `package` | plugin 级观测失败（版本/指纹/provenance 等） | 该 package、该插件的行与配置、`order:bundles` 里的成员资格 | **精确规范名或精确槽位** |
| `row` | `row-id-unresolved`、`row-name-mismatch`、`slot-conflict`、`row-not-managed`、`conditional-enablement` | 该行的 `plugin-row:`/`plugin-config:` 键、`order:rows` 里的成员资格 | **解码后的稳定行 id**；Host 不知道 id 时才用精确插件名 |
| `config` | `invalid-value`/`invalid-config`/`dynamic-value`/`unknown-field`/`nonportable-field`/`unrepresentable-field` | 该插件的配置 | 精确插件名；**不遮启用行** |

#### P1-1：稳定行冲突会删掉已发布的行、配置与启用顺序

M4 的 `slot-conflict`/`row-name-mismatch` 把**稳定行 id**放在 `path` 里、冲突的名字放在 `scope` 里。旧实现只比对插件名，名字不一致时整条行、它的配置与它在 `order:rows` 里的成员资格都没被遮住，双向基线下的 plan 因此变成 `delete-remote`（行与配置）加 `push`（空顺序），apply 成功且解密后的 head 里数据已被删掉。

现在按解码后的行 id 精确匹配，`order:rows` 的成员资格也参与覆盖判断（空顺序与无关成员仍然不在范围内）。

#### P1-2：alias 的真实 package 观测失败会发布删除

M4 的 `content-fingerprint-mismatch` 用**规范名**做 scope，而 package 键用的是**槽位**。旧实现用子串比对，alias（`archify-registry-alias` → `@tt-a1i/archify-dsh`）既没被 package 项遮住，`order:bundles` 里的成员资格也没被遮住，于是 plan 删掉了远端 alias package 并推了空 bundle order。

现在 package 主题同时按精确规范名与精确槽位匹配，`order:bundles` 的成员资格通过已发布的 package 项解析别名后一并遮住。

#### P2

- **精确名字**：行级不再用子串，`@tt-a1i/archify-dsh` 不再遮住 `@tt-a1i/archify-dsh-extra` 的行。
- **配置字段 vs 启用行**：`config` 主题只遮配置，不再遮同一包的启用行。
- **去重**：覆盖身份改为（主题，scope，行 id / 配置字段 / 文件路径）；`color` 与 `size` 两个 `invalid-value` 不再被合并；`category:'global'` 哨兵不会被行级记录吞掉；显式分类的记录优先于旧形状的记录；边界直接收到的旧记录也会被归一化。
- **原始 Host 标识**：`entryId`/`slot`/`name`/`path` 不再进入归一化记录，预览的公开诊断只暴露 `category`/`scope`/`reason`/`subject`。

#### 精确 RED（reviewer tip `290373c` 的旧实现跑新用例）

**9 失败 / 7 通过**：

```text
not ok 7 - a stable row conflict fences the row, its configuration and the enabled order
not ok 8 - a stable row conflict leaves the published row, configuration and order untouched
not ok 9 - a package observation failure fences the alias package and its bundle order
not ok 11 - an unresolved package identity does not fence a different package name
not ok 12 - a configuration field uncertainty does not fence the enablement row
not ok 13 - the desktop port keeps distinct field identities and the global sentinel
not ok 14 - the desktop port prefers the explicit row classification over a legacy duplicate
not ok 15 - the desktop port normalizes raw Host records supplied directly
not ok 16 - the public preview diagnostics keep raw Host identifiers out
# tests 16 / # pass 7 / # fail 9
```

RED 症状与 reviewer 的复现一致：稳定行冲突的预览返回 `ready`，plan 里是 `order:rows`、config、row 三条 `pull`（在双向基线下即 `delete-remote` + 空顺序 push）；alias 场景被遮住的是 `plugin:@tt-a1i/archify-dsh`（子串命中），而不是 `plugin:archify-registry-alias` 与 `order:bundles`。

修复后 **16/16**。

#### 第二轮最终结果（提交 `dfcd117`）

- `node --test test/sync/row-coverage.test.mjs`：**16/16**（第一轮 6 条 + reviewer 复现 10 条）。
- `node --test test/sync/*.test.mjs`：**119/119，0 跳过**。
- `node --test test/snapshot/*.test.mjs`：**162/162**。
- `node --test test/desktop/*.test.mjs`：**506/506，0 失败**（M14 合入后不变）。
- 隔离套件 `test/sync/harness.sh`（默认 pin：M4 `33d717e`、M5 `03c6fb5`、M10 `f727960`）：**347/347，0 跳过**。
- 全量 `node --test test/*/*.test.mjs`：**1223 通过 / 0 失败 / 3 跳过**（跳过的 3 条是需要真实 Apache mod_dav 的既有用例）。

第二轮没有改动 `src/snapshot/capture.mjs`，因此固定 pin 的 M4 仍然逐字节覆盖 capture 行为，无需改动 pin 接线；所有新行为都在 `src/sync/**` 内，隔离套件直接覆盖。

### 第三轮：reviewer-b round 1 —— capture 给出可信身份，同步层不再用字符串猜

reviewer-b 在 `75ff338` 上给出 2 个 P1 与 3 个 P2，结论是"任务 2 仍不完整：两个真实的 capture 丢失场景仍然成功发布了远端删除"。架构问题被点名：**按字符串推断覆盖范围会丢掉 capture 掌握的可信身份**。本轮把身份放回 capture。

#### capture 侧（`src/snapshot/capture.mjs`，本任务范围内）

每条 omission 现在写成 `{category, subject, scope, path?, slot?, reason}`，形状仍在归档契约允许的键里（备份侧的 `OMISSION_KEYS` 相应多出 `subject` 与 `slot`）：

| 主题 | 身份 | 例子 |
| --- | --- | --- |
| `package` | `scope` = **声明的规范名**，`slot` = 槽位 | `installed-metadata-mismatch`、`content-fingerprint-mismatch`、版本/来源校验失败 |
| `row` | `scope` = 规范名，`path` = **稳定行 id**（Host 知道时） | `slot-conflict`、`row-name-mismatch`、`row-not-managed`、`conditional-enablement` |
| `row` | `scope` = 规范名，`slot` = 槽位（Host 不知道 id 时） | `row-id-unresolved` |
| `config` | `scope` = 规范名，`path` = 配置字段路径 | `invalid-value`、`unknown-field`、`unrepresentable-field` |
| `none` | `scope` = 规范名，`path` = 行 id | `row-excluded`、`protected-field`、`secret-field`、`device-local-field` |

Host 的原始记录（`entryId`、`name`）**不再进入 omission**：P1-1 里那条被观察到的不一致名字（`@fixture/conflicting-name`）不再成为覆盖范围的身份，身份是声明的规范名 `@tt-a1i/archify-dsh` 与槽位 `archify-registry-alias`。`scope` 只接受合法插件标识；没有名字时写 `$`，绝不写 Host 的 entry id。

#### 同步层侧（`src/sync/omissions.mjs`）

- **一处键解析**：`parsePluginKey` 与 M4 restore 的分隔符一致，插件名在**第二个** `#` 之前结束，因此配置字段本身可以包含 `#`（`plugin-config:row%23hash#@fixture/hash-config#a#b`）。
- **稳定 id 独占**：知道 id 时只匹配那一行，不因名字相同而牵连同插件的其它行；不知道 id 时才按精确插件名匹配。
- **顺序成员资格**：没有 id 时，`order:rows` 的成员通过同插件的行记录解析，无关插件的行不受影响。
- **global 优先**：global 哨兵先于任何更窄的规则；不认识的主题（`scopeKind:'future-kind'`）按 `global` 处理（fail closed）。
- **诊断**：公开的 `scope` 只接受合法插件标识；嵌套的 `capture.snapshot.omissions` 在边界被换成净化后的副本。

#### 精确 RED（被评审的 `75ff338` 跑新用例）

**14 失败 / 12 通过**：

```text
not ok 18 - a package whose installed name disagrees with the declared source keeps its trusted identity
not ok 19 - the alias package and its bundle order survive a package observation failure
not ok 20 - a portable field containing # is fenced when its capture fails
not ok 21 - a legacy stable row id matches that row exclusively
not ok 23 - a row without an id covers its own rows and their enabled order membership
not ok 24 - a row without an id leaves the rows of other plugins alone
not ok 25 - a global sentinel and an unknown classification both fail closed
not ok 26 - the nested capture copy keeps no Host identifier
# tests 26 / # pass 12 / # fail 14
```

两个 P1 的 RED 症状与 reviewer 的复现一致：alias 场景被遮住的是错误的名字而不是 alias package 与 `order:bundles`；`a#b` 字段的 `plugin-config:row%23hash#@fixture/hash-config#a#b` 完全没有被遮住。

修复后 **26/26**；两条 P1 都带**加密共享基线的 apply 前后检查**：预览被 `local-capture-incomplete` 挡住，apply 不成功，远端 head 的 generation/指针不变，解密后的远端快照仍然保有 alias package、bundle order 与那个 `a#b` 字段。

#### 固定 pin 套件

`test/sync/harness.sh` 现在与 `src/plan` 的做法一致：有 `src/snapshot` 时用分支里**正在评审的那份 capture**，没有时才回退到 M4 的固定 pin（`33d717e`）。隔离套件因此直接覆盖本轮的 capture，而不是旧的 pin。

#### 归档契约的一处配套改动

capture 的 omission 形状仍在归档契约允许的键里，只是多出 `subject`（主题）与 `slot`（槽位）两个键。备份侧校验快照元数据的 `src/backup/shape.mjs` 因此把这两个键加进允许列表并检查它们的长度上限（`src/backup/**` 不在本任务的范围内，这是一处必要的配套改动，已向 tower 报备）。

#### 第三轮最终结果

- `node --test test/sync/row-coverage.test.mjs`：**26/26**。
- `node --test test/sync/*.test.mjs`：**129/129，0 跳过**。
- `node --test test/snapshot/*.test.mjs test/backup/*.test.mjs`：**234/234**。
- 隔离套件 `test/sync/harness.sh`：**357/357，0 跳过**。
- 全量 `node --test test/*/*.test.mjs`：**1233 通过 / 0 失败 / 3 跳过**（跳过的 3 条是需要真实 Apache mod_dav 的既有用例）。

#### 归档/文档序列化边界（tower 指示）

本地备份归档保持既有四键格式：`src/backup/service.mjs` 在 `snapshotEntries` 与严格元数据校验之前把 capture 的 omission 投影成 `{category, scope, path?, reason}`，内部 `subject`/`slot` 只留在同步运行时；`src/backup/shape.mjs` 回到 base（未放宽允许列表）。WebDAV 文档编码 `src/sync/documents.mjs` 同样只序列化这四个键，并丢弃绝对路径/URL 形式的 `path`。

RED：在 `ee71300`（投影之前）跑新用例 —— 本地备份因 `omission-keys` 被拒、发布文档保留了内部身份与 `/Users/private/...` 私有路径；2 失败。GREEN：投影后 **2/2**。

`src/backup/shape.mjs` 已回到 main 的版本（未放宽允许列表），严格分类器仍然只接受四个序列化键。`test/sync/harness.sh` 在分支自带 `src/snapshot` 时使用它，但显式 `M4_SHA` 诊断覆盖仍然优先。

#### 第三轮最终结果（提交 `9fdddb7`）

- `node --test test/sync/row-coverage.test.mjs`：**27/27**。
- `node --test test/sync/*.test.mjs`：**130/130，0 跳过**。
- `node --test test/snapshot/*.test.mjs test/backup/*.test.mjs`：**235/235**。
- 隔离套件 `test/sync/harness.sh`（分支 `src/snapshot`，M5 `03c6fb5`，M10 `f727960`）：**358/358，0 跳过**。
- 全量 `node --test test/*/*.test.mjs`：**1235 通过 / 0 失败 / 3 跳过**（跳过的 3 条是需要真实 Apache mod_dav 的既有用例）。

### 第四轮：reviewer-c round 1 —— 不确定覆盖是"本机观测 vs 基线/远端"的判定，不是同名键的自动围栏

reviewer-c 在 `ea2c992` 上给出 2 个 P1 与 2 个 P2：publisher 明明完整观测了自己 head 里的行，却仍被同名的未解析兄弟行挡住；带 `name` 的未知分类可以绕过 global 围栏并发布删除；WebDAV 能把旧 Host URI 与 Windows 绝对路径写进新修订；harness 在默认路径下仍然要求旧的 M4 仓库存在。

#### 1. 覆盖判定改为对本机观测的判定（`src/sync/omissions.mjs` + `src/sync/engine.mjs`）

不再"同名即围栏"，而是**本机是否已经观测到同一项**：

- 本机 capture 里有同 key 且同 fingerprint 的项 → 已观测，不威胁；
- 本机没有的行/配置 → 仍然威胁；
- 顺序项：只有**本机顺序里丢失的成员**才让它受威胁（成员还在 → 成员资格没丢）；
- **稳定 id 冲突**仍然围栏它那一行（capture 无法表示它），global 围栏不变。

因此"publisher 观测到的兄弟行 + 未解析的无 id 兄弟"不再挡住自己 head 的预览，而"行确实缺失""顺序确实丢了成员"仍然挡住。

#### 2. 未验证的 normalized 快路径已移除

`normalizeOmission` 不再因为"带 `subject` 与 `name`"就整体信任一条记录：主题先过白名单校验，**再**做 category 过滤；不认识的主题一律按 global 处理。身份（name/slot）必须通过合法插件标识校验，`file://…` 之类的 URI 会被丢弃而不是发布。

#### 3. 一处归档安全的投影（`archiveOmission`）

旧记录与新记录共用**同一个**投影：序列化格式固定为 `category`/`scope`/`path`/`reason`，内部 `subject`/`slot` 不进入归档；不合法的 category、无效身份、绝对路径、Windows 盘符/UNC 与 URI 一律丢弃，相对路径保留。本地备份写入（`src/backup/service.mjs`）与 WebDAV 文档编码（`src/sync/documents.mjs`）都用它。

#### 4. harness 的仓库选择

默认路径使用分支自带的 `src/snapshot` 时**不再**要求旧的 M4 仓库存在；只有真正要归档 M4 pin 时才检查该提交。显式 `M4_SHA` 诊断覆盖仍然优先。

#### 精确 RED

新增 6 条用例（publisher 观测兄弟行、无 id 兄弟、未知命名分类、伪造身份、旧 head 重新发布、丢失成员）在 `ea2c992` 上：

- publisher 观测兄弟行：**被挡住**（`blocked / local-capture-incomplete`，键为 `plugin-row:archify-observed#@tt-a1i/archify-dsh` 与 `order:rows`）→ 修复后 `ready`；
- 未知命名分类：**preview `ready` 且 plan 含 `delete-remote`** → 修复后 `blocked`，apply 不成功，远端 head 不变，解密后 instruction 仍在；
- 旧 head 重新发布：**修订里保留了完整 URI 与 Windows 路径** → 修复后两者都不出现，相对路径 `alpha/SKILL.md` 保留。

修复后 `test/sync/row-coverage.test.mjs` **33/33**。

#### 第四轮最终结果

- `node --test test/sync/row-coverage.test.mjs`：**33/33**。
- `node --test test/sync/*.test.mjs`：**136/136，0 跳过**。
- `node --test test/snapshot/*.test.mjs test/backup/*.test.mjs test/desktop/*.test.mjs`：**741/741**。
- 隔离套件 `test/sync/harness.sh`（默认，分支 capture）：**364/364，0 跳过**；没有兄弟 `wt-4` 时同样 **364/364**（旧的"M4 pinned commit unavailable"退出码 2 已消失）。
- 诊断覆盖 `M4_SHA=33d717e`：仍选中旧 capture，并按预期在两条 alias 回归上失败（362 通过 / 2 失败），证明覆盖有效。
- 全量 `node --test test/*/*.test.mjs`：**1241 通过 / 0 失败 / 3 跳过**（跳过的 3 条是需要真实 Apache mod_dav 的既有用例）。
- 上述数字均在最终提交 `d6fe022` 上复跑确认。

两条既有回归（`coordination.test.mjs` 的 follower 用例、`review-r1.test.mjs` 的"capture omission 保留远端项"用例）此前依赖"同名 omission 一定挡住"的旧语义，已改为表示**本机确实缺少**该项，语义与新判定一致。


### Fifth review: classification, file coverage, and archive projection

Reviewer-d's four findings were reproduced using synthetic fixtures. The reviewed source was extracted from `78097a81a253cdd291b9268874e0648f156de722` to a disposable directory and run with the new regression tests: **19 failed / 3 passed**. In particular, the verified bidirectional publisher's preview offered `delete-remote`, `syncNow()` applied it, and the remote head advanced. The same reviewed source blocked the real M4/Desktop sibling edit, rejected the nameless-row backup with `INVALID_SNAPSHOT / stats-mismatch`, and retained unsafe paths in a republished encrypted legacy manifest.

The classifier now validates explicit subjects, scope kinds, recognized categories, and known incompatible reasons before an exclusion can suppress coverage. Unknown or contradictory classifications fail closed. A legacy or typed, correctly classified secret exclusion still permits an unrelated edit. Real publisher tests compare the head, ciphertext and decrypted items after `syncNow()`.

For file omissions, the same validated relative path survives both Desktop-port and engine normalization. `$`, invalid paths, and conflicting path representations retain whole-root coverage. A real inaccessible skill root blocks deletion of a previously published skill while allowing an independent instruction edit in the same home.

Before backup metadata validation, the writer recomputes `stats.omissionCount` from the projected omissions. A captured nameless row can therefore be redacted without invalidating the archive; both the M4 snapshot reader and strict backup reader open it. The archive still uses only `category`, `scope`, optional `path`, and `reason`; `src/backup/shape.mjs` and `src/snapshot/archive.mjs` remain identical to base.

Archive omission paths use M4's `assertSafeRelativePath` rules for both fresh backups and WebDAV republishing. This also removes row/config omission path text that is not a safe relative path, a conservative change to diagnostic metadata; runtime row/config coverage remains unchanged. The legacy replay seals a manifest with unsafe paths using `snapshotEntries` directly, confirms the pre-existing decrypted manifest, publishes an instruction edit, and checks that URI, home-relative, absolute, UNC, nested-colon and ambiguous trailing paths are gone while `alpha/SKILL.md` remains. The fresh backup test also creates filesystem names rejected by capture and verifies that they do not enter the encrypted manifest.

All fixtures use temporary profiles and loopback DAV. No existing Desktop, user profile, external WebDAV, Docker or credential was used.

Verification on the finished source:

- `node --test --test-reporter=spec test/*/*.test.mjs`: **1,273 passed / 0 failed / 3 skipped**. The skipped tests are the pre-existing stock Apache mod_dav cases.
- `bash test/sync/harness.sh`: **393 passed / 0 failed / 0 skipped**. This uses the branch snapshot, M5 `03c6fb5a5bb7f79b4f1d9bc0a2be184c15ddc833`, and M10 `f727960`.
- `M4_WORKTREE="$PWD" M4_SHA=33d717e bash test/sync/harness.sh`: **391 passed / 2 failed / 0 skipped**. This explicit historical override selects the older capture and fails the two previously known alias cases: `a package whose installed name disagrees with the declared source keeps its trusted identity` and `the alias package and its bundle order survive a package observation failure`. It is a diagnostic of the old pin, not the default harness.
- `git diff --check`: clean. The exact commit is supplied in the tower completion report because embedding a commit's own hash in its contents would change that hash.


### Sixth review: preserve file-category coverage during deduplication

The reviewed source was exactly `ed70d420faa2db87d3d33d15fbf60ef35ea34c1d`: `git diff --exit-code ed70d420 -- src` was clean before the new tests were run. The four round-6 cases produced **3 failures / 1 pass** on that source.

The real M4 capture and Desktop-port regression seeded a small flat `skills/AGENTS.md` into an encrypted loopback DAV vault, asserted the bidirectional publisher's saved base equaled the current head, then made both that skill and the instruction `AGENTS.md` larger than the capture limit. Capture emitted both `instruction` and `skill` omissions with the same root and logical path, but the Desktop port retained only `instruction`; preview offered `delete-remote`, `syncNow()` returned `applied`, and the raw head advanced. The fixed code retains both categories, blocks `syncNow`, and preserves the raw head bytes, encrypted revision bytes, decrypted items, and original skill bytes.

File coverage identity now contains the category, root, and relative path as a structured tuple. The new tests also check both input orders, deduplication and explicit-record preference within each category, repeat normalization, and a category-free file omission whose broader coverage must survive beside a category-specific one. A real Desktop-port publisher test verifies that broader coverage protects the remote skill regardless of record order. After the fix the four cases pass; existing row, config, package, whole-root and archive regressions remain in the default and full suites.

Only temporary profiles and loopback DAV were used; no existing Desktop, profile, Docker, external WebDAV, or credentials were accessed.

Verification on the finished source:

- `node --test --test-reporter=spec --test-name-pattern='^round 6:' test/sync/row-coverage.test.mjs`: **4 passed / 0 failed**.
- `node --test --test-reporter=spec test/*/*.test.mjs`: **1,277 passed / 0 failed / 3 skipped**. The skips are the existing stock Apache mod_dav cases.
- `bash test/sync/harness.sh`: **397 passed / 0 failed / 0 skipped** using the branch snapshot, M5 `03c6fb5a5bb7f79b4f1d9bc0a2be184c15ddc833`, and M10 `f727960`.
- The previous explicit historical M4 `33d717e` override still predates the branch's alias capture fix; its prior diagnostic result was 391 passed / 2 expected alias failures. This round verifies the supported default harness above.
