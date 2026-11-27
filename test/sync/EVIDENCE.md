# M6 协调层 RED/GREEN 证据

环境：Node 22.22.3，macOS；无第三方依赖。全部测试使用隔离 loopback WebDAV 与合成数据，没有用户 profile、真实凭据或真实 WebDAV。

上游来源（本次运行）：

| 依赖 | 来源 | 提交 |
| --- | --- | --- |
| M3 planner | 已合入 main | `f5dba38`（含 `8605c85` recordDigest / 52d0f5f undo coverage） |
| M2 vault / peer / Docker-free WebDAV | 已合入 main | `ff10882`（含 `fd38b3c`、`9bed77e`） |
| M4 snapshot | wt-4 工作树 | `1997670` |
| M10 lock 写适配 | 仅契约（未合入 main） | `qualifyWriteStrategy` / `revisionToken` 接入，未执行真实 Apache |

## 测试命令

```bash
# 依赖尚未全部合入时的真实运行（把 M2/m3/M4 真实模块复制到影子工作区）
cd .tower/worktrees/wt-6
test/sync/harness.sh
```

harness 输出：

```text
# tests 27
# pass 27
# fail 0
# skipped 0
# duration_ms ~10.9s
```

worktree 直接运行（当前 `src/snapshot` 尚未合入 main）：

```bash
node --test test/sync/*.test.mjs
# tests 27, pass 3, fail 0, skipped 24
# 跳过原因：requires M2 vault and M4 snapshot branches; run test/sync/harness.sh
# 3 个不依赖上游的是 buildDesktopPort/createDesktopPort 映射测试
```

这不是伪装通过：依赖缺失时集成断言不会执行；真实行为证据只来自上面的 26/26 harness。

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

## GREEN 覆盖（27 项）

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

`test/sync/desktop-port.test.mjs`（3）：

- `buildDesktopPort` 把 M4 capture/project 结果映射为 M5 request（packages/rows/order/files/approvals/planRevision/localDigest），文件字节从 snapshot blobs 解析；
- projection blocked 时不调用 M5，返回 `projection-blocked` 与 refusals；
- `createDesktopPort` 用 M5 `hostAdapter` 的 `transactionOptions`/`readInventory`/`pluginConfigs` 组装 M4 capture 与 target，事务暴露 `localDigest` 时透传，approvals 进入 request。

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
